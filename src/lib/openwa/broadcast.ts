/**
 * Paced plain-text broadcasts on OpenWA (design spec §5.6.1).
 *
 * wacrm hands each broadcast to OpenWA's bulk send, which is a long-running
 * server, instead of looping in a browser tab or an `after()` callback.
 * Mechanics follow OpenWA's docs/06-api-specification.md §6.4.2:
 *
 * - `POST .../messages/send-bulk` takes ≤ 100 messages and a client
 *   `batchId`, answers 202 with no per-item message ids, and refuses a
 *   duplicate `batchId` with 400. Every chunk carries a deterministic id
 *   `wacrm-<broadcastId>-<chunk>-<attempt>` that is written onto the
 *   recipient rows BEFORE the submit, so a submit whose answer was lost is
 *   retried under the same id and can never send twice. `<chunk>` counts
 *   the broadcast's chunks (stored per row, so it only grows); `<attempt>`
 *   is how many times the chunk's recipients have been submitted.
 * - Pacing: `delayBetweenMessages` 20 s inside a batch (randomizeDelay stays
 *   at its default, on, which only adds 0–2 s: OpenWA
 *   bulk-message.service.ts calculateDelay). OpenWA runs every batch at once
 *   in its own loop, with no queue per session, so two open batches would
 *   interleave their sends. Hence AT MOST ONE OPEN BATCH PER ACCOUNT, across
 *   all its broadcasts and resubmits. A pass first takes the account's send
 *   slot (migration 062 `claim_openwa_send_slot`, atomic in the database, so
 *   two concurrent passes never both get it), then submits one chunk, only
 *   while no other batch of the account is open and the account's last
 *   broadcast send is at least 20 s old. The cron (./broadcast-reconcile.ts)
 *   submits the next chunk once the open batch has finished.
 * - Items the daily cap refuses show up in `GET .../batch/:batchId` as
 *   failed `SEND_PACING_LIMITED`; the cron marks them `deferred` and
 *   resubmits them a day later through this module.
 *
 * Recipient columns (migration 062): `openwa_batch_id`, `openwa_chunk`,
 * `openwa_attempt`, `openwa_chat_id` + `openwa_text` (what was sent, used
 * to recognise the item's `message.sent` echo), `openwa_submitted_at`
 * (NULL while a written-ahead chunk is unconfirmed) and
 * `openwa_deferred_at`. A submitted recipient stays `pending` until the
 * batch reports it.
 */

import { randomUUID } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { chunk, fetchAllInChunks, fetchAllPages } from '@/lib/supabase/paged-query'
import { resolveTemplateRow, templateContentText } from '@/lib/whatsapp/template-body'
import type { OpenwaSendSlot } from '@/types'
import { loadOpenwaSession } from './account'
import { chatIdForContact } from './chat-id'
import { createOpenwaClient, OPENWA_BULK_MAX_MESSAGES, OpenwaError, type OpenwaClient } from './client'
import { openwaIdExactCandidates, openwaIdHashPattern } from './message-id'

/** Gap between two messages of a broadcast (plan: ≥ 20 s). */
export const OPENWA_BROADCAST_DELAY_MS = 20_000

/** How long a pacing-deferred recipient waits before it is resubmitted. */
export const OPENWA_DEFERRED_RESUBMIT_AFTER_MS = 24 * 60 * 60 * 1000

/**
 * Send slot staleness (migration 062). A pass that took the slot and has
 * not confirmed a submit is overtaken after 2 min, well past the 15 s
 * OpenWA client timeout, so only a pass that died (a killed serverless
 * invocation) loses it. A confirmed batch holds it until it has no pending
 * recipient, or for 1 h at most (100 messages at ~22 s take ~37 min).
 */
export const OPENWA_SLOT_UNCONFIRMED_STALE_MS = 2 * 60 * 1000
export const OPENWA_SLOT_CONFIRMED_STALE_MS = 60 * 60 * 1000

/** Unaddressable recipients are failed and skipped; bound the look-ahead. */
const MAX_RENDER_ROUNDS = 20

/**
 * The form a broadcast text is stored, sent and compared in, so an echo
 * whose body WhatsApp Web or OpenWA reshaped (CRLF line breaks, a trailing
 * newline or spaces) still matches its recipient row (handleOpenwaEcho
 * rules (b) and (c)). Used on both the write and the compare side.
 */
export function normalizeEchoText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/, ''))
    .join('\n')
    .trim()
}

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
  openwa_attempt: number | null
}

