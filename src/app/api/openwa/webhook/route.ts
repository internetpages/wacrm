import { NextResponse, after } from 'next/server'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { decrypt } from '@/lib/whatsapp/encryption'
import { readCappedBody } from '@/lib/whatsapp/webhook-body'
import { verifyOpenwaSignature } from '@/lib/openwa/signature'
import {
  handleOpenwaAck,
  handleOpenwaEcho,
  handleOpenwaMessage,
  handleOpenwaReaction,
  handleOpenwaRevoked,
  handleOpenwaSession,
  type OpenwaConfig,
} from '@/lib/openwa/events'
import type { OpenwaMessagePayload } from '@/lib/openwa/normalize'

// The `after()` callback runs within this route's max duration. An
// inbound message can fetch omitted media from the gateway and mirror it
// to storage, so give it the same headroom as the Meta webhook. A
// `message.sent` echo waits ECHO_GRACE_MS (client timeout + 10 s = 25 s)
// before a few queries, well inside it.
export const maxDuration = 60

/**
 * OpenWA's delivery envelope (docs/06-api-specification.md §6.6):
 * `event`, `timestamp`, `sessionId`, `idempotencyKey`, `deliveryId` and the
 * event-specific `data`. The signature travels in `X-OpenWA-Signature`.
 */
interface OpenwaEnvelope {
  event: string
  timestamp?: string
  sessionId: string
  idempotencyKey?: string
  deliveryId?: string
  data: Record<string, unknown>
}

function parseEnvelope(raw: string): OpenwaEnvelope | null {
  let body: unknown
  try {
    body = JSON.parse(raw)
  } catch {
    return null
  }
  if (!body || typeof body !== 'object') return null
  const env = body as Partial<OpenwaEnvelope>
  if (typeof env.event !== 'string' || typeof env.sessionId !== 'string' || !env.sessionId) return null
  return { ...env, data: env.data && typeof env.data === 'object' ? env.data : {} } as OpenwaEnvelope
}

export async function POST(request: Request) {
  // Raw bytes first: the HMAC covers the body exactly as OpenWA sent it.
  const rawBody = await readCappedBody(request)
  if (rawBody === null) {
    console.warn('[openwa-webhook] rejected oversized payload')
    return NextResponse.json({ error: 'Payload too large' }, { status: 413 })
  }

  const envelope = parseEnvelope(rawBody)
  if (!envelope) return NextResponse.json({ error: 'Invalid payload' }, { status: 400 })

  // The session id is the only routing key: openwa_session_id is UNIQUE
  // (migration 061), so it names at most one account.
  const db = supabaseAdmin()
  const { data: configRow, error: configError } = await db
    .from('whatsapp_config')
    .select('id, account_id, user_id, openwa_session_id, openwa_phone')
    .eq('openwa_session_id', envelope.sessionId)
    .maybeSingle()
  if (configError) {
    // 500 so OpenWA retries once the database is back.
    console.error('[openwa-webhook] config lookup failed:', configError.message)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
  if (!configRow) {
    // Nothing to verify against (no secret), and nothing to deliver to. A
    // 200 stops OpenWA retrying a session that is not, or no longer, ours.
    return NextResponse.json({ status: 'ignored' }, { status: 200 })
  }
  const config = configRow as OpenwaConfig

  const secret = await loadWebhookSecret(config.id)
  const signature = request.headers.get('x-openwa-signature')
  if (!secret || !verifyOpenwaSignature(rawBody, signature, secret)) {
    console.warn('[openwa-webhook] rejected request with invalid signature for session', envelope.sessionId)
    return NextResponse.json({ error: 'Invalid signature' }, { status: 401 })
  }

  // Process after the response, as the Meta route does: OpenWA gets a fast
  // ack, and after() keeps the function alive until the work finishes.
  after(async () => {
    try {
      await dispatchOpenwaEvent(config, envelope)
    } catch (error) {
      console.error(`[openwa-webhook] error processing ${envelope.event}:`, error)
    }
  })

  return NextResponse.json({ status: 'received' }, { status: 200 })
}

/** The session's webhook secret (openwa_session_secrets, service role only), decrypted. */
async function loadWebhookSecret(configId: string): Promise<string | null> {
  const { data, error } = await supabaseAdmin()
    .from('openwa_session_secrets')
    .select('webhook_secret')
    .eq('config_id', configId)
    .maybeSingle()
  if (error || !data) {
    console.error('[openwa-webhook] webhook secret unavailable for config', configId, error?.message ?? '')
    return null
  }
  try {
    return decrypt((data as { webhook_secret: string }).webhook_secret)
  } catch {
    console.error('[openwa-webhook] webhook secret could not be decrypted for config', configId)
    return null
  }
}

async function dispatchOpenwaEvent(config: OpenwaConfig, envelope: OpenwaEnvelope): Promise<void> {
  const data = envelope.data
  switch (envelope.event) {
    case 'message.received':
      return handleOpenwaMessage(config, data as unknown as OpenwaMessagePayload)
    case 'message.sent':
      // Echo of a message this session sent: ours, or typed on the phone.
      await handleOpenwaEcho(config, data as unknown as OpenwaMessagePayload)
      return
    case 'message.ack':
      return handleOpenwaAck(config, data)
    case 'message.reaction':
      return handleOpenwaReaction(config, data)
    case 'message.revoked':
      return handleOpenwaRevoked(config, data)
    case 'session.status':
    case 'session.authenticated':
    case 'session.disconnected':
    case 'session.restriction':
      return handleOpenwaSession(config, envelope.event, data)
    default:
      // session.qr, message.failed and the rest: acknowledged, not used.
      return
  }
}
