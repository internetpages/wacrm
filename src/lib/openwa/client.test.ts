import { afterEach, describe, expect, it, vi } from 'vitest'
import { OpenwaError, createOpenwaClient } from './client'

const BASE = 'http://openwa.test:2785'

interface Captured {
  url: string
  init: RequestInit
  headers: Record<string, string>
  body: unknown
}

function mockFetch(status: number, responseBody: unknown, headers: Record<string, string> = {}) {
  const calls: Captured[] = []
  const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const h: Record<string, string> = {}
    new Headers(init?.headers).forEach((v, k) => {
      h[k.toLowerCase()] = v
    })
    calls.push({
      url: String(url),
      init: init ?? {},
      headers: h,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    })
    const payload =
      responseBody === undefined
        ? null
        : typeof responseBody === 'string' || responseBody instanceof Uint8Array
          ? (responseBody as BodyInit)
          : JSON.stringify(responseBody)
    return new Response(payload, { status, headers })
  }) as unknown as typeof fetch
  return { fetchImpl, calls }
}

function clientWith(status: number, body: unknown, headers?: Record<string, string>) {
  const m = mockFetch(status, body, headers)
  const client = createOpenwaClient({ baseUrl: BASE, apiKey: 'k', fetchImpl: m.fetchImpl })
  return { client, ...m }
}

describe('createOpenwaClient', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('throws without env', () => {
    vi.stubEnv('OPENWA_BASE_URL', '')
    vi.stubEnv('OPENWA_API_KEY', '')
    expect(() => createOpenwaClient()).toThrow(/OPENWA_BASE_URL/)
  })

  it('throws when only the api key is missing', () => {
    vi.stubEnv('OPENWA_BASE_URL', BASE)
    vi.stubEnv('OPENWA_API_KEY', '')
    expect(() => createOpenwaClient()).toThrow(/OPENWA_API_KEY/)
  })

  it('reads defaults from env and tolerates a trailing slash', async () => {
    vi.stubEnv('OPENWA_BASE_URL', `${BASE}/`)
    vi.stubEnv('OPENWA_API_KEY', 'env-key')
    const m = mockFetch(204, undefined)
    const client = createOpenwaClient({ fetchImpl: m.fetchImpl })
    await client.deleteSession('s1')
    expect(m.calls[0].url).toBe(`${BASE}/api/sessions/s1`)
    expect(m.calls[0].headers['x-api-key']).toBe('env-key')
  })
})

