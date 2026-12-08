import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { decrypt } from '@/lib/whatsapp/encryption'
import { OpenwaError } from '@/lib/openwa/client'
import { createFakeSupabase } from '../webhook/fake-supabase.test-helper'

// Fixture ids local to this test.
const ACCOUNT = 'acc-connect-1'
const USER = 'user-connect-1'
const SITE = 'https://crm.test.example'

const h = vi.hoisted(() => ({
  db: null as unknown as ReturnType<typeof import('../webhook/fake-supabase.test-helper').createFakeSupabase>,
  // The browser-role client requireRole hands the route (migration 066 guard).
  userDb: null as unknown as ReturnType<typeof import('../webhook/fake-supabase.test-helper').createFakeSupabase>,
  tables: {} as Record<string, Record<string, unknown>[]>,
  role: 'admin' as string,
  requiredRoles: [] as string[],
  client: {} as Record<string, ReturnType<typeof vi.fn>>,
}))

vi.mock('@/lib/auth/account', () => {
  class UnauthorizedError extends Error {
    readonly status = 401 as const
  }
  class ForbiddenError extends Error {
    readonly status = 403 as const
  }
  const rank: Record<string, number> = { viewer: 0, agent: 1, admin: 2, owner: 3 }
  return {
    UnauthorizedError,
    ForbiddenError,
    requireRole: async (min: string) => {
      h.requiredRoles.push(min)
      if (rank[h.role] < rank[min]) throw new ForbiddenError('Insufficient role')
      return { supabase: h.userDb, accountId: ACCOUNT, userId: USER, role: h.role, account: { id: ACCOUNT, name: 'A' } }
    },
    toErrorResponse: (err: Error & { status?: number }) =>
      Response.json({ error: err.message }, { status: err.status ?? 500 }),
  }
})

vi.mock('@/lib/flows/admin-client', () => ({ supabaseAdmin: () => h.db }))

vi.mock('@/lib/openwa/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/openwa/client')>()
  return { ...actual, createOpenwaClient: () => h.client }
})

import { POST } from './route'
import { __resetRateLimitForTests } from '@/lib/rate-limit'

const ELEVEN_EVENTS = [
  'message.received',
  'message.sent',
  'message.ack',
  'message.failed',
  'message.reaction',
  'message.revoked',
  'session.status',
  'session.qr',
  'session.authenticated',
  'session.disconnected',
  'session.restriction',
]

