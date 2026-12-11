import { beforeEach, describe, expect, it, vi } from 'vitest'

// Flow sends on an OpenWA account go through the gateway (numbered text
// menu for interactive), never Meta, and persist the same rows.

const h = vi.hoisted(() => ({
  inserted: [] as Record<string, unknown>[],
  /** Set: the messages insert hits the unique index on an echo-stored row. */
  insertError: null as { code: string; message: string } | null,
  adopted: [] as Record<string, unknown>[],
  convUpdates: [] as Record<string, unknown>[],
  configRow: null as Record<string, unknown> | null,
  menuUpsert: vi.fn(async () => ({ error: null })),
  decrypt: vi.fn((v: string) => v),
  sendTextMessage: vi.fn(async () => ({ messageId: 'wamid.text' })),
  sendMediaMessage: vi.fn(async () => ({ messageId: 'wamid.media' })),
  sendInteractiveButtons: vi.fn(async () => ({ messageId: 'wamid.btn' })),
  sendInteractiveList: vi.fn(async () => ({ messageId: 'wamid.list' })),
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
  sendMediaMessage: h.sendMediaMessage,
  sendInteractiveButtons: h.sendInteractiveButtons,
  sendInteractiveList: h.sendInteractiveList,
}))

vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: h.decrypt }))

vi.mock('@/lib/openwa/client', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createOpenwaClient: () => h.client,
}))

vi.mock('./admin-client', () => ({
  supabaseAdmin: () => ({
    from(table: string) {
      if (table === 'openwa_menu_prompts') return { upsert: h.menuUpsert }
      let updating = false
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: () => builder,
        update: (row: Record<string, unknown>) => {
          updating = true
          if (table === 'conversations') h.convUpdates.push(row)
          if (table === 'messages') h.adopted.push(row)
          return builder
        },
        insert: async (row: Record<string, unknown>) => {
          if (table === 'messages') {
            if (h.insertError) return { error: h.insertError }
            h.inserted.push(row)
          }
          return { error: null }
        },
        maybeSingle: async () => {
          if (table === 'messages' && updating) return { data: { id: 'msg-echo' }, error: null }
          if (table === 'contacts') {
            return {
              data: { id: 'ct-1', phone: '15551234567', wa_user_id: null, wa_lid: null },
              error: null,
            }
          }
          if (table === 'conversations') return { data: { id: 'cv-1' }, error: null }
          if (table === 'whatsapp_config') return { data: h.configRow, error: null }
          return { data: null, error: null }
        },
        single: async () => {
          throw new Error(`unexpected .single() on ${table}`)
        },
      }
      return builder
    },
  }),
}))

import {
  engineSendInteractiveButtons,
  engineSendInteractiveList,
  engineSendMedia,
  engineSendText,
} from './meta-send'

const COMMON = {
  accountId: 'acct-1',
  userId: 'u-1',
  conversationId: 'cv-1',
  contactId: 'ct-1',
}

function expectNoMeta() {
  expect(h.decrypt).not.toHaveBeenCalled()
  expect(h.sendTextMessage).not.toHaveBeenCalled()
  expect(h.sendMediaMessage).not.toHaveBeenCalled()
  expect(h.sendInteractiveButtons).not.toHaveBeenCalled()
  expect(h.sendInteractiveList).not.toHaveBeenCalled()
}

beforeEach(() => {
  vi.clearAllMocks()
  h.inserted = []
  h.insertError = null
  h.adopted = []
  h.convUpdates = []
  h.configRow = { channel: 'openwa', openwa_session_id: 'sess-1', openwa_status: 'ready' }
})