describe('OpenwaClient', () => {
  it('sendText posts to send-text with api key and idempotency header', async () => {
    const { client, calls } = clientWith(201, { messageId: 'm1', timestamp: 1 })
    const res = await client.sendText('s1', {
      chatId: '628123@c.us',
      text: 'hi',
      idempotencyKey: 'key-1',
    })
    expect(res).toEqual({ messageId: 'm1' })
    // docs/06 §6.4.2 POST .../messages/send-text: SendTextMessageDto { chatId, text, quotedMessageId? }
    expect(calls[0].url).toBe(`${BASE}/api/sessions/s1/messages/send-text`)
    expect(calls[0].init.method).toBe('POST')
    expect(calls[0].headers['x-api-key']).toBe('k')
    // docs/06 "Idempotent sends": optional `Idempotency-Key` request header
    expect(calls[0].headers['idempotency-key']).toBe('key-1')
    expect(calls[0].headers['content-type']).toBe('application/json')
    expect(calls[0].body).toEqual({ chatId: '628123@c.us', text: 'hi' })
  })

  it('sendText includes quotedMessageId only when given', async () => {
    const { client, calls } = clientWith(201, { messageId: 'm1', timestamp: 1 })
    await client.sendText('s1', { chatId: 'c@c.us', text: 't', quotedMessageId: 'q1', idempotencyKey: 'k2' })
    // docs/06 send-text table: `quotedMessageId` (string, optional)
    expect(calls[0].body).toEqual({ chatId: 'c@c.us', text: 't', quotedMessageId: 'q1' })
  })

  it('non-2xx throws OpenwaError with status and code', async () => {
    const { client } = clientWith(409, { error: { code: 'SESSION_NOT_READY' } })
    const err = await client.sendText('s1', { chatId: 'c@c.us', text: 't', idempotencyKey: 'k' }).catch((e) => e)
    expect(err).toBeInstanceOf(OpenwaError)
    expect(err.status).toBe(409)
    expect(err.code).toBe('SESSION_NOT_READY')
  })

  it('reads the NestJS error shape with a top-level code and message', async () => {
    // docs/06 §6.2 "Error Response": { statusCode, message, error, code? }
    const { client } = clientWith(429, {
      statusCode: 429,
      message: 'Send pacing refused',
      error: 'Too Many Requests',
      code: 'SEND_PACING_LIMITED',
      retryAfterSeconds: 7,
    })
    const err = await client.sendText('s1', { chatId: 'c@c.us', text: 't', idempotencyKey: 'k' }).catch((e) => e)
    expect(err).toBeInstanceOf(OpenwaError)
    expect(err.status).toBe(429)
    expect(err.code).toBe('SEND_PACING_LIMITED')
    expect(err.message).toContain('Send pacing refused')
  })

  it('joins an array message from a 400 validation error and leaves code null', async () => {
    // docs/06 §6.2: validation failures return `message` as an array of strings
    const { client } = clientWith(400, { statusCode: 400, message: ['a bad', 'b bad'], error: 'Bad Request' })
    const err = await client.startSession('s1').catch((e) => e)
    expect(err).toBeInstanceOf(OpenwaError)
    expect(err.status).toBe(400)
    expect(err.code).toBeNull()
    expect(err.message).toContain('a bad')
    expect(err.message).toContain('b bad')
  })

  it('survives a non-JSON error body', async () => {
    const { client } = clientWith(502, 'Bad gateway html')
    const err = await client.startSession('s1').catch((e) => e)
    expect(err).toBeInstanceOf(OpenwaError)
    expect(err.status).toBe(502)
    expect(err.code).toBeNull()
  })

  it('wraps a network failure as OpenwaError status 0', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError('fetch failed')
    }) as unknown as typeof fetch
    const client = createOpenwaClient({ baseUrl: BASE, apiKey: 'k', fetchImpl })
    const err = await client.startSession('s1').catch((e) => e)
    expect(err).toBeInstanceOf(OpenwaError)
    expect(err.status).toBe(0)
  })

  it('sendBulk rejects more than 100 messages', async () => {
    const { client, fetchImpl } = clientWith(202, { batchId: 'b' })
    const messages = Array.from({ length: 101 }, (_, i) => ({ chatId: `${i}@c.us`, text: 'x' }))
    await expect(client.sendBulk('s1', { messages, delayBetweenMessages: 3000 })).rejects.toThrow(/100/)
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('sendBulk maps items to the typed content shape and returns batchId', async () => {
    const { client, calls } = clientWith(202, { batchId: 'batch_1', status: 'pending', totalMessages: 1 })
    const res = await client.sendBulk('s1', {
      messages: [{ chatId: '1@c.us', text: 'Hello' }],
      delayBetweenMessages: 4000,
    })
    expect(res).toEqual({ batchId: 'batch_1' })
    // docs/06 §6.4.2 POST .../messages/send-bulk: { messages: [{ chatId, type, content: { text } }], options: { delayBetweenMessages } }
    expect(calls[0].url).toBe(`${BASE}/api/sessions/s1/messages/send-bulk`)
    expect(calls[0].body).toEqual({
      messages: [{ chatId: '1@c.us', type: 'text', content: { text: 'Hello' } }],
      options: { delayBetweenMessages: 4000 },
    })
  })

  it('sendBulk sends a client batchId when given', async () => {
    const { client, calls } = clientWith(202, { batchId: 'wacrm-b1-0-1', status: 'pending', totalMessages: 1 })
    const res = await client.sendBulk('s1', {
      batchId: 'wacrm-b1-0-1',
      messages: [{ chatId: '1@c.us', text: 'Hello' }],
      delayBetweenMessages: 20000,
    })
    expect(res).toEqual({ batchId: 'wacrm-b1-0-1' })
    // docs/06 §6.4.2 POST .../messages/send-bulk: body { batchId?, messages, options }; a
    // duplicate client batchId is rejected with 400.
    expect(calls[0].body).toEqual({
      batchId: 'wacrm-b1-0-1',
      messages: [{ chatId: '1@c.us', type: 'text', content: { text: 'Hello' } }],
      options: { delayBetweenMessages: 20000 },
    })
  })

  it('sendBulk surfaces a duplicate batchId as OpenwaError 400', async () => {
    const { client } = clientWith(400, { statusCode: 400, message: 'Batch wacrm-b1-0-1 already exists', error: 'Bad Request' })
    const err = await client
      .sendBulk('s1', { batchId: 'wacrm-b1-0-1', messages: [{ chatId: '1@c.us', text: 'x' }], delayBetweenMessages: 20000 })
      .catch((e) => e)
    expect(err).toBeInstanceOf(OpenwaError)
    expect(err.status).toBe(400)
  })

  it('getBatch reads the batch status and per-item results', async () => {
    // docs/06 §6.4.2 GET .../messages/batch/:batchId: { batchId, status, progress, results[], startedAt, completedAt }
    const { client, calls } = clientWith(200, {
      batchId: 'wacrm-b1-0-1',
      status: 'processing',
      progress: { total: 3, sent: 1, failed: 1, pending: 1, cancelled: 0 },
      results: [
        { chatId: '1@c.us', status: 'sent', messageId: 'true_1@c.us_3EB0AAA', sentAt: '2026-12-08T10:00:00.000Z' },
        { chatId: '2@c.us', status: 'failed', error: { code: 'SEND_PACING_LIMITED', message: 'Daily cap reached' } },
      ],
      startedAt: '2026-12-08T10:00:00.000Z',
      completedAt: null,
    })
    const res = await client.getBatch('s1', 'wacrm-b1-0-1')
    expect(calls[0].url).toBe(`${BASE}/api/sessions/s1/messages/batch/wacrm-b1-0-1`)
    expect(calls[0].init.method).toBe('GET')
    expect(res).toEqual({
      batchId: 'wacrm-b1-0-1',
      status: 'processing',
      results: [
        { chatId: '1@c.us', status: 'sent', messageId: 'true_1@c.us_3EB0AAA', sentAt: '2026-12-08T10:00:00.000Z', error: null },
        { chatId: '2@c.us', status: 'failed', messageId: null, sentAt: null, error: { code: 'SEND_PACING_LIMITED', message: 'Daily cap reached' } },
      ],
    })
  })

  it('getBatch tolerates a batch with no results yet', async () => {
    const { client } = clientWith(200, { batchId: 'b', status: 'pending', progress: { total: 1, sent: 0, failed: 0, pending: 1, cancelled: 0 } })
    expect(await client.getBatch('s1', 'b')).toEqual({ batchId: 'b', status: 'pending', results: [] })
  })

  it('createSession posts the name and returns the id', async () => {
    const { client, calls } = clientWith(201, { id: 'sess-1', name: 'acct', status: 'created' })
    const res = await client.createSession('acct')
    expect(res).toEqual({ id: 'sess-1' })
    // docs/06 §6.4.1 POST /api/sessions: CreateSessionDto { name } (3-50 chars, letters/digits/hyphens)
    expect(calls[0].url).toBe(`${BASE}/api/sessions`)
    expect(calls[0].body).toEqual({ name: 'acct' })
  })

  it('startSession and logout post with no body; deleteSession issues DELETE', async () => {
    const start = clientWith(200, { id: 's1', status: 'initializing' })
    await start.client.startSession('s1')
    // docs/06 POST /api/sessions/:sessionId/start: "No request body."
    expect(start.calls[0].url).toBe(`${BASE}/api/sessions/s1/start`)
    expect(start.calls[0].init.method).toBe('POST')
    expect(start.calls[0].init.body).toBeUndefined()

    const out = clientWith(200, { id: 's1', status: 'disconnected' })
    await out.client.logout('s1')
    // docs/06 POST /api/sessions/:sessionId/logout
    expect(out.calls[0].url).toBe(`${BASE}/api/sessions/s1/logout`)
    expect(out.calls[0].init.method).toBe('POST')

    const del = clientWith(204, undefined)
    await del.client.deleteSession('s1')
    // docs/06 DELETE /api/sessions/:sessionId -> 204 empty body
    expect(del.calls[0].url).toBe(`${BASE}/api/sessions/s1`)
    expect(del.calls[0].init.method).toBe('DELETE')
  })

  it('getQr maps qrCode to qr', async () => {
    const { client, calls } = clientWith(200, { qrCode: 'data:image/png;base64,AAA', status: 'qr_ready' })
    const res = await client.getQr('s1')
    // docs/06 GET /api/sessions/:sessionId/qr -> { qrCode, status }
    expect(calls[0].url).toBe(`${BASE}/api/sessions/s1/qr`)
    expect(calls[0].init.method).toBe('GET')
    expect(res).toEqual({ qr: 'data:image/png;base64,AAA', status: 'qr_ready' })
  })

  it('getQr returns qr null when the gateway sends none', async () => {
    const { client } = clientWith(200, { status: 'ready' })
    expect(await client.getQr('s1')).toEqual({ qr: null, status: 'ready' })
  })

  it('requestPairingCode sends phoneNumber and maps pairingCode to code', async () => {
    const { client, calls } = clientWith(201, { pairingCode: 'ABCD1234', status: 'qr_ready' })
    const res = await client.requestPairingCode('s1', '628123456789')
    // docs/06 POST .../pairing-code: RequestPairingCodeDto { phoneNumber } -> { pairingCode, status }
    expect(calls[0].url).toBe(`${BASE}/api/sessions/s1/pairing-code`)
    expect(calls[0].body).toEqual({ phoneNumber: '628123456789' })
    expect(res).toEqual({ code: 'ABCD1234' })
  })

  it('createWebhook posts url, events, secret and returns the id', async () => {
    const { client, calls } = clientWith(201, { id: 'wh-1', sessionId: 's1', url: 'https://x/y', active: true })
    const res = await client.createWebhook('s1', {
      url: 'https://x/y',
      events: ['message.received'],
      secret: 'a-secret-that-is-long-enough',
    })
    expect(res).toEqual({ id: 'wh-1' })
    // docs/06 POST /api/sessions/:sessionId/webhooks: CreateWebhookDto { url, events[], secret (min 16) }
    expect(calls[0].url).toBe(`${BASE}/api/sessions/s1/webhooks`)
    expect(calls[0].body).toEqual({
      url: 'https://x/y',
      events: ['message.received'],
      secret: 'a-secret-that-is-long-enough',
    })
  })

  it('deleteWebhook issues DELETE scoped to the session', async () => {
    const { client, calls } = clientWith(204, undefined)
    await client.deleteWebhook('s1', 'wh-1')
    // docs/06 DELETE /api/sessions/:sessionId/webhooks/:id -> 204
    expect(calls[0].url).toBe(`${BASE}/api/sessions/s1/webhooks/wh-1`)
    expect(calls[0].init.method).toBe('DELETE')
  })

  it('sendMedia uses the per-kind route with the flat url DTO', async () => {
    const { client, calls } = clientWith(201, { messageId: 'mm1', timestamp: 2 })
    const res = await client.sendMedia('s1', 'document', {
      chatId: '1@c.us',
      url: 'https://cdn/x.pdf',
      caption: 'cap',
      filename: 'x.pdf',
      idempotencyKey: 'ik',
    })
    expect(res).toEqual({ messageId: 'mm1' })
    // docs/06 §6.3 "Media DTO (flat shape)" + POST .../messages/send-document: { chatId, url, caption?, filename? }
    expect(calls[0].url).toBe(`${BASE}/api/sessions/s1/messages/send-document`)
    expect(calls[0].headers['idempotency-key']).toBe('ik')
    expect(calls[0].body).toEqual({
      chatId: '1@c.us',
      url: 'https://cdn/x.pdf',
      caption: 'cap',
      filename: 'x.pdf',
    })
  })

  it('sendMedia omits caption and filename when absent', async () => {
    const { client, calls } = clientWith(201, { messageId: 'mm2', timestamp: 2 })
    await client.sendMedia('s1', 'image', { chatId: '1@c.us', url: 'https://cdn/a.jpg', idempotencyKey: 'ik2' })
    // docs/06 POST .../messages/send-image
    expect(calls[0].url).toBe(`${BASE}/api/sessions/s1/messages/send-image`)
    expect(calls[0].body).toEqual({ chatId: '1@c.us', url: 'https://cdn/a.jpg' })
  })

  it('react sends the reaction as the emoji field', async () => {
    const { client, calls } = clientWith(200, { success: true })
    await client.react('s1', { chatId: '1@c.us', messageId: 'm1', reaction: '👍' })
    // docs/06 POST .../messages/react: ReactMessageDto { chatId, messageId, emoji }
    expect(calls[0].url).toBe(`${BASE}/api/sessions/s1/messages/react`)
    expect(calls[0].body).toEqual({ chatId: '1@c.us', messageId: 'm1', emoji: '👍' })
  })

  it('typing posts chatId with state typing', async () => {
    const { client, calls } = clientWith(200, { success: true })
    await client.typing('s1', '1@c.us')
    // docs/06 POST .../chats/typing: SendChatStateDto { chatId, state: typing|recording|paused }
    expect(calls[0].url).toBe(`${BASE}/api/sessions/s1/chats/typing`)
    expect(calls[0].body).toEqual({ chatId: '1@c.us', state: 'typing' })
  })

  it('getMessageMedia returns base64 data with mimetype and filename from the raw response', async () => {
    const bytes = new Uint8Array([1, 2, 3, 4])
    const { client, calls } = clientWith(200, bytes, {
      'content-type': 'image/jpeg',
      'content-disposition': 'attachment; filename="photo.jpg"',
    })
    const res = await client.getMessageMedia('s1', '1@c.us', 'true_1@c.us_ABC')
    // docs/06 GET .../messages/:chatId/:messageId/media: raw bytes, Content-Type + Content-Disposition attachment
    expect(calls[0].url).toBe(
      `${BASE}/api/sessions/s1/messages/${encodeURIComponent('1@c.us')}/${encodeURIComponent('true_1@c.us_ABC')}/media`,
    )
    expect(calls[0].init.method).toBe('GET')
    expect(calls[0].headers['x-api-key']).toBe('k')
    expect(res).toEqual({
      mimetype: 'image/jpeg',
      data: Buffer.from(bytes).toString('base64'),
      filename: 'photo.jpg',
    })
  })

  it('getMessageMedia omits filename when no disposition filename is sent', async () => {
    const { client } = clientWith(200, new Uint8Array([9]), { 'content-type': 'application/octet-stream' })
    const res = await client.getMessageMedia('s1', 'c@c.us', 'm')
    expect(res.filename).toBeUndefined()
    expect(res.mimetype).toBe('application/octet-stream')
  })

  it('getMessageMedia throws OpenwaError on 404', async () => {
    const { client } = clientWith(404, { statusCode: 404, message: 'No media stored for this message', error: 'Not Found' })
    const err = await client.getMessageMedia('s1', 'c@c.us', 'm').catch((e) => e)
    expect(err).toBeInstanceOf(OpenwaError)
    expect(err.status).toBe(404)
  })

  it('request that exceeds the timeout throws OpenwaError status 0', async () => {
    const fetchImpl = ((_url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason))
      })) as unknown as typeof fetch
    const client = createOpenwaClient({ baseUrl: BASE, apiKey: 'k', fetchImpl, timeoutMs: 20 })
    const err = await client.startSession('s1').catch((e) => e)
    expect(err).toBeInstanceOf(OpenwaError)
    expect(err.status).toBe(0)
    expect(err.message).toMatch(/timed out/i)
  })

  it('a stall during the body read throws OpenwaError status 0', async () => {
    const fetchImpl = ((_url: string, init?: RequestInit) => {
      const body = new ReadableStream({
        start(controller) {
          init?.signal?.addEventListener('abort', () => controller.error(init.signal!.reason))
        },
      })
      return Promise.resolve(new Response(body, { status: 200 }))
    }) as unknown as typeof fetch
    const client = createOpenwaClient({ baseUrl: BASE, apiKey: 'k', fetchImpl, timeoutMs: 20 })
    const err = await client.createSession('x').catch((e) => e)
    expect(err).toBeInstanceOf(OpenwaError)
    expect(err.status).toBe(0)
    expect(err.message).toMatch(/timed out/i)
  })

  it('2xx with non-JSON body throws OpenwaError', async () => {
    const { client } = clientWith(200, '<html>not json</html>')
    const err = await client.createSession('x').catch((e) => e)
    expect(err).toBeInstanceOf(OpenwaError)
    expect(err.status).toBe(200)
  })
})
