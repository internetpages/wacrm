import { beforeEach, describe, expect, it, vi } from 'vitest'

// Fixture ids local to this test.
const ACCOUNT = 'acc-config-openwa'

const h = vi.hoisted(() => ({
  writes: [] as { kind: string; row: Record<string, unknown> }[],
  stored: null as Record<string, unknown> | null,
}))

function makeSupabaseMock() {
  function builder(table: string) {
    const result = () => {
      switch (table) {
        case 'profiles':
          return { data: { account_id: ACCOUNT, account_role: 'admin' }, error: null }
        case 'accounts':
          return { data: { id: ACCOUNT, name: 'Acme' }, error: null }
        case 'whatsapp_config':
          return { data: h.stored, error: null }
        default:
          return { data: null, error: null }
      }
    }
    const b: Record<string, unknown> = {}
    for (const m of ['select', 'eq', 'neq']) b[m] = vi.fn(() => b)
    for (const kind of ['insert', 'update', 'delete']) {
      b[kind] = vi.fn((row: Record<string, unknown>) => {
        h.writes.push({ kind, row })
        return b
      })
    }
    b.single = vi.fn(async () => result())
    b.maybeSingle = vi.fn(async () => result())
    b.then = (resolve: (v: unknown) => unknown) => resolve({ data: null, error: null })
    return b
  }
  return {
    auth: { getUser: vi.fn(async () => ({ data: { user: { id: 'user-config-openwa' } }, error: null })) },
    from: vi.fn((table: string) => builder(table)),
  }
}

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => makeSupabaseMock()) }))
vi.mock('@supabase/supabase-js', () => ({
  createClient: vi.fn(() => ({
    from: vi.fn(() => {
      const b: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'neq']) b[m] = vi.fn(() => b)
      b.maybeSingle = vi.fn(async () => ({ data: null, error: null }))
      return b
    }),
  })),
}))
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: vi.fn(() => 'plain'), encrypt: vi.fn(() => 'enc') }))

const meta = vi.hoisted(() => ({
  verifyPhoneNumber: vi.fn(async () => ({ id: '111222333' })),
  listWabaPhoneNumbers: vi.fn(async () => [{ id: '111222333' }]),
  registerPhoneNumber: vi.fn(async () => ({ success: true })),
  subscribeWabaToApp: vi.fn(async () => ({ success: true })),
  getSubscribedApps: vi.fn(async () => []),
}))
vi.mock('@/lib/whatsapp/meta-api', () => meta)

import { POST } from './route'
import { __resetRateLimitForTests } from '@/lib/rate-limit'

beforeEach(() => {
  __resetRateLimitForTests()
  h.writes.length = 0
  h.stored = {
    id: 'cfg-openwa',
    channel: 'openwa',
    phone_number_id: null,
    access_token: null,
    openwa_session_id: 'sess-1',
    openwa_status: 'ready',
    status: 'disconnected',
  }
})

describe('POST /api/whatsapp/config on an OpenWA account', () => {
  it('refuses with 409 channelLocked before any Meta call or write', async () => {
    const res = await POST(
      new Request('http://localhost/api/whatsapp/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone_number_id: '111222333', waba_id: '444555666', access_token: 'tok' }),
      }),
    )

    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error).toMatch(/channel/i)
    for (const fn of Object.values(meta)) expect(fn).not.toHaveBeenCalled()
    expect(h.writes).toHaveLength(0)
  })
})
