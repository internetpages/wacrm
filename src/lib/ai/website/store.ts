import { createHash } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { ingestWebsiteDocument, type KnowledgeEmbeddingsConfig } from '../knowledge'
import type { PageMark, SavePageResult, StoredPage, SyncStore } from './engine'

// ============================================================
// SyncStore over Supabase: website pages are rows of
// ai_knowledge_documents with source = 'website', keyed by
// (account_id, source_url). Manual documents are never read or written
// here — every query filters on source = 'website' and this source_id.
// ============================================================

/** Hash of what the bot would read; unchanged hash → no re-embedding. */
export function contentHash(title: string, text: string): string {
  return createHash('sha256').update(`${title}\n\n${text}`).digest('hex')
}

interface DocRow {
  id: string
  source_url: string
  content_hash: string | null
  sync_status: string | null
}

export function supabaseSyncStore(
  db: SupabaseClient,
  args: { accountId: string; sourceId: string; embeddings: KnowledgeEmbeddingsConfig },
): SyncStore {
  const { accountId, sourceId, embeddings } = args

  async function find(url: string): Promise<DocRow | null> {
    const { data, error } = await db
      .from('ai_knowledge_documents')
      .select('id, source_url, content_hash, sync_status')
      .eq('account_id', accountId)
      .eq('source', 'website')
      .eq('source_url', url)
      .maybeSingle()
    if (error) throw error
    return (data as DocRow | null) ?? null
  }

  return {
    async listPages(): Promise<StoredPage[]> {
      const { data, error } = await db
        .from('ai_knowledge_documents')
        .select('source_url, sync_status')
        .eq('account_id', accountId)
        .eq('source', 'website')
        .eq('source_id', sourceId)
      if (error) throw error
      return ((data ?? []) as { source_url: string; sync_status: string | null }[]).map((r) => ({
        url: r.source_url,
        syncStatus: r.sync_status,
      }))
    },

    async savePage({ url, title, text }): Promise<SavePageResult> {
      const hash = contentHash(title, text)
      const now = new Date().toISOString()
      const existing = await find(url)

      if (existing && existing.content_hash === hash) {
        // Same content: refresh the timestamp (and bring a removed page
        // back) without touching chunks or embeddings.
        const { error } = await db
          .from('ai_knowledge_documents')
          .update({
            last_synced_at: now,
            sync_status: 'active',
            sync_error: null,
            removed_at: null,
            source_id: sourceId,
          })
          .eq('id', existing.id)
        if (error) throw error
        return existing.sync_status === 'active' ? 'unchanged' : 'updated'
      }

      let docId: string
      if (existing) {
        const { error } = await db
          .from('ai_knowledge_documents')
          .update({
            title,
            content: text,
            content_hash: hash,
            last_synced_at: now,
            sync_status: 'active',
            sync_error: null,
            removed_at: null,
            source_id: sourceId,
          })
          .eq('id', existing.id)
        if (error) throw error
        docId = existing.id
      } else {
        const { data, error } = await db
          .from('ai_knowledge_documents')
          .insert({
            account_id: accountId,
            title,
            content: text,
            source: 'website',
            source_id: sourceId,
            source_url: url,
            content_hash: hash,
            last_synced_at: now,
            sync_status: 'active',
          })
          .select('id')
          .single()
        if (error || !data) throw error ?? new Error('insert returned no row')
        docId = data.id
      }

      const ingest = await ingestWebsiteDocument(db, accountId, embeddings, docId, text)
      if (ingest.keywordOnly) {
        console.error(`[website sync] ${url} stored for keyword search only:`, ingest.embedError)
      }
      return existing ? 'updated' : 'added'
    },

    async markPage(url: string, status: PageMark, note?: string): Promise<boolean> {
      const now = new Date().toISOString()
      if (status === 'no_content') {
        const existing = await find(url)
        if (existing) {
          const { error } = await db
            .from('ai_knowledge_documents')
            .update({ sync_status: 'no_content', sync_error: note ?? null, last_synced_at: now })
            .eq('id', existing.id)
          if (error) throw error
          return true
        }
        // Record it so the admin sees the page and why it has no text.
        const { error } = await db.from('ai_knowledge_documents').insert({
          account_id: accountId,
          title: url,
          content: '',
          source: 'website',
          source_id: sourceId,
          source_url: url,
          last_synced_at: now,
          sync_status: 'no_content',
          sync_error: note ?? null,
        })
        if (error) throw error
        return true
      }

      // removed: only pages we have, and only once.
      const { data, error } = await db
        .from('ai_knowledge_documents')
        .update({ sync_status: 'removed', removed_at: now })
        .eq('account_id', accountId)
        .eq('source', 'website')
        .eq('source_url', url)
        .neq('sync_status', 'removed')
        .neq('sync_status', 'excluded')
        .select('id')
      if (error) throw error
      return (data ?? []).length > 0
    },
  }
}
