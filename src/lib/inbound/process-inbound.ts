/**
 * Channel-agnostic inbound pipeline.
 *
 * Moved out of the Meta webhook route (src/app/api/whatsapp/webhook/
 * route.ts) so every inbound channel — Meta's Cloud API and the OpenWA
 * gateway — feeds messages through exactly the same steps, in the same
 * order: contact + conversation find-or-create, `conversation.created`,
 * the idempotent insert, the unread bump, re-open, broadcast-reply flag,
 * flows, automations, AI auto-reply and the `message.received` webhook.
 *
 * Channel-specific work (signature verification, payload parsing, media
 * download) stays with the channel; it hands this module an
 * `InboundMessage`.
 */

import { createClient } from '@supabase/supabase-js'
import { normalizePhone } from '@/lib/whatsapp/phone-utils'
import { identityDisplayName } from '@/lib/whatsapp/wa-identity'
import { findExistingContact, isUniqueViolation } from '@/lib/contacts/dedupe'
import { reopenClosedConversation } from '@/lib/conversations/reopen'
import { claimFirstInboundMessage } from '@/lib/conversations/first-inbound'
import { resumeAwaitingReply, runAutomationsForTrigger } from '@/lib/automations/engine'
import { dispatchInboundToFlows } from '@/lib/flows/engine'
import { dispatchInboundToAiReply } from '@/lib/ai/auto-reply'
import { transcribeVoiceNote } from '@/lib/ai/voice-note'
import { dispatchWebhookEvent } from '@/lib/webhooks/deliver'
import { flagBroadcastReply } from '@/lib/whatsapp/broadcast-recipient-webhook'
import type {
  InboundContext,
  InboundIdentity,
  InboundMessage,
  InboundResult,
} from './types'

export type {
  InboundContent,
  InboundContext,
  InboundIdentity,
  InboundIds,
  InboundMessage,
  InboundResult,
  ParsedContent,
} from './types'

// Lazy-initialized to avoid build-time crash when env vars are missing
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _adminClient: any = null
function supabaseAdmin() {
  if (!_adminClient) {
    _adminClient = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!
    )
  }
  return _adminClient
}

/**
 * Run one inbound message through the pipeline.
 *
 * Returns null when the message was dropped (no usable identity, or a
 * contact / conversation / insert error). Otherwise returns the resolved
 * conversation and contact, with `messageRowId` null when nothing was
 * inserted: a `reaction` (the caller applies it — see `applyReaction`)
 * or a replayed delivery.
 */
