import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createFakeSupabase, type FakeTables } from '@/app/api/openwa/webhook/fake-supabase.test-helper'

// Paced OpenWA broadcasts over the in-memory Supabase fake shared with the
// webhook route test. The OpenWA client is a hand-rolled stub; every payload
// it returns follows OpenWA (github.com/rmyndharis/OpenWA)
// docs/06-api-specification.md §6.4.2 "send-bulk" / "batch/:batchId":
//   POST .../messages/send-bulk  -> 202 { batchId, status: 'pending', totalMessages, ... }
//                                   (no per-item message ids; duplicate client batchId -> 400)
//   GET  .../messages/batch/:id  -> { batchId, status, progress, results: [{ chatId, status,
//                                   messageId?, sentAt?, error?: { code, message } }] }
//   Pacing inside a batch fails just that item: failed + SEND_PACING_LIMITED in results[].

const h = vi.hoisted(() => ({
  decrypt: vi.fn(() => 'plain-meta-token'),
  sendTemplateMessage: vi.fn(),
  client: null as unknown,
  /** Runs before a delivery pass renders its chunk (after its busy check). */
  beforeRender: null as null | ((templateName: string) => Promise<void>),
}))

vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: h.decrypt, encrypt: (v: string) => v }))
vi.mock('@/lib/whatsapp/meta-api', () => ({ sendTemplateMessage: h.sendTemplateMessage }))
vi.mock('@/lib/api/v1/contacts', () => ({
  findOrCreateContact: vi.fn(async (_db: unknown, _acc: string, _user: string, { phone }: { phone: string }) => ({
    id: `contact-${phone.replace(/\D/g, '')}`,
  })),
}))
// The cron step takes the same delivery lock as a resume; the lock's
// `.or()` filter is beyond the fake, so it is stubbed to "granted".
vi.mock('@/lib/whatsapp/broadcast-resume', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/whatsapp/broadcast-resume')>()
  return {
    ...actual,
    claimBroadcastDelivery: vi.fn(async () => true),
    releaseBroadcastDelivery: vi.fn(async () => {}),
  }
})
vi.mock('@/lib/whatsapp/template-body', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/whatsapp/template-body')>()
  return {
    ...actual,
    resolveTemplateRow: async (...a: Parameters<typeof actual.resolveTemplateRow>) => {
      await h.beforeRender?.(a[2])
      return actual.resolveTemplateRow(...a)
    },
  }
})
vi.mock('./client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./client')>()
  return { ...actual, createOpenwaClient: () => h.client }
})

import { OpenwaError, type OpenwaBatch, type OpenwaClient } from './client'
import { deliverOpenwaBroadcast, normalizeEchoText, OPENWA_BROADCAST_DELAY_MS, openwaBatchId } from './broadcast'
import { reconcileOpenwaBroadcasts } from './broadcast-reconcile'
import { createBroadcast, deliverBroadcast } from '@/lib/whatsapp/broadcast-core'
import { planBroadcastResume } from '@/lib/whatsapp/broadcast-resume'

// Fixture ids local to this test.
const ACCOUNT = 'acc-bc-openwa'
const SESSION = 'sess-bc-openwa'
const BROADCAST = 'bc-openwa-1'
const DAY_MS = 24 * 60 * 60 * 1000
const NOW = new Date('2026-12-08T12:00:00.000Z')

type BulkArgs = { batchId?: string; messages: { chatId: string; text: string }[]; delayBetweenMessages: number }

function stubClient(over: Partial<Record<'sendBulk' | 'getBatch', (...a: never[]) => unknown>> = {}) {
  const sendBulk = vi.fn(over.sendBulk ?? (async (_s: string, a: BulkArgs) => ({ batchId: a.batchId ?? 'gen' })))
  const getBatch = vi.fn(over.getBatch ?? (async () => ({ batchId: 'x', status: 'pending', results: [] })))
  const client = { sendBulk, getBatch } as unknown as OpenwaClient
  h.client = client
  return { client, sendBulk, getBatch }
}

let tables: FakeTables
let db: SupabaseClient

function phoneOf(i: number): string {
  return `1555${String(i).padStart(7, '0')}`
}

function addRecipients(broadcastId: string, count: number, from = 0) {
  for (let i = from; i < from + count; i++) {
    tables.contacts.push({ id: `contact-${i}`, account_id: ACCOUNT, phone: `+${phoneOf(i)}`, wa_lid: null })
    tables.broadcast_recipients.push({
      id: `rcpt-${String(i).padStart(3, '0')}`,
      broadcast_id: broadcastId,
      contact_id: `contact-${i}`,
      status: 'pending',
      template_params: [`Name${i}`],
      whatsapp_message_id: null,
      created_at: new Date(NOW.getTime() + i).toISOString(),
      // What planBroadcastResume's `contact:contacts(phone)` embed returns;
      // the fake does not resolve embedded selects.
      contact: { phone: `+${phoneOf(i)}` },
    })
  }
}

