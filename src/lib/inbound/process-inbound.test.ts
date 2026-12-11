import { describe, it, expect, vi, beforeEach } from 'vitest'

/**
 * `processInbound` against a tiny in-memory Supabase: enough of the query
 * builder (select / insert / update / upsert, eq / is / in / order /
 * limit, single / maybeSingle) to run the real pipeline, with the unique
 * indexes that matter here enforced the way Postgres would:
 *   contacts (account_id, wa_lid)  WHERE wa_lid IS NOT NULL   (migration 061)
 *   contacts (account_id, wa_user_id) WHERE wa_user_id IS NOT NULL (040)
 *   messages (conversation_id, message_id)                    (037)
 */

type Row = Record<string, unknown>

const h = vi.hoisted(() => ({
  tables: {} as Record<string, Record<string, unknown>[]>,
  nextId: 0,
  rpcCalls: [] as { name: string; args: Record<string, unknown> }[],
  dispatchInboundToFlows: vi.fn(),
  resumeAwaitingReply: vi.fn(),
  runAutomationsForTrigger: vi.fn(),
  dispatchInboundToAiReply: vi.fn(),
  transcribeVoiceNote: vi.fn(),
  dispatchWebhookEvent: vi.fn(),
  flagBroadcastReply: vi.fn(),
}))

const UNIQUE: Record<string, string[][]> = {
  contacts: [
    ['account_id', 'wa_lid'],
    ['account_id', 'wa_user_id'],
  ],
  conversations: [['account_id', 'contact_id']],
  messages: [['conversation_id', 'message_id']],
  message_reactions: [['message_id', 'actor_type', 'actor_id']],
}

function conflicting(table: string, row: Row, ignoreId?: unknown): Row | undefined {
  for (const cols of UNIQUE[table] ?? []) {
    const hit = (h.tables[table] ?? []).find(
      (existing) =>
        existing.id !== ignoreId &&
        cols.every((c) => row[c] != null && existing[c] === row[c]),
    )
    if (hit) return hit
  }
  return undefined
}

function conflicts(table: string, row: Row, ignoreId?: unknown): boolean {
  return conflicting(table, row, ignoreId) !== undefined
}

/**
 * Read a column, following PostgREST's embedded-resource syntax: a
 * `conversations.account_id` filter on `messages` reads `account_id` off
 * the conversations row the message's `conversation_id` points at.
 */
function readColumn(r: Row, col: string): unknown {
  const dot = col.indexOf('.')
  if (dot < 0) return r[col]
  const relation = col.slice(0, dot)
  const field = col.slice(dot + 1)
  const fk = `${relation.replace(/s$/, '')}_id`
  const related = (h.tables[relation] ?? []).find((x) => x.id === r[fk])
  return related ? related[field] : undefined
}

const UNIQUE_VIOLATION = { code: '23505', message: 'duplicate key value' }

class Query {
  private filters: ((r: Row) => boolean)[] = []
  private op: 'select' | 'insert' | 'update' | 'upsert' | 'delete' = 'select'
  private payload: Row | null = null
  private upsertOptions: { ignoreDuplicates?: boolean } = {}
  private limitN: number | null = null
  private returning = false

  constructor(private table: string) {}

  select() {
    if (this.op !== 'select') this.returning = true
    return this
  }
  insert(row: Row) {
    this.op = 'insert'
    this.payload = row
    return this
  }
  update(patch: Row) {
    this.op = 'update'
    this.payload = patch
    return this
  }
  upsert(row: Row, options: { ignoreDuplicates?: boolean } = {}) {
    this.op = 'upsert'
    this.payload = row
    this.upsertOptions = options
    return this
  }
  delete() {
    this.op = 'delete'
    return this
  }
  eq(col: string, val: unknown) {
    this.filters.push((r) => readColumn(r, col) === val)
    return this
  }
  is(col: string, val: unknown) {
    this.filters.push((r) => (r[col] ?? null) === val)
    return this
  }
  in(col: string, vals: unknown[]) {
    this.filters.push((r) => vals.includes(r[col]))
    return this
  }
  order() {
    return this
  }
  limit(n: number) {
    this.limitN = n
    return this
  }