export async function processInbound(
  msg: InboundMessage,
  // accountId: tenancy. Resolved from the matched channel config; every
  // contact / conversation / message row created downstream is stamped
  // with this so any member of the account can see it.
  // configOwnerUserId: sender-of-record for inserts that need a NOT NULL
  // user_id FK (contacts, conversations). Always the admin who saved the
  // channel config; the choice is arbitrary post-017 but stable.
  { accountId, configOwnerUserId }: InboundContext
): Promise<InboundResult | null> {
  const identity: InboundIdentity =
    !msg.identity.name && msg.profileName
      ? { ...msg.identity, name: msg.profileName }
      : msg.identity

  const thread = await resolveThread(identity, msg.externalId, {
    accountId,
    configOwnerUserId,
  })
  if (!thread) return null
  const { contact: contactRecord, conversation } = thread

  // Reactions short-circuit here — they aren't messages. We never insert
  // into `messages`, never bump unread_count, never update last_message_text.
  // Done before the content is resolved so the media-URL fetch is skipped.
  // The caller applies the reaction itself (`applyReaction`).
  if (msg.messageType === 'reaction') {
    return {
      conversationId: conversation.id,
      contactId: contactRecord.id,
      messageRowId: null,
    }
  }

  // Resolve the content now the thread is known.
  const {
    contentText,
    mediaUrl,
    mediaType,
    interactiveReplyId,
    errorCode,
    errorTitle,
    errorDetails,
  } =
    typeof msg.content === 'function'
      ? await msg.content({
          conversationId: conversation.id,
          contactId: contactRecord.id,
        })
      : msg.content

  // Resolve swipe-reply context if present. A missing parent is fine —
  // we just store NULL and the UI renders the message without a quote.
  let replyToInternalId: string | null = null
  if (msg.replyToExternalId) {
    replyToInternalId = await lookupInternalIdByMetaId(
      msg.replyToExternalId,
      conversation.id
    )
    if (!replyToInternalId) {
      console.warn(
        '[webhook] reply context parent not found:',
        msg.replyToExternalId
      )
    }
  }

  // Insert message — field names MUST match the messages table schema
  // (see supabase/migrations/001_initial_schema.sql):
  //   conversation_id, sender_type, content_type, content_text,
  //   media_url, media_type, template_name, message_id, status,
  //   created_at

  // The messages.content_type CHECK constraint (widened in migration 010
  // to add 'interactive' for button/list taps) allows:
  //   text, image, document, audio, video, location, template, interactive
  // Map incoming WhatsApp types that aren't in that list to the closest
  // allowed value so the INSERT doesn't fail with a constraint error.
  const ALLOWED_CONTENT_TYPES = new Set([
    'text', 'image', 'document', 'audio', 'video',
    'location', 'template', 'interactive',
  ])
  const contentType = ALLOWED_CONTENT_TYPES.has(msg.messageType)
    ? msg.messageType
    : msg.messageType === 'sticker'
      ? 'image'         // stickers are images
      : msg.messageType === 'button'
        ? 'interactive' // template quick-reply tap (issue #478)
        : 'text'        // reaction, unknown → text fallback

  const receivedAt =
    msg.timestamp != null
      ? new Date(parseInt(msg.timestamp) * 1000).toISOString()
      : new Date().toISOString()

  // Idempotent insert. Channels retry webhook deliveries (a slow ack, a
  // transient 5xx), and each retry replays the exact same external id. The
  // unique index on (conversation_id, message_id) added in migration 037
  // makes a replay conflict; `ignoreDuplicates` turns that into an ON
  // CONFLICT DO NOTHING, and the `.select()` then returns the inserted row
  // ONLY on a genuine first insert — an empty result means this delivery
  // was a replay. This is the single idempotency boundary that must sit
  // BEFORE the unread bump and all downstream fan-out below (issue #367).
  const { data: insertedRows, error: msgError } = await supabaseAdmin()
    .from('messages')
    .upsert(
      {
        conversation_id: conversation.id,
        sender_type: 'customer',
        content_type: contentType,
        content_text: contentText,
        media_url: mediaUrl,
        // The channel's MIME type for the attachment (migration 039). Was
        // discarded before, which forced the download path to guess an
        // extension from the fetched blob — impossible to do until the
        // bytes had already been fetched successfully.
        media_type: mediaType,
        message_id: msg.externalId,
        status: 'delivered',
        created_at: receivedAt,
        reply_to_message_id: replyToInternalId,
        // Only populated for content_type='interactive'. Migration 010 added
        // the column; null for every other content_type so existing inserts
        // behave identically.
        interactive_reply_id: interactiveReplyId,
        // Non-null only for a `type: 'unsupported'` delivery, where they
        // hold Meta's reason. Inbound rows are never status='failed', so
        // the thread's delivery-failure banner (which gates on that) is
        // unaffected; these are here so the reason survives and can be
        // queried.
        error_code: errorCode,
        error_title: errorTitle,
        error_details: errorDetails,
      },
      { onConflict: 'conversation_id,message_id', ignoreDuplicates: true }
    )
    .select('id')

  if (msgError) {
    console.error('Error inserting message:', msgError)
    return null
  }

  // Replayed delivery: the message already exists, so acknowledge it as a
  // no-op. Returning here is what keeps a retry from double-bumping unread,
  // re-advancing flows, re-firing automations, re-invoking AI handling, and
  // re-dispatching public webhooks (issue #367).
  if (!insertedRows || insertedRows.length === 0) {
    console.info(
      '[webhook] duplicate inbound message ignored (idempotent replay):',
      msg.externalId
    )
    return {
      conversationId: conversation.id,
      contactId: contactRecord.id,
      messageRowId: null,
    }
  }

  const isFirstInboundMessage = await claimFirstInboundMessage(
    supabaseAdmin(),
    conversation,
    receivedAt
  )

  // Update conversation. The unread bump is done DB-side (migration 037's
  // bump_conversation_on_inbound) rather than as a read-modify-write of the
  // snapshot loaded above: two inbound messages for the same conversation
  // can process concurrently, and computing `snapshot + 1` in the app let
  // both reads see the same value and write the same increment, losing one
  // (issue #369). The RPC increments in a single UPDATE and refreshes the
  // last-message summary in the same statement.
  const { error: convError } = await supabaseAdmin().rpc(
    'bump_conversation_on_inbound',
    {
      p_conversation_id: conversation.id,
      p_last_message_text: contentText || `[${msg.messageType}]`,
    }
  )

  if (convError) {
    console.error('Error updating conversation:', convError)
  }

  // A customer writing again re-opens the thread (issue #409). Kept as a
  // separate conditional statement rather than a `status` field on the
  // update above so the write can be gated on the row's CURRENT status in
  // SQL — see the helper for why that matters.
  await reopenClosedConversation(supabaseAdmin(), conversation)

  // If this contact was a recent broadcast recipient, flag the reply
  // so the broadcast's `replied_count` advances (via the aggregate
  // trigger installed in migration 003).
  await flagBroadcastReplyIfAny(accountId, contactRecord.id)

  // ============================================================
  // Flow runner dispatch.
  //
  // If the runner consumes the message (it either advanced an active
  // run or started a new one), we suppress the `new_message_received`
  // + `keyword_match` automation triggers for this inbound. Customer
  // is navigating the bot menu, not sending a fresh trigger word
  // that should fork into automations.
  //
  // The relationship-level triggers (`new_contact_created`,
  // `first_inbound_message`) still fire even when consumed — those
  // are about WHO is messaging, not what they said.
  //
  // Awaited (not fire-and-forget) because we need the `consumed`
  // result before deciding whether to dispatch automations. The
  // runner has its own try/catch and never throws. Accounts with
  // no active flows take the runner's early-exit "no_match" path
  // basically for free (one indexed SELECT for the active run).
  // ============================================================
  //
  // `contentText ?? ''` is what the route's former
  // `contentText ?? message.text?.body ?? ''` always evaluated to: for a
  // `text` message contentText is `text.body || null`, so the body
  // fallback could only ever yield '' or undefined; no other type
  // carries `text`.
  const inboundText = contentText ?? ''
  const flowResult = await dispatchInboundToFlows({
    accountId,
    userId: configOwnerUserId,
    contactId: contactRecord.id,
    conversationId: conversation.id,
    message:
      interactiveReplyId
        ? {
            kind: 'interactive_reply',
            reply_id: interactiveReplyId,
            reply_title: contentText ?? '',
            meta_message_id: msg.externalId,
          }
        : {
            kind: 'text',
            text: inboundText,
            meta_message_id: msg.externalId,
          },
    isFirstInboundMessage,
  })
  const flowConsumed = flowResult.consumed

  // Fire any automations that react to this webhook event. All dispatches
  // run here (not earlier) so the contact, conversation, and inbound
  // message all exist before any step — including send_message — runs.

  // An automation parked at a "wait for reply" Send Buttons / Send List
  // step takes this message as its reply — a tap or typed text — and
  // continues from the step after the send. Like a Flow consuming the
  // message, that suppresses the content-level triggers and AI reply
  // below so the customer doesn't get a second bot answering. Runs
  // BEFORE the trigger dispatch so the message that parks a run can
  // never also resume it. Flows still win: only checked if no flow
  // consumed the message. Never throws.
  const automationConsumed = flowConsumed
    ? false
    : await resumeAwaitingReply({
        accountId,
        contactId: contactRecord.id,
        context: {
          message_text: inboundText,
          conversation_id: conversation.id,
          interactive_reply_id: interactiveReplyId ?? undefined,
        },
      })
  const contentConsumed = flowConsumed || automationConsumed

  const automationTriggers: (
    | 'new_contact_created'
    | 'first_inbound_message'
    | 'new_message_received'
    | 'keyword_match'
    | 'interactive_reply'
  )[] = []
  // Content-level triggers are suppressed when a flow or a waiting
  // automation consumed the message — see the comment blocks above.
  if (!contentConsumed) {
    automationTriggers.push('new_message_received', 'keyword_match')
    // Interactive tap → fire the interactive_reply trigger too (only
    // meaningful when a button/list reply actually arrived). Enables
    // automation-only chained menus; when a Flow owns the menu it will
    // have consumed the reply and this is skipped.
    if (interactiveReplyId) {
      automationTriggers.push('interactive_reply')
    }
  }
  // new_contact_created fires only when the webhook just auto-created the
  // contact row. first_inbound_message fires whenever this is the contact's
  // first-ever customer-sent message — a superset that also catches
  // manually-imported contacts sending for the first time. We dispatch both
  // so users can pick whichever semantic they want; an automation that
  // listens to only one trigger runs only when that trigger matches.
  if (thread.contactWasCreated) automationTriggers.unshift('new_contact_created')
  if (isFirstInboundMessage) automationTriggers.unshift('first_inbound_message')
  // Awaited — not fire-and-forget. We're inside the route's `after()`
  // block, which only keeps the function alive for promises it can see, so
  // a detached dispatch can be frozen part-way through: the log row is
  // inserted, then the steps never run. That is issue #301's failure mode
  // recurring one level down, and it's what issue #409 reported as runs
  // logging zero steps. `runAutomationsForTrigger` owns its own try/catch
  // and never throws; the `.catch` is belt-and-braces so one trigger
  // type's failure can't skip the rest of the loop.
  for (const triggerType of automationTriggers) {
    await runAutomationsForTrigger({
      accountId,
      triggerType,
      contactId: contactRecord.id,
      context: {
        message_text: inboundText,
        conversation_id: conversation.id,
        // Only set on interactive taps; drives the interactive_reply
        // trigger's exact-id match.
        interactive_reply_id: interactiveReplyId ?? undefined,
      },
    }).catch((err) => console.error('[automations] dispatch failed:', err))
  }

  // AI auto-reply. Runs only for plain-text inbound the deterministic
  // flow runner did NOT consume (flows win over the LLM), and only when
  // the account has enabled it. Awaited inside `after()` (same reason as
  // the webhook dispatch below); `dispatchInboundToAiReply` owns its
  // eligibility gates + try/catch and never throws. A voice note (audio)
  // is first transcribed with the account's AI key (when the provider
  // has an audio API and the Setup toggle is on); the transcript is saved
  // on the message and the bot answers it as text. Without a transcript
  // the bot replies asking the customer to type. This whole block runs
  // after the webhook has answered, so the inbox never waits on it.
  const isVoiceNote = contentType === 'audio'
  let voiceTranscript: string | null = null
  if (isVoiceNote && insertedRows[0]?.id) {
    const outcome = await transcribeVoiceNote(supabaseAdmin(), {
      accountId,
      conversationId: conversation.id,
      messageRowId: insertedRows[0].id,
      mediaUrl: mediaUrl ?? null,
      mediaType: mediaType ?? null,
    })
    voiceTranscript = outcome.transcript
  }
  if (
    !contentConsumed &&
    !interactiveReplyId &&
    (inboundText.trim() || isVoiceNote)
  ) {
    await dispatchInboundToAiReply({
      accountId,
      conversationId: conversation.id,
      contactId: contactRecord.id,
      configOwnerUserId,
      // Lets the bot show "typing…" (and mark the message read) while
      // the reply is generated.
      inboundMessageId: msg.externalId,
      inboundKind:
        isVoiceNote && !inboundText.trim() && !voiceTranscript ? 'voice' : 'text',
    })
  }

  // message.received webhook (public API). Awaited — not fire-and-forget
  // — because we're inside the route's `after()` block, which only keeps
  // the function alive for promises it can see; a detached promise could
  // be frozen before it delivers. `dispatchWebhookEvent` early-exits
  // when the account has no matching endpoint and never throws.
  // (conversation.created is emitted earlier, right after the thread is
  // opened.)
  await dispatchWebhookEvent(supabaseAdmin(), accountId, 'message.received', {
    conversation_id: conversation.id,
    contact_id: contactRecord.id,
    whatsapp_message_id: msg.externalId,
    content_type: contentType,
    text: contentText,
  })

  return {
    conversationId: conversation.id,
    contactId: contactRecord.id,
    messageRowId: insertedRows[0].id ?? null,
  }
}

