import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  EMBEDDING_DIMENSIONS,
  EMBEDDING_MODEL_ID,
  buildGeminiEmbedBody,
  embedTexts,
  geminiEmbeddingText,
  toVectorLiteral,
} from './embeddings'
import { AiError } from './types'

/** A full-size fake vector whose first two values identify it. */
function vec(i: number): number[] {
  const v = new Array<number>(EMBEDDING_DIMENSIONS).fill(0)
  v[0] = i
  v[1] = i + 0.5
  return v
}

function okEmbeddings(count: number, shuffle = false): Response {
  const rows = Array.from({ length: count }, (_, i) => ({
    embedding: vec(i),
    index: i,
  }))
  if (shuffle) rows.reverse()
  return { ok: true, status: 200, json: async () => ({ data: rows }) } as unknown as Response
}

beforeEach(() => vi.stubGlobal('fetch', vi.fn()))
afterEach(() => vi.unstubAllGlobals())

describe('toVectorLiteral', () => {
  it('formats a pgvector literal', () => {
    expect(toVectorLiteral([0.1, 0.2, 0.3])).toBe('[0.1,0.2,0.3]')
  })
})

describe('embedTexts', () => {
  it('returns [] and makes no request for empty input', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    expect(await embedTexts('sk-x', [])).toEqual([])
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('embeds a single batch and sends the key', async () => {
    const fetchMock = vi.fn(async (_url: string, opts: { body: string }) => {
      const n = JSON.parse(opts.body).input.length
      return okEmbeddings(n)
    })
    vi.stubGlobal('fetch', fetchMock)

    const out = await embedTexts('sk-x', ['a', 'b', 'c'])
    expect(out).toHaveLength(3)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, opts] = fetchMock.mock.calls[0]
    expect(url).toContain('api.openai.com')
    expect(
      (opts as unknown as { headers: Record<string, string> }).headers.Authorization,
    ).toBe('Bearer sk-x')
  })

  it('splits large inputs into multiple batches', async () => {
    const fetchMock = vi.fn(async (_url: string, opts: { body: string }) => {
      const n = JSON.parse(opts.body).input.length
      return okEmbeddings(n)
    })
    vi.stubGlobal('fetch', fetchMock)

    const inputs = Array.from({ length: 100 }, (_, i) => `t${i}`)
    const out = await embedTexts('sk-x', inputs)
    expect(out).toHaveLength(100)
    expect(fetchMock).toHaveBeenCalledTimes(2) // 96 + 4
  })

  it('reorders by index when the provider returns them shuffled', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, opts: { body: string }) => {
        const n = JSON.parse(opts.body).input.length
        return okEmbeddings(n, true)
      }),
    )
    const out = await embedTexts('sk-x', ['a', 'b', 'c'])
    expect(out[0].slice(0, 2)).toEqual([0, 0.5]) // index 0 first despite shuffle
    expect(out[2].slice(0, 2)).toEqual([2, 2.5])
  })

  it('rejects a vector that is not 1536-dimensional', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ data: [{ embedding: [0.1, 0.2], index: 0 }] }),
      } as unknown as Response),
    )
    await expect(embedTexts('sk-x', ['a'])).rejects.toMatchObject({
      code: 'embeddings_malformed',
    })
  })

  it('maps a 401 to an invalid_key AiError', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 401,
        json: async () => ({ error: { message: 'bad key' } }),
      } as unknown as Response),
    )
    await expect(embedTexts('sk-x', ['a'])).rejects.toMatchObject({
      code: 'invalid_key',
    })
  })

  it('throws when the provider omits result indices', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ data: [{ embedding: [0.1] }, { embedding: [0.2] }] }),
      } as unknown as Response),
    )
    await expect(embedTexts('sk-x', ['a', 'b'])).rejects.toBeInstanceOf(AiError)
  })

  it('throws on a malformed response (count mismatch)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ data: [] }),
      } as unknown as Response),
    )
    await expect(embedTexts('sk-x', ['a', 'b'])).rejects.toBeInstanceOf(AiError)
  })
})

describe('embedTexts — Gemini', () => {
  function okGemini(count: number): Response {
    return {
      ok: true,
      status: 200,
      json: async () => ({ embeddings: Array.from({ length: count }, (_, i) => ({ values: vec(i) })) }),
    } as unknown as Response
  }

  it('calls batchEmbedContents with the key header, 1536 dims and document prefixes', async () => {
    const fetchMock = vi.fn(async (_url: string, opts: { body: string }) =>
      okGemini(JSON.parse(opts.body).requests.length),
    )
    vi.stubGlobal('fetch', fetchMock)

    const out = await embedTexts('gm-key', ['alpha', 'beta'], { provider: 'gemini' })
    expect(out.map((v) => v[0])).toEqual([0, 1])

    const [url, opts] = fetchMock.mock.calls[0] as unknown as [
      string,
      { headers: Record<string, string>; body: string },
    ]
    expect(url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-2:batchEmbedContents',
    )
    expect(opts.headers['x-goog-api-key']).toBe('gm-key')
    expect(opts.headers.Authorization).toBeUndefined()
    expect(JSON.parse(opts.body)).toEqual({
      requests: [
        {
          model: 'models/gemini-embedding-2',
          content: { parts: [{ text: 'title: none | text: alpha' }] },
          outputDimensionality: 1536,
        },
        {
          model: 'models/gemini-embedding-2',
          content: { parts: [{ text: 'title: none | text: beta' }] },
          outputDimensionality: 1536,
        },
      ],
    })
  })

  it('uses the search-query prefix for queries', () => {
    expect(geminiEmbeddingText('opening hours?', 'query')).toBe(
      'task: search result | query: opening hours?',
    )
    expect(buildGeminiEmbedBody(['q'], 'query').requests[0].content.parts[0].text).toBe(
      'task: search result | query: q',
    )
  })

  it('splits more than 96 inputs into batches', async () => {
    const fetchMock = vi.fn(async (_url: string, opts: { body: string }) =>
      okGemini(JSON.parse(opts.body).requests.length),
    )
    vi.stubGlobal('fetch', fetchMock)
    const out = await embedTexts('gm-key', Array.from({ length: 100 }, (_, i) => `t${i}`), {
      provider: 'gemini',
    })
    expect(out).toHaveLength(100)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('maps Google\'s 400 "API key not valid" to invalid_key', async () => {
    // Shape observed live from batchEmbedContents with a fake key (2026-12-08).
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 400,
        json: async () => ({
          error: {
            code: 400,
            message: 'API key not valid. Please pass a valid API key.',
            status: 'INVALID_ARGUMENT',
          },
        }),
      } as unknown as Response),
    )
    await expect(embedTexts('bad', ['a'], { provider: 'gemini' })).rejects.toMatchObject({
      code: 'invalid_key',
    })
  })

  it('throws when Gemini returns fewer embeddings than inputs', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(okGemini(1)))
    await expect(embedTexts('gm-key', ['a', 'b'], { provider: 'gemini' })).rejects.toMatchObject({
      code: 'embeddings_malformed',
    })
  })

  it('tags each provider with a distinct model id', () => {
    expect(EMBEDDING_MODEL_ID).toEqual({
      openai: 'openai:text-embedding-3-small',
      gemini: 'gemini:gemini-embedding-2',
    })
  })
})
