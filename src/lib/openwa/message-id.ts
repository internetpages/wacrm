/**
 * How an OpenWA message id is matched against a stored one.
 *
 * wacrm stores the send response's `messageId`, which OpenWA's
 * docs/06-api-specification.md §6.4.2 shows serialized
 * (`true_<chat>_<hash>`). §6.6 gives `message.sent` data "the same message
 * object shape as message.received" but never shows the format of its
 * `id`, and no live gateway has confirmed the two are equal. So an id
 * matches exactly, or by its trailing `_`-separated hash: a stored bare
 * hash, or a stored serialized id ending in `_<hash>`.
 *
 * Callers run two lookups: `.in(column, openwaIdExactCandidates(id))`
 * first, then `.like(column, openwaIdHashPattern(id))`.
 */

function trailingHash(id: string): string {
  return id.slice(id.lastIndexOf('_') + 1)
}

/** Exact, or the stored id is the bare hash of `id`. */
export function openwaIdExactCandidates(id: string): string[] {
  const hash = trailingHash(id)
  return hash === id ? [id] : [id, hash]
}

/**
 * LIKE pattern for a stored serialized id whose whole trailing segment is
 * `id`'s hash (the echo carries the bare hash, or another chat spelling).
 */
export function openwaIdHashPattern(id: string): string {
  return `%\\_${trailingHash(id).replace(/[\\%_]/g, '\\$&')}`
}
