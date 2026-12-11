import { extractPage } from './extract'
import { safeFetch, type SafeFetchOptions } from './fetch'
import { ALLOW_ALL, parseRobots, type RobotsRules } from './robots'
import { defaultSitemapUrls, parseSitemap } from './sitemap'
import {
  allowedHostsFor,
  isAllowedHost,
  looksLikeFile,
  normalizeUrl,
  passesPathFilters,
} from './url'

// ============================================================
// The website sync, as a resumable state machine.
//
// `runSyncSlice` advances a sync until it finishes or its deadline
// passes, and returns the new state; the caller persists that state
// between slices (ai_website_sync_runs.state). Storage goes through the
// `SyncStore` interface, so the engine runs the same against Supabase
// and against the in-memory store the tests use.
//
//   discover: robots.txt, then the sitemap(s) — configured, listed in
//             robots.txt, or /sitemap.xml, /sitemap_index.xml,
//             /wp-sitemap.xml — plus the start URL.
//   crawl:    fetch queued pages (at most `concurrency` at a time, a
//             short delay between batches), save each one, and queue
//             same-site links up to depth 3 and the page limit.
//   done:     pages saved before but not found this time are marked
//             removed.
// ============================================================

export const MAX_CRAWL_DEPTH = 3
export const DEFAULT_CONCURRENCY = 2
export const DEFAULT_DELAY_MS = 500
const MAX_SITEMAP_DOCS = 25
const MAX_ERRORS_KEPT = 100
/** A failed page is tried this many extra times in the same run. */
const PAGE_RETRIES = 1

export interface SyncSourceConfig {
  startUrl: string
  sitemapUrl: string | null
  includePatterns: string[]
  excludePatterns: string[]
  maxPages: number
  /** Pages the admin excluded; never fetched or stored. */
  excludedUrls: string[]
}

export type SavePageResult = 'added' | 'updated' | 'unchanged'
export type PageMark = 'removed' | 'no_content'

export interface StoredPage {
  url: string
  syncStatus: string | null
}

export interface SyncStore {
  /** Website pages already stored for this source. */
  listPages(): Promise<StoredPage[]>
  /** Upsert one page; the store compares content hashes. */
  savePage(page: { url: string; title: string; text: string }): Promise<SavePageResult>
  /** Mark a stored page removed (gone / 404 / 410) or without content. */
  markPage(url: string, status: PageMark, note?: string): Promise<boolean>
}

export interface SyncCounts {
  found: number
  added: number
  updated: number
  unchanged: number
  removed: number
  failed: number
  noContent: number
}

export interface QueueItem {
  url: string
  depth: number
  attempts: number
}

export interface SyncState {
  phase: 'discover' | 'crawl' | 'done'
  queue: QueueItem[]
  /** Every normalised URL queued this run (the "found" set). */
  seen: string[]
  /** True when discovery stopped at the page limit. */
  capped: boolean
  robotsTxt: string | null
  counts: SyncCounts
  errors: { url: string; error: string }[]
  /** Set when the run could not start at all. */
  fatal: string | null
}

export function initialSyncState(): SyncState {
  return {
    phase: 'discover',
    queue: [],
    seen: [],
    capped: false,
    robotsTxt: null,
    counts: { found: 0, added: 0, updated: 0, unchanged: 0, removed: 0, failed: 0, noContent: 0 },
    errors: [],
    fatal: null,
  }
}

export interface SliceOptions {
  source: SyncSourceConfig
  state: SyncState
  store: SyncStore
  /** Epoch ms after which no new batch starts. */
  deadline: number
  concurrency?: number
  delayMs?: number
  /** Extra fetch options (tests: private-host allow-list, fetch stub). */
  fetchOptions?: Pick<SafeFetchOptions, 'allowPrivateHosts' | 'fetchImpl' | 'timeoutMs' | 'maxBytes'>
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

class Crawl {
  readonly allowedHosts: Set<string>
  readonly seen: Set<string>
  readonly excluded: Set<string>
  robots: RobotsRules = ALLOW_ALL

