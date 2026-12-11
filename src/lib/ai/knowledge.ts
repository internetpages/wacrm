import type { SupabaseClient } from '@supabase/supabase-js'
import type { EmbeddingsProvider } from './types'
import { chunkText, chunkWebsiteText } from './chunk'
import { EMBEDDING_MODEL_ID, embedTexts, toVectorLiteral } from './embeddings'

/** The embeddings credentials ingest/retrieval need. `embeddingsProvider`
 *  defaults to OpenAI (the only provider before migration 065). */
export interface KnowledgeEmbeddingsConfig {
  embeddingsApiKey: string | null
  embeddingsProvider?: EmbeddingsProvider
}

// ============================================================
// Knowledge base: ingest (chunk + optionally embed) and hybrid
// retrieve (semantic when an embeddings key is present, topped up with
// lexical full-text search).
// ============================================================

export interface IngestResult {
  keywordOnly: boolean
  embedError: unknown
}

const CHUNK_DELETE_BATCH = 100

interface MatchRow {
  id: string
  content: string
  /** Added by migration 069; absent on older databases. */
  source?: string | null
  source_url?: string | null
  title?: string | null
}

/** One retrieved excerpt, with where it came from (migration 069). */
export interface KnowledgeSnippet {
  content: string
  /** `manual` = written by the business in Setup; `website` = synced
   *  from its site. Manual wins when the two disagree. */
  source: 'manual' | 'website'
  /** The page's URL for a website excerpt, else null. */
  url: string | null
  title: string | null
}

function toSnippet(row: MatchRow): KnowledgeSnippet {
  const website = row.source === 'website'
  return {
    content: row.content,
    source: website ? 'website' : 'manual',
    url: website ? (row.source_url ?? null) : null,
    title: row.title ?? null,
  }
}

/**
 * (Re)build the chunks for one document. Re-chunks the content and —
 * when the account has an embeddings key — embeds each chunk. Runs under
 * whatever client the caller passes (service-role for ingest routes).
 */
export async function ingestDocument(
  db: SupabaseClient,
  accountId: string,
  config: KnowledgeEmbeddingsConfig,
  documentId: string,
  content: string,
  opts: { website?: boolean } = {},
): Promise<IngestResult> {
  // Website pages use larger, overlapping chunks (see chunkWebsiteText).
  const chunks = opts.website ? chunkWebsiteText(content) : chunkText(content)
  const provider = config.embeddingsProvider ?? 'openai'

  // Embed if a key is set, but DON'T let an embedding failure stop the
  // chunks from being stored: a failed embed must still leave the
  // document searchable lexically.
  let embeddings: number[][] | null = null
  let embedError: unknown = null
  if (config.embeddingsApiKey && chunks.length > 0) {
    try {
      embeddings = await embedTexts(config.embeddingsApiKey, chunks, {
        provider,
        purpose: 'document',
      })
    } catch (err) {
      embedError = err
    }
  }

  const { data: previousChunks, error: listErr } = await db
    .from('ai_knowledge_chunks')
    .select('id')
    .eq('document_id', documentId)
  if (listErr) throw listErr

  if (chunks.length > 0) {
    const rows = chunks.map((content, i) => ({
      document_id: documentId,
      account_id: accountId,
      chunk_index: i,
      content,
      embedding: embeddings ? toVectorLiteral(embeddings[i]) : null,
      // Which vector space this embedding lives in; semantic search
      // only compares vectors with the query's model.
      embedding_model: embeddings ? EMBEDDING_MODEL_ID[provider] : null,
    }))
    const { error: insErr } = await db.from('ai_knowledge_chunks').insert(rows)
    if (insErr) throw insErr
  }

  const previousIds = (previousChunks ?? []).map((row: { id: string }) => row.id)
  for (let i = 0; i < previousIds.length; i += CHUNK_DELETE_BATCH) {
    const { error: delErr } = await db
      .from('ai_knowledge_chunks')
      .delete()
      .in('id', previousIds.slice(i, i + CHUNK_DELETE_BATCH))
    if (delErr) throw delErr
  }

  return { keywordOnly: embedError !== null, embedError }
}

interface StoredChunk {
  id: string
  content: string
  embedding: string | null
  embedding_model: string | null
}

/**
 * (Re)build a synced website page's chunks, embedding only chunks whose
 * text changed. A chunk whose exact text already exists for this
 * document keeps its stored vector when that vector is in the current
 * embedding model; everything else is embedded (when a key is set) in
 * one call. When the chunk list is identical to what is stored, nothing
 * is written at all. Like `ingestDocument`, an embedding failure still
 * stores the chunks for keyword search.
 */
