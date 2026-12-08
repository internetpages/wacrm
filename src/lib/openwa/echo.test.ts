import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeSupabase, type FakeTables } from '@/app/api/openwa/webhook/fake-supabase.test-helper'

// handleOpenwaEcho over the in-memory Supabase fake shared with the webhook
// route test: real lookups, the real insert-or-ignore on
// (conversation_id, message_id), the real conversation / flow_runs updates.
// Only phone dedupe and the outgoing-webhook fan-out are stubbed.

const h = vi.hoisted(() => ({
  db: null as unknown as ReturnType<typeof import('@/app/api/openwa/webhook/fake-supabase.test-helper').createFakeSupabase>,
  tables: {} as Record<string, Record<string, unknown>[]>,
  dispatchWebhookEvent: vi.fn(),
}))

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
vi.mock('@/lib/webhooks/deliver', () => ({ dispatchWebhookEvent: h.dispatchWebhookEvent }))

import { ECHO_GRACE_MS, handleOpenwaEcho, type OpenwaConfig } from './events'
import { OPENWA_DEFAULT_TIMEOUT_MS } from './client'
import { adoptEchoRow } from './sent-row'
import type { OpenwaMessagePayload } from './normalize'

const CFG: OpenwaConfig = {
  id: 'cfg-1',
  account_id: 'acc-1',
  user_id: 'user-1',
  openwa_session_id: 'sess-1',
  openwa_phone: '15559990000',
}
const CUSTOMER_CHAT = '15551230000@c.us'
const ECHO_ID = 'true_15551230000@c.us_3EB0PHONE789'

// message.sent data. Source: OpenWA (github.com/rmyndharis/OpenWA)
// docs/06-api-specification.md §6.6 Webhook Events, event catalog row
// `message.sent`: "Same message object shape as `message.received`", i.e.
// id, from, to, body, type, timestamp (epoch seconds), isGroup, kind,
// fromMe, chatId. For an own message `from` is the linked number and `to`
// the chat it went to: per §6.4.2 Messages (POST .../send-text, "Numbers
// WhatsApp holds under other digits") `message.sent` names the chat as the
// phone id (`<phone>@c.us`) or the contact's lid.
function echo(over: Partial<OpenwaMessagePayload> = {}): OpenwaMessagePayload {
  return {
    id: ECHO_ID,
    from: '15559990000@c.us',
    to: CUSTOMER_CHAT,
    chatId: CUSTOMER_CHAT,
    body: 'typed on the phone',
    type: 'text',
    timestamp: 1700000200,
    fromMe: true,
    isGroup: false,
    kind: 'individual',
    ...over,
  }
}

const noWait = { sleep: async () => {} }

beforeEach(() => {
  const tables: FakeTables = {
    contacts: [{ id: 'contact-1', account_id: 'acc-1', phone: '15551230000', name: 'Ada', wa_lid: null }],
    conversations: [
      { id: 'conv-1', account_id: 'acc-1', contact_id: 'contact-1', status: 'open', ai_autoreply_disabled: false },
    ],
    messages: [],
    flow_runs: [
      { id: 'run-1', account_id: 'acc-1', contact_id: 'contact-1', status: 'active' },
      { id: 'run-2', account_id: 'acc-1', contact_id: 'contact-1', status: 'completed' },
      { id: 'run-3', account_id: 'acc-2', contact_id: 'contact-1', status: 'active' },
    ],
  }
  h.tables = tables
  h.db = createFakeSupabase(tables)
  h.dispatchWebhookEvent.mockReset().mockResolvedValue(undefined)
})

