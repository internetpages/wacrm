import { describe, expect, it } from 'vitest'
import { AI_PROVIDERS, isAiProvider } from './types'
import { AI_PROVIDER_DEFAULT_MODEL } from './defaults'

describe('isAiProvider', () => {
  it('accepts every supported provider, including deepseek, gemini and openrouter', () => {
    for (const p of ['openai', 'anthropic', 'deepseek', 'gemini', 'openrouter', 'openai_compatible']) {
      expect(isAiProvider(p)).toBe(true)
    }
  })

  it('rejects unknown or non-string values', () => {
    for (const v of ['DeepSeek', 'Gemini', 'OpenRouter', 'mistral', '', null, undefined, 1, {}]) {
      expect(isAiProvider(v)).toBe(false)
    }
  })

  it('has a default model for every provider', () => {
    for (const p of AI_PROVIDERS) expect(AI_PROVIDER_DEFAULT_MODEL[p]).toBeTruthy()
    expect(AI_PROVIDER_DEFAULT_MODEL.deepseek).toBe('deepseek-flash')
    expect(AI_PROVIDER_DEFAULT_MODEL.gemini).toBe('gemini-3.5-flash-lite')
    expect(AI_PROVIDER_DEFAULT_MODEL.openrouter).toBe('openrouter/auto')
  })
})
