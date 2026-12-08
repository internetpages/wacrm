/**
 * Cron step for OpenWA broadcasts (amendment ruling 4).
 *
 * OpenWA's bulk send has no batch progress webhook (docs/06-api-specification.md
 * §6.4.2, §6.6), so the automations cron, run by an external scheduler at an
 * unknown frequency, asks each open batch how it went:
 *
 * - `GET .../batch/:batchId` result `sent`: the recipient becomes `sent` and
 *   takes the item's `messageId` if it has none yet (the echo may have stored
 *   it first). Later delivered/read come through message.ack (Task 7).
 * - `failed` + `SEND_PACING_LIMITED` (OpenWA's daily cap): `deferred`.
 * - any other `failed`: `failed`, with the error code.
 *
 * It also runs a delivery pass for a broadcast with a chunk whose submit was
 * never confirmed, and resubmits recipients deferred more than a day ago in
 * a new batch (a new attempt number). Each pass holds the broadcast's
 * delivery lock, like a resume. Everything is per recipient and idempotent,
 * so running it more or less often only changes how soon results land.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllInChunks, fetchAllPages } from '@/lib/supabase/paged-query'
import { finalizeOpenwaBroadcastStatus } from '@/lib/whatsapp/broadcast-core'
import { claimBroadcastDelivery, releaseBroadcastDelivery } from '@/lib/whatsapp/broadcast-resume'
import { loadOpenwaSession } from './account'
import { deliverOpenwaBroadcast, OPENWA_DEFERRED_RESUBMIT_AFTER_MS } from './broadcast'
import { createOpenwaClient, type OpenwaBatch, type OpenwaClient } from './client'

export const OPENWA_PACING_LIMITED = 'SEND_PACING_LIMITED'

export interface OpenwaBroadcastReconcileSummary {
  batches: number
  sent: number
  failed: number
  deferred: number
  resubmitted: number
  errors: number
}

interface OpenRow {
  id: string
  broadcast_id: string
  openwa_batch_id: string
  openwa_chat_id: string | null
  openwa_submitted_at: string | null
  whatsapp_message_id: string | null
}

const TERMINAL_WITHOUT_RESULT = new Set(['cancelled', 'failed'])

function chatKey(chatId: string): string {
  return chatId.trim().toLowerCase()
}

export async function reconcileOpenwaBroadcasts(
  db: SupabaseClient,
  opts: { now?: Date; client?: OpenwaClient } = {},
): Promise<OpenwaBroadcastReconcileSummary> {
  const now = opts.now ?? new Date()
  const nowIso = now.toISOString()
  const deferredCutoff = new Date(now.getTime() - OPENWA_DEFERRED_RESUBMIT_AFTER_MS).toISOString()
  const summary: OpenwaBroadcastReconcileSummary = { batches: 0, sent: 0, failed: 0, deferred: 0, resubmitted: 0, errors: 0 }

  const open = await fetchAllPages<OpenRow>((from, to) =>
    db
      .from('broadcast_recipients')
      .select('id, broadcast_id, openwa_batch_id, openwa_chat_id, openwa_submitted_at, whatsapp_message_id')
      .eq('status', 'pending')
      .not('openwa_batch_id', 'is', null)
      .order('id', { ascending: true })
      .range(from, to),
  )
  const dueDeferred = await fetchAllPages<{ broadcast_id: string }>((from, to) =>
    db
      .from('broadcast_recipients')
      .select('broadcast_id')
      .eq('status', 'deferred')
      .lt('openwa_deferred_at', deferredCutoff)
      .order('id', { ascending: true })
      .range(from, to),
  )

  const broadcastIds = [...new Set([...open.map((r) => r.broadcast_id), ...dueDeferred.map((r) => r.broadcast_id)])]
  if (broadcastIds.length === 0) return summary

  const broadcasts = await fetchAllInChunks<{ id: string; account_id: string }, string>(broadcastIds, (slice, from, to) =>
    db.from('broadcasts').select('id, account_id').in('id', slice).order('id').range(from, to),
  )
  const accountOf = new Map(broadcasts.map((b) => [b.id, b.account_id]))

  // One session lookup per account; an account whose session is not ready
  // (or that is no longer on OpenWA) is left for a later run.
  const sessions = new Map<string, string | null>()
  const sessionFor = async (broadcastId: string): Promise<string | null> => {
    const accountId = accountOf.get(broadcastId)
    if (!accountId) return null
    if (!sessions.has(accountId)) {
      try {
        sessions.set(accountId, (await loadOpenwaSession(db, accountId)).sessionId)
      } catch {
        sessions.set(accountId, null)
      }
    }
    return sessions.get(accountId) ?? null
  }

  let client: OpenwaClient | null = opts.client ?? null
  const getClient = () => (client ??= createOpenwaClient())
  const touched = new Set<string>()

  // 1. Submitted batches: read their results.
  const batches = new Map<string, OpenRow[]>()
  const needsPass = new Set<string>()
  for (const row of open) {
    if (!row.openwa_submitted_at) {
      needsPass.add(row.broadcast_id)
      continue
    }
    batches.set(row.openwa_batch_id, [...(batches.get(row.openwa_batch_id) ?? []), row])
  }

  for (const [batchId, rows] of batches) {
    const sessionId = await sessionFor(rows[0].broadcast_id)
    if (!sessionId) continue
    let batch: OpenwaBatch
    try {
      batch = await getClient().getBatch(sessionId, batchId)
    } catch (err) {
      summary.errors++
      console.error('[openwa-broadcast] batch lookup failed:', batchId, err instanceof Error ? err.message : err)
      continue
    }
    summary.batches++
    // §6.4.2: a result's chatId is the requested one "trimmed, in lower
    // case" (and keeps the requested number), so compare in that form.
    const byChat = new Map(batch.results.map((r) => [chatKey(r.chatId), r]))

    for (const row of rows) {
      const result = row.openwa_chat_id ? byChat.get(chatKey(row.openwa_chat_id)) : undefined
      let patch: Record<string, unknown> | null = null
      if (result?.status === 'sent') {
        patch = { status: 'sent', sent_at: result.sentAt ?? nowIso }
        if (!row.whatsapp_message_id && result.messageId) patch.whatsapp_message_id = result.messageId
        summary.sent++
      } else if (result?.status === 'failed') {
        const code = result.error?.code ?? 'SEND_FAILED'
        const message = `${code}: ${result.error?.message ?? ''}`.trim()
        if (code === OPENWA_PACING_LIMITED) {
          patch = { status: 'deferred', error_message: message, openwa_deferred_at: nowIso }
          summary.deferred++
        } else {
          patch = { status: 'failed', error_message: message }
          summary.failed++
        }
      } else if (!result && TERMINAL_WITHOUT_RESULT.has(batch.status)) {
        // The batch ended without this item (results lag a running batch,
        // so only a cancelled / failed batch settles a missing one).
        patch = { status: 'failed', error_message: `BATCH_${batch.status.toUpperCase()}` }
        summary.failed++
      }
      if (!patch) continue

      const { error } = await db
        .from('broadcast_recipients')
        .update(patch)
        .eq('id', row.id)
        .eq('status', 'pending')
      if (error) {
        summary.errors++
        console.error('[openwa-broadcast] recipient update failed:', error.message)
      }
      touched.add(row.broadcast_id)
    }
  }

  // 2. Delivery passes: unconfirmed chunks, and deferred recipients now due.
  for (const r of dueDeferred) needsPass.add(r.broadcast_id)
  for (const broadcastId of needsPass) {
    const accountId = accountOf.get(broadcastId)
    if (!accountId || !(await sessionFor(broadcastId))) continue
    if (!(await claimBroadcastDelivery(db, accountId, broadcastId, now))) continue
    try {
      const res = await deliverOpenwaBroadcast(db, {
        accountId,
        broadcastId,
        resubmitDeferredBefore: deferredCutoff,
        client: getClient(),
        now,
      })
      summary.resubmitted += res.submitted
    } catch (err) {
      summary.errors++
      console.error('[openwa-broadcast] delivery pass failed:', broadcastId, err instanceof Error ? err.message : err)
    } finally {
      await releaseBroadcastDelivery(db, broadcastId)
    }
    touched.add(broadcastId)
  }

  for (const broadcastId of touched) {
    await finalizeOpenwaBroadcastStatus(db, broadcastId)
  }
  return summary
}
