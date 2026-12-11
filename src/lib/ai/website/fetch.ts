import { isDeliverableUrl } from '@/lib/webhooks/ssrf'
import { isAllowedHost } from './url'
import { ROBOTS_AGENT_TOKEN } from './robots'

// ============================================================
// The sync's only way onto the network.
//
// Every hop (the first request and each redirect) is checked before it
// is made: http(s) only, a host on the source's own site, and a host
// that resolves only to public addresses (no loopback, private,
// link-local or cloud-metadata IPs — the same guard as outbound
// webhooks). Redirects are followed by hand so each target gets that
// check. Responses are capped in time and size and must have the
// expected content type.
//
// Residual risk, as for webhooks: DNS rebinding (a host that resolves
// public at check time and private at connect time) is not prevented,
// because fetch does not let us pin the checked IP.
// ============================================================

export const SYNC_USER_AGENT = `Mozilla/5.0 (compatible; ${ROBOTS_AGENT_TOKEN}/1.0; knowledge-base sync for a WhatsApp CRM)`
export const FETCH_TIMEOUT_MS = 15_000
export const FETCH_MAX_BYTES = 2 * 1024 * 1024
const MAX_REDIRECTS = 5

export type FetchFailure =
  | 'blocked' // SSRF guard, off-site redirect, bad URL
  | 'not_found' // 404 / 410
  | 'http_error' // other non-2xx
  | 'not_html' // wrong content type
  | 'too_large'
  | 'timeout'
  | 'network'

export type SafeFetchResult =
  | { ok: true; url: string; status: number; contentType: string; body: string }
  | { ok: false; url: string; status: number | null; reason: FetchFailure; error: string }

export interface SafeFetchOptions {
  /** Hosts the request and every redirect must stay on. */
  allowedHosts: Set<string>
  /** What the body must be: an HTML page, XML (sitemaps) or any text (robots.txt). */
  expect: 'html' | 'xml' | 'text'
  timeoutMs?: number
  maxBytes?: number
  /** Operator allow-list for private hosts. Tests only; never from account data. */
  allowPrivateHosts?: Iterable<string>
  fetchImpl?: typeof fetch
}

function contentTypeOk(contentType: string, expect: SafeFetchOptions['expect']): boolean {
  const type = contentType.split(';')[0].trim().toLowerCase()
  if (expect === 'html') return type === 'text/html' || type === 'application/xhtml+xml'
  if (expect === 'xml') {
    return type === '' || type.includes('xml') || type === 'text/plain'
  }
  return type === '' || type.startsWith('text/')
}

function charsetOf(contentType: string): string {
  const m = /charset\s*=\s*"?([\w-]+)"?/i.exec(contentType)
  const label = m?.[1]?.toLowerCase() ?? 'utf-8'
  try {
    new TextDecoder(label)
    return label
  } catch {
    return 'utf-8'
  }
}

async function readCapped(
  res: Response,
  maxBytes: number,
): Promise<Uint8Array | 'too_large'> {
  const declared = Number(res.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) return 'too_large'
  if (!res.body) return new Uint8Array(await res.arrayBuffer())
  const reader = res.body.getReader()
  const parts: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel().catch(() => {})
      return 'too_large'
    }
    parts.push(value)
  }
  const out = new Uint8Array(total)
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.byteLength
  }
  return out
}

/** Fetch one URL under the sync's safety rules. Never throws. */
export async function safeFetch(rawUrl: string, opts: SafeFetchOptions): Promise<SafeFetchResult> {
  const timeoutMs = opts.timeoutMs ?? FETCH_TIMEOUT_MS
  const maxBytes = opts.maxBytes ?? FETCH_MAX_BYTES
  const doFetch = opts.fetchImpl ?? fetch
  // One deadline for the whole chain, body included.
  const signal = AbortSignal.timeout(timeoutMs)
  const fail = (url: string, reason: FetchFailure, error: string, status: number | null = null) =>
    ({ ok: false, url, status, reason, error }) as const

  let url = rawUrl
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      let parsed: URL
      try {
        parsed = new URL(url)
      } catch {
        return fail(url, 'blocked', 'invalid URL')
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return fail(url, 'blocked', `${parsed.protocol} URLs are not fetched`)
      }
      if (!isAllowedHost(url, opts.allowedHosts)) {
        return fail(url, 'blocked', `${parsed.hostname} is outside the website being synced`)
      }
      if (!(await isDeliverableUrl(url, { allowPrivateHosts: opts.allowPrivateHosts }))) {
        return fail(url, 'blocked', `${parsed.hostname} resolves to a private or reserved address`)
      }

      const res = await doFetch(url, {
        method: 'GET',
        redirect: 'manual',
        signal,
        headers: {
          'User-Agent': SYNC_USER_AGENT,
          Accept:
            opts.expect === 'html'
              ? 'text/html,application/xhtml+xml;q=0.9'
              : opts.expect === 'xml'
                ? 'application/xml,text/xml;q=0.9,*/*;q=0.5'
                : 'text/plain,*/*;q=0.5',
        },
      })

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location')
        await res.body?.cancel().catch(() => {})
        if (!location) return fail(url, 'http_error', `redirect ${res.status} without a location`, res.status)
        url = new URL(location, url).toString()
        continue
      }
      if (res.status === 404 || res.status === 410) {
        await res.body?.cancel().catch(() => {})
        return fail(url, 'not_found', `HTTP ${res.status}`, res.status)
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => {})
        return fail(url, 'http_error', `HTTP ${res.status}`, res.status)
      }

      const contentType = res.headers.get('content-type') ?? ''
      if (!contentTypeOk(contentType, opts.expect)) {
        await res.body?.cancel().catch(() => {})
        return fail(url, 'not_html', `content type ${contentType || 'missing'} is not ${opts.expect}`, res.status)
      }
      const bytes = await readCapped(res, maxBytes)
      if (bytes === 'too_large') {
        return fail(url, 'too_large', `response is over ${Math.round(maxBytes / 1024 / 1024)} MB`, res.status)
      }
      const body = new TextDecoder(charsetOf(contentType)).decode(bytes)
      return { ok: true, url, status: res.status, contentType, body }
    }
    return fail(url, 'http_error', 'too many redirects')
  } catch (err) {
    if (err instanceof DOMException && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      return fail(url, 'timeout', `no response within ${Math.round(timeoutMs / 1000)} s`)
    }
    return fail(url, 'network', err instanceof Error ? err.message : String(err))
  }
}
