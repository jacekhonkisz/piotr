import { NextRequest, NextResponse } from 'next/server';
import { DataLifecycleManager } from '../../../../lib/data-lifecycle-manager';
import logger from '../../../../lib/logger';
import { verifyCronAuth, createUnauthorizedResponse } from '../../../../lib/cron-auth';
import { requireAdminAuth } from '../../../../lib/admin-auth';

export async function GET(request: NextRequest) {
  // 🔒 SECURITY: Verify cron authentication
  if (!verifyCronAuth(request)) {
    return createUnauthorizedResponse();
  }
  
  // For Vercel cron jobs - they only support GET requests
  return await POST(request);
}

export async function POST(request: NextRequest) {
  // 🔒 SECURITY: Verify cron authentication
  // Cron secret OR an admin session (manual buttons on /admin/data-lifecycle).
  const adminGuard = await requireAdminAuth(request);
  if (!adminGuard.authorized) {
    return adminGuard.response;
  }
  const startTime = Date.now();
  
  try {
    logger.info('Automated weekly archival started', { endpoint: '/api/automated/archive-completed-weeks' });
    
    const lifecycleManager = DataLifecycleManager.getInstance();
    await lifecycleManager.archiveCompletedWeeks();
    
    const responseTime = Date.now() - startTime;
    
    logger.info('Automated weekly archival completed', { responseTime });
    
    return NextResponse.json({
      success: true,
      message: 'Weekly data archival completed successfully',
      responseTime
    });
    
  } catch (error) {
    const responseTime = Date.now() - startTime;
    
    console.error('❌ Automated weekly archival failed:', {
      error: error instanceof Error ? error.message : 'Unknown error',
      stack: error instanceof Error ? error.stack : undefined,
      responseTime
    });
    
    logger.error('Automated weekly archival failed', { 
      error: error instanceof Error ? error.message : 'Unknown error',
      responseTime
    });
    
    return NextResponse.json({ 
      success: false,
      error: 'Weekly archival failed',
      details: error instanceof Error ? error.message : 'Unknown error'
    }, { status: 500 });
  }
} 