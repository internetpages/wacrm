import { isDeliverableUrl } from '@/lib/webhooks/ssrf'
import { allowedHostsFor, isAllowedHost, normalizeUrl } from './url'

// ============================================================
// Validation of the "Website sources" form (POST / PATCH).
// Returns the cleaned row fields, or the Api translation key of the
// first problem.
// ============================================================

/** Columns the website-source routes return. */
export const SOURCE_SELECT =
  'id, start_url, sitemap_url, include_patterns, exclude_patterns, max_pages, schedule, excluded_urls, next_sync_at, last_sync_at, last_status, last_summary, created_at, updated_at'

export const MAX_SOURCES_PER_ACCOUNT = 10
export const DEFAULT_MAX_PAGES = 200
export const MAX_MAX_PAGES = 1000
const MAX_PATTERNS = 50
const MAX_PATTERN_LENGTH = 200

export const SCHEDULES = ['manual', 'daily', 'weekly'] as const
export type Schedule = (typeof SCHEDULES)[number]

export interface SourceFields {
  start_url?: string
  sitemap_url?: string | null
  include_patterns?: string[]
  exclude_patterns?: string[]
  max_pages?: number
  schedule?: Schedule
}

export type ValidationResult =
  | { ok: true; fields: SourceFields }
  | { ok: false; errorKey: string }

function patterns(value: unknown): string[] | null {
  const list =
    typeof value === 'string'
      ? value.split(/[\n,]/)
      : Array.isArray(value)
        ? value
        : null
  if (!list) return null
  const clean = list
    .filter((p): p is string => typeof p === 'string')
    .map((p) => p.trim())
    .filter(Boolean)
  if (clean.length > MAX_PATTERNS || clean.some((p) => p.length > MAX_PATTERN_LENGTH)) return null
  return [...new Set(clean)]
}

/**
 * Validate a create (`partial = false`, start_url required) or an
 * update (`partial = true`, only the fields sent). `existingStartUrl`
 * is the stored start URL, so an update's sitemap is checked against
 * the right site.
 */
export async function validateSourceInput(
  body: Record<string, unknown>,
  opts: { partial: boolean; existingStartUrl?: string; allowPrivateHosts?: Iterable<string> },
): Promise<ValidationResult> {
  const fields: SourceFields = {}

  let startUrl = opts.existingStartUrl
  if ('start_url' in body || !opts.partial) {
    const raw = typeof body.start_url === 'string' ? body.start_url : ''
    const url = normalizeUrl(raw)
    if (!url) return { ok: false, errorKey: 'ai.website.startUrlInvalid' }
    if (!(await isDeliverableUrl(url, { allowPrivateHosts: opts.allowPrivateHosts }))) {
      return { ok: false, errorKey: 'ai.website.startUrlBlocked' }
    }
    fields.start_url = url
    startUrl = url
  }

  if ('sitemap_url' in body) {
    const raw = typeof body.sitemap_url === 'string' ? body.sitemap_url.trim() : ''
    if (!raw) {
      fields.sitemap_url = null
    } else {
      const url = normalizeUrl(raw)
      if (!url || !startUrl || !isAllowedHost(url, allowedHostsFor(startUrl))) {
        return { ok: false, errorKey: 'ai.website.sitemapInvalid' }
      }
      fields.sitemap_url = url
    }
  }

  for (const key of ['include_patterns', 'exclude_patterns'] as const) {
    if (!(key in body)) continue
    const value = patterns(body[key])
    if (!value) return { ok: false, errorKey: 'ai.website.patternsInvalid' }
    fields[key] = value
  }

  if ('max_pages' in body || !opts.partial) {
    const raw = body.max_pages === undefined ? DEFAULT_MAX_PAGES : Number(body.max_pages)
    if (!Number.isInteger(raw) || raw < 1 || raw > MAX_MAX_PAGES) {
      return { ok: false, errorKey: 'ai.website.maxPagesInvalid' }
    }
    fields.max_pages = raw
  }

  if ('schedule' in body || !opts.partial) {
    const raw = body.schedule === undefined ? 'manual' : body.schedule
    if (!SCHEDULES.includes(raw as Schedule)) {
      return { ok: false, errorKey: 'ai.website.scheduleInvalid' }
    }
    fields.schedule = raw as Schedule
  }

  return { ok: true, fields }
}
