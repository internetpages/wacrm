/**
 * Paced plain-text broadcasts on OpenWA (design spec §5.6.1).
 *
 * wacrm hands each broadcast to OpenWA's bulk send, which is a long-running
 * server, instead of looping in a browser tab or an `after()` callback.
 * Mechanics follow OpenWA's docs/06-api-specification.md §6.4.2:
 *
 * - `POST .../messages/send-bulk` takes ≤ 100 messages and a client
 *   `batchId`, answers 202 with no per-item message ids, and refuses a
 *   duplicate `batchId` with 400. Every chunk here carries a deterministic
 *   id `wacrm-<broadcastId>-<chunkIndex>-<attempt>` that is written onto
 *   the recipient rows BEFORE the submit, so a submit whose answer was lost
 *   is retried under the same id and can never send twice.
 * - Pacing: `delayBetweenMessages` 20 s (randomizeDelay stays at its
 *   default, on); the daily cap is OpenWA's `SEND_PACING_ENABLED=true`.
 *   Items the cap refuses show up later in `GET .../batch/:batchId` as
 *   failed `SEND_PACING_LIMITED`; ./broadcast-reconcile.ts (cron) marks
 *   them `deferred` and resubmits them a day later through this module.
 *
 * Recipient columns (migration 062): `openwa_batch_id` + `openwa_attempt`
 * (the chunk it went out in), `openwa_chat_id` + `openwa_text` (what was
 * sent, used to recognise the item's `message.sent` echo),
 * `openwa_submitted_at` (NULL while a written-ahead chunk is unconfirmed)
 * and `openwa_deferred_at` (when the pacing cap deferred it).
 * A submitted recipient stays `pending` until the batch reports it.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { chunk, fetchAllInChunks, fetchAllPages } from '@/lib/supabase/paged-query'
import { resolveTemplateRow, templateContentText } from '@/lib/whatsapp/template-body'
import { loadOpenwaSession } from './account'
import { chatIdForContact } from './chat-id'
import { createOpenwaClient, OPENWA_BULK_MAX_MESSAGES, OpenwaError, type OpenwaClient } from './client'
import { openwaIdExactCandidates, openwaIdHashPattern } from './message-id'

/** Gap between two messages of a broadcast (plan: ≥ 20 s). */
export const OPENWA_BROADCAST_DELAY_MS = 20_000

/** How long a pacing-deferred recipient waits before it is resubmitted. */
export const OPENWA_DEFERRED_RESUBMIT_AFTER_MS = 24 * 60 * 60 * 1000

export function openwaBatchId(broadcastId: string, chunkIndex: number, attempt: number): string {
  return `wacrm-${broadcastId}-${chunkIndex}-${attempt}`
}

export interface DeliverOpenwaBroadcastArgs {
  accountId: string
  broadcastId: string
  /** Also resubmit recipients deferred by pacing before this ISO time (openwa_deferred_at). */
  resubmitDeferredBefore?: string
  /** Injection seams for tests; production callers omit them. */
  client?: OpenwaClient
  now?: Date
}

interface UnconfirmedRow {
  id: string
  openwa_batch_id: string
  openwa_chat_id: string | null
  openwa_text: string | null
}

interface ToSendRow {
  id: string
  broadcast_id: string
  contact_id: string | null
  status: string
  template_params: unknown
}

interface Outgoing {
  row: ToSendRow
  chatId: string
  text: string
}

function params(row: ToSendRow): string[] {
  return Array.isArray(row.template_params)
    ? row.template_params.filter((p): p is string => typeof p === 'string')
    : []
}

function dbError(what: string, error: { message: string }): Error {
  return new Error(`[openwa-broadcast] ${what}: ${error.message}`)
}

/**
 * A 400 on send-bulk (docs/06 §6.4.2) is "this batchId already exists"
 * (our earlier submit did land), "session not active", or a validation
 * refusal. The batch lookup tells the first apart from the others.
 */
async function batchExists(client: OpenwaClient, sessionId: string, batchId: string): Promise<boolean> {
  try {
    await client.getBatch(sessionId, batchId)
    return true
  } catch (err) {
    if (err instanceof OpenwaError && err.status === 404) return false
    throw err
  }
}