function connect(body: unknown, headers: Record<string, string> = {}) {
  return POST(
    new Request('http://localhost/api/openwa/connect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    }),
  )
}

function makeClient() {
  return {
    createSession: vi.fn(async () => ({ id: 'sess-1' })),
    createWebhook: vi.fn(async () => ({ id: 'hook-1' })),
    startSession: vi.fn(async () => undefined),
    deleteSession: vi.fn(async () => undefined),
    deleteWebhook: vi.fn(async () => undefined),
    getQr: vi.fn(),
    requestPairingCode: vi.fn(),
    logout: vi.fn(),
  }
}

beforeEach(() => {
  __resetRateLimitForTests()
  h.tables = { whatsapp_config: [], openwa_session_secrets: [], conversations: [], broadcasts: [] }
  h.db = createFakeSupabase(h.tables)
  h.userDb = createFakeSupabase(h.tables, { role: 'authenticated' })
  h.role = 'admin'
  h.requiredRoles = []
  h.client = makeClient()
  vi.stubEnv('NEXT_PUBLIC_SITE_URL', SITE)
  vi.stubEnv('OPENWA_WEBHOOK_BASE_URL', '')
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('POST /api/openwa/connect', () => {
  it('connect without acceptRisk is 400', async () => {
    for (const body of [{}, { acceptRisk: false }, { acceptRisk: 'true' }]) {
      const res = await connect(body)
      expect(res.status).toBe(400)
    }
    expect(h.client.createSession).not.toHaveBeenCalled()
    expect(h.tables.whatsapp_config).toHaveLength(0)
  })

  it('connect creates session, webhook with the eleven events, encrypted secret, starts session', async () => {
    // A spoofed Host / forwarded host must not steer the webhook URL.
    const res = await connect({ acceptRisk: true }, { 'x-forwarded-host': 'evil.example', host: 'evil.example' })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ status: 'created' })

    expect(h.client.createSession).toHaveBeenCalledWith(`wacrm-${ACCOUNT}`)
    expect(h.client.createWebhook).toHaveBeenCalledTimes(1)
    const [sessionId, hook] = h.client.createWebhook.mock.calls[0] as [string, { url: string; events: string[]; secret: string }]
    expect(sessionId).toBe('sess-1')
    expect(hook.url).toBe(`${SITE}/api/openwa/webhook`)
    expect([...hook.events].sort()).toEqual([...ELEVEN_EVENTS].sort())
    expect(hook.secret).toMatch(/^[0-9a-f]{64}$/)

    const rows = h.tables.whatsapp_config
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      account_id: ACCOUNT,
      user_id: USER,
      channel: 'openwa',
      openwa_session_id: 'sess-1',
      openwa_webhook_id: 'hook-1',
      openwa_status: 'created',
    })
    // The secret never lands on the member-readable config row.
    expect(JSON.stringify(rows[0])).not.toContain(hook.secret)

    const secrets = h.tables.openwa_session_secrets
    expect(secrets).toHaveLength(1)
    expect(secrets[0].config_id).toBe(rows[0].id)
    expect(secrets[0].webhook_secret).not.toBe(hook.secret)
    expect(decrypt(secrets[0].webhook_secret as string)).toBe(hook.secret)

    expect(h.client.startSession).toHaveBeenCalledWith('sess-1')
    // Session first, then webhook, then start (the webhook must exist
    // before the session emits its first QR / status event).
    const order = (fn: ReturnType<typeof vi.fn>) => fn.mock.invocationCallOrder[0]
    expect(order(h.client.createSession)).toBeLessThan(order(h.client.createWebhook))
    expect(order(h.client.createWebhook)).toBeLessThan(order(h.client.startSession))
  })

  it('second connect reuses the existing session', async () => {
    await connect({ acceptRisk: true })
    h.client.createSession.mockClear()
    h.client.createWebhook.mockClear()

    const res = await connect({ acceptRisk: true })

    expect(res.status).toBe(200)
    expect(h.client.createSession).not.toHaveBeenCalled()
    expect(h.client.createWebhook).not.toHaveBeenCalled()
    expect(h.tables.whatsapp_config).toHaveLength(1)
    expect(h.tables.openwa_session_secrets).toHaveLength(1)
    expect(h.tables.whatsapp_config[0].openwa_session_id).toBe('sess-1')
  })

  it('restarts a stopped existing session instead of creating another', async () => {
    h.tables.whatsapp_config.push({
      id: 'cfg-1',
      account_id: ACCOUNT,
      channel: 'openwa',
      openwa_session_id: 'sess-old',
      openwa_status: 'failed',
    })
    // An OpenWA account keeps its channel, conversations or not.
    h.tables.conversations.push({ id: 'conv-1', account_id: ACCOUNT })

    const res = await connect({ acceptRisk: true })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ status: 'initializing' })
    expect(h.client.createSession).not.toHaveBeenCalled()
    expect(h.client.startSession).toHaveBeenCalledWith('sess-old')
    expect(h.tables.whatsapp_config[0].openwa_status).toBe('initializing')
  })

  it('connect refused when account has conversations on another channel', async () => {
    h.tables.whatsapp_config.push({
      id: 'cfg-meta',
      account_id: ACCOUNT,
      channel: 'meta',
      phone_number_id: '123',
      access_token: 'enc',
      status: 'connected',
    })
    h.tables.conversations.push({ id: 'conv-1', account_id: ACCOUNT })

    const res = await connect({ acceptRisk: true })

    expect(res.status).toBe(409)
    expect(h.client.createSession).not.toHaveBeenCalled()
    expect(h.tables.whatsapp_config[0]).toMatchObject({ channel: 'meta', phone_number_id: '123' })
  })

  it('connect refused when the account has conversations but no config row yet', async () => {
    h.tables.conversations.push({ id: 'conv-1', account_id: ACCOUNT })

    const res = await connect({ acceptRisk: true })

    expect(res.status).toBe(409)
    expect(h.client.createSession).not.toHaveBeenCalled()
  })

  it("ignores another account's conversations", async () => {
    h.tables.conversations.push({ id: 'conv-other', account_id: 'acc-other' })

    const res = await connect({ acceptRisk: true })

    expect(res.status).toBe(200)
  })

  it('switches a Meta row with no conversations to OpenWA and drops the Meta credentials', async () => {
    h.tables.whatsapp_config.push({
      id: 'cfg-meta',
      account_id: ACCOUNT,
      channel: 'meta',
      phone_number_id: '123',
      waba_id: '456',
      access_token: 'enc',
      verify_token: 'enc-v',
      status: 'connected',
    })

    const res = await connect({ acceptRisk: true })

    expect(res.status).toBe(200)
    expect(h.tables.whatsapp_config).toHaveLength(1)
    expect(h.tables.whatsapp_config[0]).toMatchObject({
      id: 'cfg-meta',
      channel: 'openwa',
      phone_number_id: null,
      waba_id: null,
      access_token: null,
      openwa_session_id: 'sess-1',
    })
  })

  describe('open broadcasts (a Meta campaign must not be picked up by the OpenWA cron)', () => {
    function metaRow() {
      h.tables.whatsapp_config.push({
        id: 'cfg-meta',
        account_id: ACCOUNT,
        channel: 'meta',
        phone_number_id: '123',
        access_token: 'enc',
        status: 'connected',
      })
    }

    it('switching to OpenWA is refused while a broadcast is sending', async () => {
      metaRow()
      // A capped Meta pass leaves the campaign `sending` with pending recipients.
      h.tables.broadcasts.push({ id: 'bc-meta', account_id: ACCOUNT, status: 'sending' })
      h.tables.broadcasts.push({ id: 'bc-other', account_id: 'acc-other', status: 'sending' })

      const res = await connect({ acceptRisk: true })

      expect(res.status).toBe(409)
      expect(await res.json()).toEqual({
        error: 'Finish or cancel running broadcasts before switching to OpenWA.',
        code: 'broadcasts_open',
      })
      expect(h.client.createSession).not.toHaveBeenCalled()
      expect(h.tables.whatsapp_config[0]).toMatchObject({ channel: 'meta', phone_number_id: '123' })

      // A scheduled one blocks too, also with no config row yet.
      h.tables.whatsapp_config.length = 0
      h.tables.broadcasts[0].status = 'scheduled'
      const scheduled = await connect({ acceptRisk: true })
      expect(scheduled.status).toBe(409)
      expect(h.client.createSession).not.toHaveBeenCalled()
    })

    it('switching to OpenWA is allowed once broadcasts are finished', async () => {
      metaRow()
      h.tables.broadcasts.push(
        { id: 'bc-sent', account_id: ACCOUNT, status: 'sent' },
        { id: 'bc-failed', account_id: ACCOUNT, status: 'failed' },
        // A saved draft has no recipients and nothing sends it on its own.
        { id: 'bc-draft', account_id: ACCOUNT, status: 'draft' },
        { id: 'bc-other', account_id: 'acc-other', status: 'sending' },
      )

      const res = await connect({ acceptRisk: true })

      expect(res.status).toBe(200)
      expect(h.tables.whatsapp_config[0]).toMatchObject({ channel: 'openwa', openwa_session_id: 'sess-1' })
    })
  })

  it('non-admin member gets 403', async () => {
    h.role = 'agent'

    const res = await connect({ acceptRisk: true })

    expect(res.status).toBe(403)
    expect(h.requiredRoles).toEqual(['admin'])
    expect(h.client.createSession).not.toHaveBeenCalled()
  })

  it('fails with a config error when NEXT_PUBLIC_SITE_URL is unset', async () => {
    vi.stubEnv('NEXT_PUBLIC_SITE_URL', '')

    const res = await connect({ acceptRisk: true }, { host: 'crm.real.example' })

    expect(res.status).toBe(500)
    const body = await res.json()
    expect(body.error).toMatch(/NEXT_PUBLIC_SITE_URL/)
    expect(h.client.createSession).not.toHaveBeenCalled()
    expect(h.tables.whatsapp_config).toHaveLength(0)
  })

  it('OPENWA_WEBHOOK_BASE_URL overrides the webhook base (compose: OpenWA reaches wacrm by service name)', async () => {
    vi.stubEnv('OPENWA_WEBHOOK_BASE_URL', 'http://wacrm:3000/')

    // Headers still never steer it.
    const res = await connect({ acceptRisk: true }, { 'x-forwarded-host': 'evil.example', host: 'evil.example' })

    expect(res.status).toBe(200)
    const [, hook] = h.client.createWebhook.mock.calls[0] as [string, { url: string }]
    expect(hook.url).toBe('http://wacrm:3000/api/openwa/webhook')
  })

  it('an invalid OPENWA_WEBHOOK_BASE_URL is a config error, not a silent fallback to NEXT_PUBLIC_SITE_URL', async () => {
    for (const bad of ['wacrm:3000', 'ftp://wacrm', 'not a url']) {
      vi.stubEnv('OPENWA_WEBHOOK_BASE_URL', bad)

      const res = await connect({ acceptRisk: true })

      expect(res.status).toBe(500)
      expect((await res.json()).error).toMatch(/OPENWA_WEBHOOK_BASE_URL/)
    }
    expect(h.client.createSession).not.toHaveBeenCalled()
    expect(h.tables.whatsapp_config).toHaveLength(0)
  })

  it('removes the new session when the webhook cannot be registered', async () => {
    h.client.createWebhook.mockRejectedValueOnce(new OpenwaError('bad url', 400))

    const res = await connect({ acceptRisk: true })

    expect(res.status).toBe(502)
    expect(h.client.deleteSession).toHaveBeenCalledWith('sess-1')
    expect(h.tables.whatsapp_config).toHaveLength(0)
    expect(h.tables.openwa_session_secrets).toHaveLength(0)
  })
})