export interface ResolvedThread {
  contact: ContactRow
  /** True when this call created the contact row. */
  contactWasCreated: boolean
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  conversation: any
}

/**
 * Find or create the contact and conversation a message belongs to, by the
 * same identity rules as an inbound message (BSUID, then phone, then LID),
 * and emit `conversation.created` when the thread is new. Used by
 * `processInbound` and by the OpenWA echo of a reply typed on the phone,
 * whose identity is the recipient. Null when the message must be dropped.
 */
export async function resolveThread(
  identity: InboundIdentity,
  externalId: string,
  { accountId, configOwnerUserId }: InboundContext
): Promise<ResolvedThread | null> {
  if (!identity.phone && !identity.waUserId && !identity.lid) {
    // No key present. Creating a row anyway would mean an unreachable
    // contact that can never be matched again, so drop the delivery
    // loudly instead of silently accumulating them.
    console.error(
      '[webhook] inbound message carries neither a phone number nor a BSUID; skipping:',
      externalId
    )
    return null
  }

  // Find or create contact
  const contactOutcome = await findOrCreateContact(
    accountId,
    configOwnerUserId,
    identity
  )
  if (!contactOutcome) return null
  const contactRecord = contactOutcome.contact

  // Find or create conversation
  const convResult = await findOrCreateConversation(
    accountId,
    configOwnerUserId,
    contactRecord.id
  )
  if (!convResult) return null
  const conversation = convResult.conversation

  // Emit conversation.created as soon as the thread is opened — BEFORE
  // processInbound's reaction short-circuit — so a conversation first
  // opened by a reaction still fires the event, and a subscriber always
  // sees the thread open before its first message.received.
  if (convResult.created) {
    await dispatchWebhookEvent(supabaseAdmin(), accountId, 'conversation.created', {
      conversation_id: conversation.id,
      contact_id: contactRecord.id,
    })
  }

  return {
    contact: contactRecord,
    contactWasCreated: contactOutcome.wasCreated,
    conversation,
  }
}

