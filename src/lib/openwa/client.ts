/**
 * OpenWA REST client (self-hosted, unofficial WhatsApp gateway).
 *
 * Request shapes follow docs/06-api-specification.md in the OpenWA repo.
 * The gateway's ValidationPipe rejects unknown body fields with 400, so each
 * body below carries exactly the DTO fields and nothing else. Responses are
 * the raw handler payload (no `{ success, data }` envelope).
 *
 * Pure HTTP: no database access, no logging of secrets.
 */

export type OpenwaMediaKind = 'image' | 'video' | 'audio' | 'document'

export const OPENWA_BULK_MAX_MESSAGES = 100

export class OpenwaError extends Error {
  readonly status: number
  readonly code: string | null

  constructor(message: string, status: number, code: string | null = null) {
    super(message)
    this.name = 'OpenwaError'
    this.status = status
    this.code = code
  }
}

export interface OpenwaClient {
  createSession(name: string): Promise<{ id: string }>
  startSession(id: string): Promise<void>
  getQr(id: string): Promise<{ qr: string | null; status: string }>
  requestPairingCode(id: string, phone: string): Promise<{ code: string }>
  logout(id: string): Promise<void>
  deleteSession(id: string): Promise<void>
  createWebhook(id: string, args: { url: string; events: string[]; secret: string }): Promise<{ id: string }>
  deleteWebhook(sessionId: string, webhookId: string): Promise<void>
  sendText(
    id: string,
    args: { chatId: string; text: string; quotedMessageId?: string; idempotencyKey: string },
  ): Promise<{ messageId: string }>
  sendMedia(
    id: string,
    kind: OpenwaMediaKind,
    args: { chatId: string; url: string; caption?: string; filename?: string; idempotencyKey: string },
  ): Promise<{ messageId: string }>
  react(id: string, args: { chatId: string; messageId: string; reaction: string }): Promise<void>
  typing(id: string, chatId: string): Promise<void>
  getMessageMedia(
    id: string,
    chatId: string,
    messageId: string,
  ): Promise<{ mimetype: string; data: string; filename?: string }>
  sendBulk(
    id: string,
    args: { batchId?: string; messages: { chatId: string; text: string }[]; delayBetweenMessages: number },
  ): Promise<{ batchId: string }>
  getBatch(id: string, batchId: string): Promise<OpenwaBatch>
}

export type OpenwaBatchStatus = 'pending' | 'processing' | 'completed' | 'cancelled' | 'failed'

export interface OpenwaBatchResult {
  chatId: string
  status: 'sent' | 'failed'
  messageId: string | null
  sentAt: string | null
  error: { code: string; message: string } | null
}

export interface OpenwaBatch {
  batchId: string
  status: OpenwaBatchStatus | string
  results: OpenwaBatchResult[]
}

interface RawBatchResult {
  chatId?: unknown
  status?: unknown
  messageId?: unknown
  sentAt?: unknown
  error?: { code?: unknown; message?: unknown } | null
}

function toBatchResult(r: RawBatchResult): OpenwaBatchResult | null {
  if (typeof r.chatId !== 'string' || (r.status !== 'sent' && r.status !== 'failed')) return null
  const error =
    r.error && typeof r.error === 'object'
      ? { code: typeof r.error.code === 'string' ? r.error.code : 'UNKNOWN', message: typeof r.error.message === 'string' ? r.error.message : '' }
      : null
  return {
    chatId: r.chatId,
    status: r.status,
    messageId: typeof r.messageId === 'string' && r.messageId ? r.messageId : null,
    sentAt: typeof r.sentAt === 'string' && r.sentAt ? r.sentAt : null,
    error,
  }
}

interface RequestOptions {
  body?: unknown
  headers?: Record<string, string>
}

/** Nest error body: { statusCode, message: string | string[], error, code? }. */
function describeError(parsed: unknown, fallback: string): { message: string; code: string | null } {
  if (!parsed || typeof parsed !== 'object') return { message: fallback, code: null }
  const p = parsed as { message?: unknown; code?: unknown; error?: unknown }

  // Documented shape carries `code` at the top level; also accept a nested
  // `{ error: { code, message } }` envelope.
  const nested = p.error && typeof p.error === 'object' ? (p.error as { code?: unknown; message?: unknown }) : null
  const rawCode = typeof p.code === 'string' ? p.code : typeof nested?.code === 'string' ? nested.code : null

  let message: string | null = null
  if (Array.isArray(p.message)) message = p.message.map(String).join('; ')
  else if (typeof p.message === 'string') message = p.message
  else if (typeof nested?.message === 'string') message = nested.message
  else if (typeof p.error === 'string') message = p.error

  return { message: message || fallback, code: rawCode }
}

