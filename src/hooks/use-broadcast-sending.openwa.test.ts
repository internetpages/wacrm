import { afterEach, describe, expect, it, vi } from 'vitest'

// On an OpenWA account the wizard does not run its per-batch send loop
// (POST /api/whatsapp/broadcast, Meta only): it hands the saved broadcast
// to the server once, through the resume route, which submits it to
// OpenWA's paced bulk send.

vi.mock('@/lib/supabase/client', () => ({ createClient: vi.fn() }))
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ accountId: null }) }))

import { startOpenwaBroadcast } from './use-broadcast-sending'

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
