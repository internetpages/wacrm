// ============================================================
// Sitemap parsing: a `<urlset>` gives page URLs, a `<sitemapindex>`
// (WordPress core, Yoast, Rank Math…) gives more sitemaps to read.
// Only `<loc>` values are used; a regex read is enough for this fixed
// XML shape and avoids an XML parser dependency.
// ============================================================

export interface ParsedSitemap {
  /** Page URLs from a `<urlset>`. */
  urls: string[]
  /** Child sitemaps from a `<sitemapindex>`. */
  sitemaps: string[]
}

function decodeXml(value: string): string {
  return value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&')
    .trim()
}

function locs(block: string): string[] {
  const out: string[] = []
  for (const m of block.matchAll(/<(?:\w+:)?loc>([\s\S]*?)<\/(?:\w+:)?loc>/gi)) {
    const value = decodeXml(m[1])
    if (value) out.push(value)
  }
  return out
}

/** Parse one sitemap document. Unknown XML yields empty lists. */
export function parseSitemap(xml: string): ParsedSitemap {
  const urls: string[] = []
  const sitemaps: string[] = []
  // Each <url> / <sitemap> entry carries one <loc>; reading per entry
  // keeps image:loc and similar nested locations out of the page list.
  for (const m of xml.matchAll(/<(?:\w+:)?sitemap\b[^>]*>([\s\S]*?)<\/(?:\w+:)?sitemap>/gi)) {
    const [loc] = locs(m[1])
    if (loc) sitemaps.push(loc)
  }
  for (const m of xml.matchAll(/<(?:\w+:)?url\b[^>]*>([\s\S]*?)<\/(?:\w+:)?url>/gi)) {
    const block = m[1].replace(/<(\w+):image\b[\s\S]*?<\/\1:image>/gi, '')
    const [loc] = locs(block)
    if (loc) urls.push(loc)
  }
  return { urls, sitemaps }
}

/** Where to look for a sitemap when none is configured or listed in robots.txt. */
export function defaultSitemapUrls(origin: string): string[] {
  return ['/sitemap.xml', '/sitemap_index.xml', '/wp-sitemap.xml'].map((p) =>
    new URL(p, origin).toString(),
  )
}
