import { NextResponse } from 'next/server'
import {
  ForbiddenError,
  UnauthorizedError,
  requireRole,
  toErrorResponse,
} from '@/lib/auth/account'
import { createOpenwaClient } from '@/lib/openwa/client'
import { normalizePairingPhone } from '@/lib/openwa/session-admin'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { getT } from '@/lib/i18n/translate'

const t = getT('Api')

/**
 * POST /api/openwa/pairing-code  body { phone } → { code }
 *
 * The alternative to scanning the QR: WhatsApp on the phone accepts an
 * 8-character code under Linked devices → Link with phone number.
 */
export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('admin')

    const limit = checkRateLimit(`whatsapp-admin:${userId}`, RATE_LIMITS.whatsappAdmin)
    if (!limit.success) return rateLimitResponse(limit)

    let body: unknown = null
    try {
      body = await request.json()
    } catch {
      body = null
    }
    const phone = normalizePairingPhone(
      body && typeof body === 'object' ? (body as { phone?: unknown }).phone : undefined,
    )
    if (!phone) {
      return NextResponse.json({ error: t('openwa.phoneInvalid') }, { status: 400 })
    }

    const { data, error } = await supabase
      .from('whatsapp_config')
      .select('channel, openwa_session_id')
      .eq('account_id', accountId)
      .maybeSingle()
    if (error) {
      console.error('[openwa/pairing-code] config lookup failed:', error.message)
      return NextResponse.json({ error: t('common.internalServerError') }, { status: 500 })
    }
    const row = data as { channel: string | null; openwa_session_id: string | null } | null
    if (!row || row.channel !== 'openwa' || !row.openwa_session_id) {
      return NextResponse.json({ error: t('openwa.notConnected') }, { status: 409 })
    }

    let client
    try {
      client = createOpenwaClient()
    } catch (err) {
      console.error('[openwa/pairing-code] gateway not configured:', err instanceof Error ? err.message : err)
      return NextResponse.json({ error: t('openwa.gatewayNotConfigured') }, { status: 500 })
    }

    try {
      const { code } = await client.requestPairingCode(row.openwa_session_id, phone)
      return NextResponse.json({ code })
    } catch (err) {
      console.error('[openwa/pairing-code] request failed:', err instanceof Error ? err.message : err)
      return NextResponse.json({ error: t('openwa.gatewayFailed') }, { status: 502 })
    }
  } catch (error) {
    if (error instanceof UnauthorizedError || error instanceof ForbiddenError) {
      return toErrorResponse(error)
    }
    console.error('[openwa/pairing-code] unexpected error:', error)
    return NextResponse.json({ error: t('common.internalServerError') }, { status: 500 })
  }
}
