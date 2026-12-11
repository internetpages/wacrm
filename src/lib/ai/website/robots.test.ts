import { describe, expect, it } from 'vitest'
import { parseRobots } from './robots'

describe('parseRobots', () => {
  it('applies the * group, longest match wins, Allow wins ties', () => {
    const r = parseRobots(`
User-agent: *
Disallow: /wp-admin/
Allow: /wp-admin/admin-ajax.php
Disallow: /private
Sitemap: https://example.com/sitemap_index.xml
`)
    expect(r.isAllowed('https://example.com/wp-admin/options.php')).toBe(false)
    expect(r.isAllowed('https://example.com/wp-admin/admin-ajax.php')).toBe(true)
    expect(r.isAllowed('https://example.com/private-plans')).toBe(false)
    expect(r.isAllowed('https://example.com/hosting')).toBe(true)
    expect(r.sitemaps).toEqual(['https://example.com/sitemap_index.xml'])
  })

  it('prefers a group naming our agent over *', () => {
    const r = parseRobots(`
User-agent: *
Disallow: /

User-agent: wacrm-website-sync
Disallow: /checkout
`)
    expect(r.isAllowed('https://example.com/hosting')).toBe(true)
    expect(r.isAllowed('https://example.com/checkout')).toBe(false)
  })

  it('supports * and $ in rules, and an empty Disallow allows all', () => {
    const r = parseRobots(`User-agent: *\nDisallow: /*?s=\nDisallow: /*.php$\n`)
    expect(r.isAllowed('https://e.com/?s=vps')).toBe(false)
    expect(r.isAllowed('https://e.com/index.php')).toBe(false)
    expect(r.isAllowed('https://e.com/index.php?x=1')).toBe(true)
    expect(parseRobots('User-agent: *\nDisallow:\n').isAllowed('https://e.com/a')).toBe(true)
  })

  it('ignores groups for other agents', () => {
    const r = parseRobots('User-agent: Googlebot\nDisallow: /\n')
    expect(r.isAllowed('https://e.com/a')).toBe(true)
  })
})
