import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeSupabase } from '../webhook/fake-supabase.test-helper'

// Fixture ids local to this test.
const ACCOUNT = 'acc-pair-1'

const h = vi.hoisted(() => ({
  db: null as unknown as ReturnType<typeof import('../webhook/fake-supabase.test-helper').createFakeSupabase>,
  // The browser-role client requireRole hands the route (migration 066 guard).
  userDb: null as unknown as ReturnType<typeof import('../webhook/fake-supabase.test-helper').createFakeSupabase>,
  tables: {} as Record<string, Record<string, unknown>[]>,
  role: 'admin' as string,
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
    requireRole: async (min: string) => {
      if (min !== 'admin' || h.role !== 'admin') throw new ForbiddenError('Insufficient role')
      return { supabase: h.userDb, accountId: ACCOUNT, userId: 'u', role: h.role, account: { id: ACCOUNT, name: 'A' } }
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

function pair(body: unknown) {
  return POST(
    new Request('http://localhost/api/openwa/pairing-code', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
}

beforeEach(() => {
  __resetRateLimitForTests()
  h.tables = {
    whatsapp_config: [{ id: 'cfg-1', account_id: ACCOUNT, channel: 'openwa', openwa_session_id: 'sess-1', openwa_status: 'qr_ready' }],
  }
  h.db = createFakeSupabase(h.tables)
  h.userDb = createFakeSupabase(h.tables, { role: 'authenticated' })
  h.role = 'admin'
  h.client = { requestPairingCode: vi.fn(async () => ({ code: 'ABCD-1234' })) }
})

describe('POST /api/openwa/pairing-code', () => {
  it('returns the pairing code for the number, digits only', async () => {
    const res = await pair({ phone: '+1 (555) 000-1111' })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ code: 'ABCD-1234' })
    expect(h.client.requestPairingCode).toHaveBeenCalledWith('sess-1', '15550001111')
  })

  it('rejects a missing or implausible number', async () => {
    for (const body of [{}, { phone: '' }, { phone: '12' }, { phone: 15550001111 }]) {
      const res = await pair(body)
      expect(res.status).toBe(400)
    }
    expect(h.client.requestPairingCode).not.toHaveBeenCalled()
  })

  it('is 409 when the account has no OpenWA session', async () => {
    h.tables.whatsapp_config = []
    h.db = createFakeSupabase(h.tables)
    h.userDb = createFakeSupabase(h.tables, { role: 'authenticated' })

    const res = await pair({ phone: '15550001111' })

    expect(res.status).toBe(409)
  })

  it('non-admin member gets 403', async () => {
    h.role = 'agent'

    const res = await pair({ phone: '15550001111' })

    expect(res.status).toBe(403)
    expect(h.client.requestPairingCode).not.toHaveBeenCalled()
  })
})
