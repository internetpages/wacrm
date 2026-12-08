import { randomBytes } from 'node:crypto'
import { NextResponse } from 'next/server'
import {
  ForbiddenError,
  UnauthorizedError,
  requireRole,
  toErrorResponse,
} from '@/lib/auth/account'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { createOpenwaClient, OpenwaError, type OpenwaClient } from '@/lib/openwa/client'
import {
  OPENWA_WEBHOOK_EVENTS,
  openwaSessionName,
  openwaWebhookBase,
  openwaWebhookUrl,
} from '@/lib/openwa/session-admin'
import { encrypt } from '@/lib/whatsapp/encryption'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { getT } from '@/lib/i18n/translate'

/** Broadcast statuses that still have sending ahead of them (see the switch guard). */
const OPEN_BROADCAST_STATUSES = ['scheduled', 'sending']

const t = getT('Api')

interface ExistingConfig {
  id: string
  channel: string | null
  openwa_session_id: string | null
  openwa_status: string | null
}

/** Best-effort cleanup of a half-built session; the original error wins. */
async function discardSession(client: OpenwaClient, sessionId: string, webhookId: string | null) {
  if (webhookId) {
    await client.deleteWebhook(sessionId, webhookId).catch((err) => {
      console.error('[openwa/connect] cleanup deleteWebhook failed:', err instanceof Error ? err.message : err)
    })
  }
  await client.deleteSession(sessionId).catch((err) => {
    console.error('[openwa/connect] cleanup deleteSession failed:', err instanceof Error ? err.message : err)
  })
}

function gatewayFailure(step: string, err: unknown) {
  const status = err instanceof OpenwaError ? err.status : null
  console.error(`[openwa/connect] ${step} failed:`, status, err instanceof Error ? err.message : err)
  return NextResponse.json({ error: t('openwa.gatewayFailed') }, { status: 502 })
}

