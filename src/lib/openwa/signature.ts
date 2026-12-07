import { createHmac, timingSafeEqual } from 'node:crypto'

const PREFIX = 'sha256='

/**
 * Verify an OpenWA webhook delivery. The `X-OpenWA-Signature` header is
 * `sha256=<hex>`, an HMAC-SHA256 of the RAW request body keyed with the
 * webhook secret (OpenWA docs/06-api-specification.md, "HMAC signature").
 * Pass the body exactly as received, never a re-serialised parse.
 */
export function verifyOpenwaSignature(rawBody: string, header: string | null, secret: string): boolean {
  if (typeof header !== 'string' || !secret) return false
  if (!header.startsWith(PREFIX)) return false

  const expected = createHmac('sha256', secret).update(rawBody).digest()
  const provided = Buffer.from(header.slice(PREFIX.length), 'hex')

  // timingSafeEqual throws on a length mismatch; a short, odd-length or
  // non-hex header decodes to a different length, so it returns false here.
  if (provided.length !== expected.length) return false
  return timingSafeEqual(provided, expected)
}
