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
 * - a batch that ended (completed / cancelled / failed) without a result for
 *   a recipient: `failed` (`BATCH_<STATUS>`).
 * - 404, the batch is gone (deleting a session removes its batches,
 *   docs/06 §6.4.1 DELETE session; OpenWA bulk-message.service.ts
 *   getBatchStatus throws NotFoundException "Batch '<id>' not found"): its
 *   pending recipients become `failed` (`BATCH_NOT_FOUND`), so "Retry
 *   failed" re-sends them under a new attempt.
 *
 * Then, per account on OpenWA, it submits the next chunk: OpenWA runs
 * every batch at once, so an account has at most one open batch
 * (./broadcast.ts, the send slot of migration 062). The account's
 * `sending` broadcasts with work left (an unconfirmed chunk, recipients not
 * yet in a batch, or recipients deferred more than a day ago), oldest
 * first, each get a delivery pass under the broadcast's delivery lock like
 * a resume, until one submits. A broadcast none of whose recipients has
 * been claimed yet is picked up too: one started while its account was
 * busy, or whose first pass failed before it claimed anything. Everything is per recipient
 * and idempotent, so running it more or less often only changes how soon
 * results land and how long a campaign takes.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllInChunks, fetchAllPages } from '@/lib/supabase/paged-query'
import { finalizeOpenwaBroadcastStatus } from '@/lib/whatsapp/broadcast-core'
import { claimBroadcastDelivery, releaseBroadcastDelivery } from '@/lib/whatsapp/broadcast-resume'
import { loadOpenwaSession } from './account'
import { deliverOpenwaBroadcast, OPENWA_DEFERRED_RESUBMIT_AFTER_MS } from './broadcast'
import { createOpenwaClient, OpenwaError, type OpenwaBatch, type OpenwaClient } from './client'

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