interface Outgoing {
  row: ToSendRow
  chatId: string
  text: string
}

const TO_SEND_COLUMNS = 'id, broadcast_id, contact_id, status, template_params, openwa_attempt'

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
 * Take the account's send slot for this pass (migration 062). False while
 * another live pass holds it or its confirmed batch is still open.
 */
async function claimSendSlot(db: SupabaseClient, accountId: string, holder: string, now: Date): Promise<boolean> {
  const { data, error } = await db.rpc('claim_openwa_send_slot', {
    p_account_id: accountId,
    p_holder: holder,
    p_now: now.toISOString(),
    p_unconfirmed_before: new Date(now.getTime() - OPENWA_SLOT_UNCONFIRMED_STALE_MS).toISOString(),
    p_confirmed_before: new Date(now.getTime() - OPENWA_SLOT_CONFIRMED_STALE_MS).toISOString(),
  })
  if (error) throw dbError('claiming the send slot failed', error)
  return data === true
}

/**
 * End this pass's hold on the slot: keep it for `batchId` once that batch
 * was confirmed (it frees itself when the batch has no pending recipient),
 * else release it. Failures are logged, not thrown: a slot left behind goes
 * stale (OPENWA_SLOT_UNCONFIRMED_STALE_MS), and a confirmed batch's rows
 * hold the account through {@link openwaAccountBusy} meanwhile.
 */
async function settleSendSlot(db: SupabaseClient, accountId: string, holder: string, batchId: string | null) {
  const patch: Partial<OpenwaSendSlot> = batchId
    ? { batch_id: batchId }
    : { holder: null, batch_id: null, claimed_at: null }
  const { error } = await db.from('openwa_send_slots').update(patch).eq('account_id', accountId).eq('holder', holder)
  if (error) console.error('[openwa-broadcast] settling the send slot failed:', error.message)
}

/**
 * Whether the account may not submit now. `ownBatchId` is the written-ahead
 * batch this pass resubmits, or null for a new chunk. Blocking: another
 * batch of the account still open (submitted, with recipients pending);
 * for a new chunk also any written-ahead, unconfirmed batch (its submit may
 * have landed, so it is retried before anything new goes out). Also
 * blocking: an OpenWA broadcast send of this account less than 20 s ago
 * (OpenWA sends a batch's first item at once, so the gap after the
 * previous batch has to be kept here). Concurrent passes are kept apart by
 * the send slot, not by this read.
 */
export async function openwaAccountBusy(
  db: SupabaseClient,
  accountId: string,
  now: Date,
  ownBatchId: string | null = null,
): Promise<boolean> {
  const open = await fetchAllPages<{ openwa_batch_id: string; openwa_submitted_at: string | null }>((from, to) =>
    db
      .from('broadcast_recipients')
      .select('openwa_batch_id, openwa_submitted_at, broadcasts!inner(account_id)')
      .eq('broadcasts.account_id', accountId)
      .eq('status', 'pending')
      .not('openwa_batch_id', 'is', null)
      .order('id', { ascending: true })
      .range(from, to),
  )
  const blocked = open.some(
    (r) => r.openwa_batch_id !== ownBatchId && (r.openwa_submitted_at !== null || ownBatchId === null),
  )
  if (blocked) return true

  const gapStart = new Date(now.getTime() - OPENWA_BROADCAST_DELAY_MS).toISOString()
  const { data, error } = await db
    .from('broadcast_recipients')
    .select('id, broadcasts!inner(account_id)')
    .eq('broadcasts.account_id', accountId)
    .not('openwa_batch_id', 'is', null)
    .gt('sent_at', gapStart)
    .limit(1)
  if (error) throw dbError('reading the last broadcast send failed', error)
  return (data ?? []).length > 0
}

/**
 * Submit the next chunk of a broadcast to OpenWA's bulk send, if this pass
 * gets the account's send slot and the account has no open batch (see
 * {@link openwaAccountBusy}).
 *
 * In order: a chunk of this broadcast written ahead but never confirmed is
 * resubmitted under its own batch id; otherwise the oldest ≤ 100 pending
 * recipients not yet in a batch (else, with `resubmitDeferredBefore`, the
 * recipients deferred before that time) are rendered — template body with
 * the recipient's frozen params, the same substitution as a Meta broadcast
 * — claimed under a new batch id and submitted. One batch per call at most.
 *
 * Throws when the session is not connected, on a database error, and on a
 * gateway error other than a 400 duplicate or refusal (the chunk stays
 * written ahead, so a later pass retries it; the slot is released). Callers
 * serialise passes on one broadcast with the delivery lock; rows are also
 * claimed conditionally, so an overlapping pass can never put one
 * recipient in two batches.
 *
 * Returns how many recipients were submitted this call, and how many of the
 * broadcast's recipients are left `deferred`.
 */
