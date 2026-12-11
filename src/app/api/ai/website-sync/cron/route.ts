import { timingSafeEqual } from 'node:crypto'
import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/ai/admin-client'
import { runWebsiteSyncCron } from '@/lib/ai/website/runner'

export const maxDuration = 300

/**
 * Website sync cron. Continues syncs whose worker stopped (a "Sync now"
 * that outlived its request, or a crash), starts daily / weekly sources
 * that are due, and deletes website pages removed more than 30 days ago.
 *
 * Auth: the shared AUTOMATION_CRON_SECRET in `x-cron-secret`, like
 * /api/automations/cron and /api/flows/cron. Hit it every 5–15 minutes.
 */
export async function GET(request: Request) {
  const expected = process.env.AUTOMATION_CRON_SECRET
  if (!expected) {
    return NextResponse.json({ error: 'cron not configured' }, { status: 503 })
  }
  const suppliedBuf = Buffer.from(request.headers.get('x-cron-secret') ?? '')
  const expectedBuf = Buffer.from(expected)
  if (suppliedBuf.length !== expectedBuf.length || !timingSafeEqual(suppliedBuf, expectedBuf)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  try {
    const result = await runWebsiteSyncCron(supabaseAdmin())
    return NextResponse.json(result)
  } catch (err) {
    console.error('[website-sync cron] failed:', err)
    return NextResponse.json({ error: 'cron failed' }, { status: 500 })
  }
}
