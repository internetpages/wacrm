import type { SupabaseClient } from '@supabase/supabase-js'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import type { InteractiveMessagePayload } from '@/lib/whatsapp/interactive'
import { loadOpenwaSession } from './account'
import { chatIdForContact } from './chat-id'
import { createOpenwaClient, type OpenwaClient, type OpenwaMediaKind } from './client'
import { renderNumberedMenu } from './menu'

type ContactAddress = { phone: string | null; wa_lid: string | null }

/** `client` is an injection seam for tests; production callers omit it. */
interface Base {
  accountId: string
  contact: ContactAddress
  client?: OpenwaClient
}

async function prepare(db: SupabaseClient, a: Base) {
  const { sessionId } = await loadOpenwaSession(db, a.accountId)
  return {
    sessionId,
    chatId: chatIdForContact(a.contact),
    client: a.client ?? createOpenwaClient(),
  }
}

export async function openwaSendText(
  db: SupabaseClient,
  a: Base & { text: string; replyToExternalId?: string | null },
): Promise<string> {
  const { sessionId, chatId, client } = await prepare(db, a)
  const res = await client.sendText(sessionId, {
    chatId,
    text: a.text,
    ...(a.replyToExternalId ? { quotedMessageId: a.replyToExternalId } : {}),
    idempotencyKey: crypto.randomUUID(),
  })
  return res.messageId
}

export async function openwaSendMedia(
  db: SupabaseClient,
  a: Base & { kind: OpenwaMediaKind; url: string; caption?: string; filename?: string },
): Promise<string> {
  const { sessionId, chatId, client } = await prepare(db, a)
  const res = await client.sendMedia(sessionId, a.kind, {
    chatId,
    url: a.url,
    caption: a.caption,
    filename: a.filename,
    idempotencyKey: crypto.randomUUID(),
  })
  return res.messageId
}

export async function openwaSendInteractive(
  db: SupabaseClient,
  a: Base & { conversationId: string; payload: InteractiveMessagePayload },
): Promise<{ messageId: string; contentText: string }> {
  const { text, options } = renderNumberedMenu(a.payload)
  // Upsert BEFORE sending so the reply matcher can never miss a prompt for a
  // delivered menu; a stale row after a failed send is overwritten by the next
  // send. openwa_menu_prompts is service-role only (RLS, no policies).
  const { error } = await supabaseAdmin()
    .from('openwa_menu_prompts')
    .upsert(
      {
        conversation_id: a.conversationId,
        account_id: a.accountId,
        options,
        sent_at: new Date().toISOString(),
      },
      { onConflict: 'conversation_id' },
    )
  if (error) throw new Error(`Failed to store menu prompt: ${error.message}`)
  const messageId = await openwaSendText(db, { accountId: a.accountId, contact: a.contact, text, client: a.client })
  return { messageId, contentText: text }
}

export async function openwaSendReaction(
  db: SupabaseClient,
  a: Base & { externalMessageId: string; emoji: string },
): Promise<void> {
  const { sessionId, chatId, client } = await prepare(db, a)
  await client.react(sessionId, { chatId, messageId: a.externalMessageId, reaction: a.emoji })
}

/** Best-effort typing indicator; never throws. */
export async function openwaSendTyping(db: SupabaseClient, a: Base): Promise<void> {
  try {
    const { sessionId, chatId, client } = await prepare(db, a)
    await client.typing(sessionId, chatId)
  } catch {
    // typing is cosmetic
  }
}
