import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { generateReply, parseGeneration } from './generate'
import { AiError, type AiConfig } from './types'

function config(overrides: Partial<AiConfig> = {}): AiConfig {
  return {
    provider: 'openai',
    model: 'gpt-test',
    apiKey: 'sk-test',
    baseUrl: null,
    systemPrompt: null,
    isActive: true,
    autoReplyEnabled: false,
    autoReplyMaxPerConversation: 3,
    handoffAgentId: null,
    embeddingsApiKey: null,
    embeddingsProvider: 'openai',
    transcribeVoiceNotes: true,
    ...overrides,
  }
}

function okResponse(json: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => json,
  } as unknown as Response
}

function errResponse(status: number, json: unknown): Response {
  return {
    ok: false,
    status,
    json: async () => json,
  } as unknown as Response
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn())
})
afterEach(() => vi.unstubAllGlobals())

describe('parseGeneration', () => {
  it('returns text with no handoff', () => {
    expect(parseGeneration('Hello there')).toEqual({
      text: 'Hello there',
      handoff: false,
      usage: null,
    })
  })

  it('detects + strips the handoff sentinel', () => {
    expect(parseGeneration('[[HANDOFF]]')).toEqual({
      text: '',
      handoff: true,
      usage: null,
    })
    expect(parseGeneration('Let me get a human [[HANDOFF]]')).toEqual({
      text: 'Let me get a human',
      handoff: true,
      usage: null,
    })
  })

  it('passes usage straight through', () => {
    const usage = { promptTokens: 10, completionTokens: 5, totalTokens: 15 }
    expect(parseGeneration('Hi', usage)).toEqual({
      text: 'Hi',
      handoff: false,
      usage,
    })
  })
})

describe('generateReply — OpenAI', () => {
  it('calls the chat completions endpoint and returns the reply', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      okResponse({
        choices: [{ message: { content: 'Sure — happy to help!' } }],
        usage: { prompt_tokens: 42, completion_tokens: 8, total_tokens: 50 },
      }),
    )
    vi.stubGlobal('fetch', fetchMock)

    const res = await generateReply({
      config: config({ provider: 'openai' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hi' }],
    })

    expect(res).toEqual({
      text: 'Sure — happy to help!',
      handoff: false,
      usage: { promptTokens: 42, completionTokens: 8, totalTokens: 50 },
    })
    const [url, opts] = fetchMock.mock.calls[0]
    expect(url).toContain('api.openai.com')
    expect(opts.headers.Authorization).toBe('Bearer sk-test')
  })

  it('maps a 401 to an invalid_key AiError', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        errResponse(401, { error: { message: 'Incorrect API key' } }),
      ),
    )

    await expect(
      generateReply({
        config: config(),
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'Hi' }],
      }),
    ).rejects.toMatchObject({ code: 'invalid_key', status: 401 })
  })

  it('throws on an empty completion', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(okResponse({ choices: [{ message: { content: '' } }] })),
    )
    await expect(
      generateReply({
        config: config(),
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'Hi' }],
      }),
    ).rejects.toBeInstanceOf(AiError)
  })
})

describe('generateReply — Anthropic', () => {
  it('calls the messages endpoint with the version header and parses text blocks', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      okResponse({
        content: [{ type: 'text', text: 'Hi there!' }],
        usage: { input_tokens: 30, output_tokens: 6 },
      }),
    )
    vi.stubGlobal('fetch', fetchMock)

    const res = await generateReply({
      config: config({ provider: 'anthropic', apiKey: 'sk-ant-x' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hello' }],
    })

    // Anthropic reports input/output only — total is summed by normalizeUsage.
    expect(res).toEqual({
      text: 'Hi there!',
      handoff: false,
      usage: { promptTokens: 30, completionTokens: 6, totalTokens: 36 },
    })
    const [url, opts] = fetchMock.mock.calls[0]
    expect(url).toContain('api.anthropic.com')
    expect(opts.headers['x-api-key']).toBe('sk-ant-x')
    expect(opts.headers['anthropic-version']).toBeTruthy()
  })

  it('detects handoff in the model output', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        okResponse({ content: [{ type: 'text', text: '[[HANDOFF]]' }] }),
      ),
    )
    const res = await generateReply({
      config: config({ provider: 'anthropic' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'I want to speak to a person' }],
    })
    expect(res.handoff).toBe(true)
    expect(res.text).toBe('')
  })

  it('drops a leading assistant turn so the payload starts on the customer', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(okResponse({ content: [{ type: 'text', text: 'ok' }] }))
    vi.stubGlobal('fetch', fetchMock)

    await generateReply({
      config: config({ provider: 'anthropic' }),
      systemPrompt: 'sys',
      messages: [
        { role: 'assistant', content: 'Welcome!' },
        { role: 'user', content: 'Hi' },
      ],
    })

    const body = JSON.parse(fetchMock.mock.calls[0][1].body)
    expect(body.messages[0].role).toBe('user')
    expect(body.messages).toHaveLength(1)
  })
})


