import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeSupabase } from '@/app/api/openwa/webhook/fake-supabase.test-helper'

// Spec 5.2: an account may change WhatsApp channel in either direction
// while it is idle. Saving Meta credentials on an OpenWA account is the
// switch back: allowed only with no conversations, no scheduled/sending
// broadcast and the OpenWA session disconnected or deleted. The route's
// own client is the browser-role fake (migration 066 refuses channel /
// openwa_* writes from it); the service-role client is a second fake over
// the same tables.

// Fixture ids local to this test.
const ACCOUNT = 'acc-switch-back'
const USER = 'user-switch-back'

const h = vi.hoisted(() => ({
  tables: {} as Record<string, Record<string, unknown>[]>,
  userDb: null as unknown,
  adminDb: null as unknown,
  client: {} as Record<string, ReturnType<typeof vi.fn>>,
}))

vi.mock('@/lib/auth/account', () => {
  class UnauthorizedError extends Error {
    readonly status = 401 as const
  }
  class ForbiddenError extends Error {
    readonly status = 403 as const
  }
  return {
    UnauthorizedError,
    ForbiddenError,
    requireRole: async () => ({ supabase: h.userDb, accountId: ACCOUNT, userId: USER, role: 'admin' }),
    toErrorResponse: (err: Error & { status?: number }) =>
      Response.json({ error: err.message }, { status: err.status ?? 500 }),
  }
})
// The route caches its service-role client; delegate to the current test's fake.
vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({ from: (table: string) => (h.adminDb as { from: (t: string) => unknown }).from(table) }),
}))
vi.mock('@/lib/flows/admin-client', () => ({ supabaseAdmin: () => h.adminDb }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => h.userDb }))
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: vi.fn(() => 'plain'), encrypt: vi.fn((v: string) => `enc:${v}`) }))

const meta = vi.hoisted(() => ({
  verifyPhoneNumber: vi.fn(async () => ({ id: '111222333' })),
  listWabaPhoneNumbers: vi.fn(async () => [{ id: '111222333' }]),
  registerPhoneNumber: vi.fn(async () => ({ success: true })),
  subscribeWabaToApp: vi.fn(async () => ({ success: true })),
  getSubscribedApps: vi.fn(async () => []),
}))
vi.mock('@/lib/whatsapp/meta-api', () => meta)
vi.mock('@/lib/openwa/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/openwa/client')>()
  return { ...actual, createOpenwaClient: () => h.client }
})

import { POST } from './route'
import { __resetRateLimitForTests } from '@/lib/rate-limit'

function saveMeta() {
  return POST(
    new Request('http://localhost/api/whatsapp/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone_number_id: '111222333', waba_id: '444555666', access_token: 'tok' }),
    }),
  )
}

function openwaRow(over: Record<string, unknown> = {}) {
  return {
    id: 'cfg-1',
    account_id: ACCOUNT,
    user_id: USER,
    channel: 'openwa',
    phone_number_id: null,
    access_token: null,
    status: 'disconnected',
    openwa_session_id: null,
    openwa_webhook_id: null,
    openwa_status: 'disconnected',
    openwa_phone: null,
    ...over,
  }
}

function expectNoMetaCall() {
  for (const fn of Object.values(meta)) expect(fn).not.toHaveBeenCalled()
}

beforeEach(() => {
  __resetRateLimitForTests()
  vi.clearAllMocks()
  h.tables = {
    whatsapp_config: [openwaRow()],
    openwa_session_secrets: [{ config_id: 'cfg-1', webhook_secret: 'enc-secret' }],
    conversations: [],
    broadcasts: [],
  }
  h.userDb = createFakeSupabase(h.tables, { role: 'authenticated' })
  h.adminDb = createFakeSupabase(h.tables)
  h.client = {
    deleteWebhook: vi.fn(async () => undefined),
    deleteSession: vi.fn(async () => undefined),
  }
})

