import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { extractPage } from './extract'

const pricing = readFileSync(join(__dirname, '__fixtures__', 'wp-pricing.html'), 'utf8')

describe('extractPage on a WordPress pricing page', () => {
  const page = extractPage(pricing)

  it('takes the title from the h1', () => {
    expect(page.title).toBe('WooCommerce Hosting')
    expect(page.noContent).toBe(false)
  })

  it('turns tables into pipe-separated rows', () => {
    expect(page.text).toContain('Plan | RAM | Price')
    expect(page.text).toContain('Woo Cloud 1 | 1 GB RAM | Rs. 2,850/mo')
    expect(page.text).toContain('Woo Cloud 2 | 2 GB RAM | Rs. 4,950/mo')
  })

  it('keeps price labels next to their prices, including in hidden tabs', () => {
    expect(page.text).toContain('Starting at Rs. 2,850/mo')
    expect(page.text).toContain('Renews at Rs. 3,200/mo')
    expect(page.text).toContain('Starting at Rs. 29,000/yr')
    expect(page.text).toMatch(/### Woo Cloud 1\nStarting at Rs\. 2,850\/mo\nRenews at Rs\. 3,200\/mo/)
  })

  it('drops scripts, styles, navigation, header, footer and cookie banners', () => {
    expect(page.text).not.toContain('do-not-index')
    expect(page.text).not.toContain('color:red')
    expect(page.text).not.toContain('Skip to content')
    expect(page.text).not.toContain('We use cookies')
    expect(page.text).not.toContain('All rights reserved')
    expect(page.text).not.toMatch(/^- Blog$/m)
  })

  it('returns all links for crawling, menu included', () => {
    expect(page.links).toContain('/woocommerce-hosting/')
    expect(page.links).toContain('/contact/#form')
  })
})

describe('extractPage edge cases', () => {
  it('marks a JavaScript-only page as no content', () => {
    const page = extractPage(
      '<html><head><title>App</title></head><body><div id="root"></div><script>render()</script></body></html>',
    )
    expect(page.noContent).toBe(true)
    expect(page.text).toBe('')
    expect(page.title).toBe('App')
  })

  it('uses the title tag when there is no h1, and drops a page-level header without <main>', () => {
    const page = extractPage(
      `<html><head><title>Contact – Example</title></head><body>
       <header><a href="/">Logo</a> Menu stuff</header>
       <p>Call us on 0300 1234567 between 9am and 6pm, Monday to Saturday. We reply on WhatsApp too.</p>
       <footer>Footer links</footer></body></html>`,
    )
    expect(page.title).toBe('Contact – Example')
    expect(page.text).toContain('Call us on 0300 1234567')
    expect(page.text).not.toContain('Menu stuff')
    expect(page.text).not.toContain('Footer links')
  })
})
