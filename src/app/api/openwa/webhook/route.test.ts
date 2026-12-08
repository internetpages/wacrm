import { createHmac } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { encrypt } from '@/lib/whatsapp/encryption'
import { createFakeSupabase, type FakeTables } from './fake-supabase.test-helper'

// Fixture sources (OpenWA, github.com/rmyndharis/OpenWA):
// - "docs" = docs/06-api-specification.md. §6.4.8 Webhooks gives the signature
//   header `X-OpenWA-Signature: sha256=<hex>` (HMAC-SHA256 of the raw body)
//   and the ack / reaction shapes; §6.6 Webhook Events gives the envelope and
//   the per-event `data` rows cited at each fixture below.
// - "interface" = src/engine/interfaces/whatsapp-engine.interface.ts
//   (IncomingMessage, ReactionEvent).
//
// Every request below crosses the real route boundary: a raw body signed
// with HMAC-SHA256 as docs §6.4.8 describes, the real
// signature check and envelope parse, the real after() dispatch, the real
// event handlers and the real processInbound pipeline, over an in-memory
// Supabase fake. Only the downstream fan-out (flows, automations, AI,
// outgoing webhooks) and phone dedupe are stubbed.

const h = vi.hoisted(() => ({
  db: null as unknown as ReturnType<typeof import('./fake-supabase.test-helper').createFakeSupabase>,
  tables: {} as Record<string, Record<string, unknown>[]>,
  afterCallbacks: [] as (() => Promise<void> | void)[],
  dispatchInboundToFlows: vi.fn(),
  resumeAwaitingReply: vi.fn(),
  runAutomationsForTrigger: vi.fn(),
  dispatchInboundToAiReply: vi.fn(),
  dispatchWebhookEvent: vi.fn(),
}))

vi.mock('next/server', async () => {
  const actual = await vi.importActual<typeof import('next/server')>('next/server')
  return {
    ...actual,
    after: (cb: () => Promise<void> | void) => {
      h.afterCallbacks.push(cb)
    },
  }
})

// Every module's lazily-created service-role client resolves to the
// current test's fake.
vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    from: (table: string) => h.db.from(table),
    rpc: (...args: unknown[]) => (h.db.rpc as (...a: unknown[]) => unknown)(...args),
    get storage() {
      return h.db.storage
    },
  }),
}))

vi.mock('@/lib/contacts/dedupe', () => ({
  findExistingContact: async (_db: unknown, accountId: string, phone: string) =>
    (h.tables.contacts ?? []).find((c) => c.account_id === accountId && c.phone === phone) ?? null,
  isUniqueViolation: () => false,
}))
vi.mock('@/lib/flows/engine', () => ({ dispatchInboundToFlows: h.dispatchInboundToFlows }))
vi.mock('@/lib/automations/engine', () => ({
  resumeAwaitingReply: h.resumeAwaitingReply,
  runAutomationsForTrigger: h.runAutomationsForTrigger,
}))
vi.mock('@/lib/ai/auto-reply', () => ({ dispatchInboundToAiReply: h.dispatchInboundToAiReply }))
vi.mock('@/lib/webhooks/deliver', () => ({ dispatchWebhookEvent: h.dispatchWebhookEvent }))

import { POST } from './route'
import { ECHO_GRACE_MS } from '@/lib/openwa/events'

const SECRET = 'a'.repeat(64)
const SESSION_ID = 'sess-1'
const CUSTOMER_CHAT = '15551230000@c.us'
const IN_ID = 'false_15551230000@c.us_3EB0ABC123'
const OUT_ID = 'true_15551230000@c.us_3EB0OUT456'

// Envelope: docs §6.6 — `event`, `timestamp` (ISO-8601 dispatch time),
// `sessionId`, `idempotencyKey`, `deliveryId` always present; `data` is the
// event payload.
function envelope(event: string, data: Record<string, unknown>, over: Record<string, unknown> = {}) {
  return {
    event,
    timestamp: '2026-12-08T10:00:00.000Z',
    sessionId: SESSION_ID,
    idempotencyKey: `msg_${SESSION_ID}_${String(data.id ?? data.messageId ?? 'x')}_wh-1`,
    deliveryId: 'dlv_550e8400-e29b-41d4-a716-446655440000',
    data,
    ...over,
  }
}

