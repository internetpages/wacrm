import { parse, HTMLElement, NodeType, type Node } from 'node-html-parser'

// ============================================================
// Page → clean text for the knowledge base.
//
// Keeps what a customer would ask about and drops site chrome:
// - prefers <main> / [role=main] / a single <article> / the post body;
// - removes scripts, styles, navigation, menus, cookie banners, and the
//   page-level header and footer;
// - turns tables into "cell | cell | cell" rows, so a pricing table
//   reads "Woo Cloud 1 | 1 GB RAM | Rs. 2,850/mo";
// - keeps inline text together, so "Starting at Rs. 2,850 /mo" and
//   "Renews at …" stay next to their prices;
// - keeps text inside hidden tabs and pricing cards (only markup is
//   removed, never by visibility);
// - writes headings as "## …" and list items as "- …" (light markdown).
// ============================================================

export interface ExtractedPage {
  title: string
  /** Clean text / light markdown; empty when the page had none. */
  text: string
  /** True when nothing readable was found (e.g. a JavaScript-only page). */
  noContent: boolean
  /** Raw `href` values of links in the whole document, for crawling. */
  links: string[]
}

/** Below this many characters of body text a page counts as "no content". */
export const MIN_CONTENT_CHARS = 40

const DROP_TAGS = new Set([
  'script',
  'style',
  'noscript',
  'template',
  'svg',
  'canvas',
  'iframe',
  'object',
  'embed',
  'head',
  'meta',
  'link',
  'img',
  'picture',
  'video',
  'audio',
  'source',
  'input',
  'select',
  'textarea',
])

const BLOCK_TAGS = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'body',
  'dd',
  'details',
  'dialog',
  'div',
  'dl',
  'dt',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'header',
  'hr',
  'html',
  'main',
  'nav',
  'ol',
  'p',
  'pre',
  'section',
  'summary',
  'ul',
])

/** Chrome removed wherever it appears. */
const CHROME_SELECTORS = [
  'nav',
  '[role="navigation"]',
  '[role="menubar"]',
  '[role="menu"]',
  '.menu',
  '.nav-menu',
  '.main-navigation',
  '.elementor-nav-menu',
  '.mega-menu',
  '.breadcrumb',
  '.breadcrumbs',
  '.skip-link',
  '.screen-reader-text',
  '[role="dialog"][aria-label*="cookie" i]',
]

/** Cookie / consent banners, matched on id or class. */
const COOKIE_HINT = /cookie|consent|gdpr|cmplz|cky-|borlabs|moove_gdpr|onetrust|cookieyes/i

function collapse(text: string): string {
  return text.replace(/[\s ]+/g, ' ').trim()
}

/**
 * Tidy a finished line: inline markup is joined with spaces, which
 * leaves "Rs. 2,850 /mo" and "us ." — pull price periods and
 * punctuation back onto the word before them.
 */