describe('POST /api/whatsapp/config: switching an OpenWA account back to Meta', () => {
  it('switching back to Meta is allowed on an idle disconnected OpenWA account', async () => {
    const res = await saveMeta()

    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ success: true, saved: true })
    expect(h.tables.whatsapp_config).toHaveLength(1)
    expect(h.tables.whatsapp_config[0]).toMatchObject({
      channel: 'meta',
      phone_number_id: '111222333',
      waba_id: '444555666',
      access_token: 'enc:tok',
      status: 'connected',
      openwa_session_id: null,
      openwa_webhook_id: null,
      openwa_status: null,
      openwa_phone: null,
    })
    expect(h.tables.openwa_session_secrets).toHaveLength(0)
    // Disconnect already removed the session: nothing left on the gateway.
    expect(h.client.deleteSession).not.toHaveBeenCalled()
  })

  it('switching back removes a disconnected session still on the gateway, best effort', async () => {
    h.tables.whatsapp_config[0] = openwaRow({ openwa_session_id: 'sess-1', openwa_webhook_id: 'hook-1' })
    h.client.deleteSession.mockRejectedValueOnce(new Error('gateway down'))

    const res = await saveMeta()

    expect(res.status).toBe(200)
    expect(h.client.deleteWebhook).toHaveBeenCalledWith('sess-1', 'hook-1')
    expect(h.client.deleteSession).toHaveBeenCalledWith('sess-1')
    expect(h.tables.whatsapp_config[0]).toMatchObject({ channel: 'meta', openwa_session_id: null })
  })

  it('switching back is refused while conversations exist', async () => {
    h.tables.conversations.push({ id: 'conv-1', account_id: ACCOUNT })

    const res = await saveMeta()

    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ code: 'conversations_exist' })
    expectNoMetaCall()
    expect(h.tables.whatsapp_config[0]).toMatchObject({ channel: 'openwa' })
    expect(h.tables.openwa_session_secrets).toHaveLength(1)
  })

  it('switching back is refused while a broadcast is sending', async () => {
    h.tables.broadcasts.push({ id: 'bc-1', account_id: ACCOUNT, status: 'sending' })

    const res = await saveMeta()

    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ code: 'broadcasts_open' })
    expectNoMetaCall()
    expect(h.tables.whatsapp_config[0]).toMatchObject({ channel: 'openwa' })
  })

  it('switching back is refused while the OpenWA session is still connected', async () => {
    h.tables.whatsapp_config[0] = openwaRow({ openwa_session_id: 'sess-1', openwa_status: 'ready' })

    const res = await saveMeta()

    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ code: 'openwa_session_active' })
    expectNoMetaCall()
    expect(h.client.deleteSession).not.toHaveBeenCalled()
  })

  it("another account's conversations and finished broadcasts do not block the switch", async () => {
    h.tables.conversations.push({ id: 'conv-x', account_id: 'acc-other' })
    h.tables.broadcasts.push({ id: 'bc-1', account_id: ACCOUNT, status: 'sent' })

    expect((await saveMeta()).status).toBe(200)
  })
})

describe('POST /api/whatsapp/config on a Meta account (migration 066 compatibility)', () => {
  it('a Meta row is still updated through the browser-role client', async () => {
    h.tables.whatsapp_config[0] = {
      id: 'cfg-1',
      account_id: ACCOUNT,
      channel: 'meta',
      phone_number_id: '111222333',
      access_token: 'enc:old',
      status: 'connected',
      registered_at: '2026-01-01T00:00:00Z',
    }

    const res = await saveMeta()

    expect(res.status).toBe(200)
    expect(h.tables.whatsapp_config[0]).toMatchObject({ channel: 'meta', access_token: 'enc:tok' })
  })

  it('a first Meta save inserts a plain Meta row through the browser-role client', async () => {
    h.tables.whatsapp_config.length = 0

    const res = await saveMeta()

    expect(res.status).toBe(200)
    expect(h.tables.whatsapp_config).toHaveLength(1)
    expect(h.tables.whatsapp_config[0]).toMatchObject({ account_id: ACCOUNT, phone_number_id: '111222333' })
  })
})
