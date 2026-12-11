import type { OpenwaStatus } from '@/types'

/**
 * Connect / disconnect plumbing shared by the /api/openwa/* settings routes.
 * Server-only: reads server env, never sent to the browser.
 */

/** Every event wacrm handles on /api/openwa/webhook (Tasks 7/8). */
export const OPENWA_WEBHOOK_EVENTS = [
  'message.received',
  'message.sent',
  'message.ack',
  'message.failed',
  'message.reaction',
  'message.revoked',
  'session.status',
  'session.qr',
  'session.authenticated',
  'session.disconnected',
  'session.restriction',
] as const

const OPENWA_STATUSES: ReadonlySet<string> = new Set<OpenwaStatus>([
  'created',
  'initializing',
  'qr_ready',
  'authenticating',
  'ready',
  'action_required',
  'disconnected',
  'failed',
  'restricted',
])

export function isOpenwaStatus(value: unknown): value is OpenwaStatus {
  return typeof value === 'string' && OPENWA_STATUSES.has(value)
}

/** One OpenWA session per account, named after it. */
export function openwaSessionName(accountId: string): string {
  return `wacrm-${accountId}`
}

/**
 * The base URL OpenWA delivers webhooks to: OPENWA_WEBHOOK_BASE_URL when set
 * (server-only; for when OpenWA reaches this app at another address than
 * the browser does, e.g. http://wacrm:3000 inside docker-compose.openwa.yml),
 * else NEXT_PUBLIC_SITE_URL. A set override is used alone, never falling back,
 * so a typo in it fails loudly instead of pointing OpenWA at the wrong host.
 */
export function openwaWebhookBase(): { name: string; value: string | undefined } {
  const override = process.env.OPENWA_WEBHOOK_BASE_URL?.trim()
  if (override) return { name: 'OPENWA_WEBHOOK_BASE_URL', value: override }
  return { name: 'NEXT_PUBLIC_SITE_URL', value: process.env.NEXT_PUBLIC_SITE_URL }
}

/**
 * The URL OpenWA delivers webhooks to. Built only from operator env
 * (openwaWebhookBase), never from request headers: a Host or
 * x-forwarded-host header is caller-controlled, and a URL built from one
 * would redirect every message webhook of the account to that host.
 * Null when the base is unset or not an http(s) URL.
 */
export function openwaWebhookUrl(siteUrl: string | undefined = openwaWebhookBase().value): string | null {
  const base = siteUrl?.trim().replace(/\/+$/, '')
  if (!base) return null
  let parsed: URL
  try {
    parsed = new URL(base)
  } catch {
    return null
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
  return `${base}/api/openwa/webhook`
}

/** Phone number for a pairing code: digits only, E.164 length. Null if implausible. */
export function normalizePairingPhone(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const digits = raw.replace(/\D/g, '')
  return digits.length >= 8 && digits.length <= 15 ? digits : null
}
