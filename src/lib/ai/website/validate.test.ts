import { describe, expect, it } from 'vitest'
import { validateSourceInput } from './validate'

describe('validateSourceInput', () => {
  it('fills defaults and normalises URLs on create', async () => {
    const r = await validateSourceInput({ start_url: 'https://93.184.216.34/?utm_source=x' }, { partial: false })
    expect(r).toEqual({
      ok: true,
      fields: { start_url: 'https://93.184.216.34/', max_pages: 200, schedule: 'manual' },
    })
  })

  it('refuses private start URLs, off-site sitemaps and bad limits', async () => {
    expect(await validateSourceInput({ start_url: 'http://169.254.169.254/' }, { partial: false })).toMatchObject({ ok: false, errorKey: 'ai.website.startUrlBlocked' })
    expect(await validateSourceInput({ start_url: 'ftp://x' }, { partial: false })).toMatchObject({ ok: false, errorKey: 'ai.website.startUrlInvalid' })
    expect(
      await validateSourceInput({ start_url: 'https://93.184.216.34/', sitemap_url: 'https://other.test/sitemap.xml' }, { partial: false }),
    ).toMatchObject({ ok: false, errorKey: 'ai.website.sitemapInvalid' })
    expect(await validateSourceInput({ max_pages: 5000 }, { partial: true })).toMatchObject({ ok: false, errorKey: 'ai.website.maxPagesInvalid' })
    expect(await validateSourceInput({ schedule: 'hourly' }, { partial: true })).toMatchObject({ ok: false, errorKey: 'ai.website.scheduleInvalid' })
  })

  it('accepts patterns as a list or newline text, de-duplicated', async () => {
    const r = await validateSourceInput({ exclude_patterns: '/blog/\n/tag/\n\n/blog/' }, { partial: true })
    expect(r).toEqual({ ok: true, fields: { exclude_patterns: ['/blog/', '/tag/'] } })
  })
})
