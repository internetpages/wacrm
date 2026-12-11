import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { continueSync, nextSyncAt, startSync } from './runner'

/** Chainable fake: every call resolves with `result(op, table)`. */
function fakeDb(result: (op: string, table: string) => { data?: unknown; error?: unknown }) {
  const ops: { op: string; table: string }[] = []
  const db = {
    from(table: string) {
      let op = 'select'
      const b: Record<string, unknown> = {}
      for (const m of ['select', 'insert', 'update', 'delete', 'eq', 'neq', 'or', 'lt', 'lte', 'order', 'limit', 'single', 'maybeSingle']) {
        b[m] = () => {
          if (['insert', 'update', 'delete'].includes(m)) op = m
          return b
        }
      }
      b.then = (resolve: (v: unknown) => void) => {
        ops.push({ op, table })
        resolve({ data: null, error: null, ...result(op, table) })
      }
      return b
    },
  }
  return { db: db as unknown as SupabaseClient, ops }
}

describe('website sync runs', () => {
  it('refuses a second run while one is running (unique index) and returns the running one', async () => {
    const { db } = fakeDb((op) =>
      op === 'insert' ? { error: { code: '23505', message: 'duplicate key' } } : { data: { id: 'run-1' } },
    )
    expect(await startSync(db, { sourceId: 's', accountId: 'a' })).toEqual({ runId: 'run-1', started: false })
  })

  it('starts a run and marks the source running', async () => {
    const { db, ops } = fakeDb((op) => (op === 'insert' ? { data: { id: 'run-2' } } : {}))
    expect(await startSync(db, { sourceId: 's', accountId: 'a' })).toEqual({ runId: 'run-2', started: true })
    expect(ops).toContainEqual({ op: 'update', table: 'ai_website_sources' })
  })

  it('does nothing when another worker holds the lease', async () => {
    const { db, ops } = fakeDb(() => ({ data: null }))
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await continueSync(db, 'run-1', { budgetMs: 10_000 })).toBe(false)
    expect(ops).toEqual([{ op: 'update', table: 'ai_website_sync_runs' }])
    spy.mockRestore()
  })

  it('schedules the next sync', () => {
    const from = new Date('2026-12-01T00:00:00Z')
    expect(nextSyncAt('manual', from)).toBeNull()
    expect(nextSyncAt('daily', from)).toBe('2026-12-02T00:00:00.000Z')
    expect(nextSyncAt('weekly', from)).toBe('2026-12-08T00:00:00.000Z')
  })
})