function seed(recipients: number) {
  tables = {
    whatsapp_config: [
      {
        id: 'cfg-bc',
        account_id: ACCOUNT,
        channel: 'openwa',
        openwa_session_id: SESSION,
        openwa_status: 'ready',
        // A leftover Meta token must never be decrypted for an OpenWA account.
        access_token: 'enc-meta-token',
        phone_number_id: 'pn-leftover',
      },
    ],
    message_templates: [
      {
        id: 'tpl-bc',
        user_id: 'user-bc',
        account_id: ACCOUNT,
        name: 'promo',
        language: 'en_US',
        status: 'APPROVED',
        body_text: 'Hi {{1}}, the sale starts today',
      },
    ],
    broadcasts: [
      { id: BROADCAST, account_id: ACCOUNT, template_name: 'promo', template_language: 'en_US', status: 'sending' },
    ],
    contacts: [],
    broadcast_recipients: [],
  }
  addRecipients(BROADCAST, recipients)
  db = createFakeSupabase(tables) as unknown as SupabaseClient
}

/** A second broadcast of the same account, created after the first. */
function addBroadcast(id: string, count: number, from: number) {
  tables.broadcasts.push({ id, account_id: ACCOUNT, template_name: 'promo', template_language: 'en_US', status: 'sending' })
  addRecipients(id, count, from)
}

function rows() {
  return tables.broadcast_recipients
}

const SECONDS = (n: number) => new Date(NOW.getTime() + n * 1000)

/**
 * GET .../batch/:batchId (docs/06 §6.4.2) for the batch as the fake holds
 * it: `completed` with every item `sent` at `sentAt`, or `processing` with
 * no results yet.
 */
function batchFromRows(status: 'completed' | 'processing', sentAt: Date) {
  return (async (_s: string, batchId: string): Promise<OpenwaBatch> => ({
    batchId,
    status,
    results:
      status === 'processing'
        ? []
        : rows()
            .filter((r) => r.openwa_batch_id === batchId)
            .map((r, i) => ({
              chatId: String(r.openwa_chat_id),
              status: 'sent' as const,
              messageId: `true_${String(r.openwa_chat_id)}_3EB0${batchId.length}${i}`,
              sentAt: sentAt.toISOString(),
              error: null,
            })),
  })) as never
}

beforeEach(() => {
  h.beforeRender = null
  h.decrypt.mockClear()
  h.sendTemplateMessage.mockReset()
})

