import type { SupabaseClient } from '@supabase/supabase-js'
import type { WhatsAppChannel } from '@/types'

/** Postgres unique_violation. */
const UNIQUE_VIOLATION = '23505'

/**
 * Send-side fallback for an OpenWA send whose `message.sent` echo stored
 * the row first.
 *
 * The echo handler waits ECHO_GRACE_MS (longer than the client timeout)
 * for the send to store its row, so this is the rare case where the send
 * took longer still: the echo found nothing, stored the message as a
 * phone reply, and the sender's own insert now hits migration 037's
 * UNIQUE (conversation_id, message_id). The message did go out and its
 * row exists, so the send must not fail with "sent but failed to save".
 * The sender's row takes over the echo's (sender type, content type,
 * payload) and the insert is treated as having succeeded.
 *
 * Returns the stored row when `error` is that conflict and a row with
 * this conversation and message id exists, else null (the caller keeps
 * its original error). OpenWA only: Meta sends have no echo.
 */
export async function adoptEchoRow(
  db: SupabaseClient,
  row: Record<string, unknown>,
  error: { code?: string; message: string } | null,
): Promise<Record<string, unknown> | null> {
  if (!error || error.code !== UNIQUE_VIOLATION) return null
  const conversationId = row.conversation_id
  const messageId = row.message_id
  if (typeof conversationId !== 'string' || typeof messageId !== 'string' || !messageId) return null

  const { data, error: updateError } = await db
    .from('messages')
    .update(row)
    .eq('conversation_id', conversationId)
    .eq('message_id', messageId)
    .select()
    .maybeSingle()
  if (updateError) {
    console.error('[openwa] taking over the echo-stored row failed:', updateError.message)
    return null
  }
  if (!data) return null
  console.warn('[openwa] send stored after its echo; took over the echo row for', messageId)
  return data as Record<string, unknown>
}

/**
 * Insert a sent message row (flow and automation sends). Returns the
 * insert error, or null once the row is stored, including when an OpenWA
 * echo stored it first and the sender's row took it over. A Meta send's
 * insert is unchanged.
 */
export async function insertSentRow(
  db: SupabaseClient,
  row: Record<string, unknown>,
  channel: WhatsAppChannel,
): Promise<{ code?: string; message: string } | null> {
  const { error } = await db.from('messages').insert(row)
  if (!error) return null
  if (channel === 'openwa' && (await adoptEchoRow(db, row, error))) return null
  return error
}