/**
 * Persist an inbound reaction. WhatsApp reactions are not new messages —
 * they're per-(target, actor) state. We upsert / delete on
 * `message_reactions`, never write a row into `messages`.
 *
 * The target is looked up by its external id among the messages of this
 * contact's conversations in this account. Best-effort: a missing parent
 * (we never received it) is logged and skipped so the webhook still acks.
 * An empty `emoji` removes the contact's reaction.
 */
export async function applyReaction(
  accountId: string,
  targetExternalId: string,
  emoji: string,
  contactId: string
): Promise<void> {
  const { data, error } = await supabaseAdmin()
    .from('messages')
    .select('id, conversation_id, conversations!inner(account_id, contact_id)')
    .eq('message_id', targetExternalId)
    .eq('conversations.account_id', accountId)
    .eq('conversations.contact_id', contactId)
    .limit(1)
  if (error) {
    console.error('[webhook] reaction target lookup failed:', error.message)
    return
  }
  const target = (data?.[0] ?? null) as
    | { id: string; conversation_id: string }
    | null
  if (!target) {
    console.warn(
      '[webhook] reaction target message not found; skipping',
      targetExternalId
    )
    return
  }

  // Empty emoji = removal (per Meta's Cloud API spec).
  if (!emoji) {
    const { error: delError } = await supabaseAdmin()
      .from('message_reactions')
      .delete()
      .eq('message_id', target.id)
      .eq('actor_type', 'customer')
      .eq('actor_id', contactId)
    if (delError) {
      console.error('[webhook] reaction delete failed:', delError.message)
    }
    return
  }

  const { error: upsertError } = await supabaseAdmin()
    .from('message_reactions')
    .upsert(
      {
        message_id: target.id,
        conversation_id: target.conversation_id,
        actor_type: 'customer',
        actor_id: contactId,
        emoji,
      },
      { onConflict: 'message_id,actor_type,actor_id' }
    )
  if (upsertError) {
    console.error('[webhook] reaction upsert failed:', upsertError.message)
  }
}

