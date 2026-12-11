import type { SupabaseClient } from '@supabase/supabase-js'
import type { WhatsAppChannel } from '@/types'

/**
 * How often the inbox re-reads an OpenWA account's session status while
 * the tab stays open. whatsapp_config is not in the realtime publication,
 * and an OpenWA session can drop at any time (phone offline, logged out).
 */
export const OPENWA_RECHECK_MS = 60_000

export interface WhatsappConnection {
  channel: WhatsAppChannel
  /** null until the first check finishes. */
  connected: boolean | null
}

/**
 * The account's channel and whether its number is connected, for the
 * inbox banner. Meta: `status = 'connected'` (unchanged). OpenWA: the
 * session is `ready` (spec 5.4).
 */
export async function loadWhatsappConnection(supabase: SupabaseClient): Promise<WhatsappConnection | null> {
  const {
    data: { session },
  } = await supabase.auth.getSession()
  const user = session?.user
  if (!user) return null

  // whatsapp_config is one-row-per-account post-multi-user, so resolve
  // account_id via the profile and query by that (a teammate who didn't
  // save the config must still see it as connected).
  const { data: profile } = await supabase
    .from('profiles')
    .select('account_id')
    .eq('user_id', user.id)
    .maybeSingle()
  const accountId = (profile as { account_id?: string } | null)?.account_id
  if (!accountId) return { channel: 'meta', connected: false }

  const { data } = await supabase
    .from('whatsapp_config')
    .select('status, channel, openwa_status')
    .eq('account_id', accountId)
    .maybeSingle()
  const row = data as { status?: string; channel?: string; openwa_status?: string | null } | null

  const isOpenwa = row?.channel === 'openwa'
  return {
    channel: isOpenwa ? 'openwa' : 'meta',
    connected: isOpenwa ? row?.openwa_status === 'ready' : row?.status === 'connected',
  }
}

/** A failed send whose cause is the OpenWA number not being connected. */
export function isNotConnectedSendError(status: number, payload: unknown): boolean {
  return (
    status === 409 &&
    !!payload &&
    typeof payload === 'object' &&
    (payload as { code?: unknown }).code === 'not_connected'
  )
}
