import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * Broadcast statuses that still have sending ahead of them. Statuses (001):
 * draft | scheduled | sending | sent | failed. A draft has no recipients and
 * nothing sends it on its own, so it does not block a switch.
 */
const OPEN_BROADCAST_STATUSES = ['scheduled', 'sending']

/** Why the account's WhatsApp channel cannot change now. */
export type ChannelSwitchBlock = 'conversations_exist' | 'broadcasts_open' | 'db_error'

/**
 * Spec 5.2: an account changes channel (Meta to OpenWA or back) only while
 * it is idle. Idle means no conversations (they are bound to the number
 * and channel they arrived on) and no broadcast still sending: a Meta
 * campaign left `sending` would otherwise be picked up and sent by the
 * OpenWA cron, and an OpenWA one by the Meta resume. Pass the service-role
 * client; the check spans rows the caller may not see.
 *
 * Check-then-act: a conversation created between this check and the
 * channel write is not caught.
 */
export async function channelSwitchBlocker(
  db: SupabaseClient,
  accountId: string,
): Promise<ChannelSwitchBlock | null> {
  const { data: convs, error: convErr } = await db
    .from('conversations')
    .select('id')
    .eq('account_id', accountId)
    .limit(1)
  if (convErr) {
    console.error('[openwa] channel switch: conversation check failed:', convErr.message)
    return 'db_error'
  }
  if (convs && convs.length > 0) return 'conversations_exist'

  const { data: open, error: openErr } = await db
    .from('broadcasts')
    .select('id')
    .eq('account_id', accountId)
    .in('status', OPEN_BROADCAST_STATUSES)
    .limit(1)
  if (openErr) {
    console.error('[openwa] channel switch: broadcast check failed:', openErr.message)
    return 'db_error'
  }
  if (open && open.length > 0) return 'broadcasts_open'
  return null
}