describe('deliverOpenwaBroadcast', () => {
  it('250 recipients go out as three bulk batches with 20s delay', async () => {
    seed(250)
    // Each batch completes; its last item went out a minute before the next cron run.
    const { client, sendBulk } = stubClient({ getBatch: batchFromRows('completed', NOW) })

    // The first pass submits one chunk only (one open batch per account).
    const res = await deliverOpenwaBroadcast(db, { accountId: ACCOUNT, broadcastId: BROADCAST, client, now: NOW })
    expect(res).toEqual({ submitted: 100, deferred: 0 })
    expect(sendBulk).toHaveBeenCalledTimes(1)

    // The cron submits each next chunk once the previous batch has finished.
    await reconcileOpenwaBroadcasts(db, { now: SECONDS(60), client })
    expect(sendBulk).toHaveBeenCalledTimes(2)
    await reconcileOpenwaBroadcasts(db, { now: SECONDS(120), client })
    expect(sendBulk).toHaveBeenCalledTimes(3)

    expect(OPENWA_BROADCAST_DELAY_MS).toBe(20_000)
    const calls = sendBulk.mock.calls as unknown as [string, BulkArgs][]
    expect(calls.map(([s]) => s)).toEqual([SESSION, SESSION, SESSION])
    expect(calls.map(([, a]) => a.messages.length)).toEqual([100, 100, 50])
    expect(calls.map(([, a]) => a.delayBetweenMessages)).toEqual([20_000, 20_000, 20_000])
    expect(calls.map(([, a]) => a.batchId)).toEqual([
      `wacrm-${BROADCAST}-0-1`,
      `wacrm-${BROADCAST}-1-1`,
      `wacrm-${BROADCAST}-2-1`,
    ])
    // Per-recipient text: the template body with that recipient's frozen params.
    expect(calls[0][1].messages[0]).toEqual({ chatId: `${phoneOf(0)}@c.us`, text: 'Hi Name0, the sale starts today' })
    expect(calls[2][1].messages[49]).toEqual({ chatId: `${phoneOf(249)}@c.us`, text: 'Hi Name249, the sale starts today' })

    // Each recipient records its batch, chat and text, and stays pending until the batch reports.
    expect(rows()[249]).toMatchObject({
      status: 'pending',
      openwa_batch_id: `wacrm-${BROADCAST}-2-1`,
      openwa_chunk: 2,
      openwa_attempt: 1,
      openwa_chat_id: `${phoneOf(249)}@c.us`,
      openwa_text: 'Hi Name249, the sale starts today',
      openwa_submitted_at: SECONDS(120).toISOString(),
    })
    expect(rows()[0]).toMatchObject({ status: 'sent', openwa_submitted_at: NOW.toISOString() })
  })

  it('only one OpenWA batch is open per account', async () => {
    seed(150)
    addBroadcast('bc-openwa-2', 2, 150)
    const { client, sendBulk } = stubClient()

    await deliverOpenwaBroadcast(db, { accountId: ACCOUNT, broadcastId: BROADCAST, client, now: NOW })
    // The same broadcast again, and another broadcast of the account: both wait.
    const again = await deliverOpenwaBroadcast(db, { accountId: ACCOUNT, broadcastId: BROADCAST, client, now: SECONDS(30) })
    const other = await deliverOpenwaBroadcast(db, { accountId: ACCOUNT, broadcastId: 'bc-openwa-2', client, now: SECONDS(30) })

    expect(sendBulk).toHaveBeenCalledTimes(1)
    expect(again).toEqual({ submitted: 0, deferred: 0 })
    expect(other).toEqual({ submitted: 0, deferred: 0 })
    expect(rows().filter((r) => r.openwa_batch_id).map((r) => r.openwa_batch_id)).toEqual(
      Array(100).fill(`wacrm-${BROADCAST}-0-1`),
    )

    // bc-openwa-2 never got a row claimed. Once the open batch completes, the
    // cron sends the account's oldest broadcast first (the rest of
    // bc-openwa-1), then, after that batch, the waiting one.
    const done = stubClient({ getBatch: batchFromRows('completed', SECONDS(2000)) })
    await reconcileOpenwaBroadcasts(db, { now: SECONDS(2100), client: done.client })
    await reconcileOpenwaBroadcasts(db, { now: SECONDS(4200), client: done.client })
    const calls = done.sendBulk.mock.calls as unknown as [string, BulkArgs][]
    expect(calls.map(([, a]) => [a.batchId, a.messages.length])).toEqual([
      [`wacrm-${BROADCAST}-1-1`, 50],
      ['wacrm-bc-openwa-2-0-1', 2],
    ])
    expect(rows().filter((r) => r.broadcast_id === 'bc-openwa-2').map((r) => r.openwa_submitted_at)).toEqual([
      SECONDS(4200).toISOString(),
      SECONDS(4200).toISOString(),
    ])
  })

  it('two concurrent passes on one account submit only one batch', async () => {
    // Both orders of the two broadcast ids, so no id order can decide it.
    for (const [first, second] of [
      ['bc-openwa-2', BROADCAST],
      [BROADCAST, 'bc-openwa-2'],
    ]) {
      seed(3)
      addBroadcast('bc-openwa-2', 3, 3)
      // Pass identity at the render step comes from the template name.
      tables.broadcasts[1].template_name = 'promo_b'
      tables.message_templates.push({ ...tables.message_templates[0], id: 'tpl-bc-b', name: 'promo_b' })
      const templateOf = (bc: string) => (bc === BROADCAST ? 'promo' : 'promo_b')

      const gate = () => {
        let open!: () => void
        const promise = new Promise<void>((r) => (open = r))
        return { promise, open }
      }
      const firstSettled = gate()
      const secondSettled = gate()
      const secondAtRender = gate()
      const firstInSubmit = gate()

      // The interleaving under review: both passes get past the busy check
      // (no batch of the account open yet), then the first submits while
      // the second claims and checks again before the first's submit is
      // confirmed. A pass refused earlier settles, which opens its gates.
      h.beforeRender = async (template) => {
        if (template === templateOf(first)) {
          await Promise.race([secondAtRender.promise, secondSettled.promise])
        } else {
          secondAtRender.open()
          await Promise.race([firstInSubmit.promise, firstSettled.promise])
        }
      }
      const { client, sendBulk } = stubClient({
        sendBulk: (async (_s: string, a: BulkArgs) => {
          if (a.batchId?.startsWith(`wacrm-${first}-`)) {
            firstInSubmit.open()
            await secondSettled.promise
          }
          return { batchId: a.batchId }
        }) as never,
      })

      const pass = (broadcastId: string, settled: { open: () => void }) =>
        deliverOpenwaBroadcast(db, { accountId: ACCOUNT, broadcastId, client, now: NOW }).finally(settled.open)
      const results = await Promise.all([pass(first, firstSettled), pass(second, secondSettled)])

      expect(sendBulk).toHaveBeenCalledTimes(1)
      expect(results.map((r) => r.submitted).sort()).toEqual([0, 3])
      // Only one broadcast's rows are in a batch; the other's wait, unclaimed.
      const claimed = new Set(rows().filter((r) => r.openwa_batch_id).map((r) => r.broadcast_id))
      expect(claimed.size).toBe(1)
    }
  })

  it('resubmitting a chunk reuses its batch id and treats 400 duplicate as submitted', async () => {
    seed(150)
    // Pass 1: the submit times out (the gateway may or may not have the batch).
    const first = stubClient({
      sendBulk: (async () => {
        throw new OpenwaError('OpenWA gateway timed out after 15000ms', 0)
      }) as never,
    })
    await expect(
      deliverOpenwaBroadcast(db, { accountId: ACCOUNT, broadcastId: BROADCAST, client: first.client, now: NOW }),
    ).rejects.toThrow(/timed out/)
    expect(rows()[50]).toMatchObject({ openwa_batch_id: `wacrm-${BROADCAST}-0-1`, openwa_submitted_at: null })
    expect(rows()[120].openwa_batch_id ?? null).toBeNull()

    // Pass 2: the gateway did get it, so its resubmit is refused as a duplicate.
    const second = stubClient({
      sendBulk: (async (_s: string, a: BulkArgs) => {
        throw new OpenwaError(`Batch ID '${a.batchId}' already exists`, 400)
      }) as never,
    })
    const res = await deliverOpenwaBroadcast(db, { accountId: ACCOUNT, broadcastId: BROADCAST, client: second.client, now: NOW })

    const calls = second.sendBulk.mock.calls as unknown as [string, BulkArgs][]
    expect(calls.map(([, a]) => a.batchId)).toEqual([`wacrm-${BROADCAST}-0-1`])
    // The resubmitted chunk carries the same recipients and texts as the first try.
    expect(calls[0][1].messages).toHaveLength(100)
    expect(calls[0][1].messages[0]).toEqual({ chatId: `${phoneOf(0)}@c.us`, text: 'Hi Name0, the sale starts today' })
    expect(res).toEqual({ submitted: 100, deferred: 0 })
    expect(rows()[50]).toMatchObject({ status: 'pending', openwa_batch_id: `wacrm-${BROADCAST}-0-1`, openwa_submitted_at: NOW.toISOString() })
    // That batch is now the account's open one: the next chunk waits for it.
    expect(rows()[120].openwa_batch_id ?? null).toBeNull()
    expect(rows().filter((r) => r.status === 'failed')).toHaveLength(0)
  })

  it('a batch the gateway refuses on first submit fails its recipients', async () => {
    seed(3)
    const { getBatch } = stubClient({
      sendBulk: (async () => {
        throw new OpenwaError('messages.0.content.text must be shorter than or equal to 4096 characters', 400)
      }) as never,
      // Not a duplicate: the gateway has no such batch.
      getBatch: (async () => {
        throw new OpenwaError('Batch not found', 404)
      }) as never,
    })

    const res = await deliverOpenwaBroadcast(db, { accountId: ACCOUNT, broadcastId: BROADCAST, now: NOW })

    expect(res).toEqual({ submitted: 0, deferred: 0 })
    expect(getBatch).toHaveBeenCalledWith(SESSION, `wacrm-${BROADCAST}-0-1`)
    expect(rows().map((r) => r.status)).toEqual(['failed', 'failed', 'failed'])
    expect(String(rows()[0].error_message)).toMatch(/4096/)
  })
  it('a 400 for an inactive session keeps the chunk for a later retry', async () => {
    seed(2)
    stubClient({
      // §6.4.2 send-bulk errors: "400 session not active".
      sendBulk: (async () => {
        throw new OpenwaError('Session sess-bc-openwa is not active', 400)
      }) as never,
      getBatch: (async () => {
        throw new OpenwaError('Batch not found', 404)
      }) as never,
    })

    await expect(deliverOpenwaBroadcast(db, { accountId: ACCOUNT, broadcastId: BROADCAST, now: NOW })).rejects.toThrow(
      /not active/,
    )

    expect(rows().map((r) => r.status)).toEqual(['pending', 'pending'])
    expect(rows().map((r) => [r.openwa_batch_id, r.openwa_submitted_at])).toEqual([
      [`wacrm-${BROADCAST}-0-1`, null],
      [`wacrm-${BROADCAST}-0-1`, null],
    ])
  })

  it('sends the template body only, never a footer stored before task 9', async () => {
    seed(1)
    // An OpenWA template row saved before footers were dropped (task 9).
    tables.message_templates[0].footer_text = 'Reply STOP to opt out'
    const { client, sendBulk } = stubClient()

    await deliverOpenwaBroadcast(db, { accountId: ACCOUNT, broadcastId: BROADCAST, client, now: NOW })

    const [, args] = sendBulk.mock.calls[0] as unknown as [string, BulkArgs]
    expect(args.messages).toEqual([{ chatId: `${phoneOf(0)}@c.us`, text: 'Hi Name0, the sale starts today' }])
    expect(rows()[0].openwa_text).toBe('Hi Name0, the sale starts today')
  })
})

