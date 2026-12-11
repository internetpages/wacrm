// ============================================================
// Knowledge-base chunking.
//
// Splits a pasted document into retrieval-sized pieces. Paragraph-aware
// (FAQ/policy docs are naturally paragraph-delimited, and each Q&A stays
// intact), greedily packed up to `maxChars`, with oversized paragraphs
// hard-split as a fallback. Pure + deterministic so it's trivially
// testable and produces stable chunk boundaries across re-ingests.
// ============================================================

const DEFAULT_MAX_CHARS = 1200

export function chunkText(
  content: string,
  opts: { maxChars?: number } = {},
): string[] {
  const maxChars = opts.maxChars ?? DEFAULT_MAX_CHARS
  const text = content.replace(/\r\n/g, '\n').trim()
  if (!text) return []

  const paragraphs = text
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean)

  const chunks: string[] = []
  let current = ''

  const flush = () => {
    const trimmed = current.trim()
    if (trimmed) chunks.push(trimmed)
    current = ''
  }

  for (const para of paragraphs) {
    if (para.length > maxChars) {
      // Paragraph alone exceeds the budget — flush what we have, then
      // hard-split it into fixed windows.
      flush()
      for (let i = 0; i < para.length; i += maxChars) {
        const slice = para.slice(i, i + maxChars).trim()
        if (slice) chunks.push(slice)
      }
      continue
    }
    // +2 accounts for the "\n\n" joiner we add between paragraphs.
    if (current && current.length + 2 + para.length > maxChars) flush()
    current = current ? `${current}\n\n${para}` : para
  }
  flush()

  return chunks
}

/** ~800 tokens at ~4 characters per token. */
export const WEBSITE_CHUNK_MAX_CHARS = 3200
/** Text repeated at the start of the next chunk so a fact split across
 *  a boundary (a plan name and its price) stays retrievable. */
export const WEBSITE_CHUNK_OVERLAP_CHARS = 300

/**
 * Chunk a synced website page: the same paragraph packing as
 * `chunkText`, in larger pieces, with each chunk after the first
 * starting with the tail of the previous one. Manual documents keep
 * `chunkText` unchanged. Deterministic, so an unchanged page produces
 * the same chunks and keeps its embeddings.
 */
export function chunkWebsiteText(
  content: string,
  opts: { maxChars?: number; overlapChars?: number } = {},
): string[] {
  const maxChars = opts.maxChars ?? WEBSITE_CHUNK_MAX_CHARS
  const overlap = Math.max(0, Math.min(opts.overlapChars ?? WEBSITE_CHUNK_OVERLAP_CHARS, maxChars / 2))
  // Leave room for the carried-over tail.
  const base = chunkText(content, { maxChars: maxChars - overlap })
  if (overlap === 0 || base.length < 2) return base
  return base.map((chunk, i) => {
    if (i === 0) return chunk
    const prev = base[i - 1]
    let tail = prev.slice(-overlap)
    // Start the tail on a word boundary.
    const space = tail.search(/\s/)
    if (space > 0 && space < tail.length - 1) tail = tail.slice(space + 1)
    return `${tail.trim()}\n\n${chunk}`
  })
}
