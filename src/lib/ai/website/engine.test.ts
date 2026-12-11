import { describe, expect, it } from 'vitest'
import { initialSyncState, runOutcome, runSyncSlice, type SyncSourceConfig } from './engine'
import { memoryStore } from './__fixtures__/memory-store'

const SITE = 'http://93.184.216.34'

type Routes = Record<string, { status?: number; body?: string; type?: string } | (() => Response)>

function site(routes: Routes) {
  const hits: Record<string, number> = {}
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = new URL(String(input))
    const path = url.pathname + url.search
    hits[path] = (hits[path] ?? 0) + 1
    const r = routes[path]
    if (!r) return new Response('not found', { status: 404 })
    if (typeof r === 'function') return r()
    return new Response(r.body ?? '', {
      status: r.status ?? 200,
      headers: { 'content-type': r.type ?? 'text/html; charset=utf-8' },
    })
  }) as typeof fetch
  return { fetchImpl, hits }
}

const page = (title: string, body: string, links: string[] = []) =>
  `<html><head><title>${title}</title></head><body><main><h1>${title}</h1><p>${body} ${'Plenty of words to count as real content here. '.repeat(3)}</p>${links
    .map((l) => `<a href="${l}">${l}</a>`)
    .join(' ')}</main></body></html>`

const source = (over: Partial<SyncSourceConfig> = {}): SyncSourceConfig => ({
  startUrl: `${SITE}/`,
  sitemapUrl: null,
  includePatterns: [],
  excludePatterns: ['/blog/'],
  maxPages: 50,
  excludedUrls: [],
  ...over,
})

async function runAll(src: SyncSourceConfig, store: ReturnType<typeof memoryStore>['store'], fetchImpl: typeof fetch) {
  return runSyncSlice({
    source: src,
    state: initialSyncState(),
    store,
    deadline: Date.now() + 60_000,
    delayMs: 0,
    fetchOptions: { fetchImpl },
  })
}

