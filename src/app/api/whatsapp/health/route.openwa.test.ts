import { describe, expect, it, vi } from 'vitest'

// Fixture ids local to this test.
const ACCOUNT = 'acc-health-openwa'

const getPhoneNumberHealth = vi.fn()

vi.mock('@/lib/auth/account', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/account')>('@/lib/auth/account')
  return {
    ...actual,
    getCurrentAccount: vi.fn(async () => ({
      userId: 'user-health-openwa',
      accountId: ACCOUNT,
      role: 'viewer',
      account: { id: ACCOUNT, name: 'Acme' },
      supabase: {
        from: () => {
          const b: Record<string, unknown> = {}
          b.select = () => b
          b.eq = () => b
          b.maybeSingle = async () => ({
            data: { channel: 'openwa', phone_number_id: null, access_token: null, status: 'disconnected' },
            error: null,
          })
          return b
        },
      },
    })),
  }
})

vi.mock('@/lib/whatsapp/meta-api', () => ({
  getPhoneNumberHealth: (args: unknown) => getPhoneNumberHealth(args),
}))

import { GET } from './route'

describe('GET /api/whatsapp/health on an OpenWA account', () => {
  it('has no Meta phone health to report: 204, no Meta call', async () => {
    const res = await GET()

    expect(res.status).toBe(204)
    expect(getPhoneNumberHealth).not.toHaveBeenCalled()
  })
})