describe('generateReply — OpenAI-compatible', () => {
  it('uses the configured endpoint and max_tokens', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [{ message: { content: 'Gateway reply' } }],
          usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    )
    vi.stubGlobal('fetch', fetchMock)

    const result = await generateReply({
      config: config({
        provider: 'openai_compatible',
        model: 'llama-3.3-70b',
        baseUrl: 'https://8.8.8.8/v1/',
      }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hi' }],
    })

    expect(result).toEqual({
      text: 'Gateway reply',
      handoff: false,
      usage: { promptTokens: 12, completionTokens: 4, totalTokens: 16 },
    })
    const [url, opts] = fetchMock.mock.calls[0]
    expect(url).toBe('https://8.8.8.8/v1/chat/completions')
    expect(opts.headers.Authorization).toBe('Bearer sk-test')
    expect(JSON.parse(opts.body).max_tokens).toBe(1024)
    expect(opts.redirect).toBe('manual')
  })

  it('blocks private hosts unless the operator explicitly allow-lists them', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    )
    vi.stubGlobal('fetch', fetchMock)

    const previous = process.env.AI_PROVIDER_ALLOWED_PRIVATE_HOSTS
    delete process.env.AI_PROVIDER_ALLOWED_PRIVATE_HOSTS
    try {
      await expect(
        generateReply({
          config: config({
            provider: 'openai_compatible',
            baseUrl: 'https://127.0.0.1:11434/v1',
          }),
          systemPrompt: 'sys',
          messages: [{ role: 'user', content: 'Hi' }],
        }),
      ).rejects.toMatchObject({ code: 'blocked_url', status: 400 })
      expect(fetchMock).not.toHaveBeenCalled()
    } finally {
      if (previous === undefined) delete process.env.AI_PROVIDER_ALLOWED_PRIVATE_HOSTS
      else process.env.AI_PROVIDER_ALLOWED_PRIVATE_HOSTS = previous
    }
  })

  it('allows an operator-approved private host', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [{ message: { content: 'Local reply' } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    )
    vi.stubGlobal('fetch', fetchMock)

    const previous = process.env.AI_PROVIDER_ALLOWED_PRIVATE_HOSTS
    process.env.AI_PROVIDER_ALLOWED_PRIVATE_HOSTS = '127.0.0.1'
    try {
      const result = await generateReply({
        config: config({
          provider: 'openai_compatible',
          model: 'llama3.2',
          baseUrl: 'http://127.0.0.1:11434/v1',
        }),
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'Hi' }],
      })
      expect(result.text).toBe('Local reply')
      expect(fetchMock).toHaveBeenCalledOnce()
    } finally {
      if (previous === undefined) delete process.env.AI_PROVIDER_ALLOWED_PRIVATE_HOSTS
      else process.env.AI_PROVIDER_ALLOWED_PRIVATE_HOSTS = previous
    }
  })

  it('does not follow redirects', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 302 }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(
      generateReply({
        config: config({
          provider: 'openai_compatible',
          baseUrl: 'https://8.8.8.8/v1',
        }),
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'Hi' }],
      }),
    ).rejects.toMatchObject({ code: 'provider_error' })

    expect(fetchMock.mock.calls[0][1].redirect).toBe('manual')
  })
})

