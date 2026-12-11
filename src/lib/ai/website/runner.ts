import type { SupabaseClient } from '@supabase/supabase-js'
import { loadEmbeddingsKey } from '../config'
import {
  initialSyncState,
  runOutcome,
  runSummary,
  runSyncSlice,
  type SyncSourceConfig,
  type SyncState,
} from './engine'
import { supabaseSyncStore } from './store'

// ============================================================
// Runs: starting a sync, working on it in slices, and finishing it.
//
// No queue service: a run's progress lives in ai_website_sync_runs.state.
// "Sync now" starts a run and works on it right after the response; the
// cron (/api/ai/website-sync/cron) continues runs whose lease lapsed and
// starts scheduled ones. The lock is two-level:
//   - one running run per source (partial unique index, migration 069);
//   - one worker per run: a slice first claims the run's lease with a
//     conditional UPDATE (lease empty or expired), so the cron and a
//     "Sync now" worker never process the same run at once.
// ============================================================

/** How long one slice may work before it saves and hands back. */
export function sliceBudgetMs(): number {
  const raw = Number(process.env.WEBSITE_SYNC_SLICE_MS)
  return Number.isFinite(raw) && raw >= 10_000 ? raw : 240_000
}

/** Removed website pages are deleted this long after they disappeared. */
export const REMOVED_RETENTION_DAYS = 30

export interface SourceRow {
  id: string
  account_id: string
  start_url: string
  sitemap_url: string | null
  include_patterns: string[]
  exclude_patterns: string[]
  max_pages: number
  schedule: 'manual' | 'daily' | 'weekly'
  excluded_urls: string[]
}

interface RunRow {
  id: string
  source_id: string
  account_id: string
  status: string
  state: SyncState | Record<string, never>
}

export function toSourceConfig(row: SourceRow): SyncSourceConfig {
  return {
    startUrl: row.start_url,
    sitemapUrl: row.sitemap_url,
    includePatterns: row.include_patterns ?? [],
    excludePatterns: row.exclude_patterns ?? [],
    maxPages: row.max_pages,
    excludedUrls: row.excluded_urls ?? [],
  }
}

export function nextSyncAt(schedule: SourceRow['schedule'], from = new Date()): string | null {
  if (schedule === 'daily') return new Date(from.getTime() + 24 * 3600_000).toISOString()
  if (schedule === 'weekly') return new Date(from.getTime() + 7 * 24 * 3600_000).toISOString()
  return null
}

const SOURCE_COLUMNS =
  'id, account_id, start_url, sitemap_url, include_patterns, exclude_patterns, max_pages, schedule, excluded_urls'

/**
 * Start a run for a source. Returns `{ runId, started: false }` when one
 * is already running (the unique index refused a second).
 */
export async function startSync(
  db: SupabaseClient,
  args: { sourceId: string; accountId: string; userId?: string | null },
): Promise<{ runId: string | null; started: boolean }> {
  const { data, error } = await db
    .from('ai_website_sync_runs')
    .insert({
      source_id: args.sourceId,
      account_id: args.accountId,
      status: 'running',
      state: initialSyncState(),
      created_by: args.userId ?? null,
    })
    .select('id')
    .single()
  if (error) {
    if (error.code === '23505') {
      const { data: running } = await db
        .from('ai_website_sync_runs')
        .select('id')
        .eq('source_id', args.sourceId)
        .eq('status', 'running')
        .maybeSingle()
      return { runId: running?.id ?? null, started: false }
    }
    throw error
  }
  await db
    .from('ai_website_sources')
    .update({ last_status: 'running' })
    .eq('id', args.sourceId)
  return { runId: data.id, started: true }
}

/**
 * Work on a run for up to one slice. Claims the run's lease first and
 * returns false without doing anything when another worker holds it.
 * Never throws: an unexpected error fails the run and is logged.
 */
