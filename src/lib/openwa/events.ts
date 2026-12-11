/**
 * Handlers for OpenWA webhook events, run by the webhook route inside
 * `after()`. Each takes the matched `whatsapp_config` row and the event's
 * `data`, and writes through the service-role client.
 *
 * Payload shapes follow OpenWA's docs/06-api-specification.md §6.6 (event
 * catalog) and the engine interfaces they are built from.
 */

import { createHash } from 'node:crypto'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { applyReaction, findContactForIdentity, processInbound, resolveThread } from '@/lib/inbound/process-inbound'
import type { InboundIds, InboundMessage, ParsedContent } from '@/lib/inbound/types'
import { MEDIA_MAX_BYTES } from '@/lib/storage/upload-media'
import { dispatchWebhookEvent } from '@/lib/webhooks/deliver'
import { applyBroadcastRecipientStatus } from '@/lib/whatsapp/broadcast-recipient-webhook'
import { applyMessageStatus } from '@/lib/whatsapp/message-status-sync'
import { mirrorInboundMedia, type MirrorStorage } from '@/lib/whatsapp/mirror-inbound-media'
import { matchBroadcastEcho, matchBroadcastEchoByContact } from './broadcast'
import { phoneFromChatId } from './chat-id'
import { createOpenwaClient, OPENWA_DEFAULT_TIMEOUT_MS } from './client'
import { matchNumberedReply, type NumberedOption } from './menu'
import { openwaIdExactCandidates, openwaIdHashPattern } from './message-id'
import {
  isOpenwaContentType,
  nonIndividualChatReason,
  normalizeOpenwaMessage,
  type NormalizedOpenwaMessage,
  type OpenwaMessagePayload,
} from './normalize'

/** The `whatsapp_config` columns the handlers need. */
export interface OpenwaConfig {
  id: string
  account_id: string
  user_id: string
  openwa_session_id: string
  /** The linked number (digits), once `session.authenticated` stored it. */
  openwa_phone: string | null
}

/** `message.ack` data: `{ id, messageId, status, ack, chatId? }`. */
export interface OpenwaAckPayload {
  id?: string
  messageId?: string
  /** pending | sent | delivered | read | failed */
  status?: string
  ack?: number
  chatId?: string
}

/** `message.reaction` data: `{ messageId, chatId, reaction, senderId, reactions? }`. */
export interface OpenwaReactionPayload {
  messageId?: string
  chatId?: string
  /** Empty when the reaction was removed. */
  reaction?: string
  senderId?: string
}

/** `message.revoked` data: `{ id, revokedId?, chatId, from, to, type, body, timestamp }`. */
export interface OpenwaRevokedPayload {
  id?: string
  revokedId?: string
  chatId?: string
}

/** Data of `session.status` / `.authenticated` / `.disconnected` / `.restriction`. */
export interface OpenwaSessionPayload {
  sessionId?: string
  status?: string
  phone?: string | null
  pushName?: string | null
  reason?: string
  active?: boolean
}

/** A numbered menu answers for this long after it was sent. */
export const MENU_PROMPT_TTL_MS = 24 * 60 * 60 * 1000

/**
 * OpenWA's session statuses (docs/06-api-specification.md §6.6, session.status), all
 * allowed by migration 061's CHECK. wacrm's own `restricted` is set only
 * from `session.restriction`.
 */
const OPENWA_SESSION_STATUSES = new Set([
  'created',
  'initializing',
  'qr_ready',
  'authenticating',
  'ready',
  'disconnected',
  'action_required',
  'failed',
])

const EMPTY_CONTENT: ParsedContent = {
  contentText: null,
  mediaUrl: null,
  mediaType: null,
  interactiveReplyId: null,
  errorCode: null,
  errorTitle: null,
  errorDetails: null,
}

// ---------------------------------------------------------------- messages

export async function handleOpenwaMessage(cfg: OpenwaConfig, data: OpenwaMessagePayload): Promise<void> {
  const normalized = normalizeOpenwaMessage(data)
  if (normalized.kind === 'skip') return

  const msg: InboundMessage = {
    ...normalized.msg,
    // Resolved by processInbound once the conversation exists: the media
    // mirror runs after contact / conversation creation (as on Meta), and
    // the numbered-menu match needs the conversation id.
    content: (ids) => buildContent(cfg, normalized, data, ids, msg),
  }
  await processInbound(msg, { accountId: cfg.account_id, configOwnerUserId: cfg.user_id })
}