/**
 * Submit a broadcast's outstanding recipients to OpenWA's bulk send.
 *
 * In order: chunks written ahead but never confirmed are resubmitted under
 * their own batch id; then pending recipients not yet in a batch (plus, with
 * `resubmitDeferredBefore`, recipients deferred before that time) are
 * rendered — template body with the recipient's frozen params, the same
 * substitution as a Meta broadcast — and submitted in new chunks of ≤ 100
 * under the next attempt number.
 *
 * Throws when the session is not connected, on a database error, and on a
 * gateway error other than a 400 (the chunk stays written ahead, so the
 * next pass retries it). Callers serialise passes with the broadcast
 * delivery lock; rows are also claimed conditionally, so an overlapping
 * pass can never put one recipient in two batches.
 *
 * Returns how many recipients were submitted this pass, and how many of the
 * broadcast's recipients are left `deferred`.
 */
export async function deliverOpenwaBroadcast(
  db: SupabaseClient,
  a: DeliverOpenwaBroadcastArgs,
): Promise<{ submitted: number; deferred: number }> {
  const nowIso = (a.now ?? new Date()).toISOString()

  const { data: broadcast, error: broadcastError } = await db
    .from('broadcasts')
    .select('id, template_name, template_language')
    .eq('id', a.broadcastId)
    .eq('account_id', a.accountId)
    .maybeSingle()
  if (broadcastError) throw dbError('broadcast lookup failed', broadcastError)
  if (!broadcast) throw new Error('[openwa-broadcast] broadcast not found')

  const { sessionId } = await loadOpenwaSession(db, a.accountId)
  const client = a.client ?? createOpenwaClient()
  let submitted = 0

  const markSubmitted = async (batchId: string) => {
    const { data, error } = await db
      .from('broadcast_recipients')
      .update({ openwa_submitted_at: nowIso })
      .eq('broadcast_id', a.broadcastId)
      .eq('openwa_batch_id', batchId)
      .is('openwa_submitted_at', null)
      .select('id')
    if (error) throw dbError('marking a batch submitted failed', error)
    submitted += data?.length ?? 0
  }

  const submit = async (batchId: string, messages: { chatId: string; text: string }[]) => {
    try {
      await client.sendBulk(sessionId, { batchId, messages, delayBetweenMessages: OPENWA_BROADCAST_DELAY_MS })
    } catch (err) {
      if (!(err instanceof OpenwaError) || err.status !== 400) throw err
      if (await batchExists(client, sessionId, batchId)) {
        await markSubmitted(batchId)
        return
      }
      // §6.4.2 also answers 400 for "session not active": transient, so the
      // chunk stays written ahead and a later pass retries it.
      if (/session/i.test(err.message)) throw err
      const { error } = await db
        .from('broadcast_recipients')
        .update({ status: 'failed', error_message: `OpenWA refused the batch: ${err.message}` })
        .eq('broadcast_id', a.broadcastId)
        .eq('openwa_batch_id', batchId)
        .eq('status', 'pending')
      if (error) throw dbError('failing a refused batch failed', error)
      return
    }
    await markSubmitted(batchId)
  }

  // 1. Chunks written ahead whose submit was never confirmed: same batch id.
  const unconfirmed = await fetchAllPages<UnconfirmedRow>((from, to) =>
    db
      .from('broadcast_recipients')
      .select('id, openwa_batch_id, openwa_chat_id, openwa_text')
      .eq('broadcast_id', a.broadcastId)
      .eq('status', 'pending')
      .not('openwa_batch_id', 'is', null)
      .is('openwa_submitted_at', null)
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .range(from, to),
  )
  const byBatch = new Map<string, UnconfirmedRow[]>()
  for (const row of unconfirmed) byBatch.set(row.openwa_batch_id, [...(byBatch.get(row.openwa_batch_id) ?? []), row])
  for (const [batchId, batchRows] of byBatch) {
    await submit(
      batchId,
      batchRows.map((r) => ({ chatId: r.openwa_chat_id ?? '', text: r.openwa_text ?? '' })),
    )
  }

  // 2. Recipients not in a batch yet, plus deferred ones that are due.
  const fresh = await fetchAllPages<ToSendRow>((from, to) =>
    db
      .from('broadcast_recipients')
      .select('id, broadcast_id, contact_id, status, template_params')
      .eq('broadcast_id', a.broadcastId)
      .eq('status', 'pending')
      .is('openwa_batch_id', null)
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .range(from, to),
  )
  const due = a.resubmitDeferredBefore
    ? await fetchAllPages<ToSendRow>((from, to) =>
        db
          .from('broadcast_recipients')
          .select('id, broadcast_id, contact_id, status, template_params')
          .eq('broadcast_id', a.broadcastId)
          .eq('status', 'deferred')
          .lt('openwa_deferred_at', a.resubmitDeferredBefore as string)
          .order('created_at', { ascending: true })
          .order('id', { ascending: true })
          .range(from, to),
      )
    : []
  const toSend = [...fresh, ...due]

  if (toSend.length > 0) {
    const template = await resolveTemplateRow(db, a.accountId, broadcast.template_name, broadcast.template_language)
    if (template.malformed || !template.row) {
      throw new Error(`[openwa-broadcast] template "${broadcast.template_name}" has no usable local copy`)
    }

    const contactIds = [...new Set(toSend.map((r) => r.contact_id).filter((id): id is string => !!id))]
    const contacts = await fetchAllInChunks<{ id: string; phone: string | null; wa_lid: string | null }, string>(
      contactIds,
      (slice, from, to) =>
        db.from('contacts').select('id, phone, wa_lid').in('id', slice).order('id').range(from, to),
    )
    const contactById = new Map(contacts.map((c) => [c.id, c]))

    const outgoing: Outgoing[] = []
    const unaddressable: string[] = []
    for (const row of toSend) {
      const contact = row.contact_id ? contactById.get(row.contact_id) : undefined
      let chatId: string | null = null
      try {
        chatId = contact ? chatIdForContact(contact) : null
      } catch {
        chatId = null
      }
      const text = templateContentText(template.row, params(row))
      if (!chatId || !text) unaddressable.push(row.id)
      else outgoing.push({ row, chatId, text })
    }

    for (const ids of chunk(unaddressable)) {
      const { error } = await db
        .from('broadcast_recipients')
        .update({ status: 'failed', error_message: 'No valid phone number on contact' })
        .in('id', ids)
      if (error) throw dbError('failing unaddressable recipients failed', error)
    }

    // What each recipient is sent, stored before the submit so the item's
    // message.sent echo can be recognised as ours (handleOpenwaEcho).
    for (const part of chunk(outgoing, OPENWA_BULK_MAX_MESSAGES)) {
      const { error } = await db.from('broadcast_recipients').upsert(
        part.map((o) => ({
          id: o.row.id,
          broadcast_id: o.row.broadcast_id,
          contact_id: o.row.contact_id,
          openwa_chat_id: o.chatId,
          openwa_text: o.text,
        })),
        { onConflict: 'id' },
      )
      if (error) throw dbError('storing rendered texts failed', error)
    }

    const attempt = (await lastAttempt(db, a.broadcastId)) + 1
    const chunks = chunk(outgoing, OPENWA_BULK_MAX_MESSAGES)
    for (let index = 0; index < chunks.length; index++) {
      const batchId = openwaBatchId(a.broadcastId, index, attempt)
      const claimed = await claimForBatch(db, chunks[index], batchId, attempt)
      if (claimed.size === 0) continue
      await submit(
        batchId,
        chunks[index].filter((o) => claimed.has(o.row.id)).map((o) => ({ chatId: o.chatId, text: o.text })),
      )
    }
  }

  const { count, error: countError } = await db
    .from('broadcast_recipients')
    .select('id', { count: 'exact', head: true })
    .eq('broadcast_id', a.broadcastId)
    .eq('status', 'deferred')
  if (countError) throw dbError('counting deferred recipients failed', countError)

  return { submitted, deferred: count ?? 0 }
}

