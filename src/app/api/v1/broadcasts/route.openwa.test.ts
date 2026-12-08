import { beforeEach, describe, expect, it, vi } from 'vitest'

// POST /api/v1/broadcasts delivery hand-off: an OpenWA plan is delivered
// under the broadcast's delivery lock (as a resume and the cron are); a
// Meta plan is handed to deliverBroadcast exactly as before.

const h = vi.hoisted(() => ({
  after: [] as (() => unknown)[],
  createBroadcast: vi.fn(),
  deliverBroadcast: vi.fn(async () => {}),
  claim: vi.fn(async () => true),
  release: vi.fn(async () => {}),
}))

vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: (fn: () => unknown) => h.after.push(fn),
}))
vi.mock('@/lib/auth/api-context', () => ({
  requireApiKey: async () => ({ accountId: 'acc-v1-openwa', supabase: { tag: 'service-db' } }),
}))
vi.mock('@/lib/api/v1/contacts', () => ({
  resolveAuditUserId: async () => 'user-v1-openwa',
  ContactError: class extends Error {},
}))
vi.mock('@/lib/whatsapp/broadcast-core', () => ({
  createBroadcast: h.createBroadcast,
  deliverBroadcast: h.deliverBroadcast,
  BroadcastError: class extends Error {},
}))
vi.mock('@/lib/whatsapp/broadcast-resume', () => ({
  claimBroadcastDelivery: h.claim,
  releaseBroadcastDelivery: h.release,
}))

import { POST } from './route'

function plan(channel?: 'openwa') {
  return {
    broadcastId: 'bc-v1-openwa',
    planned: [{ recipientRowId: 'r1', phone: '15550001111', params: [] }],
    rejected: 0,
    duplicates: 0,
    ...(channel ? { channel, accountId: 'acc-v1-openwa' } : {}),
  }
}

async function post() {
  const res = await POST(
    new Request('http://localhost/api/v1/broadcasts', {
      method: 'POST',
      body: JSON.stringify({ template_name: 'promo', recipients: [{ to: '+15550001111' }] }),
    }),
  )
  for (const fn of h.after.splice(0)) await fn()
  return res
}

beforeEach(() => {
  h.after = []
  h.createBroadcast.mockReset()
  h.deliverBroadcast.mockClear()
  h.claim.mockReset().mockResolvedValue(true)
  h.release.mockClear()
})

describe('POST /api/v1/broadcasts delivery', () => {
  it('delivers an OpenWA plan under the delivery lock', async () => {
    h.createBroadcast.mockResolvedValue(plan('openwa'))

    const res = await post()

    expect(res.status).toBe(202)
    expect(h.claim).toHaveBeenCalledWith({ tag: 'service-db' }, 'acc-v1-openwa', 'bc-v1-openwa')
    expect(h.deliverBroadcast).toHaveBeenCalledTimes(1)
    expect(h.release).toHaveBeenCalledWith({ tag: 'service-db' }, 'bc-v1-openwa')
  })

  it('does not deliver an OpenWA plan when another pass holds the lock', async () => {
    h.createBroadcast.mockResolvedValue(plan('openwa'))
    h.claim.mockResolvedValue(false)

    await post()

    expect(h.deliverBroadcast).not.toHaveBeenCalled()
    expect(h.release).not.toHaveBeenCalled()
  })

  it('releases the lock when OpenWA delivery throws', async () => {
    h.createBroadcast.mockResolvedValue(plan('openwa'))
    h.deliverBroadcast.mockRejectedValueOnce(new Error('OpenWA session not connected'))
    vi.spyOn(console, 'error').mockImplementation(() => {})

    await post()

    expect(h.release).toHaveBeenCalledTimes(1)
  })

  it('hands a Meta plan to deliverBroadcast without the lock, as before', async () => {
    h.createBroadcast.mockResolvedValue(plan())

    await post()

    expect(h.claim).not.toHaveBeenCalled()
    expect(h.deliverBroadcast).toHaveBeenCalledTimes(1)
  })
})
