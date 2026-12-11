import type { SupabaseClient } from '@supabase/supabase-js'
import type { ChatMessage } from './types'
import { aiContextMessageLimit, VOICE_NOTE_PREFIX } from './defaults'

interface DbMessage {
  sender_type: 'customer' | 'agent' | 'bot'
  content_type?: string | null
  content_text: string | null
  /** Voice-note transcript (migration 068); null until transcribed. */
  transcript?: string | null
}

/** The text a row contributes to the model: its own text, or for a
 *  voice note its transcript marked with `VOICE_NOTE_PREFIX`. */
function messageText(m: DbMessage): string {
  if (m.content_type === 'audio') {
    const transcript = m.transcript?.trim()
    return transcript ? `${VOICE_NOTE_PREFIX} ${transcript}` : ''
  }
  return m.content_text?.trim() ?? ''
}

/**
 * Fetch the last N text messages of a conversation and map them to the
 * provider-neutral chat shape. Customer messages become `user`; agent
 * and bot messages become `assistant`. Voice notes are included as
 * their transcript (prefixed `[Voice note]`) once one exists; other
 * non-text messages (media, templates, interactive) are excluded —
 * they carry no text to model.
 *
 * Ordered oldest-first (chronological) so the transcript reads
 * naturally and the most recent customer message lands last.
 */
export async function buildConversationContext(
  db: SupabaseClient,
  conversationId: string,
  limit: number = aiContextMessageLimit(),
): Promise<ChatMessage[]> {
  const { data, error } = await db
    .from('messages')
    .select('sender_type, content_type, content_text, transcript')
    .eq('conversation_id', conversationId)
    .in('content_type', ['text', 'audio'])
    .order('created_at', { ascending: false })
    .limit(limit)

  if (error) throw error

  const rows = ((data ?? []) as DbMessage[]).reverse()
  return rows
    .map((m) => ({ m, text: messageText(m) }))
    .filter(({ text }) => text.length > 0)
    .map(({ m, text }) => ({
      role: m.sender_type === 'customer' ? 'user' : 'assistant',
      content: text,
    }))
}
