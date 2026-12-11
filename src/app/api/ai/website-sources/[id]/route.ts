import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { SOURCE_SELECT, validateSourceInput } from '@/lib/ai/website/validate'
import { normalizeUrl } from '@/lib/ai/website/url'
import { nextSyncAt } from '@/lib/ai/website/runner'
import { getT } from '@/lib/i18n/translate'

const t = getT('Api')

type Ctx = { params: Promise<{ id: string }> }

/**
 * PATCH /api/ai/website-sources/[id] (admin+)
 *
 * Edit a source's settings, or exclude / re-include one page:
 * `{ exclude_url: "<url>" }` or `{ include_url: "<url>" }`. Excluding
 * a page also takes it out of the bot's knowledge right away.
 */
export async function PATCH(request: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params
    const { supabase, accountId, userId } = await requireRole('admin')
    const limit = checkRateLimit(`ai-website:${userId}`, RATE_LIMITS.adminAction)
    if (!limit.success) return rateLimitResponse(limit)

    const { data: source } = await supabase
      .from('ai_website_sources')
      .select('id, start_url, schedule, excluded_urls')
      .eq('id', id)
      .eq('account_id', accountId)
      .maybeSingle()
    if (!source) return NextResponse.json({ error: t('common.notFound') }, { status: 404 })

    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: t('common.invalidRequestBody') }, { status: 400 })
    }

    const toggle = typeof body.exclude_url === 'string' ? body.exclude_url : typeof body.include_url === 'string' ? body.include_url : null
    if (toggle !== null) {
      const url = normalizeUrl(toggle)
      if (!url) return NextResponse.json({ error: t('common.invalidRequestBody') }, { status: 400 })
      const excluding = typeof body.exclude_url === 'string'
      const current = new Set<string>(source.excluded_urls ?? [])
      if (excluding) current.add(url)
      else current.delete(url)
      const { error } = await supabase
        .from('ai_website_sources')
        .update({ excluded_urls: [...current] })
        .eq('id', id)
      if (error) {
        console.error('[ai/website-sources PATCH] exclude error:', error)
        return NextResponse.json({ error: t('ai.website.saveFailed') }, { status: 500 })
      }
      // Excluded now: out of retrieval at once. Re-included: the next sync brings it back.
      if (excluding) {
        await supabase
          .from('ai_knowledge_documents')
          .update({ sync_status: 'excluded' })
          .eq('account_id', accountId)
          .eq('source', 'website')
          .eq('source_url', url)
      }
      return NextResponse.json({ success: true })
    }

    const result = await validateSourceInput(body, { partial: true, existingStartUrl: source.start_url })
    if (!result.ok) return NextResponse.json({ error: t(result.errorKey) }, { status: 400 })
    const update: Record<string, unknown> = { ...result.fields }
    if (result.fields.schedule && result.fields.schedule !== source.schedule) {
      update.next_sync_at = nextSyncAt(result.fields.schedule)
    }
    const { data, error } = await supabase
      .from('ai_website_sources')
      .update(update)
      .eq('id', id)
      .select(SOURCE_SELECT)
      .single()
    if (error || !data) {
      console.error('[ai/website-sources PATCH] error:', error)
      return NextResponse.json({ error: t('ai.website.saveFailed') }, { status: 500 })
    }
    return NextResponse.json({ source: data })
  } catch (err) {
    return toErrorResponse(err)
  }
}

/** DELETE /api/ai/website-sources/[id] (admin+) — removes the source and its synced pages. */
export async function DELETE(_request: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params
    const { supabase, accountId, userId } = await requireRole('admin')
    const limit = checkRateLimit(`ai-website:${userId}`, RATE_LIMITS.adminAction)
    if (!limit.success) return rateLimitResponse(limit)
    // Synced pages go with it (ON DELETE CASCADE on source_id); manual docs have no source_id.
    const { data, error } = await supabase
      .from('ai_website_sources')
      .delete()
      .eq('id', id)
      .eq('account_id', accountId)
      .select('id')
    if (error) {
      console.error('[ai/website-sources DELETE] error:', error)
      return NextResponse.json({ error: t('ai.website.deleteFailed') }, { status: 500 })
    }
    if (!data || data.length === 0) return NextResponse.json({ error: t('common.notFound') }, { status: 404 })
    return NextResponse.json({ success: true })
  } catch (err) {
    return toErrorResponse(err)
  }
}