function tidy(line: string): string {
  return line
    .replace(/\s+\/\s*(mo|mon|month|yr|year|annum|day|week|wk)\b/gi, '/$1')
    .replace(/\s+([.,;:!?%)\]])/g, '$1')
    .replace(/([([])\s+/g, '$1')
}

function pickRoot(doc: HTMLElement): HTMLElement {
  const main = doc.querySelector('main') ?? doc.querySelector('[role="main"]')
  if (main) return main
  const articles = doc.querySelectorAll('article')
  if (articles.length === 1) return articles[0]
  const body =
    doc.querySelector('.entry-content') ??
    doc.querySelector('#content') ??
    doc.querySelector('#main')
  return body ?? doc.querySelector('body') ?? doc
}

function removeChrome(root: HTMLElement, isWholeBody: boolean): void {
  for (const sel of CHROME_SELECTORS) {
    for (const el of root.querySelectorAll(sel)) el.remove()
  }
  for (const el of root.querySelectorAll('[id], [class]')) {
    const hint = `${el.getAttribute('id') ?? ''} ${el.getAttribute('class') ?? ''}`
    if (COOKIE_HINT.test(hint)) el.remove()
  }
  if (isWholeBody) {
    // Page-level header/footer only: an <article>'s own <header> holds its title.
    for (const el of root.querySelectorAll('header, footer')) {
      if (!el.closest('article')) el.remove()
    }
    for (const el of root.querySelectorAll('aside')) el.remove()
  }
}

class TextBuilder {
  private lines: string[] = []
  private current = ''

  inline(text: string): void {
    this.current += text
  }

  /** End the current line. */
  flush(): void {
    const line = tidy(collapse(this.current))
    if (line) this.lines.push(line)
    this.current = ''
  }

  /** A blank line: a paragraph break the chunker can split on. */
  gap(): void {
    this.flush()
    if (this.lines.length > 0 && this.lines[this.lines.length - 1] !== '') this.lines.push('')
  }

  line(text: string): void {
    this.flush()
    const clean = tidy(collapse(text))
    if (clean) this.lines.push(clean)
  }

  result(): string {
    this.flush()
    // Drop a line that repeats the one before it (repeated menus, tab labels).
    const out: string[] = []
    for (const line of this.lines) {
      if (line !== '' && out.length > 0 && out[out.length - 1] === line) continue
      out.push(line)
    }
    return out.join('\n').replace(/\n{3,}/g, '\n\n').trim()
  }
}

function cellText(cell: HTMLElement): string {
  const b = new TextBuilder()
  walk(cell, b)
  return collapse(b.result().replace(/\n+/g, ' '))
}

function renderTable(table: HTMLElement, b: TextBuilder): void {
  b.gap()
  for (const row of table.querySelectorAll('tr')) {
    // Nested tables are rendered by their own row walk.
    if (row.closest('table') !== table) continue
    const cells = row.childNodes
      .filter((n): n is HTMLElement => n instanceof HTMLElement)
      .filter((c) => c.tagName === 'TD' || c.tagName === 'TH')
      .map(cellText)
    if (cells.some(Boolean)) b.line(cells.join(' | '))
  }
  b.gap()
}

function walk(node: Node, b: TextBuilder): void {
  for (const child of node.childNodes) {
    if (child.nodeType === NodeType.TEXT_NODE) {
      b.inline(child.text)
      continue
    }
    if (!(child instanceof HTMLElement)) continue
    const tag = child.tagName?.toLowerCase() ?? ''
    if (DROP_TAGS.has(tag)) continue

    if (tag === 'br') {
      b.flush()
      continue
    }
    if (/^h[1-6]$/.test(tag)) {
      b.gap()
      const text = cellText(child)
      if (text) b.line(`${'#'.repeat(Number(tag[1]))} ${text}`)
      continue
    }
    if (tag === 'table') {
      renderTable(child, b)
      continue
    }
    if (tag === 'li') {
      b.flush()
      const text = cellText(child)
      if (text) b.line(`- ${text}`)
      continue
    }
    if (tag === 'section' || tag === 'article') {
      b.gap()
      walk(child, b)
      b.gap()
      continue
    }
    if (BLOCK_TAGS.has(tag)) {
      b.flush()
      walk(child, b)
      b.flush()
      continue
    }
    // Inline element: keep its text on the current line, with a space
    // where markup would have separated words.
    b.inline(' ')
    walk(child, b)
    b.inline(' ')
  }
}

/** Extract title, clean text and links from an HTML document. */
export function extractPage(html: string): ExtractedPage {
  const doc = parse(html, {
    comment: false,
    blockTextElements: { script: false, noscript: false, style: false, pre: true },
  })

  const links = doc
    .querySelectorAll('a[href]')
    .map((a) => a.getAttribute('href') ?? '')
    .filter(Boolean)

  const titleTag = collapse(doc.querySelector('title')?.text ?? '')
  const root = pickRoot(doc)
  const isWholeBody = root.tagName === 'BODY' || root === doc
  removeChrome(root, isWholeBody)

  const h1 = collapse(root.querySelector('h1')?.text ?? doc.querySelector('h1')?.text ?? '')
  const title = h1 || titleTag

  const b = new TextBuilder()
  walk(root, b)
  const text = b.result()

  const bodyChars = text.replace(/^#+ .*$/gm, '').replace(/\s+/g, '').length
  const noContent = bodyChars < MIN_CONTENT_CHARS
  return { title: title || '', text: noContent ? '' : text, noContent, links }
}
