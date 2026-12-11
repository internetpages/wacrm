import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  stored: null as Record<string, unknown> | null,
  validateCalls: [] as { provider: string; apiKey: string; baseUrl: string | null }[],
  updates: [] as Record<string, unknown>[],
  embedCalls: [] as { key: string; opts: unknown }[],
}))

vi.mock('next/server', () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({
      body,
      status: init?.status ?? 200,
    }),
  },
}))

vi.mock('@/lib/auth/account', () => ({
  getCurrentAccount: async () => {
    throw new Error('not used')
  },
  requireRole: async () => ({
    accountId: 'acc-1',
    userId: 'user-1',
    role: 'admin',
    supabase: {
      from: () => ({
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: h.stored, error: null }),
          }),
        }),
        update: (patch: Record<string, unknown>) => ({
          eq: async () => {
            h.updates.push(patch)
            return { error: null }
          },
        }),
      }),
    },
  }),
  toErrorResponse: (err: unknown) => ({
    body: { error: err instanceof Error ? err.message : 'error' },
    status: 403,
  }),
}))

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (value: string) => `plain:${value}`,
  encrypt: (value: string) => `enc:${value}`,
}))

vi.mock('@/lib/ai/validate', () => ({
  validateAiCredentials: async (cfg: { provider: string; apiKey: string; baseUrl: string | null }) => {
    h.validateCalls.push({ provider: cfg.provider, apiKey: cfg.apiKey, baseUrl: cfg.baseUrl })
  },
}))

vi.mock('@/lib/ai/embeddings', () => ({
  embedTexts: async (key: string, _inputs: string[], opts: unknown) => {
    h.embedCalls.push({ key, opts })
    return []
  },
}))

import { POST } from './route'
import { __resetRateLimitForTests } from '@/lib/rate-limit'

function post(body: Record<string, unknown>) {
  return POST(
    new Request('http://t/api/ai/config', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  ) as unknown as Promise<{ status: number; body: Record<string, unknown> }>
}

beforeEach(() => {
  __resetRateLimitForTests()
  h.validateCalls = []
  h.updates = []
  h.embedCalls = []
  h.stored = {
    id: 'cfg-1',
    provider: 'openai_compatible',
    model: 'm',
    base_url: 'https://8.8.8.8/v1',
    api_key: 'enc-key',
  }
})

describe('POST /api/ai/config stored key reuse', () => {
  it('keeps the stored key when only non-credential fields change', async () => {
    const res = await post({
      provider: 'openai_compatible',
      model: 'm',
      base_url: 'https://8.8.8.8/v1',
      system_prompt: 'Be brief',
    })
    expect(res.status).toBe(200)
    expect(h.validateCalls).toHaveLength(0)
    expect(h.updates).toHaveLength(1)
    expect(h.updates[0]).not.toHaveProperty('api_key')
  })

  it('reuses the stored key when the model changes on the same endpoint', async () => {
    const res = await post({ provider: 'openai_compatible', model: 'm2', base_url: 'https://8.8.8.8/v1/' })
    expect(res.status).toBe(200)
    expect(h.validateCalls).toEqual([
      { provider: 'openai_compatible', apiKey: 'plain:enc-key', baseUrl: 'https://8.8.8.8/v1/' },
    ])
  })

  it('refuses to move the stored key to a new base URL', async () => {
    const res = await post({ provider: 'openai_compatible', model: 'm', base_url: 'https://1.1.1.1/v1' })
    expect(res.status).toBe(400)
    expect(h.validateCalls).toHaveLength(0)
    expect(h.updates).toHaveLength(0)
  })

  it('refuses to move the stored key to a new provider', async () => {
    const res = await post({ provider: 'anthropic', model: 'claude' })
    expect(res.status).toBe(400)
    expect(h.validateCalls).toHaveLength(0)
    expect(h.updates).toHaveLength(0)
  })

  it('saves a new base URL together with a freshly entered key', async () => {
    const res = await post({
      provider: 'openai_compatible',
      model: 'm',
      base_url: 'https://1.1.1.1/v1',
      api_key: 'new-key',
    })
    expect(res.status).toBe(200)
    expect(h.validateCalls).toEqual([
      { provider: 'openai_compatible', apiKey: 'new-key', baseUrl: 'https://1.1.1.1/v1' },
    ])
    expect(h.updates[0]).toMatchObject({ base_url: 'https://1.1.1.1/v1', api_key: 'enc:new-key' })
  })
})

describe('POST /api/ai/config embeddings provider', () => {
  const base = { provider: 'openai_compatible', model: 'm', base_url: 'https://8.8.8.8/v1' }

  it('validates and stores a new Gemini embeddings key with its provider', async () => {
    const res = await post({ ...base, embeddings_api_key: 'gm-key', embeddings_provider: 'gemini' })
    expect(res.status).toBe(200)
    expect(h.embedCalls).toEqual([{ key: 'gm-key', opts: { provider: 'gemini' } }])
    expect(h.updates[0]).toMatchObject({
      embeddings_api_key: 'enc:gm-key',
      embeddings_provider: 'gemini',
    })
  })

  it('validates a new key against the stored provider when none is sent', async () => {
    h.stored = { ...h.stored, embeddings_api_key: 'enc-emb', embeddings_provider: 'gemini' }
    const res = await post({ ...base, embeddings_api_key: 'gm-key-2' })
    expect(res.status).toBe(200)
    expect(h.embedCalls).toEqual([{ key: 'gm-key-2', opts: { provider: 'gemini' } }])
  })

  it('refuses to move a stored OpenAI embeddings key to Gemini', async () => {
    h.stored = { ...h.stored, embeddings_api_key: 'enc-emb', embeddings_provider: 'openai' }
    const res = await post({ ...base, embeddings_provider: 'gemini' })
    expect(res.status).toBe(400)
    expect(h.embedCalls).toHaveLength(0)
    expect(h.updates).toHaveLength(0)
  })

  it('treats a pre-065 row (no provider) as OpenAI', async () => {
    h.stored = { ...h.stored, embeddings_api_key: 'enc-emb' }
    const res = await post({ ...base, embeddings_provider: 'openai' })
    expect(res.status).toBe(200)
    expect(h.updates[0]).toMatchObject({ embeddings_provider: 'openai' })
    expect(h.updates[0]).not.toHaveProperty('embeddings_api_key')
  })

  it('allows switching provider while clearing the key', async () => {
    h.stored = { ...h.stored, embeddings_api_key: 'enc-emb', embeddings_provider: 'openai' }
    const res = await post({ ...base, embeddings_api_key: null, embeddings_provider: 'gemini' })
    expect(res.status).toBe(200)
    expect(h.updates[0]).toMatchObject({ embeddings_api_key: null, embeddings_provider: 'gemini' })
  })

  it('rejects an unknown embeddings provider', async () => {
    const res = await post({ ...base, embeddings_api_key: 'k', embeddings_provider: 'deepseek' })
    expect(res.status).toBe(400)
    expect(h.embedCalls).toHaveLength(0)
  })
})