// message.received data: docs §6.6 message.received row and IncomingMessage in
// the interface — id, from, to, chatId, body, type, timestamp (epoch seconds),
// fromMe, isGroup, kind, contact (by default only name / pushName), and,
// when present, media{mimetype,filename?,data?,omitted?,sizeBytes?},
// senderPhone, quotedMessage{id,body}.
function inbound(over: Record<string, unknown> = {}) {
  return {
    id: IN_ID,
    from: CUSTOMER_CHAT,
    to: '15559990000@c.us',
    chatId: CUSTOMER_CHAT,
    body: 'hello',
    type: 'text',
    timestamp: 1700000000,
    fromMe: false,
    isGroup: false,
    kind: 'individual',
    contact: { name: 'Ada', pushName: 'Ada' },
    ...over,
  }
}

function sign(raw: string, secret: string) {
  return `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`
}

function request(body: unknown, secret: string | null = SECRET) {
  const raw = JSON.stringify(body)
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (secret) headers['X-OpenWA-Signature'] = sign(raw, secret)
  return new Request('http://localhost/api/openwa/webhook', { method: 'POST', headers, body: raw })
}

/** POST, then drain after() exactly as the runtime would. */
async function deliver(body: unknown, secret: string | null = SECRET) {
  const res = await POST(request(body, secret))
  const callbacks = h.afterCallbacks.splice(0)
  for (const cb of callbacks) await cb()
  return res
}

const config = () => h.tables.whatsapp_config[0]

function seedThread() {
  h.tables.contacts.push({ id: 'contact-1', account_id: 'acc-1', phone: '15551230000', name: 'Ada', wa_lid: null })
  h.tables.conversations.push({ id: 'conv-1', account_id: 'acc-1', contact_id: 'contact-1', status: 'open' })
}

const fetchMock = vi.fn()

beforeEach(() => {
  const tables: FakeTables = {
    whatsapp_config: [
      {
        id: 'cfg-1',
        account_id: 'acc-1',
        user_id: 'user-1',
        channel: 'openwa',
        openwa_session_id: SESSION_ID,
        openwa_status: 'qr_ready',
        openwa_phone: null,
      },
    ],
    openwa_session_secrets: [{ config_id: 'cfg-1', webhook_secret: encrypt(SECRET) }],
    contacts: [],
    conversations: [],
    messages: [],
    message_reactions: [],
    openwa_menu_prompts: [],
  }
  h.tables = tables
  h.db = createFakeSupabase(tables)
  h.afterCallbacks = []
  h.dispatchInboundToFlows.mockResolvedValue({ consumed: false })
  h.resumeAwaitingReply.mockResolvedValue(false)
  h.runAutomationsForTrigger.mockResolvedValue(undefined)
  h.dispatchInboundToAiReply.mockResolvedValue(undefined)
  h.dispatchWebhookEvent.mockResolvedValue(undefined)
  vi.stubEnv('OPENWA_BASE_URL', 'http://openwa.test')
  vi.stubEnv('OPENWA_API_KEY', 'test-openwa-key')
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('POST /api/openwa/webhook: authentication', () => {
  it('invalid signature returns 401', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const res = await deliver(envelope('message.received', inbound()), 'wrong-secret-wrong-secret')
    expect(res.status).toBe(401)
    expect(h.tables.messages).toHaveLength(0)

    const unsigned = await deliver(envelope('message.received', inbound()), null)
    expect(unsigned.status).toBe(401)
    expect(h.tables.contacts).toHaveLength(0)
    expect(h.afterCallbacks).toHaveLength(0)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('invalid signature'), SESSION_ID)
    warn.mockRestore()
  })

  it('unknown session returns 200 ignored', async () => {
    const res = await deliver(envelope('message.received', inbound(), { sessionId: 'not-ours' }), null)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ status: 'ignored' })
    expect(h.tables.messages).toHaveLength(0)
  })
})