describe('broadcast text normalisation (echo matching)', () => {
  it('stores and sends the normalised text, so its echo compares equal', async () => {
    seed(1)
    tables.message_templates[0].body_text = 'Hi {{1}},  \r\nthe sale starts today \r\n'
    const { client, sendBulk } = stubClient()

    await deliverOpenwaBroadcast(db, { accountId: ACCOUNT, broadcastId: BROADCAST, client, now: NOW })

    const [, args] = sendBulk.mock.calls[0] as unknown as [string, BulkArgs]
    expect(args.messages[0].text).toBe('Hi Name0,\nthe sale starts today')
    expect(rows()[0].openwa_text).toBe('Hi Name0,\nthe sale starts today')
  })

  it('normalizeEchoText trims, converts CRLF and drops trailing whitespace per line', () => {
    expect(normalizeEchoText('  a  \r\nb\t\r\n\n')).toBe('a\nb')
    expect(normalizeEchoText('a\rb')).toBe('a\nb')
    expect(normalizeEchoText('x')).toBe('x')
  })
})

describe('Meta paths on an OpenWA account', () => {
  it('deliverBroadcast on openwa never decrypts meta credentials', async () => {
    seed(0)
    const { sendBulk } = stubClient()
    // create_broadcast_with_recipients (migration 049), modelled on the fake's tables.
    const fakeRpc = (db as unknown as { rpc: (name: string, args: unknown) => unknown }).rpc
    ;(db as unknown as { rpc: unknown }).rpc = async (
      name: string,
      args: { p_contact_ids: string[]; p_template_params: string[][] },
    ) => {
      if (name !== 'create_broadcast_with_recipients') return fakeRpc(name, args)
      tables.broadcasts.push({ id: 'bc-api', account_id: ACCOUNT, template_name: 'promo', template_language: 'en_US', status: 'sending' })
      const data = args.p_contact_ids.map((contactId, i) => {
        const id = `rcpt-api-${i}`
        tables.contacts.push({ id: contactId, account_id: ACCOUNT, phone: `+${contactId.replace(/\D/g, '')}`, wa_lid: null })
        tables.broadcast_recipients.push({
          id,
          broadcast_id: 'bc-api',
          contact_id: contactId,
          status: 'pending',
          template_params: args.p_template_params[i],
          whatsapp_message_id: null,
        })
        return { broadcast_id: 'bc-api', recipient_id: id, contact_id: contactId }
      })
      return { data, error: null }
    }

    const plan = await createBroadcast(db, ACCOUNT, 'user-bc', {
      templateName: 'promo',
      recipients: [{ to: '+15550001111', params: ['Ada'] }, { to: '+15550002222', params: ['Bo'] }],
    })
    await deliverBroadcast(db, plan)

    expect(h.decrypt).not.toHaveBeenCalled()
    expect(plan.accessToken).toBe('')
    expect(h.sendTemplateMessage).not.toHaveBeenCalled()
    expect(sendBulk).toHaveBeenCalledTimes(1)
    const [, args] = sendBulk.mock.calls[0] as unknown as [string, BulkArgs]
    expect(args.messages).toEqual([
      { chatId: '15550001111@c.us', text: 'Hi Ada, the sale starts today' },
      { chatId: '15550002222@c.us', text: 'Hi Bo, the sale starts today' },
    ])
    // Still in flight at OpenWA: nothing is final yet.
    expect(tables.broadcasts.find((b) => b.id === 'bc-api')?.status).toBe('sending')
  })

  it('resume on openwa plans without decrypting and delivers through OpenWA', async () => {
    seed(2)
    const { sendBulk } = stubClient()

    const { plan } = await planBroadcastResume(db, ACCOUNT, BROADCAST, 'pending')
    await deliverBroadcast(db, plan)

    expect(h.decrypt).not.toHaveBeenCalled()
    expect(h.sendTemplateMessage).not.toHaveBeenCalled()
    expect(sendBulk).toHaveBeenCalledTimes(1)
  })

  it('retrying failed recipients on openwa resubmits them in a new batch', async () => {
    seed(2)
    Object.assign(rows()[1], {
      status: 'failed',
      error_message: 'SEND_FAILED: no such user',
      openwa_batch_id: `wacrm-${BROADCAST}-0-1`,
      openwa_chunk: 0,
      openwa_attempt: 1,
      openwa_submitted_at: NOW.toISOString(),
    })
    rows()[0].status = 'delivered'
    const { sendBulk } = stubClient()

    const { plan } = await planBroadcastResume(db, ACCOUNT, BROADCAST, 'failed')
    await deliverBroadcast(db, plan)

    const calls = sendBulk.mock.calls as unknown as [string, BulkArgs][]
    expect(calls).toHaveLength(1)
    // A new chunk number (never reused) and the recipient's second attempt.
    expect(calls[0][1].batchId).toBe(`wacrm-${BROADCAST}-1-2`)
    expect(calls[0][1].messages.map((m) => m.chatId)).toEqual([`${phoneOf(1)}@c.us`])
    expect(rows()[1]).toMatchObject({ status: 'pending', error_message: null, openwa_batch_id: `wacrm-${BROADCAST}-1-2` })
  })
})