  constructor(
    readonly opts: SliceOptions,
    readonly state: SyncState,
  ) {
    this.allowedHosts = allowedHostsFor(opts.source.startUrl)
    this.seen = new Set(state.seen)
    this.excluded = new Set(
      opts.source.excludedUrls.map((u) => normalizeUrl(u)).filter((u): u is string => !!u),
    )
    if (state.robotsTxt) this.robots = parseRobots(state.robotsTxt)
  }

  fetch(url: string, expect: SafeFetchOptions['expect']) {
    return safeFetch(url, { allowedHosts: this.allowedHosts, expect, ...this.opts.fetchOptions })
  }

  error(url: string, error: string) {
    if (this.state.errors.length < MAX_ERRORS_KEPT) this.state.errors.push({ url, error })
  }

  /** Queue a page if it is new, on the site, allowed and within limits. */
  enqueue(raw: string, depth: number, base?: string): void {
    const url = normalizeUrl(raw, base)
    if (!url || this.seen.has(url)) return
    if (!isAllowedHost(url, this.allowedHosts) || looksLikeFile(url)) return
    if (this.excluded.has(url)) return
    const { includePatterns, excludePatterns, maxPages } = this.opts.source
    if (!passesPathFilters(url, includePatterns, excludePatterns)) return
    if (!this.robots.isAllowed(url)) return
    if (this.seen.size >= maxPages) {
      this.state.capped = true
      return
    }
    this.seen.add(url)
    this.state.queue.push({ url, depth, attempts: 0 })
  }