/** Highest attempt number used by this broadcast so far (0 if none). */
async function lastAttempt(db: SupabaseClient, broadcastId: string): Promise<number> {
  const rows = await fetchAllPages<{ openwa_attempt: number | null }>((from, to) =>
    db
      .from('broadcast_recipients')
      .select('openwa_attempt')
      .eq('broadcast_id', broadcastId)
      .not('openwa_attempt', 'is', null)
      .order('id', { ascending: true })
      .range(from, to),
  )
  return rows.reduce((max, r) => Math.max(max, r.openwa_attempt ?? 0), 0)
}

/**
 * Write the chunk's batch id onto its rows, but only rows still free: a
 * pending row in no batch, or a deferred row (which goes back to pending).
 * Returns the ids this pass now owns.
 */
async function claimForBatch(
  db: SupabaseClient,
  part: Outgoing[],
  batchId: string,
  attempt: number,
): Promise<Set<string>> {
  const patch = {
    openwa_batch_id: batchId,
    openwa_attempt: attempt,
    openwa_submitted_at: null,
    openwa_deferred_at: null,
    error_message: null,
  }
  const claimed = new Set<string>()

  const freshIds = part.filter((o) => o.row.status === 'pending').map((o) => o.row.id)
  if (freshIds.length > 0) {
    const { data, error } = await db
      .from('broadcast_recipients')
      .update(patch)
      .in('id', freshIds)
      .eq('status', 'pending')
      .is('openwa_batch_id', null)
      .select('id')
    if (error) throw dbError('claiming recipients failed', error)
    for (const r of (data ?? []) as { id: string }[]) claimed.add(r.id)
  }

  const deferredIds = part.filter((o) => o.row.status === 'deferred').map((o) => o.row.id)
  if (deferredIds.length > 0) {
    const { data, error } = await db
      .from('broadcast_recipients')
      .update({ ...patch, status: 'pending' })
      .in('id', deferredIds)
      .eq('status', 'deferred')
      .select('id')
    if (error) throw dbError('claiming deferred recipients failed', error)
    for (const r of (data ?? []) as { id: string }[]) claimed.add(r.id)
  }

  return claimed
}