  private run(): { data: Row[] | null; error: unknown } {
    const rows = (h.tables[this.table] ??= [])
    const matching = () => rows.filter((r) => this.filters.every((f) => f(r)))

    switch (this.op) {
      case 'select': {
        const found = matching()
        return {
          data: this.limitN == null ? found : found.slice(0, this.limitN),
          error: null,
        }
      }
      case 'insert':
      case 'upsert': {
        const row: Row = { id: `${this.table}-${++h.nextId}`, ...this.payload }
        const existing = conflicting(this.table, row)
        if (existing) {
          if (this.op === 'upsert' && this.upsertOptions.ignoreDuplicates) {
            return { data: [], error: null }
          }
          if (this.op === 'upsert') {
            // ON CONFLICT DO UPDATE: merge into the existing row.
            Object.assign(existing, this.payload)
            return { data: [existing], error: null }
          }
          return { data: null, error: UNIQUE_VIOLATION }
        }
        rows.push(row)
        return { data: [row], error: null }
      }
      case 'update': {
        const targets = matching()
        for (const t of targets) {
          if (conflicts(this.table, { ...t, ...this.payload }, t.id)) {
            return { data: null, error: UNIQUE_VIOLATION }
          }
        }
        for (const t of targets) Object.assign(t, this.payload)
        return { data: targets, error: null }
      }
      case 'delete': {
        const gone = matching()
        h.tables[this.table] = rows.filter((r) => !gone.includes(r))
        return { data: gone, error: null }
      }
    }
  }

  single() {
    const { data, error } = this.run()
    if (error) return Promise.resolve({ data: null, error })
    if (!data || data.length !== 1) {
      return Promise.resolve({ data: null, error: { code: 'PGRST116' } })
    }
    return Promise.resolve({ data: data[0], error: null })
  }
  maybeSingle() {
    const { data, error } = this.run()
    if (error) return Promise.resolve({ data: null, error })
    return Promise.resolve({ data: data?.[0] ?? null, error: null })
  }
  then<T>(resolve: (v: { data: Row[] | null; error: unknown }) => T) {
    const result = this.run()
    return Promise.resolve(
      this.op === 'select' || this.returning
        ? result
        : { data: null, error: result.error },
    ).then(resolve)
  }
}

vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    from: (table: string) => new Query(table),
    rpc: (name: string, args: Record<string, unknown>) => {
      h.rpcCalls.push({ name, args })
      return Promise.resolve({ data: null, error: null })
    },
  }),
}))

vi.mock('@/lib/contacts/dedupe', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/contacts/dedupe')>()
  return {
    ...actual,
    // Exact-digits match is all these tests need; dedupe.ts has its own
    // tests for the trunk-variant matching.
    findExistingContact: async (_db: unknown, accountId: string, phone: string) =>
      (h.tables.contacts ?? []).find(
        (c) => c.account_id === accountId && !!phone && c.phone === phone,
      ) ?? null,
  }
})
vi.mock('@/lib/automations/engine', () => ({
  runAutomationsForTrigger: h.runAutomationsForTrigger,
  resumeAwaitingReply: h.resumeAwaitingReply,
}))
vi.mock('@/lib/flows/engine', () => ({
  dispatchInboundToFlows: h.dispatchInboundToFlows,
}))
vi.mock('@/lib/ai/auto-reply', () => ({
  dispatchInboundToAiReply: h.dispatchInboundToAiReply,
}))
vi.mock('@/lib/ai/voice-note', () => ({
  transcribeVoiceNote: h.transcribeVoiceNote,
}))
vi.mock('@/lib/webhooks/deliver', () => ({
  dispatchWebhookEvent: h.dispatchWebhookEvent,
}))
vi.mock('@/lib/whatsapp/broadcast-recipient-webhook', () => ({
  flagBroadcastReply: h.flagBroadcastReply,
}))

import { applyReaction, processInbound } from './process-inbound'
import type { InboundMessage, ParsedContent } from './types'

const CTX = { accountId: 'acc-1', configOwnerUserId: 'user-1' }
const LID = '123456789012345@lid'

const TEXT: ParsedContent = {
  contentText: 'hello',
  mediaUrl: null,
  mediaType: null,
  interactiveReplyId: null,
  errorCode: null,
  errorTitle: null,
  errorDetails: null,
}

function inbound(overrides: Partial<InboundMessage> = {}): InboundMessage {
  return {
    identity: {
      phone: '',
      waUserId: null,
      waParentUserId: null,
      waUsername: null,
      name: '',
      lid: LID,
    },
    profileName: 'Lid Person',
    externalId: 'ext-1',
    timestamp: '1700000000',
    messageType: 'text',
    content: TEXT,
    replyToExternalId: null,
    ...overrides,
  }
}

beforeEach(() => {
  h.tables = {}
  h.nextId = 0
  h.rpcCalls = []
  h.dispatchInboundToFlows.mockResolvedValue({ consumed: false })
  h.resumeAwaitingReply.mockResolvedValue(false)
  h.runAutomationsForTrigger.mockResolvedValue(undefined)
  h.dispatchInboundToAiReply.mockResolvedValue(undefined)
  h.transcribeVoiceNote.mockResolvedValue({ status: null, transcript: null })
  h.dispatchWebhookEvent.mockResolvedValue(undefined)
  h.flagBroadcastReply.mockResolvedValue(undefined)
})

