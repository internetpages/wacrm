import { beforeEach, describe, expect, it, vi } from 'vitest'

// Fixture ids local to this test.
const ACCOUNT = 'acc-bcast-route-openwa'

const h = vi.hoisted(() => ({
  decrypt: vi.fn(() => 'plain-meta-token'),
  sendTemplateMessage: vi.fn(),
}))

vi.mock('@/lib/auth/account', () => ({
  requireRole: async () => ({
    accountId: ACCOUNT,
    userId: 'user-bcast-route-openwa',
    role: 'agent',
    supabase: {
      from: () => {
        const b: Record<string, unknown> = {}
        b.select = () => b
        b.eq = () => b
        b.single = async () => ({
          data: { account_id: ACCOUNT, channel: 'openwa', openwa_session_id: 'sess-x', access_token: 'enc-leftover' },
          error: null,
        })
        return b
      },
    },
  }),
  toErrorResponse: () => Response.json({ error: 'x' }, { status: 500 }),
}))
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: h.decrypt }))
vi.mock('@/lib/whatsapp/meta-api', () => ({ sendTemplateMessage: h.sendTemplateMessage }))

import { POST } from './route'
import { __resetRateLimitForTests } from '@/lib/rate-limit'

beforeEach(() => {
  __resetRateLimitForTests()
})

describe('POST /api/whatsapp/broadcast on an OpenWA account', () => {
  it('refuses the browser send loop without decrypting Meta credentials', async () => {
    const res = await POST(
      new Request('http://localhost/api/whatsapp/broadcast', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ recipients: [{ phone: '+15550001111', params: [] }], template_name: 'promo' }),
      }),
    )

    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ code: 'openwa_server_delivery' })
    expect(h.decrypt).not.toHaveBeenCalled()
    expect(h.sendTemplateMessage).not.toHaveBeenCalled()
  })
})
