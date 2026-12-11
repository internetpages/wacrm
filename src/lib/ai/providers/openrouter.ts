import type { ProviderResult } from '../types'
import type { ProviderArgs } from './shared'
import { buildChatCompletionsBody, postChatCompletions } from './openai-compatible'

// ============================================================
// OpenRouter — one key for many model vendors, behind an
// OpenAI-compatible Chat Completions API at a fixed endpoint.
//
// Base URL `https://openrouter.ai/api/v1`, path `/chat/completions`,
// Bearer auth. Model IDs are vendor-prefixed (`openai/...`,
// `anthropic/...`, `google/...`); `openrouter/auto` lets OpenRouter
// pick. The endpoint is fixed so a stray `base_url` on the row never
// sends an OpenRouter key elsewhere. The knowledge base keeps using the
// separate embeddings key.
// ============================================================

export const OPENROUTER_CHAT_COMPLETIONS_URL = 'https://openrouter.ai/api/v1/chat/completions'

/** Build the OpenRouter request body (exported for tests). */
export function buildOpenRouterBody(
  args: Pick<ProviderArgs, 'model' | 'systemPrompt' | 'messages'>,
): Record<string, unknown> {
  return buildChatCompletionsBody(args)
}

/** Call OpenRouter's Chat Completions endpoint with the caller's own key. */
export async function generateOpenRouter(args: ProviderArgs): Promise<ProviderResult> {
  return postChatCompletions({
    endpoint: OPENROUTER_CHAT_COMPLETIONS_URL,
    label: 'OpenRouter',
    apiKey: args.apiKey,
    timeoutMs: args.timeoutMs,
    body: buildOpenRouterBody(args),
  })
}
