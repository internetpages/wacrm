import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { verifyOpenwaSignature } from './signature'

const SECRET = 'a-webhook-secret-of-16plus'
const BODY = '{"event":"message.received","data":{"id":"m1"}}'

// OpenWA docs/06-api-specification.md "HMAC signature" (~L7941): header is
// `sha256=<hex>`, HMAC-SHA256 over the raw JSON body with the webhook secret.
function sign(body: string, secret: string): string {
  return 'sha256=' + createHmac('sha256', secret).update(body).digest('hex')
}

describe('verifyOpenwaSignature', () => {
  it('accepts the correct sha256 header', () => {
    expect(verifyOpenwaSignature(BODY, sign(BODY, SECRET), SECRET)).toBe(true)
  })

  it('rejects a wrong secret', () => {
    expect(verifyOpenwaSignature(BODY, sign(BODY, 'another-secret-value'), SECRET)).toBe(false)
  })

  it('rejects a tampered body', () => {
    expect(verifyOpenwaSignature(BODY + ' ', sign(BODY, SECRET), SECRET)).toBe(false)
  })

  it('rejects null header', () => {
    expect(verifyOpenwaSignature(BODY, null, SECRET)).toBe(false)
  })

  it('rejects header without sha256= prefix', () => {
    const bare = sign(BODY, SECRET).slice('sha256='.length)
    expect(verifyOpenwaSignature(BODY, bare, SECRET)).toBe(false)
  })

  it('rejects a short or odd-length header without throwing', () => {
    expect(verifyOpenwaSignature(BODY, 'sha256=abc', SECRET)).toBe(false)
    expect(verifyOpenwaSignature(BODY, 'sha256=', SECRET)).toBe(false)
    expect(verifyOpenwaSignature(BODY, '', SECRET)).toBe(false)
  })

  it('rejects an empty secret', () => {
    expect(verifyOpenwaSignature(BODY, sign(BODY, ''), '')).toBe(false)
  })
})