describe('flows meta-send — OpenWA channel', () => {
  it('engineSendInteractiveButtons on openwa sends numbered menu', async () => {
    const r = await engineSendInteractiveButtons({
      ...COMMON,
      bodyText: 'How can we help?',
      buttons: [
        { id: 'sales', title: 'Sales' },
        { id: 'support', title: 'Support' },
      ],
    })

    const menu = 'How can we help?\n\n1. Sales\n2. Support'
    expect(r).toEqual({ whatsapp_message_id: 'owa-1' })
    expect(h.menuUpsert).toHaveBeenCalledWith(
      expect.objectContaining({ conversation_id: 'cv-1', account_id: 'acct-1' }),
      { onConflict: 'conversation_id' },
    )
    expect(h.client.sendText).toHaveBeenCalledWith(
      'sess-1',
      expect.objectContaining({ chatId: '15551234567@c.us', text: menu }),
    )
    expect(h.inserted).toHaveLength(1)
    expect(h.inserted[0]).toMatchObject({
      conversation_id: 'cv-1',
      sender_type: 'bot',
      content_type: 'interactive',
      content_text: menu,
      message_id: 'owa-1',
      status: 'sent',
    })
    expect(h.inserted[0].interactive_payload).toMatchObject({ kind: 'buttons', body: 'How can we help?' })
    expectNoMeta()
  })

  it('engineSendInteractiveList on openwa sends numbered menu of rows', async () => {
    await engineSendInteractiveList({
      ...COMMON,
      bodyText: 'Pick',
      buttonLabel: 'Options',
      sections: [{ title: 'S', rows: [{ id: 'a', title: 'Alpha' }, { id: 'b', title: 'Beta' }] }],
    })
    expect(h.client.sendText).toHaveBeenCalledWith(
      'sess-1',
      expect.objectContaining({ text: expect.stringContaining('1. Alpha') }),
    )
    expect(h.inserted[0]).toMatchObject({ content_type: 'interactive', message_id: 'owa-1' })
    expectNoMeta()
  })

  it('engineSendText on openwa keeps the aiGenerated flag', async () => {
    const r = await engineSendText({ ...COMMON, text: 'Hello!', aiGenerated: true })
    expect(r).toEqual({ whatsapp_message_id: 'owa-1' })
    expect(h.inserted[0]).toMatchObject({
      sender_type: 'bot',
      content_type: 'text',
      content_text: 'Hello!',
      message_id: 'owa-1',
      ai_generated: true,
    })
    expect(h.convUpdates[0]?.last_message_text).toBe('Hello!')
    expectNoMeta()
  })

  it('engineSendMedia on openwa sends media through the gateway', async () => {
    const r = await engineSendMedia({
      ...COMMON,
      kind: 'image',
      link: 'https://cdn.example.com/a.png',
      caption: 'see',
    })
    expect(r).toEqual({ whatsapp_message_id: 'owa-media-1' })
    expect(h.client.sendMedia).toHaveBeenCalledWith(
      'sess-1',
      'image',
      expect.objectContaining({ url: 'https://cdn.example.com/a.png', caption: 'see' }),
    )
    expect(h.inserted[0]).toMatchObject({ content_type: 'image', message_id: 'owa-media-1' })
    expectNoMeta()
  })

  it('engineSendMedia whose echo stored the row first succeeds and takes the row over', async () => {
    // A large video: the echo outlasted its grace window and stored the row.
    h.insertError = { code: '23505', message: 'duplicate key value violates unique constraint' }
    const r = await engineSendMedia({ ...COMMON, kind: 'video', link: 'https://cdn.example.com/v.mp4' })

    expect(r).toEqual({ whatsapp_message_id: 'owa-media-1' })
    expect(h.adopted).toHaveLength(1)
    expect(h.adopted[0]).toMatchObject({ sender_type: 'bot', content_type: 'video', message_id: 'owa-media-1' })
    expect(h.convUpdates[0]?.last_message_text).toBe('[video]')
  })

  it('engineSendText still fails on any other insert error', async () => {
    h.insertError = { code: '23503', message: 'violates foreign key constraint' }
    await expect(engineSendText({ ...COMMON, text: 'x' })).rejects.toThrow(/foreign key/)
    expect(h.adopted).toHaveLength(0)
  })

  it('engineSendText on a disconnected openwa session throws not_connected', async () => {
    h.configRow = { channel: 'openwa', openwa_session_id: 'sess-1', openwa_status: 'disconnected' }
    await expect(engineSendText({ ...COMMON, text: 'x' })).rejects.toMatchObject({
      code: 'not_connected',
    })
    expect(h.inserted).toHaveLength(0)
    expectNoMeta()
  })
})
