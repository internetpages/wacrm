import { describe, expect, it } from 'vitest'
import {
  allowedHostsFor,
  isAllowedHost,
  looksLikeFile,
  normalizeUrl,
  passesPathFilters,
} from './url'

describe('normalizeUrl', () => {
  it('drops fragments, tracking parameters and default ports, and lower-cases the host', () => {
    expect(
      normalizeUrl('HTTPS://Example.COM:443/Plans/?utm_source=x&b=2&gclid=1&a=1#pricing'),
    ).toBe('https://example.com/Plans?a=1&b=2')
  })

  it('uses one trailing-slash form: none, except the root', () => {
    expect(normalizeUrl('https://example.com/hosting/')).toBe('https://example.com/hosting')
    expect(normalizeUrl('https://example.com/hosting')).toBe('https://example.com/hosting')
    expect(normalizeUrl('https://example.com')).toBe('https://example.com/')
    expect(normalizeUrl('https://example.com//a//b/')).toBe('https://example.com/a/b')
  })

  it('makes duplicates collapse to one key', () => {
    const variants = [
      'https://example.com/a/',
      'https://example.com/a#top',
      'https://example.com/a?utm_campaign=z',
      'https://EXAMPLE.com/a?fbclid=q',
    ]
    expect(new Set(variants.map((v) => normalizeUrl(v))).size).toBe(1)
  })

  it('resolves relative links and rejects non-http(s) and credentials', () => {
    expect(normalizeUrl('../pricing/', 'https://example.com/hosting/woo/')).toBe('https://example.com/hosting/pricing')
    expect(normalizeUrl('mailto:hi@example.com')).toBeNull()
    expect(normalizeUrl('javascript:alert(1)')).toBeNull()
    expect(normalizeUrl('ftp://example.com/')).toBeNull()
    expect(normalizeUrl('https://user:pw@example.com/')).toBeNull()
    expect(normalizeUrl('not a url')).toBeNull()
  })
})

describe('site hosts', () => {
  it('treats www and the bare domain as one site, nothing else', () => {
    const hosts = allowedHostsFor('https://www.example.com/')
    expect(isAllowedHost('https://example.com/a', hosts)).toBe(true)
    expect(isAllowedHost('https://www.example.com/a', hosts)).toBe(true)
    expect(isAllowedHost('https://shop.example.com/a', hosts)).toBe(false)
    expect(isAllowedHost('https://example.com.evil.test/a', hosts)).toBe(false)
  })

  it('recognises file links', () => {
    expect(looksLikeFile('https://example.com/brochure.PDF')).toBe(true)
    expect(looksLikeFile('https://example.com/wp-content/logo.png')).toBe(true)
    expect(looksLikeFile('https://example.com/hosting')).toBe(false)
    expect(looksLikeFile('https://example.com/page.html')).toBe(false)
  })
})

describe('passesPathFilters', () => {
  const exclude = ['/blog/', '/tag/', '/author/', '/cart/', '/my-account/', '/wp-admin/']

  it('excludes paths under an excluded prefix, including the bare prefix', () => {
    expect(passesPathFilters('https://e.com/blog/post-1', [], exclude)).toBe(false)
    expect(passesPathFilters('https://e.com/blog', [], exclude)).toBe(false)
    expect(passesPathFilters('https://e.com/my-account/orders', [], exclude)).toBe(false)
    expect(passesPathFilters('https://e.com/blogger-hosting', [], exclude)).toBe(true)
    expect(passesPathFilters('https://e.com/hosting', [], exclude)).toBe(true)
  })

  it('with include patterns, keeps only matching paths; exclude still wins', () => {
    const include = ['/hosting/', '/pricing']
    expect(passesPathFilters('https://e.com/hosting/woo', include, exclude)).toBe(true)
    expect(passesPathFilters('https://e.com/pricing', include, exclude)).toBe(true)
    expect(passesPathFilters('https://e.com/about', include, exclude)).toBe(false)
    expect(passesPathFilters('https://e.com/hosting/woo', include, ['/hosting/woo'])).toBe(false)
  })

  it('supports * wildcards and $ anchors', () => {
    expect(passesPathFilters('https://e.com/shop/item-1/reviews', [], ['/shop/*/reviews'])).toBe(false)
    expect(passesPathFilters('https://e.com/shop/item-1', [], ['/shop/*/reviews'])).toBe(true)
    expect(passesPathFilters('https://e.com/faq', [], ['/faq$'])).toBe(false)
    expect(passesPathFilters('https://e.com/faq/billing', [], ['/faq$'])).toBe(true)
    expect(passesPathFilters('https://e.com/tag/x', [], ['tag/'])).toBe(false)
  })
})