async function buildContent(
  cfg: OpenwaConfig,
  n: Extract<NormalizedOpenwaMessage, { kind: 'message' }>,
  data: OpenwaMessagePayload,
  ids: InboundIds,
  msg: InboundMessage,
): Promise<ParsedContent> {
  const body = n.body.trim() ? n.body : ''

  if (n.media) {
    const mimetype = n.media.inline?.mimetype ?? n.media.mimetype ?? null
    const filename = n.media.inline?.filename ?? n.media.filename ?? null
    const mediaUrl = await mirrorOpenwaMedia(cfg, n, mimetype, filename)
    return {
      ...EMPTY_CONTENT,
      // The caption, else (for a document) the sender's filename. With
      // neither, and no stored attachment (mirror failed or over the
      // bucket limit), the type stands in so the bubble is never blank.
      contentText: body || filename || (mediaUrl ? null : `[${n.msg.messageType}]`),
      mediaUrl,
      mediaType: mimetype,
    }
  }

  if (data.type === 'location' && data.location) {
    const loc = data.location
    const text = [loc.description, loc.address, `${loc.latitude},${loc.longitude}`].filter(Boolean).join(' - ')
    return { ...EMPTY_CONTENT, contentText: text }
  }

  if (n.msg.messageType === 'text' && body) {
    // processInbound resolves content before its dedupe insert, so a
    // redelivery runs this again. A message already stored has had its
    // menu answer; matching again could consume a newer menu sent since.
    const option = (await isStoredMessage(ids.conversationId, n.msg.externalId))
      ? null
      : await takeOpenMenuOption(ids.conversationId, body)
    if (option) {
      // processInbound reads messageType only after resolving the content,
      // so the reply is stored and dispatched as an interactive tap, the
      // same shape a Meta button reply has.
      msg.messageType = 'interactive'
      return { ...EMPTY_CONTENT, contentText: option.title, interactiveReplyId: option.id }
    }
    return { ...EMPTY_CONTENT, contentText: body }
  }

  return { ...EMPTY_CONTENT, contentText: body || (n.msg.messageType === 'text' ? null : `[${data.type}]`) }
}

/**
 * Store the attachment in `chat-media` and return its public URL. Inline
 * bytes are decoded from the payload; omitted ones are fetched from the
 * gateway. Best effort, like the Meta mirror: any failure is logged and
 * the message is kept without its attachment rather than failing the
 * whole delivery.
 */
async function mirrorOpenwaMedia(
  cfg: OpenwaConfig,
  n: Extract<NormalizedOpenwaMessage, { kind: 'message' }>,
  mimetype: string | null,
  filename: string | null,
): Promise<string | null> {
  const media = n.media!
  const messageId = n.msg.externalId
  try {
    let base64: string
    if (media.inline) {
      base64 = media.inline.data
    } else {
      if (typeof media.sizeBytes === 'number' && media.sizeBytes > MEDIA_MAX_BYTES) {
        console.warn(
          `[openwa] skipping media for ${messageId}: ${media.sizeBytes} bytes exceeds the ${MEDIA_MAX_BYTES}-byte bucket limit`,
        )
        return null
      }
      // The media endpoint serves documents as application/octet-stream, so
      // only the bytes are taken from it; MIME type and filename come from
      // the webhook payload.
      const fetched = await createOpenwaClient().getMessageMedia(cfg.openwa_session_id, n.chatId, messageId)
      base64 = fetched.data
    }
    const buffer = Buffer.from(base64, 'base64')

    return await mirrorInboundMedia({
      storage: supabaseAdmin().storage as unknown as MirrorStorage,
      accountId: cfg.account_id,
      mediaId: mediaKey(messageId),
      // The bytes are already in hand; `download` hands them over instead
      // of fetching from a Meta CDN URL.
      downloadUrl: '',
      accessToken: '',
      mimeType: mimetype,
      fileName: filename,
      messageTimestamp: n.msg.timestamp,
      download: async () => ({ buffer, contentType: mimetype ?? 'application/octet-stream' }),
    })
  } catch (error) {
    console.error(
      `[openwa] could not store media for ${messageId}:`,
      error instanceof Error ? error.message : error,
    )
    return null
  }
}

/**
 * Object-name key for a mirrored attachment: 16 digits derived from the
 * OpenWA message id. Deterministic, so a redelivery rewrites the same
 * object (as with Meta's media id). Digits, because the download name
 * drops a leading run of 10+ digits (basenameFromUrl) and the mirror caps
 * the object name at 40 characters: OpenWA's own ids
 * (`false_<chat>@c.us_<id>`) would use up the cap and cut the filename.
 */
