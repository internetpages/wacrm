import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { OpenwaClient } from './client'

const upsert = vi.fn(async () => ({ error: null }))
const adminFrom = vi.fn(() => ({ upsert }))
vi.mock('@/lib/flows/admin-client', () => ({ supabaseAdmin: () => ({ from: adminFrom }) }))

import { OpenwaNotConnectedError } from './account'
import {
  openwaSendInteractive,
  openwaSendMedia,
  openwaSendReaction,
  openwaSendText,
  openwaSendTyping,
} from './send'

function fakeDb(row: Record<string, unknown> | null) {
  const maybeSingle = vi.fn(async () => ({ data: row, error: null }))
  const eq = vi.fn(() => ({ maybeSingle }))
  const select = vi.fn(() => ({ eq }))
  return { from: vi.fn(() => ({ select })), eq } as never
}

function fakeClient() {
  return {
    sendText: vi.fn(async () => ({ messageId: 'wamid-1' })),
    sendMedia: vi.fn(async () => ({ messageId: 'wamid-2' })),
    react: vi.fn(async () => undefined),
    typing: vi.fn(async () => undefined),
  } as unknown as OpenwaClient & {
    sendText: ReturnType<typeof vi.fn>
    sendMedia: ReturnType<typeof vi.fn>
    react: ReturnType<typeof vi.fn>
    typing: ReturnType<typeof vi.fn>
  }
}

const ready = { openwa_session_id: 'sess-1', openwa_status: 'ready' }
const contact = { phone: '+62 811-000', wa_lid: null }

beforeEach(() => {
  upsert.mockClear()
  adminFrom.mockClear()
})

describe('openwa senders', () => {
  it('openwaSendText uses the account session and contact chat id', async () => {
    const client = fakeClient()
    const id = await openwaSendText(fakeDb(ready), {
      accountId: 'acc', contact, text: 'hello', replyToExternalId: 'q1', client,
    })
    expect(id).toBe('wamid-1')
    expect(client.sendText).toHaveBeenCalledWith('sess-1', expect.objectContaining({
      chatId: '62811000@c.us', text: 'hello', quotedMessageId: 'q1',
      idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/),
    }))
  })

  it('send on a disconnected session throws not_connected', async () => {
    const client = fakeClient()
    const err = await openwaSendText(
      fakeDb({ openwa_session_id: 'sess-1', openwa_status: 'disconnected' }),
      { accountId: 'acc', contact, text: 'x', client },
    ).catch((e) => e)
    expect(err).toBeInstanceOf(OpenwaNotConnectedError)
    expect(err.code).toBe('not_connected')
    expect(client.sendText).not.toHaveBeenCalled()
  })

  it('openwaSendMedia passes kind and url', async () => {
    const client = fakeClient()
    const id = await openwaSendMedia(fakeDb(ready), {
      accountId: 'acc', contact, kind: 'image', url: 'https://x/y.png', caption: 'c', client,
    })
    expect(id).toBe('wamid-2')
    expect(client.sendMedia).toHaveBeenCalledWith('sess-1', 'image', expect.objectContaining({
      chatId: '62811000@c.us', url: 'https://x/y.png', caption: 'c',
    }))
  })

  it('openwaSendInteractive stores the menu prompt for the conversation', async () => {
    const client = fakeClient()
    const r = await openwaSendInteractive(fakeDb(ready), {
      accountId: 'acc', conversationId: 'conv-1', contact, client,
      payload: { kind: 'buttons', body: 'Hi', buttons: [{ id: 'a', title: 'Sales' }, { id: 'b', title: 'Support' }] },
    })
    expect(r).toEqual({ messageId: 'wamid-1', contentText: 'Hi\n\n1. Sales\n2. Support' })
    expect(client.sendText).toHaveBeenCalledWith('sess-1', expect.objectContaining({ text: 'Hi\n\n1. Sales\n2. Support' }))
    expect(adminFrom).toHaveBeenCalledWith('openwa_menu_prompts')
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        conversation_id: 'conv-1', account_id: 'acc',
        options: [{ id: 'a', title: 'Sales' }, { id: 'b', title: 'Support' }],
        sent_at: expect.any(String),
      }),
      { onConflict: 'conversation_id' },
    )
  })

  it('menu prompt upsert failure is surfaced before anything is sent', async () => {
    const client = fakeClient()
    upsert.mockResolvedValueOnce({ error: { message: 'rls denied' } } as never)
    await expect(
      openwaSendInteractive(fakeDb(ready), {
        accountId: 'acc', conversationId: 'conv-1', contact, client,
        payload: { kind: 'buttons', body: 'Hi', buttons: [{ id: 'a', title: 'Sales' }] },
      }),
    ).rejects.toThrow(/rls denied/)
    expect(client.sendText).not.toHaveBeenCalled()
  })

  it('openwaSendReaction calls react', async () => {
    const client = fakeClient()
    await openwaSendReaction(fakeDb(ready), { accountId: 'acc', contact, externalMessageId: 'm1', emoji: '👍', client })
    expect(client.react).toHaveBeenCalledWith('sess-1', { chatId: '62811000@c.us', messageId: 'm1', reaction: '👍' })
  })

  it('openwaSendTyping swallows errors', async () => {
    const client = fakeClient()
    client.typing.mockRejectedValue(new Error('boom'))
    await expect(openwaSendTyping(fakeDb(ready), { accountId: 'acc', contact, client })).resolves.toBeUndefined()
    await expect(openwaSendTyping(fakeDb(null), { accountId: 'acc', contact, client })).resolves.toBeUndefined()
  })
})