describe('handleOpenwaEcho', () => {
  it("echo of wacrm's own send is skipped", async () => {
    h.tables.messages.push({ id: 'm-1', conversation_id: 'conv-1', sender_type: 'agent', message_id: ECHO_ID })
    const sleep = vi.fn(async () => {})

    const result = await handleOpenwaEcho(CFG, echo(), { sleep })

    expect(result).toBe('skipped_own_send')
    expect(sleep).toHaveBeenCalledWith(ECHO_GRACE_MS)
    expect(h.tables.messages).toHaveLength(1)
    expect(h.tables.conversations[0].ai_autoreply_disabled).toBe(false)
    expect(h.tables.flow_runs[0].status).toBe('active')
  })

  it('echo for an id stored during the grace window is skipped', async () => {
    // The send finishes (and stores its row) after the echo arrived.
    const sleep = vi.fn(async () => {
      h.tables.messages.push({ id: 'm-1', conversation_id: 'conv-1', sender_type: 'agent', message_id: ECHO_ID })
    })

    const result = await handleOpenwaEcho(CFG, echo(), { graceMs: 250, sleep })

    expect(result).toBe('skipped_own_send')
    expect(sleep).toHaveBeenCalledWith(250)
    expect(h.tables.messages).toHaveLength(1)
    expect(h.tables.conversations[0].ai_autoreply_disabled).toBe(false)
    expect(h.tables.flow_runs[0].status).toBe('active')
  })

  it('echo arriving 12 s before the send returns is still treated as our own send', async () => {
    // message.sent can fire before the HTTP send returns (media uploads);
    // the send may take up to the client timeout before it stores its row.
    vi.useFakeTimers()
    try {
      setTimeout(() => {
        h.tables.messages.push({ id: 'm-1', conversation_id: 'conv-1', sender_type: 'agent', message_id: ECHO_ID })
      }, 12_000)
      const pending = handleOpenwaEcho(CFG, echo())
      await vi.advanceTimersByTimeAsync(ECHO_GRACE_MS)
      expect(await pending).toBe('skipped_own_send')
    } finally {
      vi.useRealTimers()
    }
    expect(h.tables.messages).toHaveLength(1)
    expect(h.tables.conversations[0].ai_autoreply_disabled).toBe(false)
    expect(h.tables.flow_runs[0].status).toBe('active')
  })

  it('the echo grace window outlasts the OpenWA client timeout', () => {
    expect(ECHO_GRACE_MS).toBeGreaterThanOrEqual(OPENWA_DEFAULT_TIMEOUT_MS + 10_000)
  })

  it('phone-typed reply is recorded and pauses AI and flows', async () => {
    // Same external id in another account's thread: not this account's send.
    h.tables.conversations.push({ id: 'conv-x', account_id: 'acc-2', contact_id: 'contact-x' })
    h.tables.messages.push({ id: 'm-x', conversation_id: 'conv-x', sender_type: 'agent', message_id: ECHO_ID })

    const result = await handleOpenwaEcho(CFG, echo(), noWait)

    expect(result).toBe('recorded_phone_reply')
    const stored = h.tables.messages.filter((m) => m.conversation_id === 'conv-1')
    expect(stored).toHaveLength(1)
    expect(stored[0]).toMatchObject({
      sender_type: 'agent',
      sender_id: null,
      message_id: ECHO_ID,
      content_type: 'text',
      content_text: 'typed on the phone',
      status: 'sent',
      created_at: new Date(1700000200 * 1000).toISOString(),
    })
    expect(h.tables.conversations[0]).toMatchObject({
      ai_autoreply_disabled: true,
      last_message_text: 'typed on the phone',
    })
    expect(h.tables.flow_runs.map((r) => r.status)).toEqual(['paused_by_agent', 'completed', 'active'])
    expect(h.tables.flow_runs[0]).toMatchObject({ end_reason: 'agent_replied' })

    // A redelivered echo finds the row it stored and records nothing twice.
    expect(await handleOpenwaEcho(CFG, echo(), noWait)).toBe('skipped_own_send')
    expect(h.tables.messages.filter((m) => m.conversation_id === 'conv-1')).toHaveLength(1)
  })

  // §6.4.2 shows the send response's messageId serialized
  // (`true_<chat>_<hash>`); the format of message.sent's data.id is not
  // shown anywhere, so both spellings must match.
  it('stored serialized id matches an echo carrying the bare hash', async () => {
    h.tables.messages.push({ id: 'm-1', conversation_id: 'conv-1', sender_type: 'agent', message_id: ECHO_ID })

    expect(await handleOpenwaEcho(CFG, echo({ id: '3EB0PHONE789' }), noWait)).toBe('skipped_own_send')
    expect(h.tables.messages).toHaveLength(1)
    expect(h.tables.conversations[0].ai_autoreply_disabled).toBe(false)
    expect(h.tables.flow_runs[0].status).toBe('active')
  })

  it('stored bare hash matches an echo carrying the serialized id', async () => {
    h.tables.messages.push({ id: 'm-1', conversation_id: 'conv-1', sender_type: 'agent', message_id: '3EB0PHONE789' })

    expect(await handleOpenwaEcho(CFG, echo(), noWait)).toBe('skipped_own_send')
    expect(h.tables.messages).toHaveLength(1)
    expect(h.tables.conversations[0].ai_autoreply_disabled).toBe(false)
    expect(h.tables.flow_runs[0].status).toBe('active')
  })

  it('a different hash in the same account is still recorded as a phone reply', async () => {
    h.tables.messages.push(
      { id: 'm-1', conversation_id: 'conv-1', sender_type: 'agent', message_id: 'true_15551230000@c.us_3EB0OTHER111' },
      { id: 'm-2', conversation_id: 'conv-1', sender_type: 'agent', message_id: '3EB0OTHER222' },
      // Shares only a suffix with the echo's hash, not the whole segment.
      { id: 'm-3', conversation_id: 'conv-1', sender_type: 'agent', message_id: 'true_15551230000@c.us_X3EB0PHONE789' },
    )

    expect(await handleOpenwaEcho(CFG, echo(), noWait)).toBe('recorded_phone_reply')
    expect(h.tables.messages.filter((m) => m.message_id === ECHO_ID)).toHaveLength(1)
    expect(h.tables.conversations[0].ai_autoreply_disabled).toBe(true)
  })

  it('a non-content echo (revoke / protocol) is ignored and pauses nothing', async () => {
    for (const type of ['revoked', 'protocol', 'e2e_notification', 'unknown']) {
      expect(await handleOpenwaEcho(CFG, echo({ type, body: '' }), noWait)).toBe('ignored')
    }
    expect(await handleOpenwaEcho(CFG, echo({ type: 'text', body: '  ' }), noWait)).toBe('ignored')
    expect(h.tables.messages).toHaveLength(0)
    expect(h.tables.conversations[0].ai_autoreply_disabled).toBe(false)
    expect(h.tables.flow_runs[0].status).toBe('active')
  })

  it('a content echo typed on the phone (image, no caption) is still recorded', async () => {
    expect(await handleOpenwaEcho(CFG, echo({ type: 'image', body: '' }), noWait)).toBe('recorded_phone_reply')
    expect(h.tables.messages[0]).toMatchObject({ content_text: '[image]' })
    expect(h.tables.conversations[0].ai_autoreply_disabled).toBe(true)
  })

  it('group echo is ignored', async () => {
    const sleep = vi.fn(async () => {})
    const group = echo({ to: '120363000000000000@g.us', chatId: '120363000000000000@g.us', isGroup: true, kind: 'group' })

    expect(await handleOpenwaEcho(CFG, group, { sleep })).toBe('ignored')
    expect(await handleOpenwaEcho(CFG, echo({ kind: 'status', to: 'status@broadcast' }), { sleep })).toBe('ignored')
    expect(sleep).not.toHaveBeenCalled()
    expect(h.tables.messages).toHaveLength(0)
    expect(h.tables.conversations[0].ai_autoreply_disabled).toBe(false)
  })
})

