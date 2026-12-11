// ============================================================
// URL handling for the website sync: normalisation (so one page has one
// key), same-site checks, page-vs-file detection and the admin's
// include / exclude path patterns.
// ============================================================

/** Query parameters that only track a visit; dropped when normalising. */
const TRACKING_PARAMS = new Set([
  'gclid',
  'gbraid',
  'wbraid',
  'dclid',
  'fbclid',
  'msclkid',
  'yclid',
  'twclid',
  'igshid',
  'mc_cid',
  'mc_eid',
  '_ga',
  '_gl',
  '_hsenc',
  '_hsmi',
  'ref',
  'ref_src',
  'srsltid',
])

function isTrackingParam(name: string): boolean {
  const lower = name.toLowerCase()
  return lower.startsWith('utm_') || TRACKING_PARAMS.has(lower)
}

/** Links to these are files, not pages; the sync never fetches them. */
const NON_PAGE_EXTENSION =
  /\.(?:jpe?g|png|gif|webp|avif|svg|ico|bmp|tiff?|pdf|zip|rar|7z|gz|tar|mp3|mp4|m4a|ogg|wav|webm|mov|avi|mkv|css|js|mjs|json|xml|txt|csv|xlsx?|docx?|pptx?|woff2?|ttf|eot|exe|dmg|apk)$/i

/**
 * Normalise a page URL so the same page always produces the same key:
 * http(s) only, lower-case host, no default port, no fragment, no
 * tracking parameters, remaining parameters sorted, and no trailing
 * slash except on the root path. Returns null for anything that is not
 * an http(s) URL. `base` resolves relative links.
 */
export function normalizeUrl(raw: string, base?: string): string | null {
  let url: URL
  try {
    url = base ? new URL(raw.trim(), base) : new URL(raw.trim())
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  if (url.username || url.password) return null

  url.hash = ''
  url.hostname = url.hostname.toLowerCase().replace(/\.$/, '')
  if (
    (url.protocol === 'http:' && url.port === '80') ||
    (url.protocol === 'https:' && url.port === '443')
  ) {
    url.port = ''
  }

  const kept = [...url.searchParams.entries()]
    .filter(([name]) => !isTrackingParam(name))
    .sort(([a, av], [b, bv]) => (a === b ? av.localeCompare(bv) : a.localeCompare(b)))
  url.search = ''
  for (const [name, value] of kept) url.searchParams.append(name, value)

  let pathname = url.pathname.replace(/\/{2,}/g, '/')
  if (pathname.length > 1) pathname = pathname.replace(/\/+$/, '')
  url.pathname = pathname || '/'

  return url.toString()
}

/** `www.example.com` and `example.com` count as one site. */
export function siteHost(host: string): string {
  return host.toLowerCase().replace(/\.$/, '').replace(/^www\./, '')
}

/** The hosts a sync may fetch from: the start URL's host and its www/bare twin. */
export function allowedHostsFor(startUrl: string): Set<string> {
  const host = siteHost(new URL(startUrl).hostname)
  return new Set([host, `www.${host}`])
}

export function isAllowedHost(url: string, allowed: Set<string>): boolean {
  try {
    return allowed.has(new URL(url).hostname.toLowerCase().replace(/\.$/, ''))
  } catch {
    return false
  }
}

/** True for URLs that point at a file (image, PDF, script…), not a page. */
export function looksLikeFile(url: string): boolean {
  try {
    return NON_PAGE_EXTENSION.test(new URL(url).pathname)
  } catch {
    return true
  }
}

/** Default exclude patterns offered for a new source (WordPress-style sites). */
export const DEFAULT_EXCLUDE_PATTERNS = [
  '/blog/',
  '/tag/',
  '/author/',
  '/category/',
  '/cart/',
  '/checkout/',
  '/my-account/',
  '/wp-admin/',
  '/wp-login.php',
  '/feed/',
]

/**
 * Turn one admin pattern into a matcher on the URL path. A pattern
 * matches when the path starts with it (`/blog/` matches `/blog/post`),
 * `*` matches any run of characters, and a trailing `$` anchors the end.
 * A trailing slash in the pattern also matches the bare path
 * (`/blog/` matches `/blog`), since normalised URLs drop it.
 */
function patternRegex(pattern: string): RegExp {
  let p = pattern.trim()
  if (!p.startsWith('/') && !p.startsWith('*')) p = `/${p}`
  const anchored = p.endsWith('$')
  if (anchored) p = p.slice(0, -1)
  const optionalSlash = !anchored && p.length > 1 && p.endsWith('/')
  if (optionalSlash) p = p.slice(0, -1)
  const body = p
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*')
  const tail = anchored ? '$' : optionalSlash ? '(?:/|$)' : ''
  return new RegExp(`^${body}${tail}`, 'i')
}

/**
 * Apply include / exclude patterns to a URL's path. Exclude wins. With
 * no include patterns every path is included.
 */
export function passesPathFilters(
  url: string,
  include: readonly string[],
  exclude: readonly string[],
): boolean {
  let pathname: string
  try {
    pathname = new URL(url).pathname
  } catch {
    return false
  }
  const clean = (list: readonly string[]) => list.map((p) => p.trim()).filter(Boolean)
  if (clean(exclude).some((p) => patternRegex(p).test(pathname))) return false
  const inc = clean(include)
  return inc.length === 0 || inc.some((p) => patternRegex(p).test(pathname))
}