export async function continueSync(
  db: SupabaseClient,
  runId: string,
  opts: { budgetMs?: number } = {},
): Promise<boolean> {
  const budgetMs = opts.budgetMs ?? sliceBudgetMs()
  const now = new Date()
  const leaseUntil = new Date(now.getTime() + budgetMs + 60_000).toISOString()

  const { data: claimed, error: claimErr } = await db
    .from('ai_website_sync_runs')
    .update({ lease_until: leaseUntil })
    .eq('id', runId)
    .eq('status', 'running')
    .or(`lease_until.is.null,lease_until.lt.${now.toISOString()}`)
    .select('id, source_id, account_id, status, state')
    .maybeSingle()
  if (claimErr) {
    console.error('[website sync] could not claim run', runId, claimErr)
    return false
  }
  if (!claimed) return false
  const run = claimed as RunRow

  try {
    const { data: source, error: srcErr } = await db
      .from('ai_website_sources')
      .select(SOURCE_COLUMNS)
      .eq('id', run.source_id)
      .maybeSingle()
    if (srcErr) throw srcErr
    if (!source) {
      await db
        .from('ai_website_sync_runs')
        .update({ status: 'failed', finished_at: new Date().toISOString(), lease_until: null })
        .eq('id', run.id)
      return true
    }
    const row = source as SourceRow

    const { key, provider } = await loadEmbeddingsKey(db, row.account_id)
    const store = supabaseSyncStore(db, {
      accountId: row.account_id,
      sourceId: row.id,
      embeddings: { embeddingsApiKey: key, embeddingsProvider: provider },
    })

    const prior = run.state && 'phase' in run.state ? (run.state as SyncState) : initialSyncState()
    const state = await runSyncSlice({
      source: toSourceConfig(row),
      state: prior,
      store,
      deadline: Date.now() + budgetMs,
    })

    if (state.phase !== 'done') {
      // Save progress and release the lease so the cron can continue.
      await db
        .from('ai_website_sync_runs')
        .update({ state, lease_until: null })
        .eq('id', run.id)
      await db
        .from('ai_website_sources')
        .update({ last_summary: runSummary(state) })
        .eq('id', row.id)
      return true
    }

    await finishRun(db, run.id, row, state)
    return true
  } catch (err) {
    console.error('[website sync] run failed', runId, err)
    const message = err instanceof Error ? err.message : String(err)
    const finishedAt = new Date().toISOString()
    await db
      .from('ai_website_sync_runs')
      .update({ status: 'failed', finished_at: finishedAt, lease_until: null })
      .eq('id', run.id)
    await db
      .from('ai_website_sources')
      .update({
        last_status: 'failed',
        last_sync_at: finishedAt,
        last_summary: { fatal: message },
      })
      .eq('id', run.source_id)
    return true
  }
}

async function finishRun(
  db: SupabaseClient,
  runId: string,
  source: SourceRow,
  state: SyncState,
): Promise<void> {
  const outcome = runOutcome(state)
  const finishedAt = new Date()
  await db
    .from('ai_website_sync_runs')
    .update({ state, status: outcome, finished_at: finishedAt.toISOString(), lease_until: null })
    .eq('id', runId)
  await db
    .from('ai_website_sources')
    .update({
      last_status: outcome,
      last_sync_at: finishedAt.toISOString(),
      last_summary: runSummary(state),
      next_sync_at: nextSyncAt(source.schedule, finishedAt),
    })
    .eq('id', source.id)
  console.info(
    `[website sync] run ${runId} for ${source.start_url}: ${outcome}`,
    JSON.stringify(state.counts),
    state.errors.length > 0 ? `${state.errors.length} error(s)` : '',
  )
}

/**
 * The cron's work: continue runs whose lease lapsed, start scheduled
 * sources that are due, and delete website pages removed more than 30
 * days ago. Bounded per call so one cron hit stays short-ish.
 */
export async function runWebsiteSyncCron(
  db: SupabaseClient,
  opts: { maxRuns?: number; budgetMs?: number } = {},
): Promise<{ continued: number; started: number; purged: number }> {
  const maxRuns = opts.maxRuns ?? 3
  const nowIso = new Date().toISOString()
  // One time budget for the whole cron call, shared by the runs it works on.
  const deadline = Date.now() + (opts.budgetMs ?? sliceBudgetMs())
  const remaining = () => deadline - Date.now()
  const MIN_SLICE_MS = 10_000
  let continued = 0
  let started = 0

  const { data: stale } = await db
    .from('ai_website_sync_runs')
    .select('id')
    .eq('status', 'running')
    .or(`lease_until.is.null,lease_until.lt.${nowIso}`)
    .order('started_at', { ascending: true })
    .limit(maxRuns)
  for (const run of (stale ?? []) as { id: string }[]) {
    if (remaining() < MIN_SLICE_MS) break
    if (await continueSync(db, run.id, { budgetMs: remaining() })) continued += 1
  }

  const room = maxRuns - continued
  if (room > 0 && remaining() >= MIN_SLICE_MS) {
    const { data: due } = await db
      .from('ai_website_sources')
      .select('id, account_id')
      .neq('schedule', 'manual')
      .lte('next_sync_at', nowIso)
      .order('next_sync_at', { ascending: true })
      .limit(room)
    for (const src of (due ?? []) as { id: string; account_id: string }[]) {
      const { runId, started: isNew } = await startSync(db, {
        sourceId: src.id,
        accountId: src.account_id,
      })
      if (!isNew || !runId) continue
      started += 1
      // Out of time: the run is saved as running and the next cron continues it.
      if (remaining() >= MIN_SLICE_MS) await continueSync(db, runId, { budgetMs: remaining() })
    }
  }

  const cutoff = new Date(Date.now() - REMOVED_RETENTION_DAYS * 24 * 3600_000).toISOString()
  const { data: purged, error: purgeErr } = await db
    .from('ai_knowledge_documents')
    .delete()
    .eq('source', 'website')
    .eq('sync_status', 'removed')
    .lt('removed_at', cutoff)
    .select('id')
  if (purgeErr) console.error('[website sync] purge failed:', purgeErr)

  return { continued, started, purged: (purged ?? []).length }
}
