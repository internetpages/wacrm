import { AiError, type EmbeddingsProvider } from './types'
import { aiRequestTimeoutMs } from './defaults'
import { providerHttpError, toNetworkError } from './providers/shared'
import { getT } from '@/lib/i18n/translate'

const t = getT('LibErrors')

// ============================================================
// Embeddings for the knowledge base's optional semantic search:
// embed each chunk at ingest, and embed the query at retrieval.
//
// Two providers, both producing 1536-dim vectors to fit the
// `vector(1536)` column (migration 030):
//   - OpenAI `text-embedding-3-small` (native 1536 dims).
//   - Gemini `gemini-embedding-2` with outputDimensionality 1536
//     (Google auto-normalizes truncated dimensions).
// The two vector spaces are incompatible, so every stored vector is
// tagged with `EMBEDDING_MODEL_ID[provider]` and semantic search only
// compares vectors from the same model (migration 065).
// ============================================================

const OPENAI_EMBEDDINGS_URL = 'https://api.openai.com/v1/embeddings'

export const EMBEDDING_MODEL = 'text-embedding-3-small'
export const GEMINI_EMBEDDING_MODEL = 'gemini-embedding-2'
export const EMBEDDING_DIMENSIONS = 1536

const GEMINI_BATCH_EMBED_URL = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_EMBEDDING_MODEL}:batchEmbedContents`

/** The value stored in `ai_knowledge_chunks.embedding_model` and passed
 *  to `match_ai_knowledge_semantic`. Change it whenever the model or
 *  dimensions change, so old vectors stop matching until re-indexed. */
export const EMBEDDING_MODEL_ID: Record<EmbeddingsProvider, string> = {
  openai: `openai:${EMBEDDING_MODEL}`,
  gemini: `gemini:${GEMINI_EMBEDDING_MODEL}`,
}

/** Documents are indexed; queries search them. Gemini Embedding 2 has
 *  no task_type, so it takes this as a text prefix instead. */
export type EmbedPurpose = 'document' | 'query'

export interface EmbedOptions {
  provider?: EmbeddingsProvider
  purpose?: EmbedPurpose
}

// Keep batches modest so a big re-index stays under request-size limits
// and partial failures are cheap (Gemini's batch cap is 100).
const BATCH_SIZE = 96

interface OpenAiEmbeddingResponse {
  data?: { embedding?: number[]; index?: number }[]
}

interface GeminiBatchEmbedResponse {
  embeddings?: { values?: number[] }[]
}

/** Format a vector for a pgvector column / RPC param: `[0.1,0.2,...]`.
 *  PostgREST casts this text literal to `vector`; a raw JS array does
 *  not cast reliably. */
export function toVectorLiteral(embedding: number[]): string {
  return `[${embedding.join(',')}]`
}

/** Gemini Embedding 2's recommended retrieval prefixes (Gemini API
 *  embeddings guide, "Task types with Embeddings 2"). */
export function geminiEmbeddingText(text: string, purpose: EmbedPurpose): string {
  return purpose === 'query'
    ? `task: search result | query: ${text}`
    : `title: none | text: ${text}`
}

/**
 * Embed a list of strings, preserving input order. Batched; throws
 * `AiError` on provider/network failure so callers can decide whether
 * to degrade (retrieval) or surface (ingest). Defaults to OpenAI.
 */
export async function embedTexts(
  apiKey: string,
  inputs: string[],
  opts: EmbedOptions = {},
): Promise<number[][]> {
  if (inputs.length === 0) return []
  const provider = opts.provider ?? 'openai'
  const purpose = opts.purpose ?? 'document'
  const timeoutMs = aiRequestTimeoutMs()
  const out: number[][] = []

  for (let start = 0; start < inputs.length; start += BATCH_SIZE) {
    const batch = inputs.slice(start, start + BATCH_SIZE)
    const vectors =
      provider === 'gemini'
        ? await embedGeminiBatch(apiKey, batch, purpose, timeoutMs)
        : await embedOpenAiBatch(apiKey, batch, timeoutMs)
    for (const v of vectors) {
      // A wrong-sized vector would fail the pgvector cast at insert, or
      // worse, be compared against a different space. Fail loud here.
      if (v.length !== EMBEDDING_DIMENSIONS) {
        throw new AiError(t('ai.embeddingsMalformed'), { code: 'embeddings_malformed' })
      }
      out.push(v)
    }
  }

  return out
}

async function postJson(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  timeoutMs: number,
  label: string,
): Promise<unknown> {
  let res: Response
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (err) {
    throw toNetworkError(err)
  }
  if (!res.ok) throw await providerHttpError(label, res)
  return res.json().catch(() => null)
}

async function embedOpenAiBatch(
  apiKey: string,
  batch: string[],
  timeoutMs: number,
): Promise<number[][]> {
  const data = (await postJson(
    OPENAI_EMBEDDINGS_URL,
    { Authorization: `Bearer ${apiKey}` },
    { model: EMBEDDING_MODEL, input: batch },
    timeoutMs,
    'OpenAI embeddings',
  )) as OpenAiEmbeddingResponse | null

  const rows = data?.data
  if (!rows || rows.length !== batch.length) {
    throw new AiError(t('ai.embeddingsMalformed'), {
      code: 'embeddings_malformed',
    })
  }

  // Sort by index so order matches the input batch regardless of how
  // the provider returns them. Require a real numeric index — defaulting
  // a missing one to 0 would silently misalign chunks with their
  // vectors (chunk N gets chunk M's embedding), so fail loud instead.
  if (rows.some((r) => typeof r.index !== 'number')) {
    throw new AiError(t('ai.embeddingsMissingIndices'), {
      code: 'embeddings_malformed',
    })
  }
  const ordered = [...rows].sort((a, b) => a.index! - b.index!)
  return ordered.map((r) => {
    if (!Array.isArray(r.embedding)) {
      throw new AiError(t('ai.embeddingsMissingVector'), {
        code: 'embeddings_malformed',
      })
    }
    return r.embedding
  })
}

/** Build the Gemini batchEmbedContents body (exported for tests). */
export function buildGeminiEmbedBody(batch: string[], purpose: EmbedPurpose) {
  return {
    requests: batch.map((text) => ({
      model: `models/${GEMINI_EMBEDDING_MODEL}`,
      content: { parts: [{ text: geminiEmbeddingText(text, purpose) }] },
      outputDimensionality: EMBEDDING_DIMENSIONS,
    })),
  }
}

async function embedGeminiBatch(
  apiKey: string,
  batch: string[],
  purpose: EmbedPurpose,
  timeoutMs: number,
): Promise<number[][]> {
  const data = (await postJson(
    GEMINI_BATCH_EMBED_URL,
    { 'x-goog-api-key': apiKey },
    buildGeminiEmbedBody(batch, purpose),
    timeoutMs,
    'Google Gemini embeddings',
  )) as GeminiBatchEmbedResponse | null

  // batchEmbedContents returns one embedding per request, in request
  // order (no index field), so a count mismatch means misalignment.
  const rows = data?.embeddings
  if (!rows || rows.length !== batch.length) {
    throw new AiError(t('ai.embeddingsMalformed'), {
      code: 'embeddings_malformed',
    })
  }
  return rows.map((r) => {
    if (!Array.isArray(r.values)) {
      throw new AiError(t('ai.embeddingsMissingVector'), {
        code: 'embeddings_malformed',
      })
    }
    return r.values
  })
}