describe('runSyncSlice', () => {
  it('discovers through sitemap index and links, respecting robots and filters', async () => {
    const { fetchImpl } = site({
      '/robots.txt': { type: 'text/plain', body: `User-agent: *\nDisallow: /private\nSitemap: ${SITE}/sitemap_index.xml` },
      '/sitemap_index.xml': { type: 'application/xml', body: `<sitemapindex><sitemap><loc>${SITE}/page-sitemap.xml</loc></sitemap></sitemapindex>` },
      '/page-sitemap.xml': { type: 'application/xml', body: `<urlset><url><loc>${SITE}/hosting/</loc></url><url><loc>${SITE}/private/x</loc></url><url><loc>${SITE}/blog/post</loc></url></urlset>` },
      '/': { body: page('Home', 'Welcome', ['/about?utm_source=nav#team', '/logo.png', 'https://other.test/x']) },
      '/hosting': { body: page('Hosting', 'Plans from Rs. 999/mo') },
      '/about': { body: page('About', 'We are a hosting company') },
    })
    const { store, pages } = memoryStore()
    const state = await runAll(source(), store, fetchImpl)
    expect(state.phase).toBe('done')
    expect([...pages.keys()].sort()).toEqual([`${SITE}/`, `${SITE}/about`, `${SITE}/hosting`])
    expect(state.counts).toMatchObject({ found: 3, added: 3, failed: 0 })
    expect(runOutcome(state)).toBe('succeeded')
  })

  it('skips unchanged pages by hash and rebuilds only changed ones', async () => {
    const routes: Routes = {
      '/': { body: page('Home', 'Welcome', ['/a', '/b']) },
      '/a': { body: page('A', 'Version one') },
      '/b': { body: page('B', 'Stable') },
    }
    const { fetchImpl } = site(routes)
    const mem = memoryStore()
    await runAll(source(), mem.store, fetchImpl)
    routes['/a'] = { body: page('A', 'Version two') }
    const second = await runAll(source(), mem.store, fetchImpl)
    expect(second.counts).toMatchObject({ added: 0, updated: 1, unchanged: 2 })
    expect(mem.pages.get(`${SITE}/a`)!.ingests).toBe(2)
    expect(mem.pages.get(`${SITE}/b`)!.ingests).toBe(1)
  })

  it('marks pages that disappeared or return 404/410 as removed', async () => {
    const { fetchImpl } = site({
      '/': { body: page('Home', 'Welcome', ['/kept', '/gone']) },
      '/kept': { body: page('Kept', 'Still here') },
      '/gone': { status: 410 },
    })
    const mem = memoryStore({
      [`${SITE}/gone`]: { status: 'active', hash: 'x' },
      [`${SITE}/old-page`]: { status: 'active', hash: 'y' },
    })
    const state = await runAll(source(), mem.store, fetchImpl)
    expect(mem.pages.get(`${SITE}/gone`)!.status).toBe('removed')
    expect(mem.pages.get(`${SITE}/old-page`)!.status).toBe('removed')
    expect(mem.pages.get(`${SITE}/kept`)!.status).toBe('active')
    expect(state.counts.removed).toBe(2)
  })

  it('does not mark pages removed when the page limit cut discovery short', async () => {
    const { fetchImpl } = site({
      '/': { body: page('Home', 'Welcome', ['/a', '/b', '/c']) },
      '/a': { body: page('A', 'a') },
    })
    const mem = memoryStore({ [`${SITE}/c`]: { status: 'active', hash: 'x' } })
    const state = await runAll(source({ maxPages: 2 }), mem.store, fetchImpl)
    expect(state.capped).toBe(true)
    expect(mem.pages.get(`${SITE}/c`)!.status).toBe('active')
  })

  it('retries a failing page once, and one bad page does not fail the sync', async () => {
    const { fetchImpl, hits } = site({
      '/': { body: page('Home', 'Welcome', ['/flaky', '/broken']) },
      '/flaky': (() => {
        let n = 0
        return () => (++n === 1 ? new Response('x', { status: 503 }) : new Response(page('Flaky', 'ok'), { headers: { 'content-type': 'text/html' } }))
      })(),
      '/broken': { status: 500 },
    })
    const mem = memoryStore()
    const state = await runAll(source(), mem.store, fetchImpl)
    expect(hits['/flaky']).toBe(2)
    expect(hits['/broken']).toBe(2)
    expect(mem.pages.has(`${SITE}/flaky`)).toBe(true)
    expect(state.counts.failed).toBe(1)
    expect(state.errors).toEqual([{ url: `${SITE}/broken`, error: 'HTTP 500' }])
    expect(runOutcome(state)).toBe('partial')
  })

  it('never fetches or stores pages the admin excluded', async () => {
    const { fetchImpl, hits } = site({
      '/': { body: page('Home', 'Welcome', ['/a', '/skip']) },
      '/a': { body: page('A', 'a') },
      '/skip': { body: page('Skip', 'no') },
    })
    const mem = memoryStore()
    await runAll(source({ excludedUrls: [`${SITE}/skip/`] }), mem.store, fetchImpl)
    expect(hits['/skip']).toBeUndefined()
    expect(mem.pages.has(`${SITE}/skip`)).toBe(false)
  })

  it('records JavaScript-only pages as no content', async () => {
    const { fetchImpl } = site({
      '/': { body: page('Home', 'Welcome', ['/app']) },
      '/app': { body: '<html><body><div id="root"></div><script>x()</script></body></html>' },
    })
    const mem = memoryStore()
    const state = await runAll(source(), mem.store, fetchImpl)
    expect(mem.pages.get(`${SITE}/app`)!.status).toBe('no_content')
    expect(state.counts.noContent).toBe(1)
  })

  it('stops at the deadline and resumes from the saved state', async () => {
    const { fetchImpl } = site({
      '/': { body: page('Home', 'Welcome', ['/a', '/b', '/c', '/d']) },
      '/a': { body: page('A', 'a') },
      '/b': { body: page('B', 'b') },
      '/c': { body: page('C', 'c') },
      '/d': { body: page('D', 'd') },
    })
    const mem = memoryStore()
    let clock = 0
    const first = await runSyncSlice({
      source: source(),
      state: initialSyncState(),
      store: mem.store,
      deadline: 2,
      delayMs: 0,
      now: () => clock++,
      fetchOptions: { fetchImpl },
    })
    expect(first.phase).toBe('crawl')
    expect(first.queue.length).toBeGreaterThan(0)
    const resumed = JSON.parse(JSON.stringify(first))
    const second = await runSyncSlice({
      source: source(),
      state: resumed,
      store: mem.store,
      deadline: Date.now() + 60_000,
      delayMs: 0,
      fetchOptions: { fetchImpl },
    })
    expect(second.phase).toBe('done')
    expect(mem.pages.size).toBe(5)
  })

  it('fails cleanly when the start URL is unreachable', async () => {
    const mem = memoryStore()
    const state = await runAll(source({ startUrl: 'http://127.0.0.1/' }), mem.store, site({}).fetchImpl)
    expect(runOutcome(state)).toBe('failed')
  })
})