describe('POST /api/openwa/webhook: message.received', () => {
  it('message.received text creates message via processInbound', async () => {
    const res = await deliver(envelope('message.received', inbound()))
    expect(res.status).toBe(200)

    expect(h.tables.contacts).toHaveLength(1)
    expect(h.tables.contacts[0]).toMatchObject({ account_id: 'acc-1', user_id: 'user-1', phone: '15551230000', name: 'Ada' })
    expect(h.tables.conversations).toHaveLength(1)
    expect(h.tables.messages).toHaveLength(1)
    expect(h.tables.messages[0]).toMatchObject({
      conversation_id: h.tables.conversations[0].id,
      sender_type: 'customer',
      content_type: 'text',
      content_text: 'hello',
      message_id: IN_ID,
      interactive_reply_id: null,
      created_at: '2023-11-14T22:13:20.000Z',
    })
    expect(h.dispatchInboundToFlows).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.objectContaining({ kind: 'text', text: 'hello' }) }),
    )
  })

  it('redelivered message.received stores one row', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    const body = envelope('message.received', inbound())
    await deliver(body)
    await deliver(body)
    expect(info).toHaveBeenCalledWith(expect.stringContaining('duplicate inbound message'), IN_ID)
    info.mockRestore()

    expect(h.tables.messages).toHaveLength(1)
    expect(h.tables.contacts).toHaveLength(1)
    expect(h.tables.conversations).toHaveLength(1)
    // The replay stops at the idempotency boundary: no second fan-out.
    expect(h.dispatchInboundToFlows).toHaveBeenCalledTimes(1)
  })

  it('omitted media is fetched and mirrored', async () => {
    const pdf = Buffer.from('%PDF-1.7 fake document bytes')
    // getMessageMedia serves raw bytes; documents come back as octet-stream.
    fetchMock.mockResolvedValue(new Response(pdf, { status: 200, headers: { 'content-type': 'application/octet-stream' } }))

    await deliver(
      envelope(
        'message.received',
        inbound({
          type: 'document',
          body: '',
          media: { mimetype: 'application/pdf', filename: 'invoice.pdf', omitted: true, sizeBytes: pdf.byteLength },
        }),
      ),
    )

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe(
      `http://openwa.test/api/sessions/${SESSION_ID}/messages/${encodeURIComponent(CUSTOMER_CHAT)}/${encodeURIComponent(IN_ID)}/media`,
    )
    expect((init.headers as Record<string, string>)['X-API-Key']).toBe('test-openwa-key')

    expect(h.db.uploads).toHaveLength(1)
    const upload = h.db.uploads[0]
    expect(upload).toMatchObject({ bucket: 'chat-media', bytes: pdf.byteLength, contentType: 'application/pdf' })
    expect(upload.path).toMatch(/^account-acc-1\/inbound\/.*invoice\.pdf$/)

    expect(h.tables.messages[0]).toMatchObject({
      content_type: 'document',
      content_text: 'invoice.pdf',
      media_type: 'application/pdf',
      media_url: `https://cdn.test/chat-media/${upload.path}`,
    })
  })

  it('inline media is decoded and mirrored without a gateway fetch', async () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4])
    await deliver(
      envelope(
        'message.received',
        inbound({ type: 'image', body: 'look', media: { mimetype: 'image/jpeg', data: jpeg.toString('base64') } }),
      ),
    )

    expect(fetchMock).not.toHaveBeenCalled()
    expect(h.db.uploads).toHaveLength(1)
    expect(h.db.uploads[0]).toMatchObject({ bytes: jpeg.byteLength, contentType: 'image/jpeg' })
    expect(h.tables.messages[0]).toMatchObject({
      content_type: 'image',
      content_text: 'look',
      media_type: 'image/jpeg',
      media_url: `https://cdn.test/chat-media/${h.db.uploads[0].path}`,
    })
  })

  it('media over the bucket limit with no caption or filename is not a blank bubble', async () => {
    await deliver(
      envelope(
        'message.received',
        inbound({
          type: 'video',
          body: '',
          media: { mimetype: 'video/mp4', omitted: true, sizeBytes: 500 * 1024 * 1024 },
        }),
      ),
    )

    expect(fetchMock).not.toHaveBeenCalled()
    expect(h.db.uploads).toHaveLength(0)
    expect(h.tables.messages[0]).toMatchObject({ content_type: 'video', content_text: '[video]', media_url: null })
  })

  it('media whose mirror fails with no caption or filename falls back to its type', async () => {
    fetchMock.mockResolvedValue(new Response('gone', { status: 500 }))
    await deliver(
      envelope(
        'message.received',
        inbound({ type: 'image', body: '', media: { mimetype: 'image/jpeg', omitted: true, sizeBytes: 1000 } }),
      ),
    )

    expect(h.tables.messages[0]).toMatchObject({ content_type: 'image', content_text: '[image]', media_url: null })
  })

  it('reply "2" with an open menu advances as interactive reply', async () => {
    seedThread()
    h.tables.openwa_menu_prompts.push({
      conversation_id: 'conv-1',
      account_id: 'acc-1',
      options: [
        { id: 'opt_sales', title: 'Sales' },
        { id: 'opt_support', title: 'Support' },
      ],
      sent_at: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    })

    await deliver(envelope('message.received', inbound({ body: '2' })))

    expect(h.tables.messages).toHaveLength(1)
    expect(h.tables.messages[0]).toMatchObject({
      conversation_id: 'conv-1',
      content_type: 'interactive',
      interactive_reply_id: 'opt_support',
      content_text: 'Support',
    })
    // The prompt is consumed so a later "2" is plain text again.
    expect(h.tables.openwa_menu_prompts).toHaveLength(0)
    expect(h.dispatchInboundToFlows).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.objectContaining({ kind: 'interactive_reply', reply_id: 'opt_support' }),
      }),
    )
  })

  it('redelivered numbered reply does not consume the next menu', async () => {
    seedThread()
    const menuA = [
      { id: 'opt_sales', title: 'Sales' },
      { id: 'opt_support', title: 'Support' },
    ]
    h.tables.openwa_menu_prompts.push({
      conversation_id: 'conv-1',
      account_id: 'acc-1',
      options: menuA,
      sent_at: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    })
    const reply = envelope('message.received', inbound({ body: '2' }))
    await deliver(reply)
    expect(h.tables.openwa_menu_prompts).toHaveLength(0)

    // The flow advances and sends menu B, as the menu-prompt upsert in src/lib/openwa/send.ts would.
    h.tables.openwa_menu_prompts.push({
      conversation_id: 'conv-1',
      account_id: 'acc-1',
      options: [
        { id: 'opt_billing', title: 'Billing' },
        { id: 'opt_tech', title: 'Technical' },
      ],
      sent_at: new Date().toISOString(),
    })

    // OpenWA redelivers the same "2".
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    await deliver(reply)
    info.mockRestore()

    expect(h.tables.messages).toHaveLength(1)
    expect(h.tables.openwa_menu_prompts).toHaveLength(1)
    expect(h.tables.openwa_menu_prompts[0].options).toEqual([
      { id: 'opt_billing', title: 'Billing' },
      { id: 'opt_tech', title: 'Technical' },
    ])
  })

  it('plain digit without an open menu stays text', async () => {
    seedThread()
    await deliver(envelope('message.received', inbound({ body: '2' })))
    expect(h.tables.messages[0]).toMatchObject({ content_type: 'text', content_text: '2', interactive_reply_id: null })

    // A prompt older than 24 h is not open either, and is left in place.
    h.tables.openwa_menu_prompts.push({
      conversation_id: 'conv-1',
      account_id: 'acc-1',
      options: [
        { id: 'opt_sales', title: 'Sales' },
        { id: 'opt_support', title: 'Support' },
      ],
      sent_at: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
    })
    await deliver(envelope('message.received', inbound({ id: 'false_15551230000@c.us_3EB0SECOND', body: '2' })))
    expect(h.tables.messages[1]).toMatchObject({ content_type: 'text', content_text: '2', interactive_reply_id: null })
    expect(h.tables.openwa_menu_prompts).toHaveLength(1)
    expect(h.dispatchInboundToFlows).toHaveBeenLastCalledWith(
      expect.objectContaining({ message: expect.objectContaining({ kind: 'text', text: '2' }) }),
    )
  })

  it('group and own messages are acknowledged and dropped', async () => {
    const group = await deliver(
      envelope(
        'message.received',
        inbound({ from: '120363000000000000@g.us', chatId: '120363000000000000@g.us', isGroup: true, kind: 'group' }),
      ),
    )
    expect(group.status).toBe(200)
    await deliver(envelope('message.received', inbound({ fromMe: true })))
    expect(h.tables.contacts).toHaveLength(0)
    expect(h.tables.messages).toHaveLength(0)
  })
})

