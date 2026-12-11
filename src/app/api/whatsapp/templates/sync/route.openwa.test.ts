import { beforeEach, describe, expect, it, vi } from 'vitest'

// Fixture ids local to this test.
const ACCOUNT = 'acc-sync-openwa'

const h = vi.hoisted(() => ({ decrypt: vi.fn(() => 'token'), fetch: vi.fn() }))

function makeSupabaseMock() {
  function builder(table: string) {
    const result = () => {
      switch (table) {
        case 'profiles':
          return { data: { account_id: ACCOUNT, account_role: 'admin' }, error: null }
        case 'accounts':
          return { data: { id: ACCOUNT, name: 'Acme' }, error: null }
        case 'whatsapp_config':
          return { data: { channel: 'openwa', waba_id: null, access_token: null }, error: null }
        default:
          return { data: null, error: null }
      }
    }
    const b: Record<string, unknown> = {}
    b.select = vi.fn(() => b)
    b.eq = vi.fn(() => b)
    b.single = vi.fn(async () => result())
    b.maybeSingle = vi.fn(async () => result())
    return b
  }
  return {
    auth: { getUser: vi.fn(async () => ({ data: { user: { id: 'u' } }, error: null })) },
    from: vi.fn((table: string) => builder(table)),
  }
}

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => makeSupabaseMock()) }))
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: h.decrypt }))

import { POST } from './route'
import { __resetRateLimitForTests } from '@/lib/rate-limit'

beforeEach(() => {
  __resetRateLimitForTests()
  vi.stubGlobal('fetch', h.fetch)
})

describe('POST /api/whatsapp/templates/sync on an OpenWA account', () => {
  it('is refused as Meta-only, without touching Meta', async () => {
    const res = await POST()

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error).toMatch(/QR/)
    expect(h.fetch).not.toHaveBeenCalled()
    expect(h.decrypt).not.toHaveBeenCalled()
  })
})
