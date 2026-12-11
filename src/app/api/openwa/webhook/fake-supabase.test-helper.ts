/**
 * In-memory stand-in for the service-role Supabase client, for the OpenWA
 * webhook route test. It models only the query-builder calls the route and
 * the shared inbound pipeline make, but models them for real: filters match
 * rows, `upsert` honours `onConflict` + `ignoreDuplicates` (so a redelivery
 * is deduped by the same rule as migration 037's unique index, which a
 * plain `insert` into messages trips with 23505 as Postgres would), and an
 * embedded `conversations!inner` filter (`conversations.account_id`) is
 * resolved through the row's `conversation_id`.
 *
 * `{ role: 'authenticated' }` makes it the browser-role client a route gets
 * from requireRole: whatsapp_config writes that set `channel` or an
 * `openwa_*` column fail with 42501, as migration 066's trigger makes them.
 */

type Row = Record<string, unknown>
export type FakeTables = Record<string, Row[]>

/** Embedded-table filters (`conversations.account_id`) → the row's FK column. */
const EMBED_FK: Record<string, string> = { conversations: 'conversation_id', broadcasts: 'broadcast_id' }

/** Columns migration 066 lets only the service role write. */
const SERVER_ONLY_CONFIG_COLUMNS = ['channel', 'openwa_session_id', 'openwa_webhook_id', 'openwa_status', 'openwa_phone']
const GUARD_ERROR = { code: '42501', message: 'whatsapp_config channel and openwa_* columns are set by the server only' }

