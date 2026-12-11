import { NextResponse } from 'next/server'
import {
  ForbiddenError,
  UnauthorizedError,
  requireRole,
  toErrorResponse,
} from '@/lib/auth/account'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { createOpenwaClient, OpenwaError } from '@/lib/openwa/client'
import { isOpenwaStatus } from '@/lib/openwa/session-admin'
import { getT } from '@/lib/i18n/translate'

const t = getT('Api')

interface OpenwaRow {
  id: string
  channel: string | null
  openwa_session_id: string | null
  openwa_status: string | null
  openwa_phone: string | null
}

/**
 * GET /api/openwa/qr → { status, qr, phone }
 *
 * Proxies the session's QR for the Settings page, which polls this every
 * few seconds until `status` is 'ready'. Also refreshes `openwa_status`
 * from the gateway's answer. OpenWA answers 400 while no QR exists yet
 * (session still starting): that is "not ready yet", reported with the
 * stored status and `qr: null`.
 */
export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('admin')

    const { data, error } = await supabase
      .from('whatsapp_config')
      .select('id, channel, openwa_session_id, openwa_status, openwa_phone')
      .eq('account_id', accountId)
      .maybeSingle()
    if (error) {
      console.error('[openwa/qr] config lookup failed:', error.message)
      return NextResponse.json({ error: t('common.internalServerError') }, { status: 500 })
    }
    const row = data as OpenwaRow | null
    if (!row || row.channel !== 'openwa' || !row.openwa_session_id) {
      return NextResponse.json({ error: t('openwa.notConnected') }, { status: 409 })
    }

    let client
    try {
      client = createOpenwaClient()
    } catch (err) {
      console.error('[openwa/qr] gateway not configured:', err instanceof Error ? err.message : err)
      return NextResponse.json({ error: t('openwa.gatewayNotConfigured') }, { status: 500 })
    }

    let qr: string | null = null
    let status = row.openwa_status ?? 'created'
    try {
      const res = await client.getQr(row.openwa_session_id)
      qr = res.qr
      if (isOpenwaStatus(res.status)) status = res.status
      else console.warn('[openwa/qr] unknown session status; not stored:', res.status)
    } catch (err) {
      if (!(err instanceof OpenwaError && err.status === 400)) {
        console.error('[openwa/qr] getQr failed:', err instanceof Error ? err.message : err)
        return NextResponse.json({ error: t('openwa.gatewayFailed') }, { status: 502 })
      }
      // 400: no QR yet. Keep the stored status.
    }

    if (status !== row.openwa_status) {
      // Service role: openwa_status is server-only (migration 066).
      const { error: updErr } = await supabaseAdmin()
        .from('whatsapp_config')
        .update({ openwa_status: status })
        .eq('id', row.id)
        .eq('account_id', accountId)
      if (updErr) console.error('[openwa/qr] status refresh failed:', updErr.message)
    }

    return NextResponse.json({ status, qr: status === 'ready' ? null : qr, phone: row.openwa_phone })
  } catch (error) {
    if (error instanceof UnauthorizedError || error instanceof ForbiddenError) {
      return toErrorResponse(error)
    }
    console.error('[openwa/qr] unexpected error:', error)
    return NextResponse.json({ error: t('common.internalServerError') }, { status: 500 })
  }
}
