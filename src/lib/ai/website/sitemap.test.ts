import { describe, expect, it } from 'vitest'
import { defaultSitemapUrls, parseSitemap } from './sitemap'

describe('parseSitemap', () => {
  it('reads page URLs from a urlset, skipping image locations', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">
  <url><loc>https://example.com/</loc><lastmod>2026-11-01</lastmod></url>
  <url>
    <loc>https://example.com/hosting/?a=1&amp;b=2</loc>
    <image:image><image:loc>https://example.com/wp-content/uploads/hero.png</image:loc></image:image>
  </url>
  <url><loc><![CDATA[https://example.com/pricing/]]></loc></url>
</urlset>`
    expect(parseSitemap(xml)).toEqual({
      urls: ['https://example.com/', 'https://example.com/hosting/?a=1&b=2', 'https://example.com/pricing/'],
      sitemaps: [],
    })
  })

  it('reads child sitemaps from a Yoast / WordPress sitemap index', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?><?xml-stylesheet type="text/xsl" href="//example.com/main-sitemap.xsl"?>
<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <sitemap><loc>https://example.com/page-sitemap.xml</loc><lastmod>2026-11-02T10:00:00+00:00</lastmod></sitemap>
  <sitemap><loc>https://example.com/product-sitemap.xml</loc></sitemap>
</sitemapindex>`
    expect(parseSitemap(xml)).toEqual({
      urls: [],
      sitemaps: ['https://example.com/page-sitemap.xml', 'https://example.com/product-sitemap.xml'],
    })
  })

  it('handles namespace prefixes and returns nothing for non-sitemap XML', () => {
    expect(parseSitemap('<ns:urlset><ns:url><ns:loc>https://e.com/a</ns:loc></ns:url></ns:urlset>').urls).toEqual(['https://e.com/a'])
    expect(parseSitemap('<html><body>Not found</body></html>')).toEqual({ urls: [], sitemaps: [] })
  })

  it('lists the default locations to try', () => {
    expect(defaultSitemapUrls('https://example.com')).toEqual([
      'https://example.com/sitemap.xml',
      'https://example.com/sitemap_index.xml',
      'https://example.com/wp-sitemap.xml',
    ])
  })
})
