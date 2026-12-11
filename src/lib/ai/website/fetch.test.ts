import { describe, expect, it, vi } from 'vitest'
import { safeFetch, SYNC_USER_AGENT } from './fetch'

// Public IP literals: no DNS lookup, and they pass the private-address check.
const SITE = 'http://93.184.216.34'
const hosts = new Set(['93.184.216.34'])

function html(body: string, init: ResponseInit = {}) {
  return new Response(body, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, ...init })
}

describe('safeFetch SSRF guard', () => {
  it('blocks loopback, private, link-local and metadata addresses before any request', async () => {
    const fetchImpl = vi.fn()
    for (const url of [
      'http://127.0.0.1/',
      'http://10.0.0.5/',
      'http://192.168.1.1/',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::1]/',
    ]) {
      const host = new URL(url).hostname.replace(/^\[|\]$/g, '')
      const res = await safeFetch(url, { allowedHosts: new Set([host]), expect: 'html', fetchImpl })
      expect(res.ok, url).toBe(false)
      if (!res.ok) expect(res.reason).toBe('blocked')
    }
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('blocks a host name that resolves to a private address', async () => {
    const fetchImpl = vi.fn()
    const res = await safeFetch('http://localhost/', { allowedHosts: new Set(['localhost']), expect: 'html', fetchImpl })
    expect(res.ok).toBe(false)
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('checks every redirect: off-site and private targets are refused', async () => {
    const offSite = vi.fn(async () => new Response(null, { status: 302, headers: { location: 'https://evil.test/x' } }))
    const a = await safeFetch(`${SITE}/go`, { allowedHosts: hosts, expect: 'html', fetchImpl: offSite })
    expect(a).toMatchObject({ ok: false, reason: 'blocked' })

    const toMetadata = vi.fn(async () =>
      new Response(null, { status: 301, headers: { location: 'http://169.254.169.254/latest/meta-data/' } }),
    )
    const b = await safeFetch(`${SITE}/go`, {
      allowedHosts: new Set([...hosts, '169.254.169.254']),
      expect: 'html',
      fetchImpl: toMetadata,
    })
    expect(b).toMatchObject({ ok: false, reason: 'blocked' })
    expect(toMetadata).toHaveBeenCalledTimes(1)
  })

  it('refuses non-http schemes', async () => {
    const res = await safeFetch('file:///etc/passwd', { allowedHosts: hosts, expect: 'html' })
    expect(res).toMatchObject({ ok: false, reason: 'blocked' })
  })
})

describe('safeFetch responses', () => {
  it('follows an on-site redirect, sends the user agent and returns the final URL', async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect((init?.headers as Record<string, string>)['User-Agent']).toBe(SYNC_USER_AGENT)
      expect(init?.redirect).toBe('manual')
      return String(url).endsWith('/old')
        ? new Response(null, { status: 301, headers: { location: '/new' } })
        : html('<h1>New</h1>')
    })
    const res = await safeFetch(`${SITE}/old`, { allowedHosts: hosts, expect: 'html', fetchImpl: fetchImpl as typeof fetch })
    expect(res).toMatchObject({ ok: true, url: `${SITE}/new`, body: '<h1>New</h1>' })
  })

  it('reports 404/410 as not_found and other errors as http_error', async () => {
    const r404 = await safeFetch(`${SITE}/gone`, { allowedHosts: hosts, expect: 'html', fetchImpl: async () => new Response('x', { status: 410 }) })
    expect(r404).toMatchObject({ ok: false, reason: 'not_found', status: 410 })
    const r500 = await safeFetch(`${SITE}/err`, { allowedHosts: hosts, expect: 'html', fetchImpl: async () => new Response('x', { status: 503 }) })
    expect(r500).toMatchObject({ ok: false, reason: 'http_error', status: 503 })
  })

  it('accepts only text/html for pages', async () => {
    const res = await safeFetch(`${SITE}/file`, {
      allowedHosts: hosts,
      expect: 'html',
      fetchImpl: async () => new Response('%PDF', { headers: { 'content-type': 'application/pdf' } }),
    })
    expect(res).toMatchObject({ ok: false, reason: 'not_html' })
  })

  it('stops reading past the size limit', async () => {
    const big = 'a'.repeat(5000)
    const declared = await safeFetch(`${SITE}/big`, { allowedHosts: hosts, expect: 'html', maxBytes: 1000, fetchImpl: async () => html(big) })
    expect(declared).toMatchObject({ ok: false, reason: 'too_large' })

    const stream = new ReadableStream({
      start(c) {
        for (let i = 0; i < 10; i++) c.enqueue(new TextEncoder().encode(big))
        c.close()
      },
    })
    const streamed = await safeFetch(`${SITE}/big`, {
      allowedHosts: hosts,
      expect: 'html',
      maxBytes: 20_000,
      fetchImpl: async () => new Response(stream, { headers: { 'content-type': 'text/html' } }),
    })
    expect(streamed).toMatchObject({ ok: false, reason: 'too_large' })
  })

  it('times out', async () => {
    const fetchImpl = (_: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason))
      })
    const res = await safeFetch(`${SITE}/slow`, { allowedHosts: hosts, expect: 'html', timeoutMs: 50, fetchImpl: fetchImpl as typeof fetch })
    expect(res).toMatchObject({ ok: false, reason: 'timeout' })
  })
})
