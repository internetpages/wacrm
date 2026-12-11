import { NextResponse, after } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { supabaseAdmin } from '@/lib/ai/admin-client'
import { continueSync, startSync } from '@/lib/ai/website/runner'
import { getT } from '@/lib/i18n/translate'

const t = getT('Api')

// The first slice of the sync runs in after(), within this route's max
// duration; the cron continues anything longer.
export const maxDuration = 300

type Ctx = { params: Promise<{ id: string }> }

/**
 * POST /api/ai/website-sources/[id]/sync (admin+) — "Sync now".
 * Answers 202 at once; a sync already running for the source answers
 * 409 with its run id.
 */
export async function POST(_request: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params
    const { supabase, accountId, userId } = await requireRole('admin')
    const limit = checkRateLimit(`ai-website-sync:${userId}`, RATE_LIMITS.adminAction)
    if (!limit.success) return rateLimitResponse(limit)

    // RLS-scoped read: proves the source belongs to this account.
    const { data: source } = await supabase
      .from('ai_website_sources')
      .select('id')
      .eq('id', id)
      .eq('account_id', accountId)
      .maybeSingle()
    if (!source) return NextResponse.json({ error: t('common.notFound') }, { status: 404 })

    const admin = supabaseAdmin()
    const { runId, started } = await startSync(admin, { sourceId: id, accountId, userId })
    if (!started) {
      return NextResponse.json({ error: t('ai.website.alreadyRunning'), run_id: runId }, { status: 409 })
    }
    after(async () => {
      if (runId) await continueSync(admin, runId)
    })
    return NextResponse.json({ run_id: runId }, { status: 202 })
  } catch (err) {
    return toErrorResponse(err)
  }
}