  persistSeen() {
    this.state.seen = [...this.seen]
    this.state.counts.found = this.seen.size
  }
}

async function discover(crawl: Crawl): Promise<void> {
  const { source } = crawl.opts
  const start = normalizeUrl(source.startUrl)
  if (!start) {
    crawl.state.fatal = 'The start URL is not a valid http(s) URL.'
    return
  }
  const origin = new URL(start).origin

  const robots = await crawl.fetch(new URL('/robots.txt', origin).toString(), 'text')
  if (robots.ok) {
    crawl.state.robotsTxt = robots.body
    crawl.robots = parseRobots(robots.body)
  }

  // The start page is always crawled first (for its links), even when a
  // path filter would keep it out of the knowledge base.
  crawl.seen.add(start)
  crawl.state.queue.push({ url: start, depth: 0, attempts: 0 })

  const configured = source.sitemapUrl ? [source.sitemapUrl] : []
  const fromRobots = crawl.robots.sitemaps
  const candidates = configured.length > 0 ? configured : fromRobots.length > 0 ? fromRobots : defaultSitemapUrls(origin)

  const pending = [...candidates]
  const read = new Set<string>()
  let foundSitemap = false
  while (pending.length > 0 && read.size < MAX_SITEMAP_DOCS) {
    const sitemapUrl = pending.shift()!
    if (read.has(sitemapUrl)) continue
    read.add(sitemapUrl)
    if (/\.gz($|\?)/i.test(sitemapUrl)) continue
    const res = await crawl.fetch(sitemapUrl, 'xml')
    if (!res.ok) {
      if (configured.length > 0) crawl.error(sitemapUrl, `sitemap: ${res.error}`)
      continue
    }
    const parsed = parseSitemap(res.body)
    if (parsed.urls.length === 0 && parsed.sitemaps.length === 0) continue
    foundSitemap = true
    pending.push(...parsed.sitemaps)
    for (const url of parsed.urls) crawl.enqueue(url, 1)
    // The default locations are alternatives: stop at the first that works.
    if (configured.length === 0 && fromRobots.length === 0 && pending.length === 0) break
  }
  if (!foundSitemap && configured.length > 0) {
    crawl.error(configured[0], 'sitemap: no page URLs found')
  }
}

async function processItem(crawl: Crawl, item: QueueItem): Promise<void> {
  const { state, opts } = crawl
  const store = opts.store
  const res = await crawl.fetch(item.url, 'html')

  if (!res.ok) {
    if (res.reason === 'not_found') {
      if (await store.markPage(item.url, 'removed')) state.counts.removed += 1
      return
    }
    if (item.attempts < PAGE_RETRIES && res.reason !== 'blocked' && res.reason !== 'not_html') {
      state.queue.push({ ...item, attempts: item.attempts + 1 })
      return
    }
    if (res.reason === 'not_html') return // a file behind a page-looking URL: skip quietly
    state.counts.failed += 1
    crawl.error(item.url, res.error)
    return
  }

  // A redirect to another page: keep the target's URL as the key.
  const finalUrl = normalizeUrl(res.url) ?? item.url
  let key = item.url
  if (finalUrl !== item.url) {
    if (crawl.seen.has(finalUrl)) return // that page is (or will be) handled under its own URL
    crawl.seen.add(finalUrl)
    key = finalUrl
  }

  const page = extractPage(res.body)
  if (item.depth < MAX_CRAWL_DEPTH) {
    for (const href of page.links) crawl.enqueue(href, item.depth + 1, res.url)
  }

  const { includePatterns, excludePatterns } = opts.source
  if (!passesPathFilters(key, includePatterns, excludePatterns) || crawl.excluded.has(key)) return

  if (page.noContent) {
    state.counts.noContent += 1
    await store.markPage(key, 'no_content', 'No readable text found; the page may need JavaScript to render.')
    return
  }

  try {
    const result = await store.savePage({ url: key, title: page.title || key, text: page.text })
    state.counts[result] += 1
  } catch (err) {
    state.counts.failed += 1
    crawl.error(key, `could not save: ${err instanceof Error ? err.message : String(err)}`)
  }
}

async function finish(crawl: Crawl): Promise<void> {
  const { state, opts } = crawl
  // When discovery stopped at the page limit, pages past it were not
  // looked at, so their absence proves nothing.
  if (!state.capped) {
    for (const page of await opts.store.listPages()) {
      if (page.syncStatus !== 'active' && page.syncStatus !== 'no_content') continue
      if (crawl.seen.has(page.url)) continue
      if (await opts.store.markPage(page.url, 'removed')) state.counts.removed += 1
    }
  }
  state.phase = 'done'
}

/** Advance a sync until it finishes or the deadline passes. */
export async function runSyncSlice(opts: SliceOptions): Promise<SyncState> {
  const state: SyncState = structuredClone(opts.state)
  const crawl = new Crawl(opts, state)
  const now = opts.now ?? Date.now
  const sleep = opts.sleep ?? defaultSleep
  const concurrency = opts.concurrency ?? DEFAULT_CONCURRENCY
  const delayMs = opts.delayMs ?? DEFAULT_DELAY_MS

  if (state.phase === 'discover') {
    await discover(crawl)
    crawl.persistSeen()
    if (state.fatal) {
      state.phase = 'done'
      return state
    }
    state.phase = 'crawl'
  }

  while (state.phase === 'crawl' && state.queue.length > 0 && now() < opts.deadline) {
    const batch = state.queue.splice(0, concurrency)
    await Promise.all(batch.map((item) => processItem(crawl, item)))
    crawl.persistSeen()
    if (state.queue.length > 0 && delayMs > 0) await sleep(delayMs)
  }

  if (state.phase === 'crawl' && state.queue.length === 0) await finish(crawl)
  crawl.persistSeen()
  return state
}

/** Final status of a finished run. */
export function runOutcome(state: SyncState): 'succeeded' | 'partial' | 'failed' {
  if (state.fatal) return 'failed'
  const { counts } = state
  const saved = counts.added + counts.updated + counts.unchanged
  if (saved === 0 && (counts.failed > 0 || counts.found <= 1) && state.errors.length > 0) return 'failed'
  return counts.failed > 0 || state.errors.length > 0 ? 'partial' : 'succeeded'
}

/** What the source row shows after a run. */
export function runSummary(state: SyncState) {
  return {
    counts: state.counts,
    errors: state.errors,
    capped: state.capped,
    fatal: state.fatal,
  }
}
