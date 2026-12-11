import { NextResponse } from 'next/server'
import { getCurrentAccount, requireRole, toErrorResponse } from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import {
  MAX_SOURCES_PER_ACCOUNT,
  SOURCE_SELECT,
  validateSourceInput,
} from '@/lib/ai/website/validate'
import { DEFAULT_EXCLUDE_PATTERNS } from '@/lib/ai/website/url'
import { nextSyncAt } from '@/lib/ai/website/runner'
import { getT } from '@/lib/i18n/translate'

const t = getT('Api')

/** GET /api/ai/website-sources — the account's website sources (any member). */
export async function GET() {
  try {
    const { supabase, accountId } = await getCurrentAccount()
    const { data, error } = await supabase
      .from('ai_website_sources')
      .select(SOURCE_SELECT)
      .eq('account_id', accountId)
      .order('created_at', { ascending: true })
    if (error) {
      console.error('[ai/website-sources GET] error:', error)
      return NextResponse.json({ error: t('ai.website.loadFailed') }, { status: 500 })
    }
    return NextResponse.json({ sources: data ?? [], default_exclude_patterns: DEFAULT_EXCLUDE_PATTERNS })
  } catch (err) {
    return toErrorResponse(err)
  }
}

/** POST /api/ai/website-sources (admin+) — add a source. */
export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('admin')
    const limit = checkRateLimit(`ai-website:${userId}`, RATE_LIMITS.adminAction)
    if (!limit.success) return rateLimitResponse(limit)

    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: t('common.invalidRequestBody') }, { status: 400 })
    }
    const result = await validateSourceInput(body as Record<string, unknown>, { partial: false })
    if (!result.ok) return NextResponse.json({ error: t(result.errorKey) }, { status: 400 })

    const { count } = await supabase
      .from('ai_website_sources')
      .select('id', { count: 'exact', head: true })
      .eq('account_id', accountId)
    if ((count ?? 0) >= MAX_SOURCES_PER_ACCOUNT) {
      return NextResponse.json({ error: t('ai.website.tooManySources') }, { status: 400 })
    }

    const fields = result.fields
    if (!('exclude_patterns' in (body as object))) fields.exclude_patterns = DEFAULT_EXCLUDE_PATTERNS
    const { data, error } = await supabase
      .from('ai_website_sources')
      .insert({
        ...fields,
        account_id: accountId,
        created_by: userId,
        next_sync_at: nextSyncAt(fields.schedule ?? 'manual'),
      })
      .select(SOURCE_SELECT)
      .single()
    if (error || !data) {
      console.error('[ai/website-sources POST] insert error:', error)
      return NextResponse.json({ error: t('ai.website.saveFailed') }, { status: 500 })
    }
    return NextResponse.json({ source: data }, { status: 201 })
  } catch (err) {
    return toErrorResponse(err)
  }
}
