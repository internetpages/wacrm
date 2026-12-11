import { beforeEach, describe, expect, it, vi } from 'vitest'
import { OpenwaError } from '@/lib/openwa/client'
import { createFakeSupabase } from '../webhook/fake-supabase.test-helper'

// Fixture ids local to this test.
const ACCOUNT = 'acc-qr-1'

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

import { GET } from './route'

beforeEach(() => {
  h.tables = {
    whatsapp_config: [
      { id: 'cfg-1', account_id: ACCOUNT, channel: 'openwa', openwa_session_id: 'sess-1', openwa_status: 'created', openwa_phone: null },
    ],
  }
  h.db = createFakeSupabase(h.tables)
  h.userDb = createFakeSupabase(h.tables, { role: 'authenticated' })
  h.role = 'admin'
  h.client = { getQr: vi.fn() }
})

describe('GET /api/openwa/qr', () => {
  it('returns the QR and refreshes openwa_status', async () => {
    h.client.getQr.mockResolvedValueOnce({ qr: 'data:image/png;base64,AAA', status: 'qr_ready' })

    const res = await GET()

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ status: 'qr_ready', qr: 'data:image/png;base64,AAA', phone: null })
    expect(h.client.getQr).toHaveBeenCalledWith('sess-1')
    expect(h.tables.whatsapp_config[0].openwa_status).toBe('qr_ready')
  })

  it('treats a 400 from the gateway as "QR not ready yet"', async () => {
    h.client.getQr.mockRejectedValueOnce(new OpenwaError('QR not available', 400))

    const res = await GET()

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ status: 'created', qr: null, phone: null })
  })

  it('reports ready once paired, without a QR', async () => {
    h.tables.whatsapp_config[0].openwa_phone = '15550001111'
    h.client.getQr.mockResolvedValueOnce({ qr: null, status: 'ready' })

    const res = await GET()

    expect(await res.json()).toEqual({ status: 'ready', qr: null, phone: '15550001111' })
    expect(h.tables.whatsapp_config[0].openwa_status).toBe('ready')
  })

  it('does not store a status outside the known set', async () => {
    h.client.getQr.mockResolvedValueOnce({ qr: null, status: 'weird' })

    await GET()

    expect(h.tables.whatsapp_config[0].openwa_status).toBe('created')
  })

  it('is 409 when the account has no OpenWA session', async () => {
    h.tables.whatsapp_config[0].openwa_session_id = null

    const res = await GET()

    expect(res.status).toBe(409)
    expect(h.client.getQr).not.toHaveBeenCalled()
  })

  it('non-admin member gets 403', async () => {
    h.role = 'agent'

    const res = await GET()

    expect(res.status).toBe(403)
    expect(h.client.getQr).not.toHaveBeenCalled()
  })
})
