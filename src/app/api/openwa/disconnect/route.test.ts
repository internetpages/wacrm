import { beforeEach, describe, expect, it, vi } from 'vitest'
import { OpenwaError } from '@/lib/openwa/client'
import { createFakeSupabase } from '../webhook/fake-supabase.test-helper'

// Fixture ids local to this test.
const ACCOUNT = 'acc-disconnect-1'
const USER = 'user-disconnect-1'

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

function disconnect() {
  return POST()
}

beforeEach(() => {
  __resetRateLimitForTests()
  h.tables = {
    whatsapp_config: [
      {
        id: 'cfg-1',
        account_id: ACCOUNT,
        channel: 'openwa',
        openwa_session_id: 'sess-1',
        openwa_webhook_id: 'hook-1',
        openwa_status: 'ready',
        openwa_phone: '15550001111',
        status: 'disconnected',
      },
    ],
    openwa_session_secrets: [{ config_id: 'cfg-1', webhook_secret: 'enc-secret' }],
  }
  h.db = createFakeSupabase(h.tables)
  h.userDb = createFakeSupabase(h.tables, { role: 'authenticated' })
  h.role = 'admin'
  h.requiredRoles = []
  h.client = {
    logout: vi.fn(async () => undefined),
    deleteWebhook: vi.fn(async () => undefined),
    deleteSession: vi.fn(async () => undefined),
  }
})

describe('POST /api/openwa/disconnect', () => {
  it('disconnect logs out and deletes session and webhook', async () => {
    const res = await disconnect()

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ status: 'disconnected' })
    expect(h.client.logout).toHaveBeenCalledWith('sess-1')
    expect(h.client.deleteWebhook).toHaveBeenCalledWith('sess-1', 'hook-1')
    expect(h.client.deleteSession).toHaveBeenCalledWith('sess-1')

    // Secret gone; row kept so the account stays on the OpenWA channel.
    expect(h.tables.openwa_session_secrets).toHaveLength(0)
    expect(h.tables.whatsapp_config).toHaveLength(1)
    expect(h.tables.whatsapp_config[0]).toMatchObject({
      channel: 'openwa',
      openwa_status: 'disconnected',
      openwa_session_id: null,
      openwa_webhook_id: null,
    })
  })

  it('still deletes the session when logout fails (number never paired)', async () => {
    h.client.logout.mockRejectedValueOnce(new OpenwaError('not authenticated', 400))

    const res = await disconnect()

    expect(res.status).toBe(200)
    expect(h.client.deleteSession).toHaveBeenCalledWith('sess-1')
    expect(h.tables.whatsapp_config[0].openwa_session_id).toBeNull()
  })

  it('treats a session already gone on the gateway as deleted', async () => {
    h.client.deleteSession.mockRejectedValueOnce(new OpenwaError('not found', 404))

    const res = await disconnect()

    expect(res.status).toBe(200)
    expect(h.tables.whatsapp_config[0].openwa_session_id).toBeNull()
  })

  it('keeps the row linked when the gateway refuses to delete the session', async () => {
    h.client.deleteSession.mockRejectedValueOnce(new OpenwaError('boom', 500))

    const res = await disconnect()

    expect(res.status).toBe(502)
    expect(h.tables.whatsapp_config[0].openwa_session_id).toBe('sess-1')
    expect(h.tables.openwa_session_secrets).toHaveLength(1)
  })

  it('non-admin member gets 403', async () => {
    h.role = 'viewer'

    const res = await disconnect()

    expect(res.status).toBe(403)
    expect(h.requiredRoles).toEqual(['admin'])
    expect(h.client.logout).not.toHaveBeenCalled()
    expect(h.tables.whatsapp_config[0].openwa_session_id).toBe('sess-1')
  })

  it('refuses on a Meta account', async () => {
    h.tables.whatsapp_config[0].channel = 'meta'

    const res = await disconnect()

    expect(res.status).toBe(409)
    expect(h.client.logout).not.toHaveBeenCalled()
  })
})
