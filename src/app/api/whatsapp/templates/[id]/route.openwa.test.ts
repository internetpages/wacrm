import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Fixture ids local to this test.
const ACCOUNT = 'acc-tpl-id-openwa'
const USER = 'user-tpl-id-openwa'
const TEMPLATE_ID = '0b9c3f8e-2f7a-4d55-9c1e-6a7b8c9d0e1f'

const h = vi.hoisted(() => ({
  ops: [] as { kind: string; row?: Record<string, unknown> }[],
  existing: null as Record<string, unknown> | null,
  editMessageTemplate: vi.fn(),
  deleteMessageTemplate: vi.fn(),
  ensureMediaHeaderHandle: vi.fn(),
  decrypt: vi.fn(() => 'token'),
}))

function makeSupabaseMock() {
  function builder(table: string) {
    let op: { kind: string; row?: Record<string, unknown> } | null = null
    const result = () => {
      switch (table) {
        case 'profiles':
          return { data: { account_id: ACCOUNT, account_role: 'admin' }, error: null }
        case 'accounts':
          return { data: { id: ACCOUNT, name: 'Acme' }, error: null }
        case 'whatsapp_config':
          return { data: { channel: 'openwa', waba_id: null, access_token: null }, error: null }
        case 'message_templates':
          if (op?.kind === 'update') return { data: { ...h.existing, ...op.row }, error: null }
          if (op?.kind === 'delete') return { data: null, error: null }
          return { data: h.existing, error: null }
        default:
          return { data: null, error: null }
      }
    }
    const b: Record<string, unknown> = {}
    b.select = vi.fn(() => b)
    b.eq = vi.fn(() => b)
    b.is = vi.fn(() => b)
    b.update = vi.fn((row: Record<string, unknown>) => {
      op = { kind: 'update', row }
      h.ops.push(op)
      return b
    })
    b.delete = vi.fn(() => {
      op = { kind: 'delete' }
      h.ops.push(op)
      return b
    })
    b.single = vi.fn(async () => result())
    b.maybeSingle = vi.fn(async () => result())
    b.then = (resolve: (v: unknown) => unknown) => Promise.resolve(result()).then(resolve)
    return b
  }
  return {
    auth: { getUser: vi.fn(async () => ({ data: { user: { id: USER } }, error: null })) },
    from: vi.fn((table: string) => builder(table)),
  }
}

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => makeSupabaseMock()) }))
vi.mock('@/lib/whatsapp/meta-api', () => ({
  editMessageTemplate: (...args: unknown[]) => h.editMessageTemplate(...args),
  deleteMessageTemplate: (...args: unknown[]) => h.deleteMessageTemplate(...args),
}))
vi.mock('@/lib/whatsapp/template-header-handle', () => ({
  ensureMediaHeaderHandle: (...args: unknown[]) => h.ensureMediaHeaderHandle(...args),
}))
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: h.decrypt }))

import { DELETE, PATCH } from './route'
import { __resetRateLimitForTests } from '@/lib/rate-limit'

const ctx = { params: Promise.resolve({ id: TEMPLATE_ID }) }

beforeEach(() => {
  __resetRateLimitForTests()
  h.ops.length = 0
  h.existing = {
    id: TEMPLATE_ID,
    name: 'order_update',
    status: 'APPROVED',
    category: 'Utility',
    meta_template_id: null,
    language: 'en_US',
  }
  vi.stubEnv('WHATSAPP_TEMPLATES_DRY_RUN', 'false')
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('/api/whatsapp/templates/[id] on an OpenWA account', () => {
  it('edits a local template in place, keeps it approved, never calls Meta', async () => {
    const res = await PATCH(
      new Request(`http://localhost/api/whatsapp/templates/${TEMPLATE_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'order_update',
          category: 'Marketing',
          language: 'en_US',
          body_text: 'Hello {{1}}',
          footer_text: 'Reply STOP to opt out',
          sample_values: { body: ['Ana'] },
          buttons: [{ type: 'QUICK_REPLY', text: 'Stop' }],
        }),
      }),
      ctx,
    )

    expect(res.status).toBe(200)
    expect(h.editMessageTemplate).not.toHaveBeenCalled()
    expect(h.decrypt).not.toHaveBeenCalled()
    const update = h.ops.find((o) => o.kind === 'update')
    expect(update?.row).toMatchObject({
      category: 'Marketing',
      body_text: 'Hello {{1}}',
      footer_text: null,
      buttons: null,
      header_type: null,
      status: 'APPROVED',
    })
  })

  it('deletes locally without calling Meta, even for a row once synced from Meta', async () => {
    h.existing = { ...h.existing, meta_template_id: 'meta-1' }

    const res = await DELETE(new Request(`http://localhost/api/whatsapp/templates/${TEMPLATE_ID}`, { method: 'DELETE' }), ctx)

    expect(res.status).toBe(200)
    expect(h.deleteMessageTemplate).not.toHaveBeenCalled()
    expect(h.ops.some((o) => o.kind === 'delete')).toBe(true)
  })
})