function mediaKey(messageId: string): string {
  // 13 hex digits = 52 bits, within Number's exact-integer range.
  const n = Number.parseInt(createHash('sha256').update(messageId).digest('hex').slice(0, 13), 16)
  return String(n).padStart(16, '0')
}

/** Whether this conversation already holds a message with this external id (a redelivery). */
async function isStoredMessage(conversationId: string, externalId: string): Promise<boolean> {
  const { data, error } = await supabaseAdmin()
    .from('messages')
    .select('id')
    .eq('conversation_id', conversationId)
    .eq('message_id', externalId)
    .limit(1)
    .maybeSingle()
  if (error) {
    // Unknown: treat as stored, so a lookup failure cannot consume a newer menu.
    console.error('[openwa] redelivery check failed:', error.message)
    return true
  }
  return data !== null
}

/**
 * The menu option a reply picks, when the conversation has a numbered menu
 * sent within the last 24 h and the reply matches one of its options. The
 * prompt is consumed so the same digit later is plain text again.
 */
async function takeOpenMenuOption(conversationId: string, body: string): Promise<NumberedOption | null> {
  const { data, error } = await supabaseAdmin()
    .from('openwa_menu_prompts')
    .select('options, sent_at')
    .eq('conversation_id', conversationId)
    .maybeSingle()
  if (error) {
    console.error('[openwa] menu prompt lookup failed:', error.message)
    return null
  }
  const prompt = data as { options: unknown; sent_at: string } | null
  if (!prompt) return null
  if (!(Date.now() - Date.parse(prompt.sent_at) <= MENU_PROMPT_TTL_MS)) return null

  const options = (Array.isArray(prompt.options) ? prompt.options : []) as NumberedOption[]
  const id = matchNumberedReply(body, options)
  if (!id) return null

  // Matched on sent_at too, so a menu sent meanwhile is not consumed by
  // this older reply.
  const { error: deleteError } = await supabaseAdmin()
    .from('openwa_menu_prompts')
    .delete()
    .eq('conversation_id', conversationId)
    .eq('sent_at', prompt.sent_at)
  if (deleteError) console.error('[openwa] menu prompt delete failed:', deleteError.message)

  return options.find((o) => o.id === id) ?? null
}

// ------------------------------------------------------------ message.sent

/**
 * How long an echo waits for wacrm's own send to store its row. The echo
 * can fire before the gateway answers the send (media uploads), and the
 * send may take up to the client timeout before it gets the id and writes
 * its row, so the wait is that timeout plus headroom for the insert.
 * Derived, so the two cannot drift apart. The webhook route's
 * maxDuration (60 s) covers it plus the lookups that follow.
 */
export const ECHO_GRACE_MS = OPENWA_DEFAULT_TIMEOUT_MS + 10_000

export type OpenwaEchoResult = 'skipped_own_send' | 'recorded_phone_reply' | 'ignored'

/**
 * `message.sent` fires for every message this session sends: wacrm's own
 * sends and replies typed on the linked phone alike. wacrm's send stores
 * its row (message_id = OpenWA's id) once the gateway answers, which can
 * be after the echo arrives, so the echo first waits `graceMs`. An id this
 * account then holds is our own send. Anything else was typed on the
 * phone: it is recorded as an agent message and, as when an agent replies
 * from the inbox, automation yields: the AI auto-reply is turned off for
 * the conversation (the existing AI toggle turns it back on) and the
 * contact's active flow runs are paused.
 */
