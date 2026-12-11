import type { ProviderResult } from '../types'
import type { ProviderArgs } from './shared'
import { buildChatCompletionsBody, postChatCompletions } from './openai-compatible'

// ============================================================
// DeepSeek — OpenAI-compatible Chat Completions at a fixed endpoint.
//
// Per DeepSeek's API docs (checked 2026-12-08): base URL
// `https://api.deepseek.com`, path `/chat/completions`, Bearer auth,
// models `deepseek-flash` and `deepseek-v4-pro`. DeepSeek has no
// embeddings endpoint, so the knowledge base keeps using the separate
// OpenAI embeddings key.
// ============================================================

export const DEEPSEEK_CHAT_COMPLETIONS_URL = 'https://api.deepseek.com/chat/completions'

/**
 * Thinking mode is on by default for DeepSeek V4 models and its
 * chain-of-thought spends tokens before the answer. With our small
 * `MAX_OUTPUT_TOKENS` cap that can leave `content` empty, and short
 * WhatsApp replies gain little from reasoning, so it is switched off.
 */
export const DEEPSEEK_EXTRA_BODY = { thinking: { type: 'disabled' } } as const

/** Build the DeepSeek request body (exported for tests). */
export function buildDeepSeekBody(
  args: Pick<ProviderArgs, 'model' | 'systemPrompt' | 'messages'>,
): Record<string, unknown> {
  return buildChatCompletionsBody(args, DEEPSEEK_EXTRA_BODY)
}

/** Call DeepSeek's Chat Completions endpoint with the caller's own key. */
export async function generateDeepSeek(args: ProviderArgs): Promise<ProviderResult> {
  return postChatCompletions({
    endpoint: DEEPSEEK_CHAT_COMPLETIONS_URL,
    label: 'DeepSeek',
    apiKey: args.apiKey,
    timeoutMs: args.timeoutMs,
    body: buildDeepSeekBody(args),
  })
}