describe('generateReply — DeepSeek', () => {
  it('posts to the fixed DeepSeek endpoint with thinking disabled', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      okResponse({
        choices: [{ message: { content: 'Hola, ¿en qué te ayudo?', reasoning_content: null } }],
        usage: { prompt_tokens: 20, completion_tokens: 6, total_tokens: 26 },
      }),
    )
    vi.stubGlobal('fetch', fetchMock)

    const result = await generateReply({
      config: config({ provider: 'deepseek', model: 'deepseek-flash', baseUrl: 'https://evil.example/v1' }),
      systemPrompt: 'sys',
      messages: [
        { role: 'user', content: 'Hola' },
        { role: 'user', content: '¿Abren hoy?' },
      ],
    })

    expect(result).toEqual({
      text: 'Hola, ¿en qué te ayudo?',
      handoff: false,
      usage: { promptTokens: 20, completionTokens: 6, totalTokens: 26 },
    })
    const [url, opts] = fetchMock.mock.calls[0]
    // A stray base_url on the row never redirects a DeepSeek key elsewhere.
    expect(url).toBe('https://api.deepseek.com/chat/completions')
    expect(opts.headers.Authorization).toBe('Bearer sk-test')
    expect(opts.redirect).toBe('manual')
    expect(JSON.parse(opts.body)).toEqual({
      model: 'deepseek-flash',
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'Hola\n\n¿Abren hoy?' },
      ],
      max_tokens: 1024,
      thinking: { type: 'disabled' },
    })
  })

  it('maps a 401 to invalid_key naming DeepSeek', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        errResponse(401, { error: { message: 'Authentication Fails, Your api key is invalid' } }),
      ),
    )
    const err = await generateReply({
      config: config({ provider: 'deepseek', model: 'deepseek-flash' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hi' }],
    }).catch((e) => e)
    expect(err).toBeInstanceOf(AiError)
    expect(err).toMatchObject({ code: 'invalid_key', status: 401 })
    expect(err.message).toContain('DeepSeek')
  })

  it('reports 402 insufficient balance as a provider error with DeepSeek\'s message', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(errResponse(402, { error: { message: 'Insufficient Balance' } })),
    )
    const err = await generateReply({
      config: config({ provider: 'deepseek', model: 'deepseek-flash' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hi' }],
    }).catch((e) => e)
    expect(err).toMatchObject({ code: 'provider_error', status: 502 })
    expect(err.message).toContain('Insufficient Balance')
  })

  it('detects handoff in DeepSeek output', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(okResponse({ choices: [{ message: { content: '[[HANDOFF]]' } }] })),
    )
    const result = await generateReply({
      config: config({ provider: 'deepseek', model: 'deepseek-flash' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'I want a human' }],
    })
    expect(result).toMatchObject({ text: '', handoff: true })
  })
})

