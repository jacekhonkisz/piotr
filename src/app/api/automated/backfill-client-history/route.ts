import { NextRequest, NextResponse } from 'next/server';
import { verifyCronAuth, createUnauthorizedResponse } from '@/lib/cron-auth';
import { runHistoryBackfill } from '@/lib/client-history-backfill';
import logger from '@/lib/logger';

/**
 * Continues the weekly history backfill of new clients in small batches
 * (see client-history-backfill.ts). Safe to run often: with nothing pending it
 * returns immediately.
 */
export const maxDuration = 300;
export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  if (!verifyCronAuth(request)) {
    return createUnauthorizedResponse();
  }
  try {
    const result = await runHistoryBackfill();
    logger.info('📥 [backfill] run finished', result);
    return NextResponse.json({ success: true, ...result });
  } catch (error) {
    logger.error('❌ [backfill] run failed', error);
    return NextResponse.json(
      { success: false, error: error instanceof Error ? error.message : 'Unknown error' },
      { status: 500 }
    );
  }
}

export async function POST(request: NextRequest) {
  return GET(request);
}