// Bulk sends (POST .../messages/send-bulk, OpenWA docs/06-api-specification.md
// §6.4.2) return no per-item message ids, and §6.6 says `message.sent` fires
// for every outbound message of the session with nothing linking it to a
// batch. So a broadcast item's echo must be recognised from the recipient
// row: by an id already stored on it, or by its chat and rendered text.
describe('handleOpenwaEcho for broadcast sends', () => {
  const BROADCAST_TEXT = 'Hi Ada, the sale starts today'

  function broadcastRecipient(over: Record<string, unknown> = {}) {
    return {
      id: 'rcpt-1',
      broadcast_id: 'bc-1',
      contact_id: 'contact-1',
      status: 'pending',
      whatsapp_message_id: null,
      openwa_batch_id: 'wacrm-bc-1-0-1',
      openwa_chat_id: CUSTOMER_CHAT,
      openwa_text: BROADCAST_TEXT,
      openwa_submitted_at: '2026-12-08T10:00:00.000Z',
      ...over,
    }
  }

  beforeEach(() => {
    h.tables.broadcasts = [
      { id: 'bc-1', account_id: 'acc-1' },
      { id: 'bc-x', account_id: 'acc-2' },
    ]
    h.tables.broadcast_recipients = []
  })

  function expectNothingRecorded() {
    expect(h.tables.messages).toHaveLength(0)
    expect(h.tables.conversations[0].ai_autoreply_disabled).toBe(false)
    expect(h.tables.flow_runs[0].status).toBe('active')
  }

  it('broadcast echo matched by chat and text is skipped and stores the message id', async () => {
    h.tables.broadcast_recipients.push(broadcastRecipient())

    expect(await handleOpenwaEcho(CFG, echo({ body: BROADCAST_TEXT }), noWait)).toBe('skipped_own_send')

    expectNothingRecorded()
    expect(h.tables.broadcast_recipients[0]).toMatchObject({ whatsapp_message_id: ECHO_ID, status: 'sent' })
  })

  it('broadcast echo whose body gained a trailing newline is still skipped and back-filled', async () => {
    h.tables.broadcast_recipients.push(broadcastRecipient())

    expect(await handleOpenwaEcho(CFG, echo({ body: `${BROADCAST_TEXT}\n` }), noWait)).toBe('skipped_own_send')

    expectNothingRecorded()
    expect(h.tables.broadcast_recipients[0]).toMatchObject({ whatsapp_message_id: ECHO_ID, status: 'sent' })
  })

  it('broadcast echo whose body uses CRLF line breaks is still skipped and back-filled', async () => {
    h.tables.broadcast_recipients.push(broadcastRecipient({ openwa_text: 'Hi Ada,\nthe sale starts today' }))

    expect(
      await handleOpenwaEcho(CFG, echo({ body: 'Hi Ada,\r\nthe sale starts today\r\n' }), noWait),
    ).toBe('skipped_own_send')

    expectNothingRecorded()
    expect(h.tables.broadcast_recipients[0]).toMatchObject({ whatsapp_message_id: ECHO_ID, status: 'sent' })
  })

  it('broadcast echo matched by stored message id is skipped', async () => {
    // Filled earlier from the batch results, in the bare-hash spelling.
    h.tables.broadcast_recipients.push(broadcastRecipient({ whatsapp_message_id: '3EB0PHONE789', status: 'delivered' }))

    expect(await handleOpenwaEcho(CFG, echo({ body: BROADCAST_TEXT }), noWait)).toBe('skipped_own_send')

    expectNothingRecorded()
    expect(h.tables.broadcast_recipients[0]).toMatchObject({ whatsapp_message_id: '3EB0PHONE789', status: 'delivered' })
  })

  // §6.4.2 ("Numbers WhatsApp holds under other digits"): message.sent names
  // the chat the message went to, "that phone id or the contact's lid".
  const CUSTOMER_LID = '271828182845904@lid'

  it("broadcast echo addressed to the contact's lid is skipped and stores the message id", async () => {
    h.tables.contacts[0].wa_lid = CUSTOMER_LID
    // Sent to the phone id; the echo names the lid.
    h.tables.broadcast_recipients.push(broadcastRecipient())

    expect(await handleOpenwaEcho(CFG, echo({ to: CUSTOMER_LID, chatId: CUSTOMER_LID, body: BROADCAST_TEXT }), noWait)).toBe(
      'skipped_own_send',
    )

    expectNothingRecorded()
    expect(h.tables.broadcast_recipients[0]).toMatchObject({ whatsapp_message_id: ECHO_ID, status: 'sent' })
    // Decided before any thread lookup: nothing was created or patched.
    expect(h.tables.contacts).toHaveLength(1)
    expect(h.tables.conversations).toHaveLength(1)
  })

  it('phone reply to a lid contact with different text is still recorded', async () => {
    h.tables.contacts[0].wa_lid = CUSTOMER_LID
    h.tables.broadcast_recipients.push(broadcastRecipient())

    expect(await handleOpenwaEcho(CFG, echo({ to: CUSTOMER_LID, chatId: CUSTOMER_LID }), noWait)).toBe('recorded_phone_reply')

    expect(h.tables.messages).toHaveLength(1)
    expect(h.tables.messages[0]).toMatchObject({ conversation_id: 'conv-1', content_text: 'typed on the phone' })
    expect(h.tables.conversations[0].ai_autoreply_disabled).toBe(true)
    expect(h.tables.broadcast_recipients[0].whatsapp_message_id).toBeNull()
  })

  it('phone reply to a broadcast recipient with different text is recorded', async () => {
    h.tables.broadcast_recipients.push(broadcastRecipient())
    // Another account's broadcast with this exact chat and text is not ours.
    h.tables.broadcast_recipients.push(
      broadcastRecipient({ id: 'rcpt-x', broadcast_id: 'bc-x', openwa_text: 'typed on the phone' }),
    )

    expect(await handleOpenwaEcho(CFG, echo(), noWait)).toBe('recorded_phone_reply')

    expect(h.tables.messages).toHaveLength(1)
    expect(h.tables.conversations[0].ai_autoreply_disabled).toBe(true)
    expect(h.tables.broadcast_recipients.map((r) => r.whatsapp_message_id)).toEqual([null, null])
  })
})