describe('reconcileOpenwaBroadcasts (cron)', () => {
  function submitted(i: number, batch: string, at = NOW.toISOString()) {
    const parts = batch.split('-')
    Object.assign(rows()[i], {
      openwa_batch_id: batch,
      openwa_chunk: Number(parts[parts.length - 2]),
      openwa_attempt: Number(parts[parts.length - 1]),
      openwa_chat_id: `${phoneOf(i)}@c.us`,
      openwa_text: `Hi Name${i}, the sale starts today`,
      openwa_submitted_at: at,
    })
  }

  function batch(over: Partial<OpenwaBatch> & { results: OpenwaBatch['results'] }): OpenwaBatch {
    return { batchId: openwaBatchId(BROADCAST, 0, 1), status: 'processing', ...over }
  }

  it('cron fills message ids from batch results', async () => {
    seed(3)
    for (const i of [0, 1, 2]) submitted(i, openwaBatchId(BROADCAST, 0, 1))
    // Recipient 1's echo already stored its id (amendment ruling 3b).
    rows()[1].whatsapp_message_id = 'true_15550000001@c.us_3EB0ECHO1'
    const { getBatch } = stubClient({
      getBatch: (async () =>
        batch({
          results: [
            { chatId: `${phoneOf(0)}@c.us`, status: 'sent', messageId: 'true_15550000000@c.us_3EB0AAA', sentAt: '2026-12-08T11:00:00.000Z', error: null },
            { chatId: `${phoneOf(1)}@c.us`, status: 'sent', messageId: 'true_15550000001@c.us_3EB0BBB', sentAt: '2026-12-08T11:00:20.000Z', error: null },
          ],
        })) as never,
    })

    const summary = await reconcileOpenwaBroadcasts(db, { now: NOW })

    expect(getBatch).toHaveBeenCalledWith(SESSION, openwaBatchId(BROADCAST, 0, 1))
    expect(rows()[0]).toMatchObject({
      status: 'sent',
      whatsapp_message_id: 'true_15550000000@c.us_3EB0AAA',
      sent_at: '2026-12-08T11:00:00.000Z',
    })
    // Never overwrites an id already stored.
    expect(rows()[1]).toMatchObject({ status: 'sent', whatsapp_message_id: 'true_15550000001@c.us_3EB0ECHO1' })
    // No result yet (results lag the send loop): left as is.
    expect(rows()[2]).toMatchObject({ status: 'pending', whatsapp_message_id: null })
    expect(summary).toMatchObject({ sent: 2, failed: 0, deferred: 0 })
    expect(tables.broadcasts[0].status).toBe('sending')
  })

  it('pacing-limited recipients are marked deferred', async () => {
    seed(3)
    for (const i of [0, 1, 2]) submitted(i, openwaBatchId(BROADCAST, 0, 1))
    stubClient({
      getBatch: (async () =>
        batch({
          status: 'completed',
          results: [
            { chatId: `${phoneOf(0)}@c.us`, status: 'sent', messageId: 'true_15550000000@c.us_3EB0AAA', sentAt: null, error: null },
            { chatId: `${phoneOf(1)}@c.us`, status: 'failed', messageId: null, sentAt: null, error: { code: 'SEND_PACING_LIMITED', message: 'Daily send cap reached' } },
            { chatId: `${phoneOf(2)}@c.us`, status: 'failed', messageId: null, sentAt: null, error: { code: 'SEND_FAILED', message: 'Number is not on WhatsApp' } },
          ],
        })) as never,
    })

    const summary = await reconcileOpenwaBroadcasts(db, { now: NOW })

    expect(rows()[1]).toMatchObject({
      status: 'deferred',
      error_message: 'SEND_PACING_LIMITED: Daily send cap reached',
      openwa_deferred_at: NOW.toISOString(),
    })
    expect(rows()[2]).toMatchObject({ status: 'failed', error_message: 'SEND_FAILED: Number is not on WhatsApp' })
    expect(rows()[0]).toMatchObject({ status: 'sent', sent_at: NOW.toISOString() })
    expect(summary).toMatchObject({ sent: 1, failed: 1, deferred: 1 })
    // A deferred recipient keeps the campaign open until it is resubmitted.
    expect(tables.broadcasts[0].status).toBe('sending')
  })

  it('cron resubmits deferred recipients', async () => {
    seed(3)
    const dayAgo = new Date(NOW.getTime() - DAY_MS - 1000).toISOString()
    const anHourAgo = new Date(NOW.getTime() - 60 * 60 * 1000).toISOString()
    submitted(0, openwaBatchId(BROADCAST, 0, 1), dayAgo)
    submitted(1, openwaBatchId(BROADCAST, 0, 1), dayAgo)
    submitted(2, openwaBatchId(BROADCAST, 0, 2), dayAgo)
    rows()[0].status = 'sent'
    rows()[0].whatsapp_message_id = 'true_15550000000@c.us_3EB0AAA'
    // Deferred a day ago, and an hour ago (its batch went out a day ago,
    // but the pacing cap only refused it an hour ago).
    Object.assign(rows()[1], { status: 'deferred', openwa_deferred_at: dayAgo })
    Object.assign(rows()[2], { status: 'deferred', openwa_deferred_at: anHourAgo })
    const { sendBulk, getBatch } = stubClient()

    const summary = await reconcileOpenwaBroadcasts(db, { now: NOW })

    // Only the recipient deferred more than a day ago goes out again, in a new batch.
    expect(getBatch).not.toHaveBeenCalled()
    const calls = sendBulk.mock.calls as unknown as [string, BulkArgs][]
    expect(calls).toHaveLength(1)
    expect(calls[0][1]).toEqual({
      batchId: `wacrm-${BROADCAST}-1-2`,
      messages: [{ chatId: `${phoneOf(1)}@c.us`, text: 'Hi Name1, the sale starts today' }],
      delayBetweenMessages: 20_000,
    })
    expect(rows()[1]).toMatchObject({
      status: 'pending',
      openwa_batch_id: `wacrm-${BROADCAST}-1-2`,
      openwa_attempt: 2,
      openwa_submitted_at: NOW.toISOString(),
      openwa_deferred_at: null,
    })
    expect(rows()[2]).toMatchObject({ status: 'deferred', openwa_batch_id: `wacrm-${BROADCAST}-0-2`, openwa_deferred_at: anHourAgo })
    expect(summary).toMatchObject({ resubmitted: 1 })
  })

  it('cron finishes the campaign once every recipient is settled', async () => {
    seed(2)
    submitted(0, openwaBatchId(BROADCAST, 0, 1))
    submitted(1, openwaBatchId(BROADCAST, 0, 1))
    stubClient({
      getBatch: (async () =>
        batch({
          status: 'completed',
          results: [
            { chatId: `${phoneOf(0)}@c.us`, status: 'sent', messageId: 'id-0', sentAt: null, error: null },
            { chatId: `${phoneOf(1)}@c.us`, status: 'failed', messageId: null, sentAt: null, error: { code: 'SEND_BLOCKED', message: 'blocked' } },
          ],
        })) as never,
    })

    await reconcileOpenwaBroadcasts(db, { now: NOW })

    expect(tables.broadcasts[0].status).toBe('sent')
  })

  it('cron retries a chunk whose submit was never confirmed', async () => {
    seed(2)
    submitted(0, openwaBatchId(BROADCAST, 0, 1))
    submitted(1, openwaBatchId(BROADCAST, 0, 1))
    rows()[0].openwa_submitted_at = null
    rows()[1].openwa_submitted_at = null
    const { sendBulk, getBatch } = stubClient()

    await reconcileOpenwaBroadcasts(db, { now: NOW })

    expect(getBatch).not.toHaveBeenCalled()
    const calls = sendBulk.mock.calls as unknown as [string, BulkArgs][]
    expect(calls.map(([, a]) => a.batchId)).toEqual([openwaBatchId(BROADCAST, 0, 1)])
    expect(rows().every((r) => r.openwa_submitted_at === NOW.toISOString())).toBe(true)
  })

  it('cron submits the next chunk after the open batch completes', async () => {
    seed(150)
    const running = stubClient({ getBatch: batchFromRows('processing', NOW) })
    await deliverOpenwaBroadcast(db, { accountId: ACCOUNT, broadcastId: BROADCAST, client: running.client, now: NOW })
    expect(running.sendBulk).toHaveBeenCalledTimes(1)

    // Still running: nothing else is submitted.
    await reconcileOpenwaBroadcasts(db, { now: SECONDS(600), client: running.client })
    expect(running.sendBulk).toHaveBeenCalledTimes(1)

    // Completed, but its last item went out 5 s ago: the 20 s gap is kept.
    const lastSend = SECONDS(1995)
    const done = stubClient({ getBatch: batchFromRows('completed', lastSend) })
    await reconcileOpenwaBroadcasts(db, { now: SECONDS(2000), client: done.client })
    expect(done.sendBulk).not.toHaveBeenCalled()
    expect(rows()[0]).toMatchObject({ status: 'sent', sent_at: lastSend.toISOString() })

    // The next run, past the gap, submits the next chunk.
    await reconcileOpenwaBroadcasts(db, { now: SECONDS(2030), client: done.client })
    const calls = done.sendBulk.mock.calls as unknown as [string, BulkArgs][]
    expect(calls.map(([, a]) => [a.batchId, a.messages.length, a.delayBetweenMessages])).toEqual([
      [`wacrm-${BROADCAST}-1-1`, 50, 20_000],
    ])
  })

  it('deferred resubmit waits for the open batch', async () => {
    seed(1)
    const dayAgo = new Date(NOW.getTime() - DAY_MS - 1000).toISOString()
    submitted(0, openwaBatchId(BROADCAST, 0, 1), dayAgo)
    Object.assign(rows()[0], { status: 'deferred', openwa_deferred_at: dayAgo })
    // A later campaign of the same account has a batch running.
    addBroadcast('bc-openwa-2', 2, 1)
    for (const i of [1, 2]) {
      Object.assign(rows()[i], {
        openwa_batch_id: 'wacrm-bc-openwa-2-0-1',
        openwa_chunk: 0,
        openwa_attempt: 1,
        openwa_chat_id: `${phoneOf(i)}@c.us`,
        openwa_text: `Hi Name${i}, the sale starts today`,
        openwa_submitted_at: NOW.toISOString(),
      })
    }

    const running = stubClient({ getBatch: batchFromRows('processing', NOW) })
    await reconcileOpenwaBroadcasts(db, { now: SECONDS(60), client: running.client })
    expect(running.getBatch).toHaveBeenCalledWith(SESSION, 'wacrm-bc-openwa-2-0-1')
    expect(running.sendBulk).not.toHaveBeenCalled()
    expect(rows()[0].status).toBe('deferred')

    const done = stubClient({ getBatch: batchFromRows('completed', NOW) })
    await reconcileOpenwaBroadcasts(db, { now: SECONDS(120), client: done.client })
    const calls = done.sendBulk.mock.calls as unknown as [string, BulkArgs][]
    expect(calls.map(([, a]) => [a.batchId, a.messages.map((m) => m.chatId)])).toEqual([
      [`wacrm-${BROADCAST}-1-2`, [`${phoneOf(0)}@c.us`]],
    ])
  })

  it('lost batch fails its pending rows and finalises the campaign', async () => {
    seed(2)
    submitted(0, openwaBatchId(BROADCAST, 0, 1))
    submitted(1, openwaBatchId(BROADCAST, 0, 1))
    rows()[0].status = 'sent'
    // OpenWA bulk-message.service.ts getBatchStatus: NotFoundException
    // ("Batch '<id>' not found", 404) once the session and its batches are deleted.
    const { sendBulk } = stubClient({
      getBatch: (async (_s: string, id: string) => {
        throw new OpenwaError(`Batch '${id}' not found`, 404)
      }) as never,
    })

    const summary = await reconcileOpenwaBroadcasts(db, { now: NOW })

    expect(rows()[1]).toMatchObject({ status: 'failed', error_message: 'BATCH_NOT_FOUND' })
    expect(rows()[0].status).toBe('sent')
    expect(summary).toMatchObject({ failed: 1 })
    expect(sendBulk).not.toHaveBeenCalled()
    expect(tables.broadcasts[0].status).toBe('sent')

    // "Retry failed" re-sends it under a new attempt.
    const { plan } = await planBroadcastResume(db, ACCOUNT, BROADCAST, 'failed')
    await deliverBroadcast(db, plan)
    const calls = sendBulk.mock.calls as unknown as [string, BulkArgs][]
    expect(calls.map(([, a]) => a.batchId)).toEqual([`wacrm-${BROADCAST}-1-2`])
  })

  it('cron leaves another account alone when its session is not connected', async () => {
    seed(1)
    submitted(0, openwaBatchId(BROADCAST, 0, 1))
    tables.whatsapp_config[0].openwa_status = 'disconnected'
    const { getBatch } = stubClient()

    await expect(reconcileOpenwaBroadcasts(db, { now: NOW })).resolves.toMatchObject({ sent: 0 })
    expect(getBatch).not.toHaveBeenCalled()
    expect(rows()[0].status).toBe('pending')
  })
})