describe('POST /api/openwa/webhook: message events', () => {
  it('message.ack read updates message status', async () => {
    seedThread()
    h.tables.messages.push({ id: 'm-out', conversation_id: 'conv-1', message_id: OUT_ID, sender_type: 'agent', status: 'sent' })

    // message.ack data: docs §6.6 event catalog (and §6.4.8) `{ id, messageId, status, ack, chatId? }`;
    // `status` is pending|sent|delivered|read|failed. The `ack: 3` value for read is not documented.
    const res = await deliver(
      envelope('message.ack', { id: OUT_ID, messageId: OUT_ID, status: 'read', ack: 3, chatId: CUSTOMER_CHAT }),
    )

    expect(res.status).toBe(200)
    expect(h.tables.messages[0].status).toBe('read')
    expect(h.dispatchWebhookEvent).toHaveBeenCalledWith(
      expect.anything(),
      'acc-1',
      'message.status_updated',
      expect.objectContaining({ whatsapp_message_id: OUT_ID, conversation_id: 'conv-1', status: 'read' }),
    )
  })

  it('message.reaction applies the sender reaction to the stored message', async () => {
    seedThread()
    h.tables.messages.push({ id: 'm-out', conversation_id: 'conv-1', message_id: OUT_ID, sender_type: 'agent', status: 'read' })

    // message.reaction data: docs §6.6 `{ messageId, chatId, reaction, senderId, reactions? }`
    // (ReactionEvent in whatsapp-engine.interface.ts).
    await deliver(
      envelope('message.reaction', { messageId: OUT_ID, chatId: CUSTOMER_CHAT, reaction: '👍', senderId: CUSTOMER_CHAT }),
    )
    expect(h.tables.message_reactions).toHaveLength(1)
    expect(h.tables.message_reactions[0]).toMatchObject({
      message_id: 'm-out',
      conversation_id: 'conv-1',
      actor_type: 'customer',
      actor_id: 'contact-1',
      emoji: '👍',
    })

    // `reaction` is empty when removed.
    await deliver(envelope('message.reaction', { messageId: OUT_ID, chatId: CUSTOMER_CHAT, reaction: '', senderId: CUSTOMER_CHAT }))
    expect(h.tables.message_reactions).toHaveLength(0)
    // A reaction is never a message row and never creates a contact.
    expect(h.tables.messages).toHaveLength(1)
    expect(h.tables.contacts).toHaveLength(1)
  })

  it('message.reaction from an @lid sender resolves through the message conversation', async () => {
    // The contact is stored by phone; the reaction names only its @lid.
    seedThread()
    h.tables.messages.push({ id: 'm-out', conversation_id: 'conv-1', message_id: OUT_ID, sender_type: 'agent', status: 'read' })

    await deliver(
      envelope('message.reaction', { messageId: OUT_ID, chatId: '987654321012345@lid', reaction: '❤️', senderId: '987654321012345@lid' }),
    )
    expect(h.tables.message_reactions).toHaveLength(1)
    expect(h.tables.message_reactions[0]).toMatchObject({ message_id: 'm-out', actor_id: 'contact-1', emoji: '❤️' })
  })

  it('message.reaction by the linked number itself is not stored as a customer reaction', async () => {
    seedThread()
    config().openwa_phone = '15559990000'
    h.tables.messages.push({ id: 'm-in', conversation_id: 'conv-1', message_id: IN_ID, sender_type: 'customer', status: 'delivered' })

    await deliver(
      envelope('message.reaction', { messageId: IN_ID, chatId: CUSTOMER_CHAT, reaction: '👍', senderId: '15559990000@c.us' }),
    )
    expect(h.tables.message_reactions).toHaveLength(0)
  })

  it('message.revoked is acknowledged and leaves the stored message alone', async () => {
    seedThread()
    h.tables.messages.push({ id: 'm-in', conversation_id: 'conv-1', message_id: IN_ID, content_text: 'oops', status: 'delivered' })
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})

    // message.revoked data: docs §6.6 `{ id, revokedId?, chatId, from, to, type: "revoked", body: "", timestamp }`.
    const res = await deliver(
      envelope('message.revoked', {
        id: IN_ID,
        revokedId: IN_ID,
        chatId: CUSTOMER_CHAT,
        from: CUSTOMER_CHAT,
        to: '15559990000@c.us',
        type: 'revoked',
        body: '',
        timestamp: 1700000100,
      }),
    )

    expect(res.status).toBe(200)
    expect(h.tables.messages[0]).toMatchObject({ content_text: 'oops' })
    expect(info).toHaveBeenCalledWith(expect.stringContaining('revoked'), IN_ID)
    info.mockRestore()
  })

  it('message.sent typed on the phone is recorded after the grace wait', async () => {
    seedThread()
    // message.sent data: docs §6.6 message.sent row, "Same message object
    // shape as message.received"; own message, so `from` is the linked
    // number and `to` the customer's chat.
    const sent = inbound({ id: OUT_ID, from: '15559990000@c.us', to: CUSTOMER_CHAT, fromMe: true, body: 'from phone' })
    vi.useFakeTimers()
    try {
      const res = await POST(request(envelope('message.sent', sent)))
      expect(res.status).toBe(200)
      const done = Promise.all(h.afterCallbacks.splice(0).map((cb) => cb()))
      await vi.advanceTimersByTimeAsync(ECHO_GRACE_MS - 1)
      expect(h.tables.messages).toHaveLength(0)
      await vi.advanceTimersByTimeAsync(1)
      await done
    } finally {
      vi.useRealTimers()
    }
    expect(h.tables.messages).toHaveLength(1)
    expect(h.tables.messages[0]).toMatchObject({
      conversation_id: 'conv-1',
      sender_type: 'agent',
      sender_id: null,
      message_id: OUT_ID,
      content_text: 'from phone',
    })
    expect(h.tables.conversations[0]).toMatchObject({ ai_autoreply_disabled: true })
  })
})

