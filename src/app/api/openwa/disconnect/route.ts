import { NextResponse } from 'next/server'
import {
  ForbiddenError,
  UnauthorizedError,
  requireRole,
  toErrorResponse,
} from '@/lib/auth/account'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { createOpenwaClient, OpenwaError } from '@/lib/openwa/client'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { getT } from '@/lib/i18n/translate'

const t = getT('Api')

const isGone = (err: unknown) => err instanceof OpenwaError && err.status === 404

/**
 * POST /api/openwa/disconnect → { status: 'disconnected' }
 *
 * Logs the number out, removes the webhook and the session on the
 * gateway, deletes the webhook secret, and marks the config disconnected
 * with no session. The row itself stays, so the account remains on the
 * OpenWA channel and can reconnect with a fresh session.
 *
 * Logout and webhook removal are best-effort (a never-paired session
 * cannot log out; deleting the session takes its webhooks with it).
 * Session deletion is not: if the gateway keeps the session, the row
 * keeps pointing at it so the user can retry, instead of orphaning a
 * live session that a later connect would collide with.
 */
export async function POST() {
  try {
    const { supabase, accountId, userId } = await requireRole('admin')

    const limit = checkRateLimit(`whatsapp-admin:${userId}`, RATE_LIMITS.whatsappAdmin)
    if (!limit.success) return rateLimitResponse(limit)

    const { data, error } = await supabase
      .from('whatsapp_config')
      .select('id, channel, openwa_session_id, openwa_webhook_id')
      .eq('account_id', accountId)
      .maybeSingle()
    if (error) {
      console.error('[openwa/disconnect] config lookup failed:', error.message)
      return NextResponse.json({ error: t('common.internalServerError') }, { status: 500 })
    }
    const row = data as {
      id: string
      channel: string | null
      openwa_session_id: string | null
      openwa_webhook_id: string | null
    } | null
    if (!row || row.channel !== 'openwa') {
      return NextResponse.json({ error: t('openwa.notOpenwa') }, { status: 409 })
    }

    if (row.openwa_session_id) {
      let client
      try {
        client = createOpenwaClient()
      } catch (err) {
        console.error('[openwa/disconnect] gateway not configured:', err instanceof Error ? err.message : err)
        return NextResponse.json({ error: t('openwa.gatewayNotConfigured') }, { status: 500 })
      }
      const sessionId = row.openwa_session_id

      await client.logout(sessionId).catch((err) => {
        console.warn('[openwa/disconnect] logout failed; continuing:', err instanceof Error ? err.message : err)
      })
      if (row.openwa_webhook_id) {
        await client.deleteWebhook(sessionId, row.openwa_webhook_id).catch((err) => {
          console.warn('[openwa/disconnect] deleteWebhook failed; continuing:', err instanceof Error ? err.message : err)
        })
      }
      try {
        await client.deleteSession(sessionId)
      } catch (err) {
        if (!isGone(err)) {
          console.error('[openwa/disconnect] deleteSession failed:', err instanceof Error ? err.message : err)
          return NextResponse.json({ error: t('openwa.disconnectFailed') }, { status: 502 })
        }
      }
    }

    const { error: secretErr } = await supabaseAdmin()
      .from('openwa_session_secrets')
      .delete()
      .eq('config_id', row.id)
    if (secretErr) console.error('[openwa/disconnect] secret delete failed:', secretErr.message)

    // Service role: the openwa_* columns are server-only (migration 066).
    const { error: updErr } = await supabaseAdmin()
      .from('whatsapp_config')
      .update({
        openwa_status: 'disconnected',
        openwa_session_id: null,
        openwa_webhook_id: null,
        openwa_phone: null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', row.id)
      .eq('account_id', accountId)
    if (updErr) {
      console.error('[openwa/disconnect] config update failed:', updErr.message)
      return NextResponse.json({ error: t('openwa.saveFailed') }, { status: 500 })
    }

    return NextResponse.json({ status: 'disconnected' })
  } catch (error) {
    if (error instanceof UnauthorizedError || error instanceof ForbiddenError) {
      return toErrorResponse(error)
    }
    console.error('[openwa/disconnect] unexpected error:', error)
    return NextResponse.json({ error: t('common.internalServerError') }, { status: 500 })
  }
}
