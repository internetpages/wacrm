import { contentHash } from '../store'
import type { PageMark, SavePageResult, StoredPage, SyncStore } from '../engine'

/** In-memory SyncStore for tests; mirrors the Supabase store's rules. */
export interface MemoryPage {
  title: string
  text: string
  hash: string | null
  status: string
  note?: string
  /** How many times the page's chunks were (re)built. */
  ingests: number
}

export function memoryStore(seed: Record<string, Partial<MemoryPage>> = {}) {
  const pages = new Map<string, MemoryPage>()
  for (const [url, p] of Object.entries(seed)) {
    pages.set(url, { title: '', text: '', hash: null, status: 'active', ingests: 0, ...p })
  }
  const store: SyncStore = {
    async listPages(): Promise<StoredPage[]> {
      return [...pages.entries()].map(([url, p]) => ({ url, syncStatus: p.status }))
    },
    async savePage({ url, title, text }): Promise<SavePageResult> {
      const hash = contentHash(title, text)
      const existing = pages.get(url)
      if (existing && existing.hash === hash) {
        const wasActive = existing.status === 'active'
        existing.status = 'active'
        return wasActive ? 'unchanged' : 'updated'
      }
      pages.set(url, { title, text, hash, status: 'active', ingests: (existing?.ingests ?? 0) + 1 })
      return existing ? 'updated' : 'added'
    },
    async markPage(url: string, status: PageMark, note?: string): Promise<boolean> {
      const existing = pages.get(url)
      if (status === 'no_content') {
        pages.set(url, { title: url, text: '', hash: null, ingests: 0, ...existing, status, note })
        return true
      }
      if (!existing || existing.status === 'removed' || existing.status === 'excluded') return false
      existing.status = 'removed'
      return true
    },
  }
  return { store, pages }
}