const TERMINAL = new Set(['completed', 'cancelled', 'failed'])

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
      .not('openwa_submitted_at', 'is', null)
      .order('id', { ascending: true })
      .range(from, to),
  )
  const sending = await fetchAllPages<{ id: string; account_id: string }>((from, to) =>
    db
      .from('broadcasts')
      .select('id, account_id')
      .eq('status', 'sending')
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .range(from, to),
  )

  const accountOf = new Map(sending.map((b) => [b.id, b.account_id]))
  const missing = [...new Set(open.map((r) => r.broadcast_id).filter((id) => !accountOf.has(id)))]
  if (missing.length > 0) {
    const rows = await fetchAllInChunks<{ id: string; account_id: string }, string>(missing, (slice, from, to) =>
      db.from('broadcasts').select('id, account_id').in('id', slice).order('id').range(from, to),
    )
    for (const b of rows) accountOf.set(b.id, b.account_id)
  }
  if (open.length === 0 && sending.length === 0) return summary

  // One session lookup per account; an account whose session is not ready,
  // or that is no longer on OpenWA, is left for a later run (so a Meta
  // campaign is never picked up and sent over OpenWA).
  const sessions = new Map<string, string | null>()
  const sessionOf = async (accountId: string): Promise<string | null> => {
    if (!sessions.has(accountId)) {
      try {
        const { data: config, error } = await db
          .from('whatsapp_config')
          .select('channel')
          .eq('account_id', accountId)
          .maybeSingle()
        if (error || (config as { channel?: string } | null)?.channel !== 'openwa') {
          sessions.set(accountId, null)
        } else {
          sessions.set(accountId, (await loadOpenwaSession(db, accountId)).sessionId)
        }
      } catch {
        sessions.set(accountId, null)
      }
    }
    return sessions.get(accountId) ?? null
  }

  let client: OpenwaClient | null = opts.client ?? null
  const getClient = () => (client ??= createOpenwaClient())
  const touched = new Set<string>()

  const settle = async (row: OpenRow, patch: Record<string, unknown>) => {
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

  // 1. Submitted batches: read their results.
  const batches = new Map<string, OpenRow[]>()
  for (const row of open) batches.set(row.openwa_batch_id, [...(batches.get(row.openwa_batch_id) ?? []), row])

  for (const [batchId, rows] of batches) {
    const accountId = accountOf.get(rows[0].broadcast_id)
    const sessionId = accountId ? await sessionOf(accountId) : null
    if (!sessionId) continue
    let batch: OpenwaBatch
    try {
      batch = await getClient().getBatch(sessionId, batchId)
    } catch (err) {
      if (err instanceof OpenwaError && err.status === 404) {
        // The batch is gone (its session was deleted): nothing will report
        // these recipients any more.
        summary.batches++
        for (const row of rows) {
          await settle(row, { status: 'failed', error_message: 'BATCH_NOT_FOUND' })
          summary.failed++
        }
        continue
      }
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
      if (result?.status === 'sent') {
        const patch: Record<string, unknown> = { status: 'sent', sent_at: result.sentAt ?? nowIso }
        if (!row.whatsapp_message_id && result.messageId) patch.whatsapp_message_id = result.messageId
        await settle(row, patch)
        summary.sent++
      } else if (result?.status === 'failed') {
        const code = result.error?.code ?? 'SEND_FAILED'
        const message = `${code}: ${result.error?.message ?? ''}`.trim()
        if (code === OPENWA_PACING_LIMITED) {
          await settle(row, { status: 'deferred', error_message: message, openwa_deferred_at: nowIso })
          summary.deferred++
        } else {
          await settle(row, { status: 'failed', error_message: message })
          summary.failed++
        }
      } else if (!result && TERMINAL.has(batch.status)) {
        // Results trail a running batch, so only a finished one settles a
        // recipient it never reported (left pending, it would hold the
        // account's one open batch forever).
        await settle(row, { status: 'failed', error_message: `BATCH_${batch.status.toUpperCase()}` })
        summary.failed++
      }
    }
  }

  // 2. Next chunk per account, oldest broadcast first, once no batch of the
  //    account is open (deliverOpenwaBroadcast takes the account's send
  //    slot and submits ≤ 1 batch).
  const byAccount = new Map<string, string[]>()
  for (const b of sending) byAccount.set(b.account_id, [...(byAccount.get(b.account_id) ?? []), b.id])

  for (const [accountId, broadcastIds] of byAccount) {
    if (!(await sessionOf(accountId))) continue
    for (const broadcastId of broadcastIds) {
      let work: boolean
      try {
        work = await hasOpenwaWork(db, broadcastId, deferredCutoff)
      } catch (err) {
        summary.errors++
        console.error('[openwa-broadcast] broadcast lookup failed:', err instanceof Error ? err.message : err)
        continue
      }
      if (!work) continue

      if (!(await claimBroadcastDelivery(db, accountId, broadcastId, now))) continue
      let submitted = 0
      try {
        const res = await deliverOpenwaBroadcast(db, {
          accountId,
          broadcastId,
          resubmitDeferredBefore: deferredCutoff,
          client: getClient(),
          now,
        })
        submitted = res.submitted
        summary.resubmitted += submitted
      } catch (err) {
        summary.errors++
        console.error('[openwa-broadcast] delivery pass failed:', broadcastId, err instanceof Error ? err.message : err)
      } finally {
        await releaseBroadcastDelivery(db, broadcastId)
      }
      touched.add(broadcastId)
      // One batch per account per run.
      if (submitted > 0) break
    }
  }

  for (const broadcastId of touched) {
    await finalizeOpenwaBroadcastStatus(db, broadcastId)
  }
  return summary
}

/**
 * Whether a `sending` broadcast has something to submit: recipients pending
 * in no batch yet (whether or not any of its rows was ever claimed), a
 * written-ahead chunk never confirmed, or recipients deferred before
 * `deferredCutoff`.
 */
async function hasOpenwaWork(db: SupabaseClient, broadcastId: string, deferredCutoff: string): Promise<boolean> {
  const probes = [
    db
      .from('broadcast_recipients')
      .select('id')
      .eq('broadcast_id', broadcastId)
      .eq('status', 'pending')
      .is('openwa_batch_id', null),
    db
      .from('broadcast_recipients')
      .select('id')
      .eq('broadcast_id', broadcastId)
      .eq('status', 'pending')
      .not('openwa_batch_id', 'is', null)
      .is('openwa_submitted_at', null),
    db
      .from('broadcast_recipients')
      .select('id')
      .eq('broadcast_id', broadcastId)
      .eq('status', 'deferred')
      .lt('openwa_deferred_at', deferredCutoff),
  ]
  for (const probe of probes) {
    const { data, error } = await probe.limit(1)
    if (error) throw new Error(error.message)
    if ((data ?? []).length > 0) return true
  }
  return false
}
