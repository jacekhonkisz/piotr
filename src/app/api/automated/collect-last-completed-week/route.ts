import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { BackgroundDataCollector } from '@/lib/background-data-collector';
import logger from '@/lib/logger';
import { verifyCronAuth, createUnauthorizedResponse } from '@/lib/cron-auth';

/**
 * Collects the week that has just ended (Mon–Sun) from the Meta and Google
 * Ads APIs at campaign level and stores it in campaign_summaries.
 *
 * Why this exists: campaign_summaries only accepts finished weeks, and the
 * other weekly jobs never wrote one right after it ended:
 * - collect-weekly-summaries runs on Sunday, while the week is still running,
 *   so it skips it (and it rarely gets through all clients);
 * - archive-completed-weeks copies the last cache snapshot, taken before the
 *   week ended, which readers rightly reject as partial.
 * Reports for the previous week (Monday) then found no usable weekly row and
 * fell back to daily totals; that fallback used to show days as campaigns
 * ("Daily Data 2026-12-10", Belmonte 07–13.12.2026).
 *
 * Schedule: Mondays from 03:00 UTC in batches (?offset=&limit=), after the
 * archive (02:30) and before generate-weekly-reports (04:00), so this fresh
 * collection is the row the reports read.
 */

export const maxDuration = 300;
export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  if (!verifyCronAuth(request)) {
    return createUnauthorizedResponse();
  }
  return run(request);
}

export async function POST(request: NextRequest) {
  if (!verifyCronAuth(request)) {
    return createUnauthorizedResponse();
  }
  return run(request);
}

async function run(request: NextRequest) {
  const startTime = Date.now();
  const params = request.nextUrl.searchParams;
  const offset = Math.max(0, parseInt(params.get('offset') || '0', 10) || 0);
  const limit = Math.min(20, Math.max(1, parseInt(params.get('limit') || '5', 10) || 5));
  const clientId = params.get('clientId');

  const supabase = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);

  // Stable order so consecutive batches cover every client exactly once.
  let query = supabase.from('clients').select('*').eq('api_status', 'valid').order('id', { ascending: true });
  query = clientId ? query.eq('id', clientId) : query.range(offset, offset + limit - 1);
  const { data: clients, error } = await query;

  if (error) {
    logger.error('collect-last-completed-week: failed to load clients', { error: error.message });
    return NextResponse.json({ success: false, error: error.message }, { status: 500 });
  }

  const collector = BackgroundDataCollector.getInstance();
  const results: Array<{ client: string; ok: boolean; error?: string }> = [];

  for (const client of clients || []) {
    try {
      // Offsets: 0 = running week, 1 = the week that ended last Sunday.
      await collector.collectWeekRangeForClient(client as any, 1, 1);
      results.push({ client: client.name, ok: true });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error(`collect-last-completed-week: ${client.name} failed`, { error: message });
      results.push({ client: client.name, ok: false, error: message });
    }
  }

  const failed = results.filter((r) => !r.ok).length;
  return NextResponse.json({
    success: failed === 0,
    offset,
    limit,
    processed: results.length,
    failed,
    results,
    responseTime: Date.now() - startTime,
  });
}