describe('POST /api/openwa/webhook: session events', () => {
  it('session.authenticated stores phone and marks ready', async () => {
    // docs §6.6 `{ sessionId, phone, pushName }`.
    await deliver(envelope('session.authenticated', { sessionId: SESSION_ID, phone: '15559990000', pushName: 'Shop' }))
    expect(config()).toMatchObject({ openwa_phone: '15559990000', openwa_status: 'ready' })
  })

  it('session.disconnected marks config disconnected', async () => {
    config().openwa_status = 'ready'
    // docs §6.6 `{ sessionId, reason }`.
    await deliver(envelope('session.disconnected', { sessionId: SESSION_ID, reason: 'NAVIGATION' }))
    expect(config().openwa_status).toBe('disconnected')
  })

  it('session.status mirrors a known status and ignores an unknown one', async () => {
    // docs §6.6 `{ sessionId, status }`, status one of created|initializing|qr_ready|
    // authenticating|ready|disconnected|action_required|failed.
    await deliver(envelope('session.status', { sessionId: SESSION_ID, status: 'authenticating' }))
    expect(config().openwa_status).toBe('authenticating')

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await deliver(envelope('session.status', { sessionId: SESSION_ID, status: 'something_new' }))
    expect(config().openwa_status).toBe('authenticating')
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })

  it('session.restriction active marks restricted; a lift leaves the status alone', async () => {
    config().openwa_status = 'ready'
    // docs §6.6 `{ sessionId, active, kind, code, expiresAt }`.
    await deliver(
      envelope('session.restriction', {
        sessionId: SESSION_ID,
        active: true,
        kind: 'reachout_timelock',
        code: 'TIMELOCK',
        expiresAt: '2026-12-09T10:00:00.000Z',
      }),
    )
    expect(config().openwa_status).toBe('restricted')

    await deliver(
      envelope('session.restriction', {
        sessionId: SESSION_ID,
        active: false,
        kind: 'reachout_timelock',
        code: 'TIMELOCK',
        expiresAt: null,
      }),
    )
    expect(config().openwa_status).toBe('restricted')
  })
})
