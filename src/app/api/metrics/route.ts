import { NextRequest, NextResponse } from 'next/server'
import { performanceMonitor } from '../../../lib/performance'
import logger from '../../../lib/logger'
import { requireAdminAuth } from '../../../lib/admin-auth'

export const dynamic = 'force-dynamic'

export async function GET(request: NextRequest) {
  try {
    const guard = await requireAdminAuth(request)
    if (!guard.authorized) return guard.response

    logger.info('Metrics request received')
    
    const metrics = performanceMonitor.getMetrics()
    
    logger.info('Metrics retrieved successfully', { metricCount: Object.keys(metrics).length })
    
    return NextResponse.json({
      success: true,
      metrics,
      timestamp: new Date().toISOString()
    })
  } catch (error) {
    logger.error('Failed to retrieve metrics', { 
      error: error instanceof Error ? error.message : 'Unknown error' 
    })
    
    return NextResponse.json({ 
      error: 'Failed to retrieve metrics',
      details: error instanceof Error ? error.message : 'Unknown error'
    }, { status: 500 })
  }
} 