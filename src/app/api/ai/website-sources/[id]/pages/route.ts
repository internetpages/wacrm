import { NextResponse } from 'next/server'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { getT } from '@/lib/i18n/translate'

const t = getT('Api')

type Ctx = { params: Promise<{ id: string }> }

/** GET /api/ai/website-sources/[id]/pages — synced pages of one source (any member). */
export async function GET(_request: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params
    const { supabase, accountId } = await getCurrentAccount()
    const { data, error } = await supabase
      .from('ai_knowledge_documents')
      .select('id, title, source_url, last_synced_at, sync_status, sync_error')
      .eq('account_id', accountId)
      .eq('source', 'website')
      .eq('source_id', id)
      .order('source_url', { ascending: true })
      .limit(1000)
    if (error) {
      console.error('[ai/website-sources pages] error:', error)
      return NextResponse.json({ error: t('ai.website.loadFailed') }, { status: 500 })
    }
    return NextResponse.json({ pages: data ?? [] })
  } catch (err) {
    return toErrorResponse(err)
  }
}