export async function deliverOpenwaBroadcast(
  db: SupabaseClient,
  a: DeliverOpenwaBroadcastArgs,
): Promise<{ submitted: number; deferred: number }> {
  const now = a.now ?? new Date()
  const nowIso = now.toISOString()

  const { data: broadcast, error: broadcastError } = await db
    .from('broadcasts')
    .select('id, template_name, template_language')
    .eq('id', a.broadcastId)
    .eq('account_id', a.accountId)
    .maybeSingle()
  if (broadcastError) throw dbError('broadcast lookup failed', broadcastError)
  if (!broadcast) throw new Error('[openwa-broadcast] broadcast not found')
  const { template_name: templateName, template_language: templateLanguage } = broadcast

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

  /** True once OpenWA holds the batch (accepted now, or a duplicate of an earlier submit). */
  const submit = async (batchId: string, messages: { chatId: string; text: string }[]): Promise<boolean> => {
    try {
      await client.sendBulk(sessionId, { batchId, messages, delayBetweenMessages: OPENWA_BROADCAST_DELAY_MS })
    } catch (err) {
      if (!(err instanceof OpenwaError) || err.status !== 400) throw err
      if (await batchExists(client, sessionId, batchId)) {
        await markSubmitted(batchId)
        return true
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
      return false
    }
    await markSubmitted(batchId)
    return true
  }

  const finish = async () => {
    const { count, error: countError } = await db
      .from('broadcast_recipients')
      .select('id', { count: 'exact', head: true })
      .eq('broadcast_id', a.broadcastId)
      .eq('status', 'deferred')
    if (countError) throw dbError('counting deferred recipients failed', countError)
    return { submitted, deferred: count ?? 0 }
  }

  // The account's send slot: only its holder submits.
  const holder = randomUUID()
  if (!(await claimSendSlot(db, a.accountId, holder, now))) return finish()
  let confirmedBatch: string | null = null
  try {
    confirmedBatch = await submitOneBatch()
  } finally {
    await settleSendSlot(db, a.accountId, holder, confirmedBatch)
  }
  return finish()

  /** At most one batch; returns its id once OpenWA holds it. */
  async function submitOneBatch(): Promise<string | null> {
    // 1. A chunk written ahead whose submit was never confirmed: same batch id.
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
    if (unconfirmed.length > 0) {
      const batchId = unconfirmed[0].openwa_batch_id
      if (await openwaAccountBusy(db, a.accountId, now, batchId)) return null
      const held = await submit(
        batchId,
        unconfirmed
          .filter((r) => r.openwa_batch_id === batchId)
          .map((r) => ({ chatId: r.openwa_chat_id ?? '', text: r.openwa_text ?? '' })),
      )
      return held ? batchId : null
    }

    // 2. One batch open per account.
    if (await openwaAccountBusy(db, a.accountId, now)) return null

    // 3. The next chunk: recipients not in a batch yet, else deferred ones now due.
    const nextRows = async (): Promise<ToSendRow[]> => {
      const { data: fresh, error: freshError } = await db
        .from('broadcast_recipients')
        .select(TO_SEND_COLUMNS)
        .eq('broadcast_id', a.broadcastId)
        .eq('status', 'pending')
        .is('openwa_batch_id', null)
        .order('created_at', { ascending: true })
        .order('id', { ascending: true })
        .range(0, OPENWA_BULK_MAX_MESSAGES - 1)
      if (freshError) throw dbError('loading recipients failed', freshError)
      if ((fresh ?? []).length > 0 || !a.resubmitDeferredBefore) return (fresh ?? []) as ToSendRow[]
      const { data: due, error: dueError } = await db
        .from('broadcast_recipients')
        .select(TO_SEND_COLUMNS)
        .eq('broadcast_id', a.broadcastId)
        .eq('status', 'deferred')
        .lt('openwa_deferred_at', a.resubmitDeferredBefore)
        .order('created_at', { ascending: true })
        .order('id', { ascending: true })
        .range(0, OPENWA_BULK_MAX_MESSAGES - 1)
      if (dueError) throw dbError('loading deferred recipients failed', dueError)
      return (due ?? []) as ToSendRow[]
    }

    let template: Awaited<ReturnType<typeof resolveTemplateRow>> | null = null
    for (let round = 0; round < MAX_RENDER_ROUNDS; round++) {
      const toSend = await nextRows()
      if (toSend.length === 0) break

      template ??= await resolveTemplateRow(db, a.accountId, templateName, templateLanguage)
      if (template.malformed || !template.row) {
        throw new Error(`[openwa-broadcast] template "${templateName}" has no usable local copy`)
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
        // Normalised, so the stored text is what goes out and what its echo is compared with.
        const rendered = templateContentText(template.row, params(row))
        const text = rendered ? normalizeEchoText(rendered) : rendered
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
      if (outgoing.length === 0) continue

      // What each recipient is sent, stored before the submit so the item's
      // message.sent echo can be recognised as ours (handleOpenwaEcho).
      const { error: textError } = await db.from('broadcast_recipients').upsert(
        outgoing.map((o) => ({
          id: o.row.id,
          broadcast_id: o.row.broadcast_id,
          contact_id: o.row.contact_id,
          openwa_chat_id: o.chatId,
          openwa_text: o.text,
        })),
        { onConflict: 'id' },
      )
      if (textError) throw dbError('storing rendered texts failed', textError)

      const chunkIndex = (await lastChunk(db, a.broadcastId)) + 1
      const attempt = outgoing.reduce((max, o) => Math.max(max, o.row.openwa_attempt ?? 0), 0) + 1
      const batchId = openwaBatchId(a.broadcastId, chunkIndex, attempt)
      const claimed = await claimForBatch(db, outgoing, batchId, chunkIndex, attempt)
      if (claimed.size === 0) return null

      const held = await submit(
        batchId,
        outgoing.filter((o) => claimed.has(o.row.id)).map((o) => ({ chatId: o.chatId, text: o.text })),
      )
      return held ? batchId : null
    }
    return null
  }
}

/** Highest chunk number used by this broadcast so far (-1 if none). */
async function lastChunk(db: SupabaseClient, broadcastId: string): Promise<number> {
  const rows = await fetchAllPages<{ openwa_chunk: number | null }>((from, to) =>
    db
      .from('broadcast_recipients')
      .select('openwa_chunk')
      .eq('broadcast_id', broadcastId)
      .not('openwa_chunk', 'is', null)
      .order('id', { ascending: true })
      .range(from, to),
  )
  return rows.reduce((max, r) => Math.max(max, r.openwa_chunk ?? -1), -1)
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
  chunkIndex: number,
  attempt: number,
): Promise<Set<string>> {
  const patch = {
    openwa_batch_id: batchId,
    openwa_chunk: chunkIndex,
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
 *  (c) is {@link matchBroadcastEchoByContact}, which the caller runs after
 *      (a) and (b) miss, with the existing contact the echo resolves to.
 *
 * Known limitation of (b) and (c): a reply typed on the phone with exactly
 * the broadcast's text, to that recipient, before its broadcast item's own
 * echo arrives, is taken for the broadcast item.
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

  return matchUnidentifiedRecipient(db, accountId, echo, 'openwa_chat_id', echo.to)
}

/**
 * Rule 3(b) by contact, for an echo that (a) and (b) missed because
 * `message.sent` named the chat under another spelling: §6.4.2 ("Numbers
 * WhatsApp holds under other digits") says it names the chat the message
 * went to, "that phone id or the contact's lid". `contactId` is the
 * EXISTING contact the echo's recipient resolves to (looked up, never
 * created). Same back-fill as (b).
 */
export async function matchBroadcastEchoByContact(
  db: SupabaseClient,
  accountId: string,
  contactId: string,
  echo: { id: string; body: string; timestamp?: number },
): Promise<boolean | 'error'> {
  return matchUnidentifiedRecipient(db, accountId, echo, 'contact_id', contactId)
}

/**
 * A recipient of this account submitted to OpenWA with no message id yet,
 * sent exactly this text, matched on `column`. Its row takes the echo's id
 * (and `sent`), so later acks find it.
 */
async function matchUnidentifiedRecipient(
  db: SupabaseClient,
  accountId: string,
  echo: { id: string; body: string; timestamp?: number },
  column: 'openwa_chat_id' | 'contact_id',
  value: string,
): Promise<boolean | 'error'> {
  const body = normalizeEchoText(echo.body)
  if (!body || !value) return false
  const { data: pending, error: pendingError } = await db
    .from('broadcast_recipients')
    .select('id, status, broadcasts!inner(account_id)')
    .eq('broadcasts.account_id', accountId)
    .eq(column, value)
    .eq('openwa_text', body)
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
