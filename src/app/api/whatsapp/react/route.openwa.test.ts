import { beforeEach, describe, expect, it, vi } from 'vitest'

// Reactions on an OpenWA account go through the gateway by the stored
// OpenWA message id and never load Meta credentials.

const h = vi.hoisted(() => ({
  configRow: null as Record<string, unknown> | null,
  decrypt: vi.fn((v: string) => v),
  sendReactionMessage: vi.fn(async () => undefined),
  setBusinessReaction: vi.fn(async () => null),
  removeBusinessReaction: vi.fn(async () => null),
  client: {
    sendText: vi.fn(),
    sendMedia: vi.fn(),
    react: vi.fn(async () => undefined),
    typing: vi.fn(),
  },
}))

vi.mock('next/server', () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({
      body,
      status: init?.status ?? 200,
    }),
  },
}))

function supabaseFake() {
  return {
    from(table: string) {
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: () => builder,
        maybeSingle: async () => {
          if (table === 'messages') {
            return {
              data: { id: 'msg-1', message_id: 'owa-in-1', conversation_id: 'cv-1' },
              error: null,
            }
          }
          if (table === 'conversations') {
            return {
              data: {
                id: 'cv-1',
                account_id: 'acct-1',
                contact: { phone: '', wa_user_id: null, wa_lid: '999@lid' },
              },
              error: null,
            }
          }
          if (table === 'whatsapp_config') return { data: h.configRow, error: null }
          return { data: null, error: null }
        },
        single: async () => {
          throw new Error(`unexpected .single() on ${table} (Meta credential load)`)
        },
      }
      return builder
    },
  }
}

vi.mock('@/lib/auth/account', () => ({
  requireRole: async () => ({
    accountId: 'acct-1',
    userId: 'user-1',
    role: 'agent',
    supabase: supabaseFake(),
  }),
  toErrorResponse: (err: unknown) => ({
    body: { error: err instanceof Error ? err.message : 'error' },
    status: 500,
  }),
}))

vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: h.decrypt }))
vi.mock('@/lib/whatsapp/meta-api', () => ({ sendReactionMessage: h.sendReactionMessage }))
vi.mock('@/lib/inbox/business-reaction', () => ({
  setBusinessReaction: h.setBusinessReaction,
  removeBusinessReaction: h.removeBusinessReaction,
}))
vi.mock('@/lib/openwa/client', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createOpenwaClient: () => h.client,
}))

import { POST } from './route'
import { __resetRateLimitForTests } from '@/lib/rate-limit'

function post(body: Record<string, unknown>) {
  return POST(
    new Request('http://t/api/whatsapp/react', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  ) as unknown as Promise<{ status: number; body: Record<string, unknown> }>
}

beforeEach(() => {
  vi.clearAllMocks()
  __resetRateLimitForTests()
  h.configRow = { channel: 'openwa', openwa_session_id: 'sess-1', openwa_status: 'ready' }
})

describe('POST /api/whatsapp/react — OpenWA channel', () => {
  it('reacts through OpenWA with the stored message id and mirrors locally', async () => {
    const res = await post({ message_id: 'msg-1', emoji: '👍' })

    expect(res.status).toBe(200)
    expect(h.client.react).toHaveBeenCalledWith('sess-1', {
      chatId: '999@lid',
      messageId: 'owa-in-1',
      reaction: '👍',
    })
    expect(h.setBusinessReaction).toHaveBeenCalledTimes(1)
    expect(h.sendReactionMessage).not.toHaveBeenCalled()
    expect(h.decrypt).not.toHaveBeenCalled()
  })

  it('returns 409 when the OpenWA session is not connected', async () => {
    h.configRow = { channel: 'openwa', openwa_session_id: 'sess-1', openwa_status: 'qr' }
    const res = await post({ message_id: 'msg-1', emoji: '👍' })

    expect(res.status).toBe(409)
    expect(res.body.error).toBe('WhatsApp number is not connected')
    expect(h.client.react).not.toHaveBeenCalled()
    expect(h.setBusinessReaction).not.toHaveBeenCalled()
  })
})