/**
 * Flip the contact's most recent broadcast recipient row to `replied`
 * when it was sent within the reply window and isn't already replied.
 *
 * Runs on a best-effort basis — failures here must not break the
 * main inbound-message flow, so errors are swallowed with a log.
 */
async function flagBroadcastReplyIfAny(accountId: string, contactId: string) {
  try {
    await flagBroadcastReply(supabaseAdmin(), accountId, contactId)
  } catch (err) {
    console.error('flagBroadcastReplyIfAny failed:', err)
  }
}

/**
 * Resolve a channel-side message id into the matching internal UUID,
 * scoped to one conversation. Returns null when we never received the
 * parent (e.g. a swipe-reply to a message older than this CRM install).
 */
async function lookupInternalIdByMetaId(
  metaId: string,
  conversationId: string
): Promise<string | null> {
  const { data, error } = await supabaseAdmin()
    .from('messages')
    .select('id')
    .eq('message_id', metaId)
    .eq('conversation_id', conversationId)
    .maybeSingle()
  if (error) {
    console.error('[webhook] lookupInternalIdByMetaId failed:', error.message)
    return null
  }
  return data?.id ?? null
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ContactRow = any

interface ContactOutcome {
  contact: ContactRow
  /** True when this call created the row; drives new_contact_created
   *  automation dispatch in processInbound. */
  wasCreated: boolean
}

/**
 * Look a contact up by BSUID. Exact match on the column backing
 * migration 040's unique index — no fuzzy matching, because a BSUID is
 * an opaque identifier with exactly one correct spelling.
 */
async function findContactByWaUserId(
  accountId: string,
  waUserId: string
): Promise<ContactRow | null> {
  const { data, error } = await supabaseAdmin()
    .from('contacts')
    .select('*')
    .eq('account_id', accountId)
    .eq('wa_user_id', waUserId)
    .maybeSingle()

  if (error) {
    console.error('[webhook] BSUID contact lookup failed:', error.message)
    return null
  }
  return data ?? null
}

/**
 * Look a contact up by WhatsApp LID (with its `@lid` suffix). Exact match
 * on the column backing migration 061's unique index.
 */
async function findContactByWaLid(
  accountId: string,
  lid: string
): Promise<ContactRow | null> {
  const { data, error } = await supabaseAdmin()
    .from('contacts')
    .select('*')
    .eq('account_id', accountId)
    .eq('wa_lid', lid)
    .maybeSingle()

  if (error) {
    console.error('[webhook] LID contact lookup failed:', error.message)
    return null
  }
  return data ?? null
}

/**
 * Fields worth writing back onto a contact we just matched, given what
 * this delivery told us. Returns null when nothing changed, so the
 * common case costs no UPDATE.
 *
 * The BSUID backfill is the important one: it stamps the id onto a
 * contact we have only ever known by phone, so the NEXT message from
 * that person — which may well arrive with no phone number at all —
 * still resolves to this same row instead of forking a new one.
 * Likewise a phone backfill upgrades a BSUID-only contact the moment
 * Meta discloses the number, making them reachable by every existing
 * phone-based code path.
 */
function contactIdentityPatch(
  existing: ContactRow,
  identity: InboundIdentity
): Record<string, unknown> | null {
  const patch: Record<string, unknown> = {}

  // Only ever from a label Meta actually supplied. `identityDisplayName`
  // falls back to the phone number / BSUID, which is the right choice
  // for a brand-new row but would clobber an agent's hand-edited name
  // on every inbound message from a contact with no WhatsApp profile
  // name.
  const name = identity.name || identity.waUsername
  if (name && name !== existing.name) patch.name = name

  if (identity.waUserId && identity.waUserId !== existing.wa_user_id) {
    patch.wa_user_id = identity.waUserId
  }
  if (
    identity.waParentUserId &&
    identity.waParentUserId !== existing.wa_parent_user_id
  ) {
    patch.wa_parent_user_id = identity.waParentUserId
  }
  if (identity.waUsername && identity.waUsername !== existing.wa_username) {
    patch.wa_username = identity.waUsername
  }
  // Only ever fills a blank. An existing number is left alone — the
  // send path's variant retry already owns correcting it, and Meta's
  // formatting differences are not a reason to rewrite it.
  if (identity.phone && !normalizePhone(existing.phone ?? '')) {
    patch.phone = identity.phone
  }
  // Same fill-a-blank rule for the LID: stamp it onto a contact matched
  // by phone / BSUID so a later lid-only delivery still finds this row.
  // Never set by the Meta channel (it has no LID).
  if (identity.lid && !existing.wa_lid) {
    patch.wa_lid = identity.lid
  }

  return Object.keys(patch).length > 0 ? patch : null
}

/**
 * The existing contact for this identity, by the same lookup order as
 * {@link findOrCreateContact} (BSUID, phone, LID), WITHOUT creating or
 * patching anything. For callers that must decide before a thread exists
 * (the OpenWA echo's broadcast check).
 */
export async function findContactForIdentity(
  accountId: string,
  identity: Pick<InboundIdentity, 'phone' | 'waUserId' | 'lid'>
): Promise<ContactRow | null> {
  let contact: ContactRow | null = identity.waUserId
    ? await findContactByWaUserId(accountId, identity.waUserId)
    : null
  if (!contact && identity.phone) {
    contact = (await findExistingContact(supabaseAdmin(), accountId, identity.phone)) as ContactRow | null
  }
  if (!contact && identity.lid) {
    contact = await findContactByWaLid(accountId, identity.lid)
  }
  return contact
}

async function findOrCreateContact(
  accountId: string,
  configOwnerUserId: string,
  identity: InboundIdentity
): Promise<ContactOutcome | null> {
  // BSUID first when we have one. It's stable per (user, business
  // portfolio) and, unlike the phone number, Meta will keep sending it
  // — so it's the key that survives a customer adopting a username.
  let existingContact: ContactRow | null = identity.waUserId
    ? await findContactByWaUserId(accountId, identity.waUserId)
    : null

  // Fall back to the phone. The same helper backs the manual contact form
  // and CSV import, so all three paths agree on what "same number"
  // means (issue #212).
  if (!existingContact && identity.phone) {
    existingContact = await findExistingContact(
      supabaseAdmin(),
      accountId,
      identity.phone,
    )
  }

  // Last, the LID — the only key an OpenWA sender may carry. A contact
  // first seen lid-only (phone '') is found here when a later delivery
  // carries both, and the patch below fills its phone.
  if (!existingContact && identity.lid) {
    existingContact = await findContactByWaLid(accountId, identity.lid)
  }

  if (existingContact) {
    const patch = contactIdentityPatch(existingContact, identity)
    if (patch) {
      const { data: updated, error: updateError } = await supabaseAdmin()
        .from('contacts')
        .update({ ...patch, updated_at: new Date().toISOString() })
        .eq('id', existingContact.id)
        .select()
        .maybeSingle()

      if (updateError) {
        // A BSUID backfill can lose a race with a concurrent delivery
        // that already claimed it for another row. Not fatal — the
        // message still belongs to the contact we matched.
        console.error(
          '[webhook] contact identity backfill failed:',
          updateError.message
        )
      } else if (updated) {
        existingContact = updated
      }
    }
    return { contact: existingContact, wasCreated: false }
  }

  // Create new contact. account_id is the tenancy column;
  // user_id is the NOT NULL FK audit column (no inbound message
  // has a single "user who created" it — we attribute to the
  // WhatsApp config owner as a stable default).
  //
  // `phone` stays NOT NULL in the schema, so a BSUID-only sender is
  // stored with '' — which migration 022's partial unique index
  // tolerates, and migration 040's BSUID index is what keeps them
  // unique instead. A lid-only sender likewise, with migration 061's
  // (account_id, wa_lid) index. `wa_lid` is only written when present so
  // the Meta insert is unchanged.
  const { data: newContact, error: createError } = await supabaseAdmin()
    .from('contacts')
    .insert({
      account_id: accountId,
      user_id: configOwnerUserId,
      phone: identity.phone,
      name: identityDisplayName(identity) || identity.lid || '',
      wa_user_id: identity.waUserId,
      wa_parent_user_id: identity.waParentUserId,
      wa_username: identity.waUsername,
      ...(identity.lid ? { wa_lid: identity.lid } : {}),
    })
    .select()
    .single()

  if (createError) {
    // Lost a race: a concurrent inbound delivery (or another path)
    // created this contact between our lookup and insert, and a unique
    // index (022's phone, or 040's BSUID) rejected the duplicate.
    // Re-resolve the existing row instead of dropping the message.
    if (isUniqueViolation(createError)) {
      const raced = identity.waUserId
        ? await findContactByWaUserId(accountId, identity.waUserId)
        : null
      if (raced) return { contact: raced, wasCreated: false }
      if (identity.phone) {
        const racedByPhone = await findExistingContact(
          supabaseAdmin(),
          accountId,
          identity.phone
        )
        if (racedByPhone) return { contact: racedByPhone, wasCreated: false }
      }
      if (identity.lid) {
        const racedByLid = await findContactByWaLid(accountId, identity.lid)
        if (racedByLid) return { contact: racedByLid, wasCreated: false }
      }
    }
    console.error('Error creating contact:', createError)
    return null
  }

  return { contact: newContact, wasCreated: true }
}

async function findOrCreateConversation(
  accountId: string,
  configOwnerUserId: string,
  contactId: string,
) {
  // Look for an existing conversation in this account, oldest-first.
  //
  // We deliberately do NOT use `.single()` here. `.single()` errors on
  // *both* 0 rows and ≥2 rows, and the old code treated any error as
  // "none found" and inserted a new row. So once two conversations
  // existed for a contact (from a race — Meta retries a delivery, or a
  // batch fans out to concurrent runs), every subsequent inbound
  // message errored on the lookup and created yet another conversation,
  // snowballing into a wall of duplicate chats (issue #363).
  //
  // Ordering oldest-first and taking one row makes the lookup resolve to
  // the same canonical survivor the dedup migration (036) keeps, so any
  // pre-existing duplicates converge instead of compounding.
  const { data: existingRows, error: findError } = await supabaseAdmin()
    .from('conversations')
    .select('*')
    .eq('account_id', accountId)
    .eq('contact_id', contactId)
    .order('created_at', { ascending: true })
    .limit(1)

  if (findError) {
    console.error('Error finding conversation:', findError)
    return null
  }

  if (existingRows && existingRows.length > 0) {
    return { conversation: existingRows[0], created: false }
  }

  // Create new conversation. Same tenancy + audit split as
  // findOrCreateContact above.
  const { data: newConv, error: createError } = await supabaseAdmin()
    .from('conversations')
    .insert({
      account_id: accountId,
      user_id: configOwnerUserId,
      contact_id: contactId,
    })
    .select()
    .single()

  if (createError) {
    // Lost a race: a concurrent inbound delivery created the
    // conversation between our lookup and insert, and the unique index
    // (migration 036) rejected the duplicate. Re-resolve the winning
    // row instead of dropping the message — mirrors findOrCreateContact.
    if (isUniqueViolation(createError)) {
      const { data: raced } = await supabaseAdmin()
        .from('conversations')
        .select('*')
        .eq('account_id', accountId)
        .eq('contact_id', contactId)
        .order('created_at', { ascending: true })
        .limit(1)
      if (raced && raced.length > 0) {
        return { conversation: raced[0], created: false }
      }
    }
    console.error('Error creating conversation:', createError)
    return null
  }

  return { conversation: newConv, created: true }
}