export async function ingestWebsiteDocument(
  db: SupabaseClient,
  accountId: string,
  config: KnowledgeEmbeddingsConfig,
  documentId: string,
  content: string,
): Promise<IngestResult & { embedded: number; reused: number }> {
  const chunks = chunkWebsiteText(content)
  const provider = config.embeddingsProvider ?? 'openai'
  const model = config.embeddingsApiKey ? EMBEDDING_MODEL_ID[provider] : null

  const { data: stored, error: listErr } = await db
    .from('ai_knowledge_chunks')
    .select('id, content, embedding, embedding_model')
    .eq('document_id', documentId)
    .order('chunk_index', { ascending: true })
  if (listErr) throw listErr
  const previous = (stored ?? []) as StoredChunk[]

  const usable = (c: StoredChunk) =>
    model === null ? true : c.embedding !== null && c.embedding_model === model
  const unchanged =
    previous.length === chunks.length &&
    previous.every((c, i) => c.content === chunks[i] && usable(c))
  if (unchanged) return { keywordOnly: false, embedError: null, embedded: 0, reused: chunks.length }

  const byText = new Map<string, StoredChunk>()
  for (const c of previous) if (usable(c) && !byText.has(c.content)) byText.set(c.content, c)

  const vectors: (string | null)[] = chunks.map((text) => {
    const hit = byText.get(text)
    return hit && model !== null ? hit.embedding : null
  })
  const toEmbed = model === null ? [] : chunks.map((_, i) => i).filter((i) => vectors[i] === null)

  let embedError: unknown = null
  if (toEmbed.length > 0 && config.embeddingsApiKey) {
    try {
      const fresh = await embedTexts(
        config.embeddingsApiKey,
        toEmbed.map((i) => chunks[i]),
        { provider, purpose: 'document' },
      )
      toEmbed.forEach((chunkIndex, j) => {
        vectors[chunkIndex] = toVectorLiteral(fresh[j])
      })
    } catch (err) {
      embedError = err
    }
  }

  if (chunks.length > 0) {
    const rows = chunks.map((text, i) => ({
      document_id: documentId,
      account_id: accountId,
      chunk_index: i,
      content: text,
      embedding: vectors[i],
      embedding_model: vectors[i] !== null ? model : null,
    }))
    const { error: insErr } = await db.from('ai_knowledge_chunks').insert(rows)
    if (insErr) throw insErr
  }

  const previousIds = previous.map((c) => c.id)
  for (let i = 0; i < previousIds.length; i += CHUNK_DELETE_BATCH) {
    const { error: delErr } = await db
      .from('ai_knowledge_chunks')
      .delete()
      .in('id', previousIds.slice(i, i + CHUNK_DELETE_BATCH))
    if (delErr) throw delErr
  }

  return {
    keywordOnly: embedError !== null,
    embedError,
    embedded: embedError === null ? toEmbed.length : 0,
    reused: model === null ? 0 : chunks.length - toEmbed.length,
  }
}

/**
 * Retrieve up to `k` knowledge excerpts relevant to `queryText`.
 *
 * Semantic-primary when an embeddings key is configured (embed the
 * query → cosine-nearest chunks), then topped up with lexical full-text
 * matches to fill `k`. Lexical-only when there's no key. Best-effort:
 * any failure (no KB, embedding error, RPC error) degrades to fewer or
 * zero results and never throws into the draft / auto-reply path.
 *
 * Each excerpt carries its source (manual or website), and a website
 * excerpt its URL, so the prompt can rank manual over website and the
 * bot can link to the page. Removed or excluded website pages are
 * filtered out by the RPCs.
 */
export async function retrieveKnowledge(
  db: SupabaseClient,
  accountId: string,
  config: KnowledgeEmbeddingsConfig,
  queryText: string,
  k = 5,
): Promise<KnowledgeSnippet[]> {
  const query = queryText.trim()
  if (!query || k <= 0) return []

  // Skip everything when the account has no knowledge base — otherwise
  // every draft / auto-reply would pay for a query embedding + two RPCs
  // just to get []. One cheap indexed COUNT (head, no rows) instead of a
  // paid embeddings call on the hot path.
  try {
    const { count, error } = await db
      .from('ai_knowledge_chunks')
      .select('id', { count: 'exact', head: true })
      .eq('account_id', accountId)
    if (error || !count) return []
  } catch {
    return []
  }

  const picked = new Map<string, KnowledgeSnippet>() // id → snippet, preserves order

  // Semantic path.
  if (config.embeddingsApiKey) {
    try {
      const provider = config.embeddingsProvider ?? 'openai'
      const [queryEmbedding] = await embedTexts(config.embeddingsApiKey, [query], {
        provider,
        purpose: 'query',
      })
      if (queryEmbedding) {
        // Chunks embedded by another model (e.g. before a provider
        // switch, until Reindex runs) are skipped, not mis-compared.
        const { data, error } = await db.rpc('match_ai_knowledge_semantic', {
          p_account_id: accountId,
          p_query_embedding: toVectorLiteral(queryEmbedding),
          p_match_count: k,
          p_embedding_model: EMBEDDING_MODEL_ID[provider],
        })
        if (!error && Array.isArray(data)) {
          for (const row of data as MatchRow[]) picked.set(row.id, toSnippet(row))
        }
      }
    } catch (err) {
      console.error('[ai knowledge] semantic retrieval failed, falling back to FTS:', err)
    }
  }

  // Lexical top-up (also the sole path when there's no embeddings key).
  if (picked.size < k) {
    try {
      const { data, error } = await db.rpc('match_ai_knowledge_fts', {
        p_account_id: accountId,
        p_query: query,
        p_match_count: k,
      })
      if (!error && Array.isArray(data)) {
        for (const row of data as MatchRow[]) {
          if (picked.size >= k) break
          if (!picked.has(row.id)) picked.set(row.id, toSnippet(row))
        }
      }
    } catch (err) {
      console.error('[ai knowledge] lexical retrieval failed:', err)
    }
  }

  return Array.from(picked.values()).slice(0, k)
}
