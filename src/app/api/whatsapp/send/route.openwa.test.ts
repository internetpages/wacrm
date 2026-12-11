import { beforeEach, describe, expect, it, vi } from 'vitest'

// Fixture ids local to this test.
const ACCOUNT = 'acc-send-openwa'
const CONVERSATION = 'conv-send-openwa'

const h = vi.hoisted(() => ({ sendMessageToConversation: vi.fn() }))

vi.mock('@/lib/auth/account', () => ({
  requireRole: async () => ({
    accountId: ACCOUNT,
    userId: 'user-send-openwa',
    role: 'agent',
    supabase: {
      from: () => {
        const b: Record<string, unknown> = {}
        b.select = () => b
        b.eq = () => b
        b.single = async () => ({ data: { id: CONVERSATION }, error: null })
        return b
      },
    },
  }),
  toErrorResponse: () => Response.json({ error: 'x' }, { status: 500 }),
}))

vi.mock('@/lib/whatsapp/send-message', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/whatsapp/send-message')>()
  return { ...actual, sendMessageToConversation: h.sendMessageToConversation }
})

import { POST } from './route'
import { SendMessageError } from '@/lib/whatsapp/send-message'
import { __resetRateLimitForTests } from '@/lib/rate-limit'

function send() {
  return POST(
    new Request('http://localhost/api/whatsapp/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversation_id: CONVERSATION, message_type: 'text', content_text: 'hi' }),
    }),
  )
}

beforeEach(() => {
  __resetRateLimitForTests()
})

describe('POST /api/whatsapp/send when the OpenWA number is not connected', () => {
  it('passes the not_connected code through so the inbox can show the reconnect banner', async () => {
    h.sendMessageToConversation.mockRejectedValueOnce(
      new SendMessageError('not_connected', 'WhatsApp number is not connected', 409),
    )

    const res = await send()

    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ code: 'not_connected' })
  })

  it('keeps every other send error shape unchanged ({ error } only)', async () => {
    h.sendMessageToConversation.mockRejectedValueOnce(new SendMessageError('meta_error', 'Meta said no', 502))

    const res = await send()

    expect(res.status).toBe(502)
    expect(await res.json()).toEqual({ error: 'Meta said no' })
  })
})