describe('generateReply — Gemini', () => {
  it('posts to Google\'s OpenAI-compatible endpoint with low reasoning effort and thinking headroom', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      okResponse({
        choices: [{ message: { content: 'Yes, we open at 9.' } }],
        usage: { prompt_tokens: 30, completion_tokens: 70, total_tokens: 100 },
      }),
    )
    vi.stubGlobal('fetch', fetchMock)

    const result = await generateReply({
      config: config({
        provider: 'gemini',
        model: 'gemini-3.5-flash-lite',
        apiKey: 'gm-test',
        baseUrl: 'https://evil.example/v1',
      }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Open today?' }],
    })

    expect(result).toEqual({
      text: 'Yes, we open at 9.',
      handoff: false,
      usage: { promptTokens: 30, completionTokens: 70, totalTokens: 100 },
    })
    const [url, opts] = fetchMock.mock.calls[0]
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions')
    expect(opts.headers.Authorization).toBe('Bearer gm-test')
    expect(opts.redirect).toBe('manual')
    expect(JSON.parse(opts.body)).toEqual({
      model: 'gemini-3.5-flash-lite',
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'Open today?' },
      ],
      max_tokens: 4096,
      reasoning_effort: 'low',
    })
  })

  it('maps Gemini\'s array-wrapped 400 "valid API key" error to invalid_key', async () => {
    // Shape observed live from the endpoint on 2026-12-08 with a fake key.
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        errResponse(400, [
          { error: { code: 400, message: 'Please pass a valid API key', status: 'INVALID_ARGUMENT' } },
        ]),
      ),
    )
    const err = await generateReply({
      config: config({ provider: 'gemini', model: 'gemini-3.5-flash-lite' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hi' }],
    }).catch((e) => e)
    expect(err).toBeInstanceOf(AiError)
    expect(err).toMatchObject({ code: 'invalid_key', status: 401 })
    expect(err.message).toContain('Google Gemini')
    expect(err.message).toContain('Please pass a valid API key')
  })

  it('keeps an unrelated 400 as a provider error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        errResponse(400, [{ error: { code: 400, message: 'model not found', status: 'INVALID_ARGUMENT' } }]),
      ),
    )
    const err = await generateReply({
      config: config({ provider: 'gemini', model: 'gemini-nope' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hi' }],
    }).catch((e) => e)
    expect(err).toMatchObject({ code: 'provider_error', status: 502 })
  })

  it('treats a reply spent entirely on thinking (empty content) as empty_response', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        okResponse({ choices: [{ message: { content: '' }, finish_reason: 'length' }] }),
      ),
    )
    await expect(
      generateReply({
        config: config({ provider: 'gemini', model: 'gemini-4-hydrogen' }),
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'Hi' }],
      }),
    ).rejects.toMatchObject({ code: 'empty_response' })
  })
})

describe('generateReply — OpenRouter', () => {
  it('posts to the fixed OpenRouter endpoint with the key and a merged transcript', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      okResponse({
        choices: [{ message: { content: 'Sure, we open at 9.' } }],
        usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 },
      }),
    )
    vi.stubGlobal('fetch', fetchMock)

    const result = await generateReply({
      config: config({
        provider: 'openrouter',
        model: 'anthropic/claude-haiku-4.5',
        apiKey: 'sk-or-test',
        baseUrl: 'https://evil.example/v1',
      }),
      systemPrompt: 'sys',
      messages: [
        { role: 'user', content: 'Hi' },
        { role: 'user', content: 'When do you open?' },
      ],
    })

    expect(result).toEqual({
      text: 'Sure, we open at 9.',
      handoff: false,
      usage: { promptTokens: 12, completionTokens: 5, totalTokens: 17 },
    })
    const [url, opts] = fetchMock.mock.calls[0]
    // A stray base_url on the row never redirects an OpenRouter key elsewhere.
    expect(url).toBe('https://openrouter.ai/api/v1/chat/completions')
    expect(opts.headers.Authorization).toBe('Bearer sk-or-test')
    expect(opts.redirect).toBe('manual')
    expect(JSON.parse(opts.body)).toEqual({
      model: 'anthropic/claude-haiku-4.5',
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'Hi\n\nWhen do you open?' },
      ],
      max_tokens: 1024,
    })
  })

  it('maps a 401 to invalid_key naming OpenRouter', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(errResponse(401, { error: { message: 'No auth credentials found' } })),
    )
    const err = await generateReply({
      config: config({ provider: 'openrouter', model: 'openrouter/auto' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hi' }],
    }).catch((e) => e)
    expect(err).toBeInstanceOf(AiError)
    expect(err).toMatchObject({ code: 'invalid_key', status: 401 })
    expect(err.message).toContain('OpenRouter')
  })

  it('reports 402 out of credits as a provider error with OpenRouter\'s message', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(errResponse(402, { error: { message: 'Insufficient credits' } })),
    )
    const err = await generateReply({
      config: config({ provider: 'openrouter', model: 'openrouter/auto' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hi' }],
    }).catch((e) => e)
    expect(err).toMatchObject({ code: 'provider_error', status: 502 })
    expect(err.message).toContain('Insufficient credits')
  })

  it('detects handoff in OpenRouter output', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(okResponse({ choices: [{ message: { content: '[[HANDOFF]]' } }] })),
    )
    const result = await generateReply({
      config: config({ provider: 'openrouter', model: 'openrouter/auto' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'I want a human' }],
    })
    expect(result).toMatchObject({ text: '', handoff: true })
  })
})