/**
 * POST /api/openwa/connect  body { acceptRisk: true }
 *
 * Connects the account's WhatsApp number through OpenWA (QR login):
 * creates the session `wacrm-<accountId>`, registers the webhook with a
 * fresh 32-byte secret, stores the config row (channel 'openwa', status
 * 'created') and the encrypted secret, then starts the session. The UI then
 * polls GET /api/openwa/qr.
 *
 * Idempotent: an account that already has an OpenWA session reuses it (no
 * second session or webhook). An account may switch channel only while it
 * has no conversations (spec 5.2), so a Meta account with conversations,
 * or any account with conversations and no OpenWA row, gets 409.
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
    if (!body || typeof body !== 'object' || (body as { acceptRisk?: unknown }).acceptRisk !== true) {
      return NextResponse.json({ error: t('openwa.acceptRiskRequired') }, { status: 400 })
    }

    const webhookBase = openwaWebhookBase()
    const webhookUrl = openwaWebhookUrl(webhookBase.value)
    if (!webhookUrl) {
      console.error(`[openwa/connect] ${webhookBase.name} is unset or invalid; refusing to register a webhook`)
      return NextResponse.json({ error: t('openwa.siteUrlMissing', { name: webhookBase.name }) }, { status: 500 })
    }

    const { data: existingRow, error: existingErr } = await supabase
      .from('whatsapp_config')
      .select('id, channel, openwa_session_id, openwa_status')
      .eq('account_id', accountId)
      .maybeSingle()
    if (existingErr) {
      console.error('[openwa/connect] config lookup failed:', existingErr.message)
      return NextResponse.json({ error: t('openwa.saveFailed') }, { status: 500 })
    }
    const existing = existingRow as ExistingConfig | null
    const alreadyOpenwa = existing?.channel === 'openwa'

    let client: OpenwaClient
    try {
      client = createOpenwaClient()
    } catch (err) {
      console.error('[openwa/connect] gateway not configured:', err instanceof Error ? err.message : err)
      return NextResponse.json({ error: t('openwa.gatewayNotConfigured') }, { status: 500 })
    }

    // Reuse: the account already has a session on the gateway.
    if (alreadyOpenwa && existing?.openwa_session_id) {
      let status = existing.openwa_status ?? 'created'
      if (status !== 'ready') {
        // A stopped or failed session needs another start to show a QR.
        // An already-running session may refuse; that is fine here.
        const restarted = await client.startSession(existing.openwa_session_id).then(
          () => true,
          (err) => {
            console.warn('[openwa/connect] restart of existing session refused:', err instanceof Error ? err.message : err)
            return false
          },
        )
        if (restarted && status !== 'created') {
          status = 'initializing'
          const { error: updErr } = await supabaseAdmin()
            .from('whatsapp_config')
            .update({ openwa_status: status })
            .eq('id', existing.id)
            .eq('account_id', accountId)
          if (updErr) console.error('[openwa/connect] status update failed:', updErr.message)
        }
      }
      return NextResponse.json({ status })
    }

    // Changing channel (Meta row, or no row yet) needs an empty inbox.
    if (!alreadyOpenwa) {
      const { data: convs, error: convErr } = await supabaseAdmin()
        .from('conversations')
        .select('id')
        .eq('account_id', accountId)
        .limit(1)
      if (convErr) {
        console.error('[openwa/connect] conversation check failed:', convErr.message)
        return NextResponse.json({ error: t('openwa.saveFailed') }, { status: 500 })
      }
      if (convs && convs.length > 0) {
        return NextResponse.json({ error: t('openwa.channelLocked') }, { status: 409 })
      }

      // Nor may a broadcast still be open: Meta broadcast delivery writes no
      // conversations, and a capped Meta campaign stays `sending` with
      // pending recipients, which the OpenWA cron would otherwise pick up
      // and send over OpenWA (broadcast-reconcile.ts). Statuses (001):
      // draft | scheduled | sending | sent | failed. A draft has no
      // recipients and nothing sends it on its own, so it does not block.
      const { data: open, error: openErr } = await supabaseAdmin()
        .from('broadcasts')
        .select('id')
        .eq('account_id', accountId)
        .in('status', OPEN_BROADCAST_STATUSES)
        .limit(1)
      if (openErr) {
        console.error('[openwa/connect] broadcast check failed:', openErr.message)
        return NextResponse.json({ error: t('openwa.saveFailed') }, { status: 500 })
      }
      if (open && open.length > 0) {
        return NextResponse.json({ error: t('openwa.broadcastsOpen'), code: 'broadcasts_open' }, { status: 409 })
      }
    }

    let sessionId: string
    try {
      sessionId = (await client.createSession(openwaSessionName(accountId))).id
    } catch (err) {
      return gatewayFailure('createSession', err)
    }

    const secret = randomBytes(32).toString('hex')
    let webhookId: string
    try {
      webhookId = (
        await client.createWebhook(sessionId, { url: webhookUrl, events: [...OPENWA_WEBHOOK_EVENTS], secret })
      ).id
    } catch (err) {
      await discardSession(client, sessionId, null)
      return gatewayFailure('createWebhook', err)
    }

    // Written with the service role: channel and the openwa_* columns are
    // server-only (migration 066), the browser-role client cannot set them.
    const openwaColumns = {
      channel: 'openwa',
      openwa_session_id: sessionId,
      openwa_webhook_id: webhookId,
      openwa_status: 'created',
      openwa_phone: null,
      updated_at: new Date().toISOString(),
    }

    let configId: string
    if (existing) {
      // A Meta row switching over drops its Meta credentials, so the Meta
      // webhook (keyed on phone_number_id) can no longer route to it.
      const metaReset = alreadyOpenwa
        ? {}
        : {
            phone_number_id: null,
            waba_id: null,
            access_token: null,
            verify_token: null,
            status: 'disconnected',
            connected_at: null,
            registered_at: null,
            subscribed_apps_at: null,
            last_registration_error: null,
          }
      const { error: updErr } = await supabaseAdmin()
        .from('whatsapp_config')
        .update({ ...openwaColumns, ...metaReset })
        .eq('id', existing.id)
        .eq('account_id', accountId)
      if (updErr) {
        console.error('[openwa/connect] config update failed:', updErr.message)
        await discardSession(client, sessionId, webhookId)
        return NextResponse.json({ error: t('openwa.saveFailed') }, { status: 500 })
      }
      configId = existing.id
    } else {
      const { data: inserted, error: insErr } = await supabaseAdmin()
        .from('whatsapp_config')
        .insert({ account_id: accountId, user_id: userId, status: 'disconnected', ...openwaColumns })
        .select('id')
        .single()
      if (insErr || !inserted) {
        console.error('[openwa/connect] config insert failed:', insErr?.message)
        await discardSession(client, sessionId, webhookId)
        return NextResponse.json({ error: t('openwa.saveFailed') }, { status: 500 })
      }
      configId = (inserted as { id: string }).id
    }

    // Service role: openwa_session_secrets has RLS on and no policies.
    const { error: secretErr } = await supabaseAdmin()
      .from('openwa_session_secrets')
      .upsert({ config_id: configId, webhook_secret: encrypt(secret) }, { onConflict: 'config_id' })
    if (secretErr) {
      console.error('[openwa/connect] secret store failed:', secretErr.message)
      // Without the secret every webhook would fail verification: undo the
      // session and unlink it so the next connect starts clean.
      await discardSession(client, sessionId, webhookId)
      await supabaseAdmin()
        .from('whatsapp_config')
        .update({ openwa_session_id: null, openwa_webhook_id: null, openwa_status: 'failed' })
        .eq('id', configId)
        .eq('account_id', accountId)
      return NextResponse.json({ error: t('openwa.saveFailed') }, { status: 500 })
    }

    try {
      await client.startSession(sessionId)
    } catch (err) {
      // Row and secret are stored: a retry reuses the session and starts it.
      return gatewayFailure('startSession', err)
    }

    return NextResponse.json({ status: 'created' })
  } catch (error) {
    if (error instanceof UnauthorizedError || error instanceof ForbiddenError) {
      return toErrorResponse(error)
    }
    console.error('[openwa/connect] unexpected error:', error)
    return NextResponse.json({ error: t('common.internalServerError') }, { status: 500 })
  }
}