export function createFakeSupabase(tables: FakeTables, opts: { role?: 'service_role' | 'authenticated' } = {}) {
  const browserRole = opts.role === 'authenticated'
  let idCounter = 0
  const uploads: { bucket: string; path: string; bytes: number; contentType?: string }[] = []

  function readColumn(row: Row, column: string): unknown {
    const dot = column.indexOf('.')
    if (dot === -1) return row[column]
    const embed = column.slice(0, dot)
    const fk = EMBED_FK[embed]
    if (!fk) throw new Error(`fake supabase: unsupported embedded filter ${column}`)
    const parent = (tables[embed] ?? []).find((r) => r.id === row[fk])
    return parent?.[column.slice(dot + 1)]
  }

  function from(table: string) {
    tables[table] ??= []
    const filters: ((row: Row) => boolean)[] = []
    let op: 'select' | 'insert' | 'update' | 'upsert' | 'delete' = 'select'
    let patch: Row = {}
    let written: Row[] = []
    let insertError: { code: string; message: string } | null = null
    let limit: number | null = null
    let offset = 0
    let count = false
    let head = false

    const withId = (r: Row): Row => {
      idCounter += 1
      return { id: `${table}-${idCounter}`, ...r }
    }

    const execute = (): {
      data: Row[] | null
      error: { code: string; message: string } | null
      count?: number
    } => {
      const rows = tables[table]
      if (insertError) return { data: null, error: insertError }
      if (op === 'insert' || op === 'upsert') return { data: written.map((r) => ({ ...r })), error: null }
      const matched = rows.filter((r) => filters.every((f) => f(r)))
      if (op === 'update') {
        if (
          browserRole &&
          table === 'whatsapp_config' &&
          matched.some((r) =>
            SERVER_ONLY_CONFIG_COLUMNS.some((c) => c in patch && (patch[c] ?? null) !== (r[c] ?? null)),
          )
        ) {
          return { data: null, error: GUARD_ERROR }
        }
        for (const r of matched) Object.assign(r, patch)
        return { data: matched.map((r) => ({ ...r })), error: null }
      }
      if (op === 'delete') {
        tables[table] = rows.filter((r) => !matched.includes(r))
        return { data: null, error: null }
      }
      const paged = matched.slice(offset)
      const limited = limit === null ? paged : paged.slice(0, limit)
      return {
        data: head ? null : limited.map((r) => ({ ...r })),
        error: null,
        ...(count ? { count: matched.length } : {}),
      }
    }

    const builder: Record<string, unknown> = {
      // `{ count: 'exact', head: true }` returns the match count (and no rows with head).
      select: (_columns?: string, options?: { count?: string; head?: boolean }) => {
        if (options?.count) count = true
        if (options?.head) head = true
        return builder
      },
      // Only `.not(column, 'is', null)` is modelled.
      not: (column: string, operator: string, value: unknown) => {
        if (operator !== 'is') throw new Error(`fake supabase: unsupported not(${operator})`)
        filters.push((r) => (readColumn(r, column) ?? null) !== value)
        return builder
      },
      range: (from: number, to: number) => {
        offset = from
        limit = to - from + 1
        return builder
      },
      eq: (column: string, value: unknown) => {
        filters.push((r) => readColumn(r, column) === value)
        return builder
      },
      neq: (column: string, value: unknown) => {
        filters.push((r) => readColumn(r, column) !== value)
        return builder
      },
      in: (column: string, values: unknown[]) => {
        filters.push((r) => values.includes(readColumn(r, column)))
        return builder
      },
      is: (column: string, value: unknown) => {
        filters.push((r) => (readColumn(r, column) ?? null) === value)
        return builder
      },
      // SQL LIKE: `%` any run, `_` one character, `\` escapes the next one.
      like: (column: string, pattern: string) => {
        let source = ''
        for (let i = 0; i < pattern.length; i += 1) {
          const c = pattern[i]
          if (c === '\\' && i + 1 < pattern.length) source += pattern[++i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
          else if (c === '%') source += '[\\s\\S]*'
          else if (c === '_') source += '[\\s\\S]'
          else source += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        }
        const re = new RegExp(`^${source}$`)
        filters.push((r) => re.test(String(readColumn(r, column) ?? '')))
        return builder
      },
      lt: (column: string, value: string) => {
        filters.push((r) => String(readColumn(r, column)) < value)
        return builder
      },
      // NULL never compares greater (as in SQL).
      gt: (column: string, value: string) => {
        filters.push((r) => {
          const v = readColumn(r, column)
          return v !== null && v !== undefined && String(v) > value
        })
        return builder
      },
      order: () => builder,
      limit: (n: number) => {
        limit = n
        return builder
      },
      insert: (values: Row | Row[]) => {
        op = 'insert'
        const incoming = Array.isArray(values) ? values : [values]
        if (
          browserRole &&
          table === 'whatsapp_config' &&
          incoming.some(
            (v) =>
              (v.channel ?? 'meta') !== 'meta' ||
              SERVER_ONLY_CONFIG_COLUMNS.some((c) => c !== 'channel' && v[c] != null),
          )
        ) {
          insertError = GUARD_ERROR
          return builder
        }
        // Migration 037: UNIQUE (conversation_id, message_id) WHERE message_id IS NOT NULL.
        if (
          table === 'messages' &&
          incoming.some(
            (v) =>
              v.message_id != null &&
              tables.messages.some((r) => r.conversation_id === v.conversation_id && r.message_id === v.message_id),
          )
        ) {
          insertError = {
            code: '23505',
            message: 'duplicate key value violates unique constraint "idx_messages_conversation_message_id"',
          }
          return builder
        }
        written = incoming.map(withId)
        tables[table].push(...written)
        return builder
      },
      upsert: (values: Row | Row[], options?: { onConflict?: string; ignoreDuplicates?: boolean }) => {
        op = 'upsert'
        const keys = (options?.onConflict ?? 'id').split(',').map((k) => k.trim())
        written = []
        for (const value of Array.isArray(values) ? values : [values]) {
          const existing = tables[table].find((r) => keys.every((k) => r[k] === value[k]))
          if (existing) {
            if (options?.ignoreDuplicates) continue
            Object.assign(existing, value)
            written.push(existing)
          } else {
            const row = withId(value)
            tables[table].push(row)
            written.push(row)
          }
        }
        return builder
      },
      update: (values: Row) => {
        op = 'update'
        patch = values
        return builder
      },
      delete: () => {
        op = 'delete'
        return builder
      },
      maybeSingle: async () => {
        const { data, error } = execute()
        return { data: data?.[0] ?? null, error }
      },
      single: async () => {
        const { data, error } = execute()
        if (error) return { data: null, error }
        if (!data || data.length !== 1) return { data: null, error: { message: 'not exactly one row' } }
        return { data: data[0], error: null }
      },
      then: (resolve: (r: ReturnType<typeof execute>) => unknown, reject?: (e: unknown) => unknown) =>
        Promise.resolve()
          .then(execute)
          .then(resolve, reject),
    }
    return builder
  }

  return {
    from,
    rpc: async (name: string, args: Record<string, unknown>) => {
      if (name === 'claim_openwa_send_slot') return { data: claimOpenwaSendSlot(tables, args), error: null }
      return { data: null, error: null }
    },
    storage: {
      from(bucket: string) {
        return {
          upload: async (path: string, body: Uint8Array, options: { contentType?: string }) => {
            uploads.push({ bucket, path, bytes: body.byteLength, contentType: options.contentType })
            return { error: null }
          },
          getPublicUrl: (path: string) => ({ data: { publicUrl: `https://cdn.test/${bucket}/${path}` } }),
        }
      },
    },
    uploads,
  }
}

/**
 * claim_openwa_send_slot (migration 062) over the fake's tables. It runs
 * with no await, so like the SQL function's row lock, no other fake query
 * interleaves with it.
 */
function claimOpenwaSendSlot(tables: FakeTables, args: Record<string, unknown>): boolean {
  const slots = (tables.openwa_send_slots ??= [])
  let slot = slots.find((s) => s.account_id === args.p_account_id)
  if (!slot) {
    slot = { account_id: args.p_account_id, holder: null, batch_id: null, claimed_at: null }
    slots.push(slot)
  }
  if (slot.holder != null) {
    const claimedAt = String(slot.claimed_at)
    if (slot.batch_id == null) {
      if (claimedAt >= String(args.p_unconfirmed_before)) return false
    } else if (
      claimedAt >= String(args.p_confirmed_before) &&
      (tables.broadcast_recipients ?? []).some((r) => r.openwa_batch_id === slot.batch_id && r.status === 'pending')
    ) {
      return false
    }
  }
  Object.assign(slot, { holder: args.p_holder, batch_id: null, claimed_at: args.p_now })
  return true
}
