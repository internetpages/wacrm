import { afterEach, describe, expect, it, vi } from 'vitest'

// On an OpenWA account the wizard does not run its per-batch send loop
// (POST /api/whatsapp/broadcast, Meta only): it hands the saved broadcast
// to the server once, through the resume route, which submits it to
// OpenWA's paced bulk send.

vi.mock('@/lib/supabase/client', () => ({ createClient: vi.fn() }))
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ accountId: null }) }))

import { handOffToOpenwaServer, isOpenwaServerDelivery, startOpenwaBroadcast } from './use-broadcast-sending'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('startOpenwaBroadcast', () => {
  it('asks the server to send the pending recipients, once', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ success: true }, { status: 202 }))
    vi.stubGlobal('fetch', fetchMock)

    await startOpenwaBroadcast('bc-hook-openwa', 'fallback')

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/whatsapp/broadcast/bc-hook-openwa/resume')
    expect(init.method).toBe('POST')
    expect(JSON.parse(String(init.body))).toEqual({ scope: 'pending' })
    expect(fetchMock.mock.calls.some(([u]) => String(u) === '/api/whatsapp/broadcast')).toBe(false)
  })

  it("throws the server's reason when the hand-off is refused", async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ error: 'The WhatsApp number is not connected.', code: 'not_connected' }, { status: 409 })),
    )

    await expect(startOpenwaBroadcast('bc-hook-openwa', 'fallback')).rejects.toThrow('The WhatsApp number is not connected.')
  })

  it('falls back to a generic message on a body without an error', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('oops', { status: 500 })))

    await expect(startOpenwaBroadcast('bc-hook-openwa', 'fallback')).rejects.toThrow('fallback')
  })
})

// The wizard picked the Meta send loop (the account's channel looked like
// Meta: a failed or stale channel read) but the account is on OpenWA. The
// batch route refuses with `openwa_server_delivery`; the wizard must hand
// the broadcast to the server instead of failing every recipient.
describe('Meta send loop refused with openwa_server_delivery', () => {
  it('recognises the refusal by its code', () => {
    expect(isOpenwaServerDelivery(409, { code: 'openwa_server_delivery', error: 'x' })).toBe(true)
    expect(isOpenwaServerDelivery(409, { code: 'broadcasts_open' })).toBe(false)
    expect(isOpenwaServerDelivery(500, { error: 'boom' })).toBe(false)
    expect(isOpenwaServerDelivery(409, null)).toBe(false)
  })

  function leaseDb() {
    const updates: { patch: Record<string, unknown>; filters: [string, unknown][] }[] = []
    const db = {
      from: (table: string) => {
        expect(table).toBe('broadcasts')
        const entry = { patch: {} as Record<string, unknown>, filters: [] as [string, unknown][] }
        const builder = {
          update: (patch: Record<string, unknown>) => {
            entry.patch = patch
            updates.push(entry)
            return builder
          },
          eq: (column: string, value: unknown) => {
            entry.filters.push([column, value])
            return builder
          },
          then: (resolve: (v: { error: null }) => unknown) => resolve({ error: null }),
        }
        return builder
      },
    }
    return { db: db as unknown as Parameters<typeof handOffToOpenwaServer>[0], updates }
  }

  it('releases the wizard lease, then asks the server to send the pending recipients', async () => {
    const calls: string[] = []
    const { db, updates } = leaseDb()
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        calls.push(`fetch ${url} after ${updates.length} lease update(s)`)
        return Response.json({ success: true }, { status: 202 })
      }),
    )

    const outcome = await handOffToOpenwaServer(db, 'bc-1', 'lease-abc', 'fallback')

    expect(outcome).toEqual({ broadcastId: 'bc-1', interruption: null })
    expect(updates).toEqual([
      {
        patch: { delivery_lease_until: null },
        filters: [
          ['id', 'bc-1'],
          ['delivery_lease_until', 'lease-abc'],
        ],
      },
    ])
    expect(calls).toEqual(['fetch /api/whatsapp/broadcast/bc-1/resume after 1 lease update(s)'])
  })

  it('a failed hand-off is reported as openwa_start_failed, recipients untouched', async () => {
    const { db, updates } = leaseDb()
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'not connected' }, { status: 409 })))

    const outcome = await handOffToOpenwaServer(db, 'bc-1', null, 'fallback')

    expect(outcome).toEqual({ broadcastId: 'bc-1', interruption: 'openwa_start_failed', error: 'not connected' })
    // No lease held (the OpenWA path proper): nothing to release.
    expect(updates).toHaveLength(0)
  })
})
