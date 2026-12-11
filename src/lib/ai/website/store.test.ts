import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

const ingest = vi.hoisted(() => vi.fn())
vi.mock('../knowledge', () => ({ ingestWebsiteDocument: ingest }))

import { contentHash, supabaseSyncStore } from './store'

interface Call {
  table: string
  op: string
  payload?: unknown
  filters: [string, string, unknown][]
}

/** A minimal query-builder fake: records each call; `respond` answers it. */
function fakeDb(respond: (call: Call) => { data?: unknown; error?: unknown }) {
  const calls: Call[] = []
  const db = {
    from(table: string) {
      const call: Call = { table, op: 'select', filters: [] }
      calls.push(call)
      const builder: Record<string, unknown> = {}
      const chain = (name: string) => (...args: unknown[]) => {
        if (['select', 'insert', 'update', 'delete'].includes(name) && call.op === 'select' && name !== 'select') {
          call.op = name
          call.payload = args[0]
        } else if (name !== 'select' && name !== 'order' && name !== 'single' && name !== 'maybeSingle') {
          call.filters.push([name, String(args[0]), args[1]])
        }
        return builder
      }
      for (const name of ['select', 'insert', 'update', 'delete', 'eq', 'neq', 'in', 'lt', 'order', 'single', 'maybeSingle']) {
        builder[name] = chain(name)
      }
      builder.then = (resolve: (v: unknown) => void) => resolve({ data: null, error: null, ...respond(call) })
      return builder
    },
  }
  return { db: db as unknown as SupabaseClient, calls }
}

const args = { accountId: 'acc-1', sourceId: 'src-1', embeddings: { embeddingsApiKey: null } }

describe('supabaseSyncStore', () => {
  beforeEach(() => {
    ingest.mockReset()
    ingest.mockResolvedValue({ keywordOnly: false, embedError: null, embedded: 1, reused: 0 })
  })

  it('skips re-chunking and re-embedding when the content hash is unchanged', async () => {
    const hash = contentHash('Plans', 'Rs. 999/mo')
    const { db, calls } = fakeDb((c) =>
      c.op === 'select' ? { data: { id: 'doc-1', source_url: 'u', content_hash: hash, sync_status: 'active' } } : {},
    )
    const result = await supabaseSyncStore(db, args).savePage({ url: 'https://e.com/plans', title: 'Plans', text: 'Rs. 999/mo' })
    expect(result).toBe('unchanged')
    expect(ingest).not.toHaveBeenCalled()
    const update = calls.find((c) => c.op === 'update')!
    expect(update.payload).not.toHaveProperty('content')
  })

  it('updates and re-indexes a changed page', async () => {
    const { db, calls } = fakeDb((c) =>
      c.op === 'select' ? { data: { id: 'doc-1', source_url: 'u', content_hash: 'old', sync_status: 'active' } } : {},
    )
    const result = await supabaseSyncStore(db, args).savePage({ url: 'https://e.com/plans', title: 'Plans', text: 'Rs. 1,099/mo' })
    expect(result).toBe('updated')
    expect(ingest).toHaveBeenCalledWith(db, 'acc-1', args.embeddings, 'doc-1', 'Rs. 1,099/mo')
    expect(calls.find((c) => c.op === 'update')!.payload).toMatchObject({ content: 'Rs. 1,099/mo', content_hash: contentHash('Plans', 'Rs. 1,099/mo') })
  })

  it('inserts a new page as a website document', async () => {
    const { db, calls } = fakeDb((c) => (c.op === 'insert' ? { data: { id: 'doc-9' } } : { data: null }))
    expect(await supabaseSyncStore(db, args).savePage({ url: 'https://e.com/new', title: 'New', text: 'Hello' })).toBe('added')
    expect(calls.find((c) => c.op === 'insert')!.payload).toMatchObject({
      account_id: 'acc-1',
      source: 'website',
      source_id: 'src-1',
      source_url: 'https://e.com/new',
      sync_status: 'active',
    })
  })

  it('scopes every read and write to website documents of this account', async () => {
    const { db, calls } = fakeDb((c) => (c.op === 'update' ? { data: [{ id: 'd' }] } : { data: [] }))
    const store = supabaseSyncStore(db, args)
    await store.listPages()
    expect(await store.markPage('https://e.com/gone', 'removed')).toBe(true)
    for (const call of calls.filter((c) => c.table === 'ai_knowledge_documents')) {
      expect(call.filters).toContainEqual(['eq', 'account_id', 'acc-1'])
      expect(call.filters).toContainEqual(['eq', 'source', 'website'])
    }
    const mark = calls.find((c) => c.op === 'update')!
    expect(mark.payload).toMatchObject({ sync_status: 'removed' })
  })
})