describe('processInbound: lid identity', () => {
  it('lid-only sender creates contact with wa_lid', async () => {
    const result = await processInbound(inbound(), CTX)

    expect(h.tables.contacts).toHaveLength(1)
    expect(h.tables.contacts[0]).toMatchObject({
      account_id: 'acc-1',
      user_id: 'user-1',
      phone: '',
      wa_lid: LID,
      name: 'Lid Person',
    })
    expect(h.tables.messages).toHaveLength(1)
    expect(result).toEqual({
      conversationId: h.tables.conversations[0].id,
      contactId: h.tables.contacts[0].id,
      messageRowId: h.tables.messages[0].id,
    })

    // A second message from the same lid reuses the row.
    await processInbound(inbound({ externalId: 'ext-2' }), CTX)
    expect(h.tables.contacts).toHaveLength(1)
    expect(h.tables.conversations).toHaveLength(1)
    expect(h.tables.messages).toHaveLength(2)
  })

  it('later message with phone fills phone on the lid contact', async () => {
    await processInbound(inbound(), CTX)

    const both = inbound({ externalId: 'ext-2' })
    both.identity = { ...both.identity, phone: '15551230000' }
    const result = await processInbound(both, CTX)

    expect(h.tables.contacts).toHaveLength(1)
    expect(h.tables.contacts[0]).toMatchObject({
      phone: '15551230000',
      wa_lid: LID,
    })
    expect(result?.contactId).toBe(h.tables.contacts[0].id)
  })
})

describe('processInbound: idempotency', () => {
  it('same externalId twice inserts one message row', async () => {
    const first = await processInbound(inbound(), CTX)
    const second = await processInbound(inbound(), CTX)

    expect(h.tables.messages).toHaveLength(1)
    expect(first?.messageRowId).toBe(h.tables.messages[0].id)
    // Treated as a duplicate delivery, not an error: same thread resolved,
    // nothing inserted, nothing dispatched a second time.
    expect(second).toEqual({
      conversationId: first?.conversationId,
      contactId: first?.contactId,
      messageRowId: null,
    })
    expect(h.dispatchInboundToFlows).toHaveBeenCalledTimes(1)
    expect(h.rpcCalls).toHaveLength(1)
    expect(
      h.dispatchWebhookEvent.mock.calls.filter(
        (c) => c[2] === 'message.received',
      ),
    ).toHaveLength(1)
  })
})

describe('processInbound: content resolver', () => {
  it('content resolver receives the resolved conversation and contact ids', async () => {
    const resolver = vi.fn(async () => ({ ...TEXT, contentText: 'resolved' }))

    const result = await processInbound(inbound({ content: resolver }), CTX)

    expect(resolver).toHaveBeenCalledTimes(1)
    expect(resolver).toHaveBeenCalledWith({
      conversationId: h.tables.conversations[0].id,
      contactId: h.tables.contacts[0].id,
    })
    expect(result?.conversationId).toBe(h.tables.conversations[0].id)
    expect(h.tables.messages[0]).toMatchObject({ content_text: 'resolved' })
  })
})

