/**
 * OpenWA `message.received` payload → channel-agnostic inbound message.
 *
 * Pure: no database, no network. The route's event handler turns the
 * result into an `InboundMessage` by adding the content resolver (media
 * mirror, numbered-menu match), which needs the conversation.
 */

import type { InboundMessage } from '@/lib/inbound/types'
import { phoneFromChatId } from './chat-id'

/**
 * The fields wacrm reads from OpenWA's message object (`IncomingMessage`,
 * src/engine/interfaces/whatsapp-engine.interface.ts in OpenWA; the
 * `message.received` row of docs/06-api-specification.md §6.6). The
 * gateway sends more; unknown fields are ignored.
 */
export interface OpenwaMessagePayload {
  id: string
  from: string
  to?: string
  chatId: string
  body?: string
  /** Engine-neutral type: text, image, video, audio, voice, document, sticker, location, ... */
  type: string
  /** Epoch seconds. */
  timestamp?: number
  fromMe?: boolean
  isGroup?: boolean
  /** individual | group | channel | status | broadcast | unknown */
  kind?: string
  /** Set (with RESOLVE_LID_TO_PHONE) for `@lid` senders: MSISDN digits, or null when unresolved. */
  senderPhone?: string | null
  contact?: { id?: string; number?: string; name?: string; pushName?: string; shortName?: string }
  media?: {
    mimetype: string
    filename?: string
    /** Base64; absent when `omitted`. */
    data?: string
    omitted?: boolean
    sizeBytes?: number
  }
  quotedMessage?: { id: string; body?: string }
  location?: { latitude: number; longitude: number; description?: string; address?: string; url?: string }
}

/**
 * The attachment as the webhook delivered it. `inline` carries the base64
 * bytes; `omitted` means the gateway dropped them (over its inline cap) and
 * they must be fetched with `getMessageMedia`. `mimetype` / `filename` sit
 * beside `omitted` because the media endpoint serves documents as
 * `application/octet-stream`, so the payload's values are the ones to keep.
 */
export interface OpenwaInboundMedia {
  inline?: { mimetype: string; data: string; filename?: string }
  omitted?: boolean
  mimetype?: string
  filename?: string
  /** Decoded size the gateway reports for omitted media. */
  sizeBytes?: number
}

export type NormalizedOpenwaMessage =
  | { kind: 'skip'; reason: string }
  | {
      kind: 'message'
      msg: Omit<InboundMessage, 'content'>
      media: OpenwaInboundMedia | null
      body: string
      chatId: string
    }

/**
 * OpenWA types that have a different name in wacrm's `messages.content_type`
 * vocabulary. A voice note is audio; everything else either matches or is
 * mapped by `processInbound` (sticker → image, unknown → text).
 */
const TYPE_ALIASES: Record<string, string> = { voice: 'audio' }

/**
 * OpenWA message types that carry content a person sent (the engine-neutral
 * types of OpenwaMessagePayload.type). Anything else (a revoke, protocol or
 * notification message) is not something typed on the phone.
 */
const CONTENT_TYPES: ReadonlySet<string> = new Set([
  'text',
  'image',
  'video',
  'audio',
  'voice',
  'document',
  'sticker',
  'location',
  'contact',
  'vcard',
])

/** Whether an OpenWA message type is content a person sent (see CONTENT_TYPES). */
export function isOpenwaContentType(type: string | undefined): boolean {
  return !!type && CONTENT_TYPES.has(type)
}

/**
 * Why a message's chat is out of scope, or null for a 1:1 chat. Phase 1 is
 * 1:1 chats only: groups, statuses, channels and broadcast lists are
 * dropped, for received messages and for `message.sent` echoes alike.
 */
export function nonIndividualChatReason(data: Pick<OpenwaMessagePayload, 'isGroup' | 'kind'>): string | null {
  if (data.isGroup) return 'group message'
  if (data.kind !== 'individual') return `non-individual chat (${data.kind ?? 'unknown'})`
  return null
}

export function normalizeOpenwaMessage(data: OpenwaMessagePayload): NormalizedOpenwaMessage {
  // Our own messages arrive as message.sent echoes (handleOpenwaEcho).
  const chatSkip = nonIndividualChatReason(data)
  if (chatSkip) return { kind: 'skip', reason: chatSkip }
  if (data.fromMe) return { kind: 'skip', reason: 'own message' }
  if (!data.id || !data.from) return { kind: 'skip', reason: 'missing message id or sender' }

  const lid = data.from.endsWith('@lid') ? data.from : null
  const phone = (data.senderPhone ? data.senderPhone.replace(/\D/g, '') : '') || phoneFromChatId(data.from) || ''

  let media: OpenwaInboundMedia | null = null
  if (data.media) {
    const { mimetype, filename, data: base64, omitted, sizeBytes } = data.media
    if (base64) {
      media = { inline: { mimetype, data: base64, ...(filename ? { filename } : {}) } }
    } else if (omitted) {
      media = {
        omitted: true,
        mimetype,
        ...(filename ? { filename } : {}),
        ...(typeof sizeBytes === 'number' ? { sizeBytes } : {}),
      }
    }
  }

  return {
    kind: 'message',
    msg: {
      identity: {
        phone,
        lid,
        waUserId: null,
        waParentUserId: null,
        waUsername: null,
        name: data.contact?.pushName || data.contact?.name || '',
      },
      profileName: null,
      externalId: data.id,
      // InboundMessage carries Unix seconds as a string; processInbound
      // turns it into the row's ISO created_at.
      timestamp: Number.isFinite(data.timestamp) ? String(Math.trunc(data.timestamp as number)) : null,
      messageType: TYPE_ALIASES[data.type] ?? data.type,
      replyToExternalId: data.quotedMessage?.id || null,
    },
    media,
    body: data.body ?? '',
    chatId: data.chatId,
  }
}
