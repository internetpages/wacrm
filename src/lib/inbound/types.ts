/**
 * Channel-agnostic shape of one inbound WhatsApp message.
 *
 * Every channel (Meta's Cloud API webhook, the OpenWA gateway webhook)
 * parses its own payload into an `InboundMessage` and hands it to
 * `processInbound` (./process-inbound.ts), so contact / conversation
 * resolution, the idempotent insert and the downstream fan-out (flows,
 * automations, AI auto-reply, outgoing webhooks) are one code path.
 */

import type { WaIdentity } from '@/lib/whatsapp/wa-identity'

/** A message's content, as the channel's parser extracted it. */
export interface ParsedContent {
  contentText: string | null
  mediaUrl: string | null
  /** MIME type of the attachment (migration 039). */
  mediaType: string | null
  /**
   * For interactive button / list replies: the stable id of the tapped
   * option (whatever we put on the button when sending). Used by the
   * Flows engine to advance the per-contact run; persisted to
   * `messages.interactive_reply_id` so the inbox bubble can render the
   * tap with the right affordance. Null for everything else.
   */
  interactiveReplyId: string | null
  /**
   * The channel's account of a message it could not hand over (Meta's
   * `errors[0]` on a `type: 'unsupported'` delivery). All three are null
   * for every type we understand. Persisted to `messages.error_code` /
   * `error_title` / `error_details`.
   */
  errorCode: number | null
  errorTitle: string | null
  errorDetails: string | null
}

/** Ids `processInbound` has resolved by the time it needs the content. */
export interface InboundIds {
  conversationId: string
  contactId: string
}

/**
 * Content either already parsed, or a resolver `processInbound` calls once
 * the conversation is known — for a channel whose parsing depends on the
 * conversation (e.g. matching a numbered-menu reply against the prompt
 * stored per conversation), or that must not run its parsing side effects
 * (media download / mirror) before the contact and conversation exist.
 */
export type InboundContent =
  | ParsedContent
  | ((ids: InboundIds) => Promise<ParsedContent>)

/** Sender identity. `lid` is WhatsApp's LID with its `@lid` suffix. */
export type InboundIdentity = WaIdentity & { lid?: string | null }

export interface InboundMessage {
  identity: InboundIdentity
  /**
   * Sender's profile display name. Used only when `identity.name` is
   * blank; channels that fill `identity.name` may pass null.
   */
  profileName: string | null
  /** The channel's message id (Meta wamid / OpenWA message id). */
  externalId: string
  /** Unix seconds, as a string. Null means "now". */
  timestamp: string | null
  /**
   * The channel's message type (`text`, `image`, `reaction`, `button`, ...).
   * Mapped to an allowed `messages.content_type` by `processInbound`.
   */
  messageType: string
  content: InboundContent
  /** External id of the message this one swipe-replies to, if any. */
  replyToExternalId: string | null
}

export interface InboundContext {
  /** Tenancy — drives every contact / conversation lookup. */
  accountId: string
  /**
   * Sender-of-record for inserts that need a NOT NULL user_id FK
   * (contacts, conversations).
   */
  configOwnerUserId: string
}

export interface InboundResult {
  conversationId: string
  contactId: string
  /**
   * The inserted `messages` row id. Null when nothing was inserted: a
   * reaction (not a message), or a replayed delivery whose external id
   * is already stored for this conversation.
   */
  messageRowId: string | null
}
