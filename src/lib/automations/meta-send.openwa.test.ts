import { beforeEach, describe, expect, it, vi } from 'vitest'

// Automation sends on an OpenWA account: never decrypt Meta credentials,
// send through the gateway, persist the same row with the OpenWA id.

const h = vi.hoisted(() => ({
  inserted: [] as Record<string, unknown>[],
  convUpdates: [] as Record<string, unknown>[],
  templateRows: [] as unknown[],
  decrypt: vi.fn((v: string) => v),
  sendTextMessage: vi.fn(async () => ({ messageId: 'wamid.text' })),
  sendTemplateMessage: vi.fn(async () => ({ messageId: 'wamid.tpl' })),
  client: {
    sendText: vi.fn(async () => ({ messageId: 'owa-1' })),
    sendMedia: vi.fn(async () => ({ messageId: 'owa-media-1' })),
    react: vi.fn(async () => undefined),
    typing: vi.fn(async () => undefined),
  },
}))

vi.mock('@/lib/whatsapp/meta-api', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  sendTextMessage: h.sendTextMessage,
  sendTemplateMessage: h.sendTemplateMessage,
}))

vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: h.decrypt }))

vi.mock('@/lib/openwa/client', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createOpenwaClient: () => h.client,
}))

vi.mock('./admin-client', () => ({
  supabaseAdmin: () => ({
    from(table: string) {
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: () => builder,
        update: (row: Record<string, unknown>) => {
          if (table === 'conversations') h.convUpdates.push(row)
          return builder
        },
        insert: async (row: Record<string, unknown>) => {
          if (table === 'messages') h.inserted.push(row)
          return { error: null }
        },
        maybeSingle: async () => {
          if (table === 'contacts') {
            return {
              data: { id: 'ct-1', phone: '15551234567', wa_user_id: null, wa_lid: null },
              error: null,
            }
          }
          if (table === 'conversations') return { data: { id: 'cv-1' }, error: null }
          if (table === 'whatsapp_config') {
            return {
              data: { channel: 'openwa', openwa_session_id: 'sess-1', openwa_status: 'ready' },
              error: null,
            }
          }
          return { data: null, error: null }
        },
        single: async () => {
          throw new Error(`unexpected .single() on ${table} (Meta credential load)`)
        },
        then: (resolve: (r: { data: unknown; error: null }) => unknown) =>
          resolve({
            data: table === 'message_templates' ? h.templateRows : null,
            error: null,
          }),
      }
      return builder
    },
  }),
}))

import { engineSendTemplate, engineSendText } from './meta-send'

const COMMON = {
  accountId: 'acct-1',
  userId: 'u-1',
  conversationId: 'cv-1',
  contactId: 'ct-1',
}

beforeEach(() => {
  vi.clearAllMocks()
  h.inserted = []
  h.convUpdates = []
  h.templateRows = []
})

describe('automations meta-send — OpenWA channel', () => {
  it('engineSendText on openwa does not decrypt meta credentials', async () => {
    const r = await engineSendText({ ...COMMON, text: 'Thanks!' })

    expect(r).toEqual({ whatsapp_message_id: 'owa-1' })
    expect(h.decrypt).not.toHaveBeenCalled()
    expect(h.sendTextMessage).not.toHaveBeenCalled()
    expect(h.client.sendText).toHaveBeenCalledWith(
      'sess-1',
      expect.objectContaining({ chatId: '15551234567@c.us', text: 'Thanks!' }),
    )
    expect(h.inserted[0]).toMatchObject({
      conversation_id: 'cv-1',
      sender_type: 'bot',
      content_type: 'text',
      content_text: 'Thanks!',
      message_id: 'owa-1',
      status: 'sent',
    })
    expect(h.convUpdates[0]?.last_message_text).toBe('Thanks!')
  })

  it('engineSendTemplate on openwa sends the rendered body as text', async () => {
    h.templateRows = [
      {
        id: 'tpl-1',
        user_id: 'u-1',
        name: 'order_update',
        category: 'Utility',
        language: 'en_US',
        body_text: 'Your order {{1}} ships on {{2}}',
        created_at: '2026-01-01T00:00:00Z',
      },
    ]
    await engineSendTemplate({
      ...COMMON,
      templateName: 'order_update',
      language: 'en_US',
      params: ['A123', 'Friday'],
    })

    expect(h.sendTemplateMessage).not.toHaveBeenCalled()
    expect(h.decrypt).not.toHaveBeenCalled()
    expect(h.client.sendText).toHaveBeenCalledWith(
      'sess-1',
      expect.objectContaining({ text: 'Your order A123 ships on Friday' }),
    )
    expect(h.inserted[0]).toMatchObject({
      content_type: 'template',
      content_text: 'Your order A123 ships on Friday',
      template_name: 'order_update',
      message_id: 'owa-1',
    })
  })

  it('engineSendTemplate on openwa with no local template body fails before sending', async () => {
    await expect(
      engineSendTemplate({ ...COMMON, templateName: 'missing', params: [] }),
    ).rejects.toThrow()
    expect(h.client.sendText).not.toHaveBeenCalled()
    expect(h.inserted).toHaveLength(0)
  })
})
