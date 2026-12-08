import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The cron route's OpenWA broadcast step (task 10 amendment, ruling 4).
// The reconcile itself is covered over the Supabase fake in
// src/lib/openwa/broadcast.test.ts; this checks the route runs it on
// every authorised call and that a failure there never blocks the
// automation drain.

const h = vi.hoisted(() => ({
  reconcile: vi.fn(),
  due: [] as Record<string, unknown>[],
}))

vi.mock('@/lib/openwa/broadcast-reconcile', () => ({ reconcileOpenwaBroadcasts: h.reconcile }))
vi.mock('@/lib/automations/engine', () => ({
  expireAwaitingReplies: vi.fn(async () => 0),
  requeueStalledExecutions: vi.fn(async () => 0),
  claimPendingExecution: vi.fn(async () => true),
  resumePendingExecution: vi.fn(async () => {}),
}))
vi.mock('@/lib/automations/admin-client', () => ({
  supabaseAdmin: () => {
    const b: Record<string, unknown> = {}
    for (const m of ['from', 'select', 'eq', 'lte', 'order']) b[m] = () => b
    b.limit = async () => ({ data: h.due, error: null })
    return b
  },
}))

import { GET } from './route'

// Local fixture secret for this test only.
const SECRET = 'cron-secret-openwa-test'
const call = () => GET(new Request('http://localhost/api/automations/cron', { headers: { 'x-cron-secret': SECRET } }))

beforeEach(() => {
  vi.stubEnv('AUTOMATION_CRON_SECRET', SECRET)
  h.reconcile.mockReset()
  h.due = []
})
afterEach(() => {
  vi.unstubAllEnvs()
})

describe('GET /api/automations/cron, OpenWA broadcast step', () => {
  it('cron resubmits deferred recipients (runs the OpenWA reconcile and reports it)', async () => {
    const summary = { batches: 1, sent: 2, failed: 0, deferred: 1, resubmitted: 3, errors: 0 }
    h.reconcile.mockResolvedValue(summary)

    const res = await call()

    expect(res.status).toBe(200)
    expect(h.reconcile).toHaveBeenCalledTimes(1)
    expect(await res.json()).toMatchObject({ processed: 0, openwaBroadcasts: summary })
  })

  it('runs after draining due automation rows too', async () => {
    h.due = [{ id: 'pe-1', automation_id: 'a-1', account_id: 'acc-1', user_id: 'u-1', next_step_position: 1 }]
    h.reconcile.mockResolvedValue({ batches: 0, sent: 0, failed: 0, deferred: 0, resubmitted: 0, errors: 0 })

    const res = await call()

    expect(await res.json()).toMatchObject({ processed: 1 })
    expect(h.reconcile).toHaveBeenCalledTimes(1)
  })

  it('a reconcile failure does not fail the cron', async () => {
    h.reconcile.mockRejectedValue(new Error('db down'))
    vi.spyOn(console, 'error').mockImplementation(() => {})

    const res = await call()

    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ processed: 0, openwaBroadcasts: null })
  })

  it('an unauthorised call does not reach OpenWA', async () => {
    const res = await GET(new Request('http://localhost/api/automations/cron', { headers: { 'x-cron-secret': 'nope' } }))
    expect(res.status).toBe(401)
    expect(h.reconcile).not.toHaveBeenCalled()
  })
})