// Fallback for an echo that still wins the race: the send-side insert hits
// the (conversation_id, message_id) unique index on the row the echo
// stored. The sender's row takes it over instead of failing the send.
describe('adoptEchoRow (send-side insert vs an echo-inserted row)', () => {
  const OWN_ROW = {
    conversation_id: 'conv-1',
    sender_type: 'bot',
    content_type: 'image',
    content_text: 'caption',
    message_id: ECHO_ID,
    status: 'sent',
  }

  it('a unique conflict with the echo row of the same message id is success', async () => {
    expect(await handleOpenwaEcho(CFG, echo({ body: 'caption', type: 'image' }), noWait)).toBe('recorded_phone_reply')
    const db = h.db as unknown as import('@supabase/supabase-js').SupabaseClient

    const { error } = await db.from('messages').insert(OWN_ROW)
    expect(error).toMatchObject({ code: '23505' })

    const adopted = await adoptEchoRow(db, OWN_ROW, error)
    expect(adopted).toMatchObject({ sender_type: 'bot', content_type: 'image', message_id: ECHO_ID })
    expect(h.tables.messages).toHaveLength(1)
    expect(h.tables.messages[0]).toMatchObject({ sender_type: 'bot', content_type: 'image', content_text: 'caption' })
  })

  it('any other insert error is not adopted', async () => {
    const db = h.db as unknown as import('@supabase/supabase-js').SupabaseClient
    expect(await adoptEchoRow(db, OWN_ROW, { code: '23503', message: 'fk' })).toBeNull()
    // A conflict with no stored row to take over (another index) is not success either.
    expect(await adoptEchoRow(db, OWN_ROW, { code: '23505', message: 'dup' })).toBeNull()
    expect(await adoptEchoRow(db, { ...OWN_ROW, message_id: null }, { code: '23505', message: 'dup' })).toBeNull()
  })
})
