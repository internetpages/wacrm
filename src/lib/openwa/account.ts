import type { SupabaseClient } from '@supabase/supabase-js'
import type { WhatsAppChannel } from '@/types'

export class OpenwaNotConnectedError extends Error {
  readonly code = 'not_connected'
  constructor(message = 'WhatsApp (OpenWA) session is not connected') {
    super(message)
    this.name = 'OpenwaNotConnectedError'
  }
}

/** The account's channel; 'meta' when no whatsapp_config row exists. */
export async function getAccountChannel(db: SupabaseClient, accountId: string): Promise<WhatsAppChannel> {
  const { data } = await db
    .from('whatsapp_config')
    .select('channel')
    .eq('account_id', accountId)
    .maybeSingle()
  return (data as { channel?: WhatsAppChannel } | null)?.channel === 'openwa' ? 'openwa' : 'meta'
}

export async function loadOpenwaSession(
  db: SupabaseClient,
  accountId: string,
): Promise<{ sessionId: string; status: string | null }> {
  const { data } = await db
    .from('whatsapp_config')
    .select('openwa_session_id, openwa_status')
    .eq('account_id', accountId)
    .maybeSingle()
  const row = data as { openwa_session_id: string | null; openwa_status: string | null } | null
  if (!row?.openwa_session_id || row.openwa_status !== 'ready') {
    throw new OpenwaNotConnectedError()
  }
  return { sessionId: row.openwa_session_id, status: row.openwa_status }
}