function parseContentDispositionFilename(header: string | null): string | undefined {
  if (!header) return undefined
  const star = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/.exec(header)
  if (star) {
    try {
      return decodeURIComponent(star[1].trim())
    } catch {
      // fall through to the plain form
    }
  }
  const plain = /filename\s*=\s*(?:"([^"]*)"|([^;]+))/.exec(header)
  const name = plain ? (plain[1] ?? plain[2])?.trim() : undefined
  return name || undefined
}

export const OPENWA_DEFAULT_TIMEOUT_MS = 15_000

export function createOpenwaClient(
  opts: { baseUrl?: string; apiKey?: string; fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): OpenwaClient {
  const timeoutMs = opts.timeoutMs ?? OPENWA_DEFAULT_TIMEOUT_MS
  const baseUrl = (opts.baseUrl ?? process.env.OPENWA_BASE_URL ?? '').trim().replace(/\/+$/, '')
  const apiKey = (opts.apiKey ?? process.env.OPENWA_API_KEY ?? '').trim()
  if (!baseUrl) throw new Error('OPENWA_BASE_URL is not configured')
  if (!apiKey) throw new Error('OPENWA_API_KEY is not configured')
  const doFetch: typeof fetch = opts.fetchImpl ?? ((input, init) => fetch(input, init))

  async function send<T>(
    method: string,
    path: string,
    options: RequestOptions | undefined,
    read: (res: Response) => Promise<T>,
  ): Promise<T> {
    const opt: RequestOptions = options ?? {}
    const headers: Record<string, string> = { 'X-API-Key': apiKey, ...opt.headers }
    let body: string | undefined
    if (opt.body !== undefined) {
      headers['Content-Type'] = 'application/json'
      body = JSON.stringify(opt.body)
    }

    const timeoutSignal = AbortSignal.timeout(timeoutMs)
    let res: Response
    try {
      res = await doFetch(`${baseUrl}${path}`, { method, headers, body, signal: timeoutSignal })
    } catch (err) {
      if (timeoutSignal.aborted) {
        throw new OpenwaError(`OpenWA gateway timed out after ${timeoutMs}ms`, 0)
      }
      throw new OpenwaError(`OpenWA request failed: ${err instanceof Error ? err.message : String(err)}`, 0)
    }

    if (!res.ok) {
      const text = await res.text().catch(() => '')
      let parsed: unknown = null
      try {
        parsed = text ? JSON.parse(text) : null
      } catch {
        parsed = null
      }
      const { message, code } = describeError(parsed, `OpenWA request failed with status ${res.status}`)
      throw new OpenwaError(message, res.status, code)
    }
    // The timeout signal also governs the body read, so map an abort (or any
    // read failure) there to OpenwaError status 0 as well.
    try {
      return await read(res)
    } catch (err) {
      if (err instanceof OpenwaError) throw err
      if (timeoutSignal.aborted) {
        throw new OpenwaError(`OpenWA gateway timed out after ${timeoutMs}ms`, 0)
      }
      throw new OpenwaError(`OpenWA response read failed: ${err instanceof Error ? err.message : String(err)}`, 0)
    }
  }

  async function json<T>(method: string, path: string, options?: RequestOptions): Promise<T> {
    return send(method, path, options, async (res) => {
      const text = await res.text()
      try {
        return (text ? JSON.parse(text) : {}) as T
      } catch {
        throw new OpenwaError('OpenWA returned a non-JSON response', res.status)
      }
    })
  }

  async function empty(method: string, path: string, options?: RequestOptions): Promise<void> {
    await send(method, path, options, async (res) => {
      await res.arrayBuffer()
    })
  }

  const session = (id: string) => `/api/sessions/${encodeURIComponent(id)}`

  return {
    async createSession(name) {
      // POST /api/sessions: CreateSessionDto { name }
      const res = await json<{ id: string }>('POST', '/api/sessions', { body: { name } })
      return { id: res.id }
    },

    startSession(id) {
      return empty('POST', `${session(id)}/start`)
    },

    async getQr(id) {
      // GET /api/sessions/:id/qr -> { qrCode, status }
      const res = await json<{ qrCode?: string | null; status: string }>('GET', `${session(id)}/qr`)
      return { qr: res.qrCode ?? null, status: res.status }
    },

    async requestPairingCode(id, phone) {
      // POST .../pairing-code: RequestPairingCodeDto { phoneNumber } -> { pairingCode, status }
      const res = await json<{ pairingCode: string }>('POST', `${session(id)}/pairing-code`, {
        body: { phoneNumber: phone },
      })
      return { code: res.pairingCode }
    },

    logout(id) {
      return empty('POST', `${session(id)}/logout`)
    },

    deleteSession(id) {
      return empty('DELETE', session(id))
    },

    async createWebhook(id, args) {
      // POST .../webhooks: CreateWebhookDto { url, events, secret }
      const res = await json<{ id: string }>('POST', `${session(id)}/webhooks`, {
        body: { url: args.url, events: args.events, secret: args.secret },
      })
      return { id: res.id }
    },

    deleteWebhook(sessionId, webhookId) {
      return empty('DELETE', `${session(sessionId)}/webhooks/${encodeURIComponent(webhookId)}`)
    },

    async sendText(id, args) {
      // POST .../messages/send-text: SendTextMessageDto { chatId, text, quotedMessageId? }
      const body: Record<string, string> = { chatId: args.chatId, text: args.text }
      if (args.quotedMessageId) body.quotedMessageId = args.quotedMessageId
      const res = await json<{ messageId: string }>('POST', `${session(id)}/messages/send-text`, {
        body,
        headers: { 'Idempotency-Key': args.idempotencyKey },
      })
      return { messageId: res.messageId }
    },

    async sendMedia(id, kind, args) {
      // POST .../messages/send-<kind>: SendMediaMessageDto (flat: chatId, url, caption?, filename?)
      const body: Record<string, string> = { chatId: args.chatId, url: args.url }
      if (args.caption) body.caption = args.caption
      if (args.filename) body.filename = args.filename
      const res = await json<{ messageId: string }>('POST', `${session(id)}/messages/send-${kind}`, {
        body,
        headers: { 'Idempotency-Key': args.idempotencyKey },
      })
      return { messageId: res.messageId }
    },

    react(id, args) {
      // POST .../messages/react: ReactMessageDto { chatId, messageId, emoji }
      return empty('POST', `${session(id)}/messages/react`, {
        body: { chatId: args.chatId, messageId: args.messageId, emoji: args.reaction },
      })
    },

    typing(id, chatId) {
      // POST .../chats/typing: SendChatStateDto { chatId, state }
      return empty('POST', `${session(id)}/chats/typing`, { body: { chatId, state: 'typing' } })
    },

    async getMessageMedia(id, chatId, messageId) {
      // GET .../messages/:chatId/:messageId/media serves raw bytes (not JSON).
      return send(
        'GET',
        `${session(id)}/messages/${encodeURIComponent(chatId)}/${encodeURIComponent(messageId)}/media`,
        {},
        async (res) => {
          const bytes = Buffer.from(await res.arrayBuffer())
          const mimetype = (res.headers.get('content-type') ?? 'application/octet-stream').split(';')[0].trim().toLowerCase()
          const filename = parseContentDispositionFilename(res.headers.get('content-disposition'))
          return { mimetype, data: bytes.toString('base64'), ...(filename ? { filename } : {}) }
        },
      )
    },

    async sendBulk(id, args) {
      if (args.messages.length > OPENWA_BULK_MAX_MESSAGES) {
        throw new Error(`OpenWA send-bulk accepts at most ${OPENWA_BULK_MAX_MESSAGES} messages (got ${args.messages.length})`)
      }
      // POST .../messages/send-bulk: SendBulkMessageDto { batchId?, messages: [{ chatId, type, content }], options }.
      // A client batchId makes a retried submit safe: a duplicate is refused with 400.
      const res = await json<{ batchId: string }>('POST', `${session(id)}/messages/send-bulk`, {
        body: {
          ...(args.batchId ? { batchId: args.batchId } : {}),
          messages: args.messages.map((m) => ({ chatId: m.chatId, type: 'text', content: { text: m.text } })),
          options: { delayBetweenMessages: args.delayBetweenMessages },
        },
      })
      return { batchId: res.batchId }
    },

    async getBatch(id, batchId) {
      // GET .../messages/batch/:batchId -> { batchId, status, progress, results: [{ chatId, status, messageId?, sentAt?, error? }] }
      const res = await json<{ batchId?: string; status?: string; results?: RawBatchResult[] }>(
        'GET',
        `${session(id)}/messages/batch/${encodeURIComponent(batchId)}`,
      )
      const results = (Array.isArray(res.results) ? res.results : [])
        .map(toBatchResult)
        .filter((r): r is OpenwaBatchResult => r !== null)
      return { batchId: res.batchId ?? batchId, status: res.status ?? 'pending', results }
    },
  }
}