/**
 * Whether an OpenWA `message.sent` echo is a broadcast item this account
 * sent (amendment ruling 3), so it is not recorded as a phone reply:
 *
 *  (a) a recipient of this account already holds the echo's id (exact or
 *      trailing hash, the same rule as the messages lookup), or
 *  (b) a recipient of this account submitted to OpenWA with no message id
 *      yet was sent this exact text in this chat. Its row then takes the
 *      echo's id (and `sent`), so later acks find it.
 *
 * Known limitation of (b): a reply typed on the phone with exactly the
 * broadcast's text, to that recipient, before its broadcast item's own echo
 * arrives, is taken for the broadcast item.
 */
export async function matchBroadcastEcho(
  db: SupabaseClient,
  accountId: string,
  echo: { id: string; to: string; body: string; timestamp?: number },
): Promise<boolean | 'error'> {
  for (const exact of [true, false]) {
    const query = db
      .from('broadcast_recipients')
      .select('id, broadcasts!inner(account_id)')
      .eq('broadcasts.account_id', accountId)
    const { data, error } = await (exact
      ? query.in('whatsapp_message_id', openwaIdExactCandidates(echo.id))
      : query.like('whatsapp_message_id', openwaIdHashPattern(echo.id))
    )
      .limit(1)
      .maybeSingle()
    if (error) {
      console.error('[openwa] broadcast echo lookup failed:', error.message)
      return 'error'
    }
    if (data) return true
  }

  if (!echo.body) return false
  const { data: pending, error: pendingError } = await db
    .from('broadcast_recipients')
    .select('id, status, broadcasts!inner(account_id)')
    .eq('broadcasts.account_id', accountId)
    .eq('openwa_chat_id', echo.to)
    .eq('openwa_text', echo.body)
    .not('openwa_batch_id', 'is', null)
    .is('whatsapp_message_id', null)
    .in('status', ['pending', 'sent'])
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle()
  if (pendingError) {
    console.error('[openwa] broadcast echo lookup failed:', pendingError.message)
    return 'error'
  }
  if (!pending) return false

  const row = pending as { id: string; status: string }
  const sentAt = Number.isFinite(echo.timestamp)
    ? new Date(Math.trunc(echo.timestamp as number) * 1000).toISOString()
    : new Date().toISOString()
  const { error: idError } = await db
    .from('broadcast_recipients')
    .update({ whatsapp_message_id: echo.id })
    .eq('id', row.id)
    .is('whatsapp_message_id', null)
  if (idError) console.error('[openwa] storing broadcast echo id failed:', idError.message)
  if (row.status === 'pending') {
    const { error: sentError } = await db
      .from('broadcast_recipients')
      .update({ status: 'sent', sent_at: sentAt })
      .eq('id', row.id)
      .eq('status', 'pending')
    if (sentError) console.error('[openwa] marking broadcast echo sent failed:', sentError.message)
  }
  return true
}