describe('applyReaction', () => {
  // Two contacts in acc-1 and one in acc-2, each with a conversation that
  // holds a message under the SAME external id — the lookup must pick the
  // reacting contact's own message.
  beforeEach(() => {
    h.tables.conversations = [
      { id: 'conv-a', account_id: 'acc-1', contact_id: 'contact-a' },
      { id: 'conv-b', account_id: 'acc-1', contact_id: 'contact-b' },
      { id: 'conv-x', account_id: 'acc-2', contact_id: 'contact-a' },
    ]
    h.tables.messages = [
      { id: 'msg-b', conversation_id: 'conv-b', message_id: 'wamid.T' },
      { id: 'msg-x', conversation_id: 'conv-x', message_id: 'wamid.T' },
      { id: 'msg-a', conversation_id: 'conv-a', message_id: 'wamid.T' },
    ]
    h.tables.message_reactions = []
  })

  it('upserts the contact reaction on its own target message', async () => {
    await applyReaction('acc-1', 'wamid.T', '👍', 'contact-a')

    expect(h.tables.message_reactions).toEqual([
      {
        id: expect.any(String),
        message_id: 'msg-a',
        conversation_id: 'conv-a',
        actor_type: 'customer',
        actor_id: 'contact-a',
        emoji: '👍',
      },
    ])

    // A changed reaction replaces the old one rather than adding a row.
    await applyReaction('acc-1', 'wamid.T', '❤️', 'contact-a')
    expect(h.tables.message_reactions).toHaveLength(1)
    expect(h.tables.message_reactions[0]).toMatchObject({ emoji: '❤️' })
  })

  it('removes the contact reaction when the emoji is empty', async () => {
    h.tables.message_reactions = [
      { id: 'r-a', message_id: 'msg-a', conversation_id: 'conv-a', actor_type: 'customer', actor_id: 'contact-a', emoji: '👍' },
      { id: 'r-b', message_id: 'msg-b', conversation_id: 'conv-b', actor_type: 'customer', actor_id: 'contact-b', emoji: '👍' },
    ]

    await applyReaction('acc-1', 'wamid.T', '', 'contact-a')

    expect(h.tables.message_reactions.map((r) => r.id)).toEqual(['r-b'])
  })

  it('is a no-op when the target message is unknown', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    await expect(
      applyReaction('acc-1', 'wamid.NEVER_SEEN', '👍', 'contact-a'),
    ).resolves.toBeUndefined()

    expect(h.tables.message_reactions).toEqual([])
    expect(warn).toHaveBeenCalledWith(
      '[webhook] reaction target message not found; skipping',
      'wamid.NEVER_SEEN',
    )
    warn.mockRestore()
  })

  it("never matches another contact's or another account's message", async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    // contact-c has no conversation holding wamid.T in acc-1; msg-b
    // (contact-b, acc-1) and msg-x (contact-a, acc-2) carry the same id.
    await applyReaction('acc-1', 'wamid.T', '👍', 'contact-c')
    expect(h.tables.message_reactions).toEqual([])

    // contact-a in acc-2 reaches only its acc-2 message.
    await applyReaction('acc-2', 'wamid.T', '👍', 'contact-a')
    expect(h.tables.message_reactions).toHaveLength(1)
    expect(h.tables.message_reactions[0]).toMatchObject({
      message_id: 'msg-x',
      conversation_id: 'conv-x',
    })
    warn.mockRestore()
  })
})

describe('processInbound: AI auto-reply dispatch', () => {
  it('dispatches a text inbound as text', async () => {
    await processInbound(inbound(), CTX)
    expect(h.dispatchInboundToAiReply).toHaveBeenCalledWith(
      expect.objectContaining({ inboundKind: 'text', inboundMessageId: 'ext-1' }),
    )
  })

  it('dispatches a voice note so the bot can ask the customer to type', async () => {
    await processInbound(
      inbound({
        messageType: 'audio',
        content: { ...TEXT, contentText: null, mediaType: 'audio/ogg' },
      }),
      CTX,
    )
    expect(h.dispatchInboundToAiReply).toHaveBeenCalledWith(
      expect.objectContaining({ inboundKind: 'voice' }),
    )
  })

  it('transcribes a voice note and dispatches it as text when a transcript comes back', async () => {
    h.transcribeVoiceNote.mockResolvedValue({ status: 'done', transcript: 'price kya hai?' })
    await processInbound(
      inbound({
        messageType: 'audio',
        content: {
          ...TEXT,
          contentText: null,
          mediaUrl: 'https://db.example.co/storage/v1/object/public/chat-media/x.ogg',
          mediaType: 'audio/ogg',
        },
      }),
      CTX,
    )
    expect(h.transcribeVoiceNote).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        mediaUrl: 'https://db.example.co/storage/v1/object/public/chat-media/x.ogg',
        mediaType: 'audio/ogg',
      }),
    )
    expect(h.dispatchInboundToAiReply).toHaveBeenCalledWith(
      expect.objectContaining({ inboundKind: 'text' }),
    )
  })

  it('keeps the "please type" fallback when transcription fails', async () => {
    h.transcribeVoiceNote.mockResolvedValue({ status: 'failed', transcript: null })
    await processInbound(
      inbound({
        messageType: 'audio',
        content: { ...TEXT, contentText: null, mediaType: 'audio/ogg' },
      }),
      CTX,
    )
    expect(h.dispatchInboundToAiReply).toHaveBeenCalledWith(
      expect.objectContaining({ inboundKind: 'voice' }),
    )
  })

  it('does not try to transcribe a text message', async () => {
    await processInbound(inbound(), CTX)
    expect(h.transcribeVoiceNote).not.toHaveBeenCalled()
  })

  it('does not dispatch an image with no caption', async () => {
    await processInbound(
      inbound({
        messageType: 'image',
        content: { ...TEXT, contentText: null, mediaType: 'image/jpeg' },
      }),
      CTX,
    )
    expect(h.dispatchInboundToAiReply).not.toHaveBeenCalled()
  })
})
