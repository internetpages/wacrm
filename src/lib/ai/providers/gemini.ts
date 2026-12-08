import type { ProviderResult } from '../types'
import { MAX_OUTPUT_TOKENS } from '../defaults'
import type { ProviderArgs } from './shared'
import { buildChatCompletionsBody, postChatCompletions } from './openai-compatible'

// ============================================================
// Google Gemini — via Google's OpenAI-compatible endpoint.
//
// Per the Gemini API docs (checked 2026-12-08): base URL
// `https://generativelanguage.googleapis.com/v1beta/openai/`, Bearer
// auth with the Gemini API key, chat at `chat/completions`. A bad key
// comes back as HTTP 400 INVALID_ARGUMENT with an array-wrapped error
// body; `providerHttpError` maps that to `invalid_key`.
// ============================================================

export const GEMINI_CHAT_COMPLETIONS_URL =
  'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions'

/**
 * Gemini 3 and 4 models always think, and the output limit includes
 * thought tokens: a reply-sized cap can be spent entirely on thinking,
 * leaving `content` empty. So Gemini asks for low reasoning effort
 * (accepted by every current model; `minimal`/`none` are not) and gets
 * headroom above the visible-reply cap for its thoughts.
 */
export const GEMINI_REASONING_EFFORT = 'low'
export const GEMINI_MAX_TOKENS = MAX_OUTPUT_TOKENS * 4

/** Build the Gemini request body (exported for tests). */
export function buildGeminiBody(
  args: Pick<ProviderArgs, 'model' | 'systemPrompt' | 'messages'>,
): Record<string, unknown> {
  return buildChatCompletionsBody(args, {
    max_tokens: GEMINI_MAX_TOKENS,
    reasoning_effort: GEMINI_REASONING_EFFORT,
  })
}

/** Call Gemini's OpenAI-compatible Chat Completions endpoint. */
export async function generateGemini(args: ProviderArgs): Promise<ProviderResult> {
  return postChatCompletions({
    endpoint: GEMINI_CHAT_COMPLETIONS_URL,
    label: 'Google Gemini',
    apiKey: args.apiKey,
    timeoutMs: args.timeoutMs,
    body: buildGeminiBody(args),
  })
}
