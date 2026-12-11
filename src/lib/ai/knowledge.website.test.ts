import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

const h = vi.hoisted(() => ({ embedTexts: vi.fn() }))
vi.mock('./embeddings', () => ({
  embedTexts: h.embedTexts,
  toVectorLiteral: (v: number[]) => `[${v.join(',')}]`,
  EMBEDDING_MODEL_ID: { openai: 'openai:model-o', gemini: 'gemini:model-g' },
}))

import { ingestWebsiteDocument } from './knowledge'
import { chunkWebsiteText } from './chunk'

function makeDb(stored: { id: string; content: string; embedding: string | null; embedding_model: string | null }[]) {
  const state = { inserted: null as Record<string, unknown>[] | null, deleted: [] as string[] }
  const db = {
    from: () => ({
      select: () => ({ eq: () => ({ order: () => Promise.resolve({ data: stored, error: null }) }) }),
      insert: (rows: Record<string, unknown>[]) => {
        state.inserted = rows
        return Promise.resolve({ error: null })
      },
      delete: () => ({
        in: (_c: string, ids: string[]) => {
          state.deleted.push(...ids)
          return Promise.resolve({ error: null })
        },
      }),
    }),
  }
  return { db: db as unknown as SupabaseClient, state }
}

const para = (word: string) => `${word} `.repeat(500).trim()

beforeEach(() => {
  h.embedTexts.mockReset()
  h.embedTexts.mockImplementation(async (_k: string, inputs: string[]) => inputs.map(() => [9, 9]))
})

describe('ingestWebsiteDocument', () => {
  const cfg = { embeddingsApiKey: 'sk-test', embeddingsProvider: 'openai' as const }

  it('embeds only chunks whose text changed and reuses stored vectors', async () => {
    const before = `${para('alpha')}\n\n${para('beta')}\n\n${para('gamma')}`
    const oldChunks = chunkWebsiteText(before)
    expect(oldChunks.length).toBeGreaterThan(1)
    const stored = oldChunks.map((content, i) => ({ id: `c${i}`, content, embedding: `[${i}]`, embedding_model: 'openai:model-o' }))
    const after = `${para('alpha')}\n\n${para('beta')}\n\n${para('delta')}`
    const newChunks = chunkWebsiteText(after)
    const { db, state } = makeDb(stored)

    const result = await ingestWebsiteDocument(db, 'acc', cfg, 'doc', after)
    const embedded = h.embedTexts.mock.calls[0][1] as string[]
    expect(embedded.length).toBe(result.embedded)
    expect(result.reused).toBeGreaterThan(0)
    expect(result.reused + result.embedded).toBe(newChunks.length)
    for (const text of embedded) expect(oldChunks).not.toContain(text)
    expect(state.inserted!.filter((r) => typeof r.embedding === 'string' && r.embedding !== '[9,9]').length).toBe(result.reused)
    expect(state.deleted).toEqual(stored.map((s) => s.id))
  })

  it('writes nothing when every chunk is unchanged', async () => {
    const text = `${para('alpha')}\n\n${para('beta')}`
    const stored = chunkWebsiteText(text).map((content, i) => ({ id: `c${i}`, content, embedding: '[1]', embedding_model: 'openai:model-o' }))
    const { db, state } = makeDb(stored)
    const result = await ingestWebsiteDocument(db, 'acc', cfg, 'doc', text)
    expect(result).toMatchObject({ embedded: 0, keywordOnly: false })
    expect(h.embedTexts).not.toHaveBeenCalled()
    expect(state.inserted).toBeNull()
    expect(state.deleted).toEqual([])
  })

  it('stores chunks for keyword search without an embeddings key', async () => {
    const { db, state } = makeDb([])
    const result = await ingestWebsiteDocument(db, 'acc', { embeddingsApiKey: null }, 'doc', 'Plans from Rs. 999/mo with free SSL.')
    expect(h.embedTexts).not.toHaveBeenCalled()
    expect(result.keywordOnly).toBe(false)
    expect(state.inserted).toEqual([
      expect.objectContaining({ content: 'Plans from Rs. 999/mo with free SSL.', embedding: null, embedding_model: null }),
    ])
  })
})