export async function handleOpenwaEcho(
  cfg: OpenwaConfig,
  data: OpenwaMessagePayload,
  opts: { graceMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<OpenwaEchoResult> {
  if (nonIndividualChatReason(data)) return 'ignored'
  if (!data.id || !data.to) return 'ignored'
  // A revoke / protocol / notification echo is not a reply typed on the
  // phone: recording it would pause AI and flows for nothing.
  // An empty text is no content either.
  if (!isOpenwaContentType(data.type) || (data.type === 'text' && !data.body?.trim())) {
    console.info('[openwa] non-content message.sent echo ignored:', data.type, data.id)
    return 'ignored'
  }

  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  await sleep(opts.graceMs ?? ECHO_GRACE_MS)

  const db = supabaseAdmin()
  const found = await findAccountMessageByOpenwaId(cfg.account_id, data.id)
  if (found === 'error') {
    // Unknown: recording it could duplicate our own send and pause automation for nothing.
    return 'ignored'
  }
  if (found) return 'skipped_own_send'

  // A broadcast item (bulk sends return no per-item ids at submit).
  const broadcastSend = await matchBroadcastEcho(db, cfg.account_id, {
    id: data.id,
    to: data.to,
    body: data.body ?? '',
    timestamp: data.timestamp,
  })
  if (broadcastSend === 'error') return 'ignored'
  if (broadcastSend) return 'skipped_own_send'

  // The customer is the recipient, resolved by the inbound identity rules.
  const identity = {
    phone: phoneFromChatId(data.to) ?? '',
    lid: data.to.endsWith('@lid') ? data.to : null,
    waUserId: null,
    waParentUserId: null,
    waUsername: null,
    name: '',
  }

  // (c) The chat may be named under the contact's lid or other digits. Look
  // the contact up WITHOUT creating it: no existing contact means no
  // broadcast recipient, so nothing is created before this decision.
  const known = await findContactForIdentity(cfg.account_id, identity)
  if (known) {
    const byContact = await matchBroadcastEchoByContact(db, cfg.account_id, known.id, {
      id: data.id,
      body: data.body ?? '',
      timestamp: data.timestamp,
    })
    if (byContact === 'error') return 'ignored'
    if (byContact) return 'skipped_own_send'
  }

  const thread = await resolveThread(identity, data.id, {
    accountId: cfg.account_id,
    configOwnerUserId: cfg.user_id,
  })
  if (!thread) return 'ignored'

  const body = data.body?.trim() ? data.body : ''
  // Attachments are not mirrored; the caption (or the type) stands in.
  const contentText = body || `[${data.type}]`
  const sentAt = Number.isFinite(data.timestamp)
    ? new Date(Math.trunc(data.timestamp as number) * 1000).toISOString()
    : new Date().toISOString()

  const { data: inserted, error: insertError } = await db
    .from('messages')
    .upsert(
      {
        conversation_id: thread.conversation.id,
        sender_type: 'agent',
        sender_id: null,
        content_type: 'text',
        content_text: contentText,
        message_id: data.id,
        status: 'sent',
        created_at: sentAt,
      },
      { onConflict: 'conversation_id,message_id', ignoreDuplicates: true },
    )
    .select('id')
  if (insertError) {
    console.error('[openwa] phone reply insert failed:', insertError.message)
    return 'ignored'
  }
  // Empty: a concurrent delivery of the same echo stored it first.
  if (!inserted || inserted.length === 0) return 'skipped_own_send'

  const now = new Date().toISOString()
  const { error: convError } = await db
    .from('conversations')
    .update({ ai_autoreply_disabled: true, last_message_text: contentText, last_message_at: sentAt, updated_at: now })
    .eq('id', thread.conversation.id)
  if (convError) console.error('[openwa] phone reply AI pause failed:', convError.message)

  // Same pause as an inbox send (sendMessageToConversation).
  const { error: pauseError } = await db
    .from('flow_runs')
    .update({ status: 'paused_by_agent', ended_at: now, end_reason: 'agent_replied' })
    .eq('account_id', cfg.account_id)
    .eq('contact_id', thread.contact.id)
    .eq('status', 'active')
  if (pauseError) console.error('[openwa] phone reply flow pause failed:', pauseError.message)

  return 'recorded_phone_reply'
}

/**
 * Whether this account holds a message with this OpenWA id, in either
 * spelling (exact or trailing hash; see ./message-id).
 */
async function findAccountMessageByOpenwaId(accountId: string, id: string): Promise<boolean | 'error'> {
  for (const exact of [true, false]) {
    const query = supabaseAdmin()
      .from('messages')
      .select('id, conversations!inner(account_id)')
      .eq('conversations.account_id', accountId)
    const { data, error } = await (exact
      ? // Exact, or the stored id is the echo's bare hash.
        query.in('message_id', openwaIdExactCandidates(id))
      : // The stored id is serialized and the echo carries the bare hash
        // (or another chat spelling of it): match the whole trailing segment.
        query.like('message_id', openwaIdHashPattern(id))
    )
      .limit(1)
      .maybeSingle()
    if (error) {
      console.error('[openwa] echo lookup failed:', error.message)
      return 'error'
    }
    if (data) return true
  }
  return false
}

// ------------------------------------------------------------ message.ack

/** Same status write as the Meta route's handleStatusUpdate, keyed by OpenWA's message id. */
export async function handleOpenwaAck(cfg: OpenwaConfig, data: OpenwaAckPayload): Promise<void> {
  const messageId = data.messageId || data.id
  if (!messageId || !data.status) return
  // The ack carries no time of its own; it is dispatched as it happens.
  const now = new Date().toISOString()
  const db = supabaseAdmin()

  const advanced = await applyMessageStatus(db, cfg.account_id, {
    wamid: messageId,
    status: data.status,
    failure: null,
    statusAt: now,
  })
  await applyBroadcastRecipientStatus(db, {
    whatsappMessageId: messageId,
    status: data.status,
    occurredAt: now,
    failure: null,
  })
  for (const message of advanced) {
    await dispatchWebhookEvent(db, cfg.account_id, 'message.status_updated', {
      whatsapp_message_id: messageId,
      conversation_id: message.conversation_id,
      status: data.status,
    })
  }
}

// -------------------------------------------------------- message.reaction

/**
 * Apply a contact's reaction to the message it targets. OpenWA's payload
 * names only `senderId` / `chatId`, and a sender may be an `@lid` the
 * contact is not stored under, so the reactor is resolved through the
 * target message's conversation (design spec §5.4), not the sender. A
 * reaction the linked number itself made (its `senderId` is the session's
 * own phone) is not a customer reaction and is skipped.
 */
export async function handleOpenwaReaction(cfg: OpenwaConfig, data: OpenwaReactionPayload): Promise<void> {
  if (!data.messageId) return
  if (data.chatId && !isIndividualChat(data.chatId)) return
  const ownPhone = (cfg.openwa_phone ?? '').replace(/\D/g, '')
  if (ownPhone && data.senderId && phoneFromChatId(data.senderId) === ownPhone) return

  const contactId = await findConversationContactForMessage(cfg.account_id, data.messageId)
  if (!contactId) {
    console.warn('[openwa] reaction target message not found; skipping', data.messageId)
    return
  }
  await applyReaction(cfg.account_id, data.messageId, data.reaction ?? '', contactId)
}

function isIndividualChat(chatId: string): boolean {
  return chatId.endsWith('@c.us') || chatId.endsWith('@lid')
}

/** The contact of the account conversation holding the message with this external id. */
async function findConversationContactForMessage(accountId: string, messageId: string): Promise<string | null> {
  const db = supabaseAdmin()
  const { data: rows, error } = await db.from('messages').select('conversation_id').eq('message_id', messageId)
  if (error) {
    console.error('[openwa] reaction target lookup failed:', error.message)
    return null
  }
  const conversationIds = ((rows ?? []) as { conversation_id: string }[]).map((r) => r.conversation_id)
  if (conversationIds.length === 0) return null

  const { data: conversation, error: convError } = await db
    .from('conversations')
    .select('contact_id')
    .in('id', conversationIds)
    .eq('account_id', accountId)
    .limit(1)
    .maybeSingle()
  if (convError) {
    console.error('[openwa] reaction conversation lookup failed:', convError.message)
    return null
  }
  return (conversation as { contact_id: string } | null)?.contact_id ?? null
}

// --------------------------------------------------------- message.revoked

/**
 * wacrm has no deleted-message state (no column, no Meta handling to
 * follow), so a revoke is logged and the stored message is left as is.
 * OpenWA says to reconcile on `revokedId`, falling back to `id`.
 */
export async function handleOpenwaRevoked(_cfg: OpenwaConfig, data: OpenwaRevokedPayload): Promise<void> {
  console.info('[openwa] message revoked; wacrm keeps no deleted state, skipping:', data.revokedId ?? data.id)
}

// ---------------------------------------------------------------- session.*

export async function handleOpenwaSession(
  cfg: OpenwaConfig,
  event: string,
  data: OpenwaSessionPayload,
): Promise<void> {
  let patch: Record<string, unknown>
  switch (event) {
    case 'session.status':
      if (!data.status || !OPENWA_SESSION_STATUSES.has(data.status)) {
        console.warn('[openwa] unknown session status; not stored:', data.status)
        return
      }
      patch = { openwa_status: data.status }
      break
    case 'session.authenticated': {
      const phone = (data.phone ?? '').replace(/\D/g, '')
      patch = { openwa_status: 'ready', ...(phone ? { openwa_phone: phone } : {}) }
      break
    }
    case 'session.disconnected':
      patch = { openwa_status: 'disconnected' }
      break
    case 'session.restriction':
      // A lift (`active: false`) leaves the status to the next session.status.
      if (data.active !== true) return
      patch = { openwa_status: 'restricted' }
      break
    default:
      return
  }

  const { error } = await supabaseAdmin().from('whatsapp_config').update(patch).eq('id', cfg.id)
  if (error) console.error(`[openwa] ${event} config update failed:`, error.message)
}
