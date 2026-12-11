import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { initialSyncState, runOutcome, runSyncSlice, type SyncSourceConfig } from './engine'
import { memoryStore } from './__fixtures__/memory-store'

// A real local website: robots.txt, a Yoast-style sitemap index, pages
// linking to each other, a blog that is excluded, and an image link.
const site: Record<string, { type: string; body: string } | undefined> = {}
let server: Server
let base = ''

const page = (title: string, body: string, links: string[] = []) =>
  `<!doctype html><html><head><title>${title} – Test Host</title></head><body>
   <header><nav><a href="/">Home</a> <a href="/hosting/">Hosting</a> <a href="/blog/">Blog</a></nav></header>
   <main><h1>${title}</h1><p>${body}</p>${links.map((l) => `<a href="${l}">more</a>`).join(' ')}</main>
   <footer>© Test Host</footer></body></html>`

function seed() {
  const html = 'text/html; charset=utf-8'
  site['/robots.txt'] = { type: 'text/plain', body: `User-agent: *\nDisallow: /wp-admin/\nSitemap: ${base}/sitemap_index.xml\n` }
  site['/sitemap_index.xml'] = {
    type: 'application/xml',
    body: `<?xml version="1.0"?><sitemapindex><sitemap><loc>${base}/page-sitemap.xml</loc></sitemap></sitemapindex>`,
  }
  site['/page-sitemap.xml'] = {
    type: 'application/xml',
    body: `<?xml version="1.0"?><urlset>
      <url><loc>${base}/</loc></url>
      <url><loc>${base}/hosting/</loc></url>
      <url><loc>${base}/pricing/</loc></url>
      <url><loc>${base}/old-offer/</loc></url>
    </urlset>`,
  }
  site['/'] = { type: html, body: page('Home', 'Fast web hosting for businesses in Pakistan with local support.', ['/contact/?utm_source=home', '/logo.png']) }
  site['/hosting/'] = { type: html, body: page('Hosting', 'Shared and WooCommerce hosting with daily backups and free SSL.') }
  site['/pricing/'] = {
    type: html,
    body: page('Pricing', 'All prices include tax, billed monthly. <table><tr><th>Plan</th><th>Price</th></tr><tr><td>Woo Cloud 1</td><td>Rs. 2,850/mo</td></tr></table>'),
  }
  site['/old-offer/'] = { type: html, body: page('Old offer', 'A limited-time offer on yearly hosting plans for new customers.') }
  site['/contact/'] = { type: html, body: page('Contact', 'Message us on WhatsApp or call 0300 1234567 any day.') }
  site['/blog/'] = { type: html, body: page('Blog', 'News and articles that should never be synced into the knowledge base.') }
}

beforeAll(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname
    // The site serves pages at their trailing-slash URL; the bare form redirects, like WordPress.
    const entry = site[path] ?? site[`${path}/`]
    if (!entry) {
      res.writeHead(404, { 'content-type': 'text/html' }).end('<h1>Not found</h1>')
      return
    }
    if (!site[path]) {
      res.writeHead(301, { location: `${path}/` }).end()
      return
    }
    res.writeHead(200, { 'content-type': entry.type }).end(entry.body)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  seed()
})

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())))

function source(): SyncSourceConfig {
  return {
    startUrl: `${base}/`,
    sitemapUrl: null,
    includePatterns: [],
    excludePatterns: ['/blog/', '/wp-admin/'],
    maxPages: 50,
    excludedUrls: [],
  }
}

async function sync(store: ReturnType<typeof memoryStore>['store']) {
  return runSyncSlice({
    source: source(),
    state: initialSyncState(),
    store,
    deadline: Date.now() + 30_000,
    delayMs: 0,
    // Tests only: let the SSRF guard reach the local server.
    fetchOptions: { allowPrivateHosts: ['127.0.0.1'] },
  })
}

describe('website sync against a local site', () => {
  const mem = memoryStore()

  it('first sync adds every page found through the sitemap and links', async () => {
    const state = await sync(mem.store)
    expect(runOutcome(state)).toBe('succeeded')
    const urls = [...mem.pages.keys()].map((u) => u.replace(base, '')).sort()
    expect(urls).toEqual(['/', '/contact', '/hosting', '/old-offer', '/pricing'])
    expect(state.counts).toMatchObject({ added: 5, updated: 0, unchanged: 0, removed: 0, failed: 0 })
    expect(mem.pages.get(`${base}/pricing`)!.text).toContain('Woo Cloud 1 | Rs. 2,850/mo')
    expect(mem.pages.get(`${base}/pricing`)!.text).not.toContain('© Test Host')
  })

  it('second sync updates the changed page, keeps the rest, and removes the deleted one', async () => {
    site['/pricing/'] = {
      type: 'text/html',
      body: page('Pricing', 'All prices include tax, billed monthly. <table><tr><th>Plan</th><th>Price</th></tr><tr><td>Woo Cloud 1</td><td>Rs. 2,990/mo</td></tr></table>'),
    }
    delete site['/old-offer/']
    const state = await sync(mem.store)
    expect(state.counts).toMatchObject({ added: 0, updated: 1, unchanged: 3, removed: 1, failed: 0 })
    expect(mem.pages.get(`${base}/pricing`)!.text).toContain('Rs. 2,990/mo')
    expect(mem.pages.get(`${base}/pricing`)!.ingests).toBe(2)
    expect(mem.pages.get(`${base}/hosting`)!.ingests).toBe(1)
    expect(mem.pages.get(`${base}/old-offer`)!.status).toBe('removed')
    expect(runOutcome(state)).toBe('succeeded')
  })
})
