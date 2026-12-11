import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Fixture ids local to this test.
const ACCOUNT = 'acc-tpl-openwa'
const USER = 'user-tpl-openwa'

type Write = { kind: 'insert' | 'update'; row: Record<string, unknown> }

const h = vi.hoisted(() => ({
  writes: [] as { kind: 'insert' | 'update'; row: Record<string, unknown> }[],
  channel: 'openwa' as string,
  submitMessageTemplate: vi.fn(),
  ensureMediaHeaderHandle: vi.fn(),
  decrypt: vi.fn(() => 'token'),
}))

function makeSupabaseMock() {
  function builder(table: string) {
    let write: Write | null = null
    const result = () => {
      switch (table) {
        case 'profiles':
          return { data: { account_id: ACCOUNT, account_role: 'admin' }, error: null }
        case 'accounts':
          return { data: { id: ACCOUNT, name: 'Acme' }, error: null }
        case 'whatsapp_config':
          return { data: { channel: h.channel, waba_id: null, access_token: null }, error: null }
        case 'message_templates':
          return write ? { data: { id: 'tpl-1', ...write.row }, error: null } : { data: null, error: null }
        default:
          return { data: null, error: null }
      }
    }
    const b: Record<string, unknown> = {}
    b.select = vi.fn(() => b)
    b.eq = vi.fn(() => b)
    b.is = vi.fn(() => b)
    for (const kind of ['insert', 'update'] as const) {
      b[kind] = vi.fn((row: Record<string, unknown>) => {
        write = { kind, row }
        h.writes.push(write)
        return b
      })
    }
    b.single = vi.fn(async () => result())
    b.maybeSingle = vi.fn(async () => result())
    return b
  }
  return {
    auth: { getUser: vi.fn(async () => ({ data: { user: { id: USER } }, error: null })) },
    from: vi.fn((table: string) => builder(table)),
  }
}

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => makeSupabaseMock()) }))
vi.mock('@/lib/whatsapp/meta-api', () => ({
  submitMessageTemplate: (...args: unknown[]) => h.submitMessageTemplate(...args),
}))
vi.mock('@/lib/whatsapp/template-header-handle', () => ({
  ensureMediaHeaderHandle: (...args: unknown[]) => h.ensureMediaHeaderHandle(...args),
}))
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: h.decrypt }))

import { POST } from './route'
import { __resetRateLimitForTests } from '@/lib/rate-limit'

function submit(body: Record<string, unknown>) {
  return POST(
    new Request('http://localhost/api/whatsapp/templates/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
}

beforeEach(() => {
  __resetRateLimitForTests()
  h.writes.length = 0
  h.channel = 'openwa'
  // Real (non dry-run) mode: the OpenWA branch must not depend on it.
  vi.stubEnv('WHATSAPP_TEMPLATES_DRY_RUN', 'false')
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('POST /api/whatsapp/templates/submit on an OpenWA account', () => {
  it('template create on openwa saves locally as approved without calling Meta', async () => {
    const res = await submit({
      name: 'order_update',
      category: 'Utility',
      language: 'en_US',
      body_text: 'Hi {{1}}, your order shipped.',
      sample_values: { body: ['Ana'] },
    })

    expect(res.status).toBe(200)
    expect(h.submitMessageTemplate).not.toHaveBeenCalled()
    expect(h.ensureMediaHeaderHandle).not.toHaveBeenCalled()
    expect(h.decrypt).not.toHaveBeenCalled()
    expect(h.writes).toHaveLength(1)
    expect(h.writes[0].kind).toBe('insert')
    expect(h.writes[0].row).toMatchObject({
      account_id: ACCOUNT,
      user_id: USER,
      name: 'order_update',
      body_text: 'Hi {{1}}, your order shipped.',
      status: 'APPROVED',
      meta_template_id: null,
      submission_error: null,
    })
  })

  it('drops header media, footer and buttons (body + variables only)', async () => {
    const res = await submit({
      name: 'promo',
      category: 'Marketing',
      language: 'en_US',
      header_type: 'image',
      header_media_url: 'https://cdn.test/x.png',
      body_text: 'Sale today',
      footer_text: 'Reply STOP to opt out',
      buttons: [{ type: 'QUICK_REPLY', text: 'Stop' }],
    })

    expect(res.status).toBe(200)
    expect(h.writes[0].row).toMatchObject({
      header_type: null,
      header_content: null,
      header_media_url: null,
      header_handle: null,
      footer_text: null,
      buttons: null,
      status: 'APPROVED',
    })
  })
})
