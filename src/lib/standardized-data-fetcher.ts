/**
 * STANDARDIZED DATA FETCHER
 * 
 * ONE SINGLE SOURCE OF TRUTH for all data fetching in the system.
 * This replaces all inconsistent fetching logics with a unified approach.
 * 
 * PRIORITY ORDER:
 * - Current week/month: smart cache → campaign_summaries → live API → daily_kpi_data
 * - Finished periods:   campaign_summaries → live API → daily_kpi_data
 *
 * daily_kpi_data holds account totals per day, never campaigns. It is the last
 * resort and returns campaigns: [] with campaignDataAvailable: false, so the
 * report shows "campaign data unavailable" instead of fake per-day campaigns.
 */

import { supabase, supabaseAdmin } from './supabase';
import { wasCollectedBeforePeriodEnded, isPeriodComplete, coversEveryDay, summaryPeriodEnd, rangeIsWholePeriods } from './summary-freshness';
import logger from './logger';
import { mergeCampaignsById } from './campaign-rows';

// ✅ GLOBAL deduplication cache for ALL data fetches (Meta & Google)
const globalDataFetchCache = new Map<string, {
  inProgress: boolean;
  timestamp: number;
  promise?: Promise<any>;
}>();

// Manual cleanup function (called inline, not with setInterval in SSR)
function cleanupOldDataEntries() {
  const now = Date.now();
  for (const [key, value] of globalDataFetchCache.entries()) {
    if (now - value.timestamp > 30000) {
      globalDataFetchCache.delete(key);
    }
  }
}

export interface StandardizedDataResult {
  success: boolean;
  data: {
    stats: {
      totalSpend: number;
      totalImpressions: number;
      totalClicks: number;
      totalConversions: number;
      averageCtr: number;
      averageCpc: number;
    };
    conversionMetrics: {
      click_to_call: number;
      ad_calls?: number;
      email_contacts: number;
      booking_step_1: number;
      booking_step_2: number;
      booking_step_3: number;
      reservations: number;
      reservation_value: number;
      conversion_value: number;
      total_conversion_value: number;
      roas: number;
      cost_per_reservation: number;
      reach: number;
      frequency?: number;
      inline_link_clicks?: number;
      lead?: number;
      purchase?: number;
      purchase_value?: number;
    };
    campaigns: any[];
    /**
     * false when the source holds only account totals (daily_kpi_data) or a
     * stored summary lost its campaign rows: totals are valid, the campaign
     * list is not. Missing/true means the campaign list is complete.
     */
    campaignDataAvailable?: boolean;
    /** dyn_meta_* counts from campaign actions (server-computed) */
    dynamicMetricValues?: Record<string, number>;
  };
  debug: {
    source: string;
    cachePolicy: string;
    responseTime: number;
    reason: string;
    dataSourcePriority: string[];
    periodType?: string;
    periodId?: string;
  };
  validation: {
    actualSource: string;
    expectedSource: string;
    isConsistent: boolean;
  };
}

/** First day (YYYY-MM-DD) of every month touched by [start, end]. */
function monthStartsInRange(start: string, end: string): string[] {
  const s = new Date(`${start.slice(0, 10)}T00:00:00Z`);
  const e = new Date(`${end.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(s.getTime()) || !Number.isFinite(e.getTime()) || e < s) return [];
  const out: string[] = [];
  const cursor = new Date(Date.UTC(s.getUTCFullYear(), s.getUTCMonth(), 1));
  while (cursor <= e && out.length < 240) {
    out.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCMonth(cursor.getUTCMonth() + 1);
  }
  return out;
}

/**
 * Combine several monthly campaign_summaries rows into one row covering the
 * whole range: additive metrics summed, ratios recomputed from the sums,
 * campaigns merged by id. Reach is not additive, so the max monthly reach is
 * kept as a lower bound and frequency is dropped.
 */
function aggregateMonthlySummaries(rows: any[], summaryDate: string): any {
  const n = (v: any) => {
    const x = typeof v === 'string' ? parseFloat(v) : Number(v);
    return Number.isFinite(x) ? x : 0;
  };
  const sum = (field: string) => rows.reduce((acc, r) => acc + n(r?.[field]), 0);

  const totalSpend = sum('total_spend');
  const totalImpressions = sum('total_impressions');
  const totalClicks = sum('total_clicks');
  const reservations = sum('reservations');
  const reservationValue = sum('reservation_value');

  return {
    ...rows[0],
    summary_date: summaryDate,
    total_spend: totalSpend,
    total_impressions: totalImpressions,
    total_clicks: totalClicks,
    total_conversions: sum('total_conversions'),
    average_ctr: totalImpressions > 0 ? (totalClicks / totalImpressions) * 100 : 0,
    average_cpc: totalClicks > 0 ? totalSpend / totalClicks : 0,
    click_to_call: sum('click_to_call'),
    ad_calls: sum('ad_calls'),
    email_contacts: sum('email_contacts'),
    booking_step_1: sum('booking_step_1'),
    booking_step_2: sum('booking_step_2'),
    booking_step_3: sum('booking_step_3'),
    reservations,
    reservation_value: reservationValue,
    total_conversion_value: sum('total_conversion_value'),
    roas: totalSpend > 0 ? reservationValue / totalSpend : 0,
    cost_per_reservation: reservations > 0 ? totalSpend / reservations : 0,
    inline_link_clicks: sum('inline_link_clicks'),
    lead: sum('lead'),
    purchase: sum('purchase'),
    purchase_value: sum('purchase_value'),
    // Not additive across months: max = lower bound of the range's unique reach.
    reach: rows.reduce((acc, r) => Math.max(acc, n(r?.reach)), 0),
    frequency: 0,
    campaign_data: mergeCampaignsById(
      rows.flatMap((r) => (Array.isArray(r?.campaign_data) ? r.campaign_data : []))
    ),
    meta_tables: null,
  };
}

/** Deep copy of a shared (de-duplicated) fetch result. */
function cloneFetchResult<T>(result: T): T {
  if (result === null || typeof result !== 'object') return result;
  try {
    return typeof structuredClone === 'function'
      ? structuredClone(result)
      : JSON.parse(JSON.stringify(result));
  } catch {
    return JSON.parse(JSON.stringify(result));
  }
}

export class StandardizedDataFetcher {
  
  /**
   * MAIN ENTRY POINT - Use this for ALL data fetching
   * Replaces: fetchUnifiedData, DailyMetricsCache, and all other fetchers
   */
  static async fetchData(params: {
    clientId: string;
    dateRange: { start: string; end: string };
    platform?: 'meta' | 'google';
    reason?: string;
    sessionToken?: string;
    forceFresh?: boolean;
  }): Promise<StandardizedDataResult> {
    
    // ✅ GLOBAL DEDUPLICATION: Prevent duplicate calls across ALL contexts
    // forceFresh is part of the key: a forced refresh must not be served the
    // result of a concurrent cached read (and vice versa).
    const fetchKey = `data-${params.platform || 'meta'}-${params.clientId}-${params.dateRange.start}-${params.dateRange.end}-${params.forceFresh ? 'fresh' : 'cached'}`;
    const now = Date.now();
    
    // Clean up old entries before checking
    cleanupOldDataEntries();
    
    const cached = globalDataFetchCache.get(fetchKey);
    
    if (cached && cached.inProgress) {
      console.log('🚫 StandardizedDataFetcher: GLOBAL duplicate call prevented', { 
        fetchKey, 
        timeSinceStart: now - cached.timestamp,
        platform: params.platform || 'meta'
      });
      
      // Wait for the existing promise to complete; return a private copy so
      // callers can't mutate each other's result.
      if (cached.promise) {
        return cloneFetchResult(await cached.promise);
      }
    }
    
    // Create the fetch promise and store it in global cache
    const fetchPromise = (async () => {
      try {
        const result = await this._fetchDataInternal(params);
        // One row per campaign_id whatever the source (cache, summary, API);
        // per-day placeholder rows never reach a campaign section.
        if (result?.data && Array.isArray(result.data.campaigns)) {
          result.data.campaigns = mergeCampaignsById(result.data.campaigns);
        }
        return result;
      } finally {
        // Clean up global cache after completion
        globalDataFetchCache.delete(fetchKey);
      }
    })();
    
    // Store in global cache
    globalDataFetchCache.set(fetchKey, {
      inProgress: true,
      timestamp: now,
      promise: fetchPromise
    });
    
    return cloneFetchResult(await fetchPromise);
  }
  
  /**
   * Internal fetch method - not to be called directly
   */
  private static async _fetchDataInternal(params: {
    clientId: string;
    dateRange: { start: string; end: string };
    platform?: 'meta' | 'google';
    reason?: string;
    sessionToken?: string;
  }): Promise<StandardizedDataResult> {
    
    // ✅ CRITICAL FIX: ALL client-side requests MUST go through API routes
    // Smart cache requires server-side Supabase client with service role key
    if (typeof window !== 'undefined') {
      console.log('🌐 Client-side request detected, redirecting to server-side API...');
      
      // 🔧 FIX: Reuse singleton Supabase client instead of creating new one
      // This prevents "Multiple GoTrueClient instances" warnings
      const { data: { session } } = await supabase.auth.getSession();
      
      // Determine the correct API endpoint based on platform
      const apiUrl = params.platform === 'google' 
        ? '/api/fetch-google-ads-live-data'
        : '/api/fetch-live-data';
      
      console.log(`📡 Calling ${apiUrl} for ${params.platform || 'meta'} data...`);
      
      // Make API call to server-side endpoint with authentication
      const response = await fetch(apiUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${session?.access_token || ''}`
        },
        body: JSON.stringify({
          clientId: params.clientId,
          dateRange: params.dateRange,
          platform: params.platform || 'meta',
          reason: params.reason || 'standardized-fetch'
        })
      });
      
      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`API call failed: ${response.status} - ${errorText}`);
      }
      
      const result = await response.json();
      console.log(`✅ API response received:`, {
        success: result.success,
        source: result.debug?.source,
        campaignsCount: result.data?.campaigns?.length || 0
      });
      return result;
    }
    
    // ✅ Server-side execution continues below
    console.log('🖥️ Server-side execution - direct access to smart cache and database');
    
    const { clientId, dateRange, platform = 'meta', reason = 'standardized-fetch', sessionToken } = params;
    const startTime = Date.now();
    
    logger.info('🎯 STANDARDIZED FETCH:', {
      clientId,
      dateRange,
      platform,
      reason,
      timestamp: new Date().toISOString()
    });
    
    // ✅ FIXED Priority 5: STRICT period detection - past months ALWAYS use database
    const now = new Date();
    const today: string = now.toISOString().split('T')[0]!;
    const currentYear = now.getFullYear();
    const currentMonth = now.getMonth() + 1; // 1-12
    const currentDay = now.getDate();
    
    const startDate = new Date(dateRange.start);
    const endDate = new Date(dateRange.end);
    const startYear = startDate.getFullYear();
    const startMonth = startDate.getMonth() + 1; // 1-12
    const endYear = endDate.getFullYear();
    const endMonth = endDate.getMonth() + 1;
    
    // 🔒 STRICT RULE #1: Only current month gets smart cache
    // Even if it's the 1st of the new month, previous month is HISTORICAL
    const isExactCurrentMonth = (
      startYear === currentYear && 
      startMonth === currentMonth &&
      endYear === currentYear &&
      endMonth === currentMonth
    );
    
    // 🔒 STRICT RULE #2: Month must include TODAY to be current
    const includesCurrentDay = dateRange.end >= today;
    
    // 🔒 STRICT RULE #3: Current week detection (only if includes today)
    const daysDiff = Math.ceil((endDate.getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24)) + 1;
    // ✅ FIX: More flexible current week detection - check if week includes today, not just if it starts on Monday
    const isWeekPeriod = daysDiff >= 6 && daysDiff <= 7;
    const weekIncludesToday = isWeekPeriod && includesCurrentDay;
    // For current week, we should use smart cache even if it doesn't start exactly on Monday
    const isCurrentWeek = isWeekPeriod && weekIncludesToday;
    
    // 🔒 FINAL DECISION: Only truly current periods use cache
    // Any past month (even last month) uses DATABASE
    const isCurrentMonthOnly = isExactCurrentMonth && !isCurrentWeek && includesCurrentDay;
    const isCurrentPeriod = isCurrentWeek || isCurrentMonthOnly;
    
    // 🎯 FORCE DATABASE FOR ALL PAST MONTHS
    const needsSmartCache = isCurrentPeriod;
    const needsLiveData = false;
    
    console.log('🎯 STRICT PERIOD CLASSIFICATION (DATABASE-FIRST FOR PAST):', {
      today,
      requestedRange: `${dateRange.start} to ${dateRange.end}`,
      daysDiff,
      startDayOfWeek: startDate.getDay(),
      isCurrentWeek,
      includesCurrentDay,
      needsSmartCache,
      currentYear,
      currentMonth,
      currentDay,
      requestStartDate: dateRange.start,
      requestEndDate: dateRange.end,
      requestYear: startYear,
      requestMonth: startMonth,
      requestEndMonth: endMonth,
      isExactCurrentMonth,
      isCurrentMonthOnly,
      isCurrentPeriod,
      strategy: needsSmartCache ? '🔄 SMART_CACHE (current period)' : '💾 DATABASE_FIRST (past period)',
      note: isCurrentWeek ? '📅 CURRENT WEEK' : isCurrentMonthOnly ? '📅 CURRENT MONTH' : '📚 HISTORICAL PERIOD - USING DATABASE'
    });
    
    const dataSources: string[] = [];
    
    try {
      // ✅ FIXED Priority 3: For HISTORICAL periods, check database FIRST (instant return)
      if (!needsSmartCache) {
        console.log(`⚡ HISTORICAL PERIOD: Checking campaign_summaries FIRST for instant return...`);
        dataSources.push('campaign_summaries_database');
        
        const cachedResult = await this.fetchFromCachedSummaries(clientId, dateRange, platform);
        if (cachedResult.success) {
          // ✅ FIXED: Return data if we have ANY metrics (spend, impressions, clicks, or conversions)
          // Don't require conversions - some periods legitimately have 0 conversions
          const hasAnyData = cachedResult.data!.stats && 
            (cachedResult.data!.stats.totalSpend > 0 || 
             cachedResult.data!.stats.totalImpressions > 0 ||
             cachedResult.data!.stats.totalClicks > 0 ||
             cachedResult.data!.stats.totalConversions > 0 ||
             (cachedResult.data!.campaigns && cachedResult.data!.campaigns.length > 0));
          
          if (hasAnyData) {
            const responseTime = Date.now() - startTime;
            
            console.log(`✅ INSTANT RETURN: campaign_summaries returned data in ${responseTime}ms`, {
              totalSpend: cachedResult.data!.stats.totalSpend,
              campaigns: cachedResult.data!.campaigns?.length || 0,
              reservations: cachedResult.data!.conversionMetrics?.reservations || 0
            });
            
            return {
              success: true,
              data: cachedResult.data!,
              debug: {
                source: 'campaign-summaries-database',
                cachePolicy: 'database-first-historical-instant',
                responseTime,
                reason,
                dataSourcePriority: dataSources,
                periodType: 'historical'
              },
              validation: {
                actualSource: 'campaign_summaries',
                expectedSource: 'campaign_summaries',
                isConsistent: true
              }
            };
          } else {
            console.log('⚠️ campaign_summaries has no metrics data, trying next source...');
          }
        }
        
        // No usable stored summary: ask the API, which returns real campaigns.
        // daily_kpi_data (account totals only) comes after, never before, so a
        // report is not built from per-day pseudo-campaigns.
        console.log('4️⃣ HISTORICAL: No usable campaign_summaries row, trying live API (campaign level)...');
        dataSources.push('live_api_with_cache_storage');
        
        const liveResult = await this.fetchFromLiveAPIWithCaching(clientId, dateRange, platform, sessionToken);
        if (liveResult.success) {
          const responseTime = Date.now() - startTime;
        
          console.log(`✅ SUCCESS: Live API fallback returned data in ${responseTime}ms`);
          
          return {
            success: true,
            data: liveResult.data!,
            debug: {
              source: 'live-api-with-cache-storage',
              cachePolicy: 'live-api-smart-cache-update',
              responseTime,
              reason,
              dataSourcePriority: dataSources
            },
            validation: {
              actualSource: 'live_api',
              expectedSource: 'campaign_summaries',
              isConsistent: true
            }
          };
        }

        // Last resort: account totals from daily_kpi_data, without campaigns.
        console.log(`📊 HISTORICAL: Live API unavailable, falling back to daily_kpi_data totals for ${platform} (no campaign rows)...`);
        dataSources.push('daily_kpi_data');
        
        const dailyResult = await this.fetchFromDailyKpiData(clientId, dateRange, platform);
        if (dailyResult.success) {
          const responseTime = Date.now() - startTime;
          
          console.log(`✅ SUCCESS: daily_kpi_data returned data in ${responseTime}ms`);
          
          return {
            success: true,
            data: dailyResult.data!,
            debug: {
              source: 'daily-kpi-data',
              cachePolicy: 'database-first-historical',
              responseTime,
              reason,
              dataSourcePriority: dataSources,
              periodType: 'historical'
            },
            validation: {
              actualSource: 'daily_kpi_data',
              expectedSource: 'campaign_summaries',
              isConsistent: false
            }
          };
        }
      }
      
      // ✅ FIXED Priority 2: For CURRENT periods, use smart cache (direct access, no HTTP)
      if (needsSmartCache) {
        console.log(`⚡ CURRENT PERIOD: Using smart cache (DIRECT ACCESS) for ${platform}...`);
        dataSources.push('smart_cache_system');
        
        let smartCacheResult;
        
        if (isCurrentWeek) {
          // Use weekly smart cache for current week
          console.log('📅 Using WEEKLY smart cache for current week (DIRECT)...');
          smartCacheResult = await this.fetchFromWeeklySmartCache(clientId, dateRange, platform);
        } else {
          // Use monthly smart cache for current month
          console.log('📅 Using MONTHLY smart cache for current month (DIRECT)...');
          smartCacheResult = await this.fetchFromSmartCache(clientId, dateRange, platform);
        }
        
        console.log('🎯 Smart cache result:', { 
          success: smartCacheResult.success, 
          source: smartCacheResult.debug?.source,
          campaignsCount: smartCacheResult.data?.campaigns?.length || 0,
          cacheType: isCurrentWeek ? 'weekly' : 'monthly'
        });
        
        if (smartCacheResult.success) {
          const responseTime = Date.now() - startTime;
          console.log(`✅ SUCCESS: Smart cache returned data in ${responseTime}ms (DIRECT ACCESS)`);
          
          return {
            success: true,
            data: smartCacheResult.data!,
            debug: {
              source: smartCacheResult.debug?.source || 'smart-cache-system',
              cachePolicy: smartCacheResult.debug?.cachePolicy || 'smart-cache-3hour',
              responseTime,
              reason,
              dataSourcePriority: dataSources,
              periodType: 'current'
            },
            validation: {
              actualSource: 'smart_cache',
              expectedSource: 'smart_cache',
              isConsistent: true
            }
          };
        }
        
        console.log('⚠️ Smart cache failed for current period, falling back to database...');
        // Fall through to database check as fallback
      }
      
      // ⚠️ FALLBACK: For current periods, try database if smart cache fails
      // WARNING: This should rarely happen - current period data should come from smart cache!
      if (needsSmartCache) {
        console.warn(`⚠️ UNEXPECTED FALLBACK: Smart cache failed for CURRENT period! Trying campaign_summaries...`);
        console.warn(`⚠️ This suggests either: 1) Smart cache validation failed, 2) Cache is empty, or 3) Current month was manually archived`);
        dataSources.push('campaign_summaries_database');
        
        const cachedResult = await this.fetchFromCachedSummaries(clientId, dateRange, platform);
        if (cachedResult.success) {
          // ✅ FIXED: Return data if we have ANY metrics, not just conversions
          const hasAnyData = cachedResult.data!.stats && 
            (cachedResult.data!.stats.totalSpend > 0 || 
             cachedResult.data!.stats.totalImpressions > 0 ||
             cachedResult.data!.stats.totalClicks > 0 ||
             (cachedResult.data!.campaigns && cachedResult.data!.campaigns.length > 0));
          
          if (hasAnyData) {
            const responseTime = Date.now() - startTime;
            console.warn(`⚠️ USING STALE DATA: campaign_summaries returned data for CURRENT period in ${responseTime}ms`, {
              totalSpend: cachedResult.data!.stats.totalSpend,
              campaigns: cachedResult.data!.campaigns?.length || 0,
              warning: 'This data may be outdated! Smart cache should be used for current periods.'
            });
            
            return {
              success: true,
              data: cachedResult.data!,
              debug: {
                source: 'campaign-summaries-database',
                cachePolicy: 'database-fallback-current-stale',
                responseTime,
                reason,
                dataSourcePriority: dataSources,
                periodType: 'current'
              },
              validation: {
                actualSource: 'campaign_summaries',
                expectedSource: 'smart_cache',
                isConsistent: false
              }
            };
          }
        }
        
        // Live API before daily totals: it carries real campaign rows.
        console.log('🚀 CURRENT PERIOD FALLBACK: Trying live API...');
        dataSources.push('live_api_with_cache_storage');
        
        const liveResult = await this.fetchFromLiveAPIWithCaching(clientId, dateRange, platform, sessionToken);
        if (liveResult.success) {
          const responseTime = Date.now() - startTime;
          console.log(`✅ FALLBACK SUCCESS: Live API returned data in ${responseTime}ms`);
          
          return {
            success: true,
            data: liveResult.data!,
            debug: {
              source: 'live-api-with-cache-storage',
              cachePolicy: 'live-api-smart-cache-update',
              responseTime,
              reason,
              dataSourcePriority: dataSources
            },
            validation: {
              actualSource: 'live_api',
              expectedSource: 'smart_cache',
              isConsistent: false
            }
          };
        }

        // ✅ LAST RESORT: daily_kpi_data totals (no campaign rows)
        console.log(`📊 CURRENT PERIOD LAST RESORT: Trying daily_kpi_data for ${platform}...`);
        dataSources.push('daily_kpi_data');
        
        const dailyResult = await this.fetchFromDailyKpiData(clientId, dateRange, platform);
        if (dailyResult.success) {
          const responseTime = Date.now() - startTime;
          console.log(`✅ LAST RESORT SUCCESS: daily_kpi_data returned totals in ${responseTime}ms (campaign data unavailable)`);
          
          return {
            success: true,
            data: dailyResult.data!,
            debug: {
              source: 'daily-kpi-data',
              cachePolicy: 'database-fallback-current',
              responseTime,
              reason,
              dataSourcePriority: dataSources,
              periodType: 'current'
            },
            validation: {
              actualSource: 'daily_kpi_data',
              expectedSource: 'smart_cache',
              isConsistent: false
            }
          };
        }
        
      }
      
      // FAILURE: No data available
      throw new Error('No data available from any source');
      
    } catch (error) {
      logger.error('❌ Standardized fetch failed:', error);
      
      return {
        success: false,
        data: this.getZeroData(),
        debug: {
          source: 'error-fallback',
          cachePolicy: 'none',
          responseTime: Date.now() - startTime,
          reason,
          dataSourcePriority: dataSources
        },
        validation: {
          actualSource: 'error',
          expectedSource: 'daily_kpi_data',
          isConsistent: false
        }
      };
    }
  }
  
  /**
   * PRIORITY 1: Fetch from daily_kpi_data (most accurate) + campaign_summaries for conversions
   */
  private static async fetchFromDailyKpiData(
    clientId: string, 
    dateRange: { start: string; end: string },
    platform: 'meta' | 'google' = 'meta'
  ): Promise<Partial<StandardizedDataResult>> {
    
    // ✅ CRITICAL FIX: Use admin client to bypass RLS policies
    const dbClient = (typeof window === 'undefined' && supabaseAdmin) ? supabaseAdmin : supabase;
    
    // Map platform to data_source field
    const dataSource = platform === 'meta' ? 'meta_api' : 'google_ads_api';
    
    const { data: dailyRecords, error } = await dbClient
      .from('daily_kpi_data')
      .select('*')
      .eq('client_id', clientId)
      .eq('data_source', dataSource)
      .gte('date', dateRange.start)
      .lte('date', dateRange.end)
      .order('date', { ascending: true });
      
    if (error || !dailyRecords || dailyRecords.length === 0) {
      console.log(`⚠️ No daily_kpi_data available for ${platform} (${dataSource})`);
      return { success: false };
    }

    // For a finished period, a sum over missing days is silently too low.
    if (isPeriodComplete(dateRange.end) && !coversEveryDay(dailyRecords as any[], dateRange.start, dateRange.end)) {
      console.warn(`⚠️ daily_kpi_data covers only ${new Set(dailyRecords.map((r: any) => r.date)).size} day(s) of ${dateRange.start}..${dateRange.end} — not using a partial sum`);
      return { success: false };
    }
    
    console.log(`✅ Found ${dailyRecords.length} daily records for ${platform}, aggregating...`);
    console.log(`🔍 DEBUG: Data sources in records:`, dailyRecords.map(r => r.data_source));
    console.log(`🔍 DEBUG: Sample reservation values:`, dailyRecords.slice(0, 3).map(r => ({ date: r.date, reservation_value: r.reservation_value, data_source: r.data_source })));
    
    // Aggregate daily records INCLUDING reach and booking_step_3
    // ✅ CRITICAL FIX: For Google Ads, booking steps MUST NOT come from daily_kpi_data
    // They should ONLY come from API (via campaigns). For Meta, it's OK to use daily_kpi_data.
    const totals = dailyRecords.reduce((acc, record) => ({
      totalSpend: acc.totalSpend + (record.total_spend || 0),
      totalImpressions: acc.totalImpressions + (record.total_impressions || 0),
      totalClicks: acc.totalClicks + (record.total_clicks || 0),
      totalConversions: acc.totalConversions + (record.total_conversions || 0),
      click_to_call: acc.click_to_call + (record.click_to_call || 0),
      ad_calls: acc.ad_calls + (record.ad_calls || 0),
      email_contacts: acc.email_contacts + (record.email_contacts || 0),
      // ✅ CRITICAL: For Google Ads, booking steps should NOT come from daily_kpi_data
      // They will be set to 0 here and should come from API via campaign_summaries
      booking_step_1: platform === 'google' ? 0 : acc.booking_step_1 + (record.booking_step_1 || 0),
      booking_step_2: platform === 'google' ? 0 : acc.booking_step_2 + (record.booking_step_2 || 0),
      booking_step_3: platform === 'google' ? 0 : acc.booking_step_3 + ((record as any).booking_step_3 || 0),
      reservations: platform === 'google' ? 0 : acc.reservations + (record.reservations || 0),
      reservation_value: platform === 'google' ? 0 : acc.reservation_value + (record.reservation_value || 0),
      // Reach is NOT additive across days (the same person is reached on several
      // days). No period-level reach exists in daily rows, so take the max daily
      // reach: a LOWER BOUND of the true period reach, not the sum.
      reach: Math.max(acc.reach, Number((record as any).reach) || 0)
    }), {
      totalSpend: 0,
      totalImpressions: 0,
      totalClicks: 0,
      totalConversions: 0,
      click_to_call: 0,
      ad_calls: 0,
      email_contacts: 0,
      booking_step_1: 0,
      booking_step_2: 0,
      booking_step_3: 0,
      reservations: 0,
      reservation_value: 0,
      reach: 0
    });
    
    // ✅ CRITICAL FIX: Try to get API values from campaign_summaries first (for Meta Ads)
    let averageCtr: number;
    let averageCpc: number;
    
    if (platform === 'meta') {
      // Canonical contract v1: prefer stored API values from campaign_summaries
      // (matches Meta Business Suite). Fallback to (link clicks / impressions) math
      // since daily_kpi_data.total_clicks is now link clicks under the same contract.
      const { data: summary } = await dbClient
        .from('campaign_summaries')
        .select('average_ctr, average_cpc')
        .eq('client_id', clientId)
        .eq('platform', 'meta')
        .gte('summary_date', dateRange.start)
        .lte('summary_date', dateRange.end)
        .order('summary_date', { ascending: false })
        .limit(1)
        .single();

      if (summary && summary.average_ctr !== null && summary.average_ctr !== undefined &&
          summary.average_cpc !== null && summary.average_cpc !== undefined &&
          (Number(summary.average_ctr) > 0 || Number(summary.average_cpc) > 0)) {
        averageCtr = Number(summary.average_ctr);
        averageCpc = Number(summary.average_cpc);
        console.log('✅ Using API values from campaign_summaries for CTR/CPC:', { averageCtr, averageCpc });
      } else {
        averageCtr = totals.totalImpressions > 0
          ? (totals.totalClicks / totals.totalImpressions) * 100
          : 0;
        averageCpc = totals.totalClicks > 0 ? totals.totalSpend / totals.totalClicks : 0;
        console.log('ℹ️ No API CTR/CPC in campaign_summaries — derived from canonical link-click totals:', { averageCtr, averageCpc });
      }
    } else {
      // For Google Ads, calculate from totals (Google Ads doesn't provide account-level CTR/CPC from API)
      averageCtr = totals.totalImpressions > 0 ? (totals.totalClicks / totals.totalImpressions) * 100 : 0;
      averageCpc = totals.totalClicks > 0 ? totals.totalSpend / totals.totalClicks : 0;
    }
    
    // 🔧 ENHANCED: Get conversion data from campaign_summaries (more accurate for conversions)
    console.log(`🎯 Fetching conversion data from campaign_summaries for ${platform}...`);
    
    // ✅ CRITICAL FIX: Round conversion counts to integers
    // Google Ads uses attribution models that can assign fractional conversions
    const reservationValue = Math.round(totals.reservation_value * 100) / 100;
    let conversionMetrics = {
      click_to_call: Math.round(totals.click_to_call),
      ad_calls: Math.round(totals.ad_calls),
      email_contacts: Math.round(totals.email_contacts),
      booking_step_1: Math.round(totals.booking_step_1),
      booking_step_2: Math.round(totals.booking_step_2),
      booking_step_3: Math.round(totals.booking_step_3),
      reservations: Math.round(totals.reservations),
      reservation_value: reservationValue, // Round to 2 decimal places
      // ✅ FIX: Add conversion_value and total_conversion_value (both = reservation_value)
      conversion_value: reservationValue,
      total_conversion_value: reservationValue,
      roas: 0,
      cost_per_reservation: 0,
      reach: Math.round(totals.reach)
    };
    
    // Try to get more accurate conversion data from campaign_summaries
    // Use admin client (same as the daily_kpi_data query above) to bypass RLS
    const campaignSummaryResult = await dbClient
      .from('campaign_summaries')
      .select('*')
      .eq('client_id', clientId)
      .eq('platform', platform)
      .gte('summary_date', dateRange.start)
      .lte('summary_date', dateRange.end)
      .order('created_at', { ascending: false })
      .limit(1);
      
    const campaignSummary = campaignSummaryResult.data;
      
    if (campaignSummary && campaignSummary.length > 0) {
      const summary = campaignSummary[0] as any; // Type assertion for conversion data
      console.log(`✅ Found campaign summary with conversion data: ${summary?.reservations || 0} reservations, ${summary?.reservation_value || 0} PLN`);
      
      const summaryReservationValue = summary.reservation_value || 0;
      conversionMetrics = {
        click_to_call: summary.click_to_call || 0,
        ad_calls: summary.ad_calls || 0,
        email_contacts: summary.email_contacts || 0,
        booking_step_1: summary.booking_step_1 || 0,
        booking_step_2: summary.booking_step_2 || 0,
        booking_step_3: (summary as any).booking_step_3 || 0,
        reservations: summary.reservations || 0,
        reservation_value: summaryReservationValue,
        // ✅ FIX: Add conversion_value and total_conversion_value (both = reservation_value)
        conversion_value: summaryReservationValue,
        total_conversion_value: summaryReservationValue,
        roas: summary.roas || (summaryReservationValue && totals.totalSpend ? summaryReservationValue / totals.totalSpend : 0),
        cost_per_reservation: summary.cost_per_reservation || (summary.reservations && totals.totalSpend ? totals.totalSpend / summary.reservations : 0),
        reach: (summary as any).reach || 0
      } as any;
    } else {
      console.log(`⚠️ No campaign summary found for conversion data, using daily totals`);
      // ✅ CRITICAL FIX: For Google Ads, booking steps MUST NOT come from daily_kpi_data
      // They should ONLY come from API. If no campaign summary is found, set booking steps to 0.
      const dailyReservationValue = totals.reservation_value || 0;
      conversionMetrics = {
        click_to_call: totals.click_to_call,
        ad_calls: totals.ad_calls,
        email_contacts: totals.email_contacts,
        // ✅ CRITICAL: For Google Ads, booking steps should NEVER come from daily_kpi_data
        // They must come from API only. If no summary found, set to 0.
        booking_step_1: platform === 'google' ? 0 : totals.booking_step_1,
        booking_step_2: platform === 'google' ? 0 : totals.booking_step_2,
        booking_step_3: platform === 'google' ? 0 : totals.booking_step_3,
        reservations: platform === 'google' ? 0 : totals.reservations,
        reservation_value: platform === 'google' ? 0 : dailyReservationValue,
        // ✅ FIX: Add conversion_value and total_conversion_value (both = reservation_value)
        conversion_value: platform === 'google' ? 0 : dailyReservationValue,
        total_conversion_value: platform === 'google' ? 0 : dailyReservationValue,
        roas: dailyReservationValue && totals.totalSpend ? dailyReservationValue / totals.totalSpend : 0,
        cost_per_reservation: totals.reservations && totals.totalSpend ? totals.totalSpend / totals.reservations : 0,
        reach: totals.reach
      };
      if (platform === 'google') {
        console.warn('⚠️ Google Ads: No campaign summary found - booking steps set to 0 (MUST come from API, not daily_kpi_data)');
      } else {
        console.log(`✅ Calculated conversion metrics from daily data: ${conversionMetrics.reservations} reservations, ${conversionMetrics.reservation_value} PLN`);
      }
    }
    
    const roas = conversionMetrics.roas;
    const cost_per_reservation = conversionMetrics.cost_per_reservation;
    
    // daily_kpi_data holds one ACCOUNT-level row per day. Those rows are not
    // campaigns: turning them into "Daily Data YYYY-MM-DD" campaigns put days
    // into the campaign sections of reports (Belmonte, 07–13.12.2026). Return
    // no campaign rows and say so; totals above remain valid.
    console.log(`ℹ️ daily_kpi_data has account totals only — campaign-level data unavailable for ${dateRange.start}..${dateRange.end}`);
    
    return {
      success: true,
      data: {
        stats: {
          totalSpend: totals.totalSpend,
          totalImpressions: totals.totalImpressions,
          totalClicks: totals.totalClicks,
          totalConversions: Math.round(totals.totalConversions), // ✅ Round to integer
          averageCtr,
          averageCpc
        },
        conversionMetrics,
        campaigns: [],
        // No spend means no campaigns to list, so nothing is missing.
        campaignDataAvailable: totals.totalSpend <= 0
      }
    };
  }
  
  /**
   * ✅ FIXED: Fetch from Smart Cache System (DIRECT ACCESS - no HTTP overhead)
   * Priority 2 Fix: Removed HTTP layer, calls smart cache helper directly
   * ✅ FIXED: Validates requested date range matches current period before using cache
   */
  private static async fetchFromSmartCache(
    clientId: string,
    dateRange: { start: string; end: string },
    platform: string
  ): Promise<Partial<StandardizedDataResult>> {
    
    console.log(`🎯 SMART CACHE: Direct access for ${platform} (validating date range)...`);
    
    try {
      // ✅ RELAXED VALIDATION: Check if requested month/year matches current month
      const { getCurrentMonthInfo } = await import('./smart-cache-helper');
      const currentMonth = getCurrentMonthInfo();
      
      // Parse requested dates
      const requestedStart = new Date(dateRange.start);
      const requestedEnd = new Date(dateRange.end);
      
      // Check if requested month/year matches current month (relaxed validation)
      const requestedStartMonth = requestedStart.getFullYear() * 100 + requestedStart.getMonth();
      const requestedEndMonth = requestedEnd.getFullYear() * 100 + requestedEnd.getMonth();
      const currentMonthNum = new Date().getFullYear() * 100 + new Date().getMonth();
      
      const isCurrentMonth = (requestedStartMonth === currentMonthNum && requestedEndMonth === currentMonthNum);
      
      if (!isCurrentMonth) {
        console.log(`⚠️ Month mismatch: Requested ${dateRange.start} to ${dateRange.end} is not current month (${currentMonth.periodId})`);
        console.log(`⚠️ Smart cache only works for current month, falling back to database...`);
        return { success: false };
      }
      
      console.log(`✅ Month validated: Requested period is current month (${currentMonth.periodId})`);
      console.log(`📅 Exact dates: Requested ${dateRange.start} to ${dateRange.end}, Cache has ${currentMonth.startDate} to ${currentMonth.endDate}`);
      
      // ✅ PLATFORM-SPECIFIC: Call the correct smart cache helper based on platform
      let result;
      if (platform === 'google') {
        // ✅ CRITICAL: Google Ads cache is server-side only (requires Node.js fs module)
        if (typeof window === 'undefined') {
          console.log(`🔵 Using Google Ads smart cache helper (server-side)...`);
          const { getGoogleAdsSmartCacheData } = await import('./google-ads-smart-cache-helper');
          result = await getGoogleAdsSmartCacheData(clientId, false);
        } else {
          console.log(`⚠️ Google Ads cache not available on client-side, falling back...`);
          return { success: false };
        }
      } else {
        console.log(`🔵 Using Meta smart cache helper...`);
        const { getSmartCacheData } = await import('./smart-cache-helper');
        result = await getSmartCacheData(clientId, false, platform);
      }
      
      if (result.success && result.data) {
        console.log(`✅ Smart cache returned data for ${platform} (DIRECT ACCESS):`, {
          source: result.source,
          periodId: currentMonth.periodId,
          fromCache: result.data.fromCache,
          cacheAge: result.data.cacheAge,
          campaignsCount: result.data.campaigns?.length || 0,
          totalSpend: result.data.stats?.totalSpend || 0
        });
        
        // ✅ VALIDATION: Verify cache data period matches requested period
        if (result.data.periodId && result.data.periodId !== currentMonth.periodId) {
          console.warn(`⚠️ Cache period mismatch: Cache has ${result.data.periodId}, expected ${currentMonth.periodId}`);
        }
        
        // 🔧 FIX: Determine cache policy based on actual source, not fromCache flag
        // result.source tells us if data is 'cache' (fresh), 'stale-cache', or 'force-refresh'
        const actualSource = result.source || 'smart-cache-direct';
        const cachePolicy = actualSource.includes('stale') ? 'smart-cache-stale' : 
                           actualSource === 'force-refresh' ? 'smart-cache-refresh' : 
                           'smart-cache-fresh';
        
        return {
          success: true,
          data: {
            stats: result.data.stats || this.getZeroData().stats,
            conversionMetrics: result.data.conversionMetrics || this.getZeroData().conversionMetrics,
            campaigns: result.data.campaigns || []
          },
          debug: {
            source: actualSource,
            cachePolicy: cachePolicy,
            responseTime: 0,
            reason: 'direct-smart-cache-access',
            dataSourcePriority: ['smart-cache-direct'],
            periodType: 'current',
            periodId: currentMonth.periodId
          }
        };
      } else {
        console.log(`⚠️ Smart cache returned no data for ${platform}`);
        return { success: false };
      }
      
    } catch (error) {
      console.error(`❌ Smart cache error for ${platform}:`, error);
      return { success: false };
    }
  }
  
  /**
   * ✅ FIXED: Fetch from Weekly Smart Cache (with date range validation)
   * Validates requested date range matches current week before using cache
   */
  private static async fetchFromWeeklySmartCache(
    clientId: string,
    dateRange: { start: string; end: string },
    platform: string
  ): Promise<Partial<StandardizedDataResult>> {
    
    console.log(`📅 WEEKLY SMART CACHE for ${platform} (validating date range)...`);
    
    try {
      // ✅ RELAXED VALIDATION: Check if requested week overlaps with current week
      const { getCurrentWeekInfo, parseWeekPeriodId } = await import('./week-utils');
      const currentWeek = getCurrentWeekInfo();
      
      // Parse dates
      const requestedStart = new Date(dateRange.start);
      const requestedEnd = new Date(dateRange.end);
      const currentWeekStart = new Date(currentWeek.startDate);
      const currentWeekEnd = new Date(currentWeek.endDate);
      
      // ✅ CRITICAL FIX: More flexible overlap check for current week
      // For current week requests, accept if:
      // 1. Start date matches current week start (Monday), OR
      // 2. Any part of requested range overlaps with current week
      // This handles cases where end date extends to Sunday (2025-11-23) but current week is capped to today (2025-11-21)
      const requestedStartStr = requestedStart.toISOString().split('T')[0] ?? '';
      const requestedEndStr = requestedEnd.toISOString().split('T')[0] ?? '';
      const currentWeekStartStr = currentWeek.startDate;
      const currentWeekEndStr = currentWeek.endDate;
      
      // Check if start date matches (most important - indicates same week)
      const startMatches = requestedStartStr === currentWeekStartStr;
      
      // Check if any part overlaps (requested range intersects with current week range)
      const hasOverlap = requestedStart <= currentWeekEnd && requestedEnd >= currentWeekStart;
      
      // For current week: Accept if start matches OR has overlap (even if end extends beyond today)
      // This is correct because we're in the middle of the week, so Mon-Sun request should use Mon-Today cache
      const isOverlapping = startMatches || hasOverlap;
      
      if (!isOverlapping) {
        console.log(`⚠️ Week mismatch: Requested ${dateRange.start} to ${dateRange.end} does not overlap with current week (${currentWeek.startDate} to ${currentWeek.endDate})`);
        console.log(`⚠️ Weekly smart cache only works for current week, falling back to database...`);
        return { success: false };
      }
      
      // ✅ LOG: Show why we're accepting this request
      if (startMatches && requestedEndStr > currentWeekEndStr) {
        console.log(`✅ Week start matches (${requestedStartStr} === ${currentWeekStartStr}) - accepting even though end extends to ${requestedEndStr} (current week capped to ${currentWeekEndStr})`);
        console.log(`✅ This is correct: Mon-Sun request should use Mon-Today cache data`);
      }
      
      console.log(`✅ Week overlap confirmed: Requested week overlaps with current week cache`);
      
      console.log(`✅ Week validated: Requested period matches current week (${currentWeek.periodId})`);
      console.log(`📅 Exact dates: Requested ${dateRange.start} to ${dateRange.end}, Cache has ${currentWeek.startDate} to ${currentWeek.endDate}`);
      
      if (platform === 'google') {
        // Use Google Ads weekly smart cache (server-side only)
        if (typeof window === 'undefined') {
          const { getGoogleAdsSmartWeekCacheData } = await import('./google-ads-smart-cache-helper');
          const result = await getGoogleAdsSmartWeekCacheData(clientId, false, currentWeek.periodId);
        
          if (result.success && result.data) {
            return {
              success: true,
              data: result.data,
              debug: {
                source: 'google-ads-weekly-cache',
                cachePolicy: 'smart-cache-3hour',
                responseTime: 0,
                reason: 'weekly-smart-cache',
                dataSourcePriority: ['weekly-smart-cache'],
                periodType: 'current-week',
                periodId: currentWeek.periodId
              },
              validation: {
                actualSource: 'google_ads_weekly_cache',
                expectedSource: 'google_ads_weekly_cache',
                isConsistent: true
              }
            };
          }
        } else {
          // Client-side: return error for Google Ads
          console.log('⚠️ Google Ads weekly cache not available on client-side');
          return { success: false };
        }
      } else {
        // Use Meta weekly smart cache with validated period ID
        const { getSmartWeekCacheData } = await import('./smart-cache-helper');
        const result = await getSmartWeekCacheData(clientId, false, currentWeek.periodId);
        
        if (result.success && result.data) {
          console.log(`✅ Weekly smart cache returned data for ${platform}:`, {
            source: result.source,
            periodId: currentWeek.periodId,
            fromCache: result.data.fromCache,
            campaignsCount: result.data.campaigns?.length || 0
          });
          
          return {
            success: true,
            data: result.data,
            debug: {
              source: 'meta-weekly-cache',
              cachePolicy: 'smart-cache-3hour',
              responseTime: 0,
              reason: 'weekly-smart-cache',
              dataSourcePriority: ['weekly-smart-cache'],
              periodType: 'current-week',
              periodId: currentWeek.periodId
            },
            validation: {
              actualSource: 'meta_weekly_cache',
              expectedSource: 'meta_weekly_cache',
              isConsistent: true
            }
          };
        }
      }
      
      return { success: false };
    } catch (error) {
      console.error(`❌ Weekly smart cache error for ${platform}:`, error);
      return { success: false };
    }
  }

  /**
   * NEW: Fetch from Live API with Smart Cache Storage
   * 🔧 FIX: Server-side calls Meta API directly instead of using HTTP fetch with relative URLs
   */
  private static async fetchFromLiveAPIWithCaching(
    clientId: string,
    dateRange: { start: string; end: string },
    platform: string,
    sessionToken?: string
  ): Promise<Partial<StandardizedDataResult>> {
    
    console.log(`🚀 LIVE API + CACHE STORAGE for ${platform}...`);
    
    try {
      // ✅ FIX: Server-side must call Meta API directly (relative URLs don't work)
      if (typeof window === 'undefined' && platform === 'meta') {
        console.log(`🖥️ Server-side: Calling Meta API directly (not via HTTP)...`);
        
        // Get client data and token from database
        const dbClient = supabaseAdmin || supabase;
        const { data: client, error: clientError } = await dbClient
          .from('clients')
          .select('*')
          .eq('id', clientId)
          .single();
        
        if (clientError || !client) {
          console.log(`⚠️ Could not find client ${clientId}`);
          return { success: false };
        }
        
        const metaToken = client.system_user_token || client.meta_access_token;
        if (!metaToken || !client.ad_account_id) {
          console.log(`⚠️ Missing Meta token or ad account for ${client.name}`);
          return { success: false };
        }
        
        // Import and call Meta API directly
        const { MetaAPIServiceOptimized } = await import('./meta-api-optimized');
        const metaService = new MetaAPIServiceOptimized(metaToken);
        
        console.log(`📡 Calling Meta API for ${client.name}: ${dateRange.start} to ${dateRange.end}`);
        // Throws MetaApiError on API failure (caught below → success:false, never zeros).
        const cleanAdAccountId = String(client.ad_account_id).replace(/^act_/, '');
        const apiResult = await metaService.getMonthlyReport(cleanAdAccountId, dateRange.start, dateRange.end);
        
        if (apiResult && apiResult.length > 0) {
          // Parse actions arrays to extract funnel/conversion metrics from raw API data
          const { enhanceCampaignsWithConversions, aggregateConversionMetrics } = await import('./meta-actions-parser');
          const { loadClientConversionMappings } = await import('./client-conversion-mappings-server');
          const conversionMappings = await loadClientConversionMappings(clientId);
          const enhancedCampaigns = enhanceCampaignsWithConversions(apiResult, conversionMappings);
          
          const campaigns = mergeCampaignsById(enhancedCampaigns.map((campaign: any) => ({
            campaign_id: campaign.campaign_id || campaign.id,
            campaign_name: campaign.campaign_name || campaign.name,
            status: campaign.status || 'ACTIVE',
            spend: parseFloat(campaign.spend || '0'),
            impressions: parseInt(campaign.impressions || '0'),
            clicks: parseInt(campaign.inline_link_clicks || campaign.clicks || '0'),
            conversions: parseInt(campaign.conversions || '0'),
            ctr: parseFloat(campaign.inline_link_click_ctr || campaign.ctr || '0'),
            cpc: parseFloat(campaign.cost_per_inline_link_click || campaign.cpc || '0'),
            cpa: parseFloat(campaign.cpa || '0'),
            click_to_call: campaign.click_to_call || 0,
            ad_calls: campaign.ad_calls || 0,
            email_contacts: campaign.email_contacts || 0,
            booking_step_1: campaign.booking_step_1 || 0,
            booking_step_2: campaign.booking_step_2 || 0,
            booking_step_3: campaign.booking_step_3 || 0,
            reservations: campaign.reservations || 0,
            reservation_value: campaign.reservation_value || 0,
            conversion_value: campaign.conversion_value || campaign.reservation_value || 0,
            total_conversion_value: campaign.total_conversion_value || campaign.reservation_value || 0,
            // Preserve raw Meta arrays for dyn_meta_* metric snapshots (dashboard / discovery)
            actions: campaign.actions,
            action_values: campaign.action_values,
            date_start: campaign.date_start,
            date_stop: campaign.date_stop,
          })));
          
          const parsedConversionMetrics = aggregateConversionMetrics(enhancedCampaigns);
          
          // Calculate totals
          const totalSpend = campaigns.reduce((sum: number, c: any) => sum + c.spend, 0);
          const totalImpressions = campaigns.reduce((sum: number, c: any) => sum + c.impressions, 0);
          const totalClicks = campaigns.reduce((sum: number, c: any) => sum + c.clicks, 0);
          const totalConversions = campaigns.reduce((sum: number, c: any) => sum + c.conversions, 0);
          
          // ✅ CRITICAL FIX: Meta CPC/CTR MUST come ONLY from API directly
          // NO calculations, NO fallbacks - ONLY API data
          let averageCtr: number;
          let averageCpc: number;
          
          try {
            // Use existing metaService instance (already created above)
            const adAccountId = client.ad_account_id?.startsWith('act_') 
              ? client.ad_account_id.substring(4) 
              : client.ad_account_id || '';
            
            if (adAccountId) {
              const accountInsights = await metaService.getAccountInsights(adAccountId, dateRange.start, dateRange.end);
              if (accountInsights) {
                averageCtr = parseFloat(accountInsights.inline_link_click_ctr || accountInsights.ctr || '0');
                averageCpc = parseFloat(accountInsights.cost_per_inline_link_click || accountInsights.cpc || '0');
                console.log('✅ Using CTR/CPC directly from account-level API insights (live API fallback):', { averageCtr, averageCpc });
              } else {
                // ✅ CRITICAL: Use weighted average from campaign API values (NOT calculated from totals)
                let weightedCtrSum = 0;
                let weightedCpcSum = 0;
                let totalClickWeight = 0;
                
                campaigns.forEach((campaign: any) => {
                  const campaignClicks = parseInt(campaign.clicks || '0');
                  const campaignCtr = parseFloat(campaign.ctr || '0');
                  const campaignCpc = parseFloat(campaign.cpc || '0');
                  
                  if (campaignClicks > 0 && campaignCtr > 0 && campaignCpc > 0) {
                    // ✅ Using API values from individual campaigns, not calculating from totals
                    weightedCtrSum += campaignCtr * campaignClicks;
                    weightedCpcSum += campaignCpc * campaignClicks;
                    totalClickWeight += campaignClicks;
                  }
                });
                
                if (totalClickWeight > 0) {
                  averageCtr = weightedCtrSum / totalClickWeight;
                  averageCpc = weightedCpcSum / totalClickWeight;
                  console.log('✅ Using weighted average CTR/CPC from campaign API values (NOT calculated):', { averageCtr, averageCpc });
                } else {
                  // ❌ REMOVED: No calculation fallback - if no API values available, set to 0
                  averageCtr = 0;
                  averageCpc = 0;
                  console.warn('⚠️ No API CTR/CPC values available - setting to 0 (NOT calculating from totals)');
                }
              }
            } else {
              // ❌ REMOVED: No calculation fallback - if no ad account ID, set to 0
              averageCtr = 0;
              averageCpc = 0;
              console.warn('⚠️ No ad account ID - setting CTR/CPC to 0 (NOT calculating from totals)');
            }
          } catch (accountError) {
            // ❌ REMOVED: No calculation fallback - if fetch fails, set to 0
            averageCtr = 0;
            averageCpc = 0;
            console.warn('⚠️ Failed to fetch account insights - setting CTR/CPC to 0 (NOT calculating from totals):', accountError);
          }
          
          console.log(`✅ Meta API returned ${campaigns.length} campaigns, total spend: ${totalSpend}`);
          
          const totalReservationValue = parsedConversionMetrics.reservation_value || 0;
          const liveConversionMetrics = {
            click_to_call: parsedConversionMetrics.click_to_call || 0,
            ad_calls: parsedConversionMetrics.ad_calls || 0,
            email_contacts: parsedConversionMetrics.email_contacts || 0,
            booking_step_1: parsedConversionMetrics.booking_step_1 || 0,
            booking_step_2: parsedConversionMetrics.booking_step_2 || 0,
            booking_step_3: parsedConversionMetrics.booking_step_3 || 0,
            reservations: parsedConversionMetrics.reservations || 0,
            reservation_value: totalReservationValue,
            conversion_value: parsedConversionMetrics.conversion_value || totalReservationValue,
            total_conversion_value: parsedConversionMetrics.total_conversion_value || totalReservationValue,
            roas: totalSpend > 0 && totalReservationValue > 0 ? totalReservationValue / totalSpend : 0,
            cost_per_reservation: parsedConversionMetrics.reservations > 0 && totalSpend > 0 ? totalSpend / parsedConversionMetrics.reservations : 0,
            reach: (parsedConversionMetrics as any).reach || 0,
          };
          
          console.log(`✅ Live API funnel metrics parsed:`, {
            booking_step_1: liveConversionMetrics.booking_step_1,
            booking_step_2: liveConversionMetrics.booking_step_2,
            booking_step_3: liveConversionMetrics.booking_step_3,
            reservations: liveConversionMetrics.reservations,
            reservation_value: liveConversionMetrics.reservation_value,
          });
          
          const { metaCampaignsToDynamicMetricMap } = await import('./dynamic-conversion-discovery');
          return {
            success: true,
            data: {
              stats: {
                totalSpend,
                totalImpressions,
                totalClicks,
                totalConversions,
                averageCtr,
                averageCpc
              },
              conversionMetrics: liveConversionMetrics,
              campaigns,
              dynamicMetricValues: metaCampaignsToDynamicMetricMap(campaigns),
            }
          };
        } else {
          console.log(`⚠️ Meta API returned no campaigns`);
          return { success: false };
        }
      }
      
      // Client-side or Google: use HTTP fetch (only works client-side)
      if (typeof window === 'undefined') {
        console.log(`⚠️ Server-side live API fallback not supported for ${platform}`);
        return { success: false };
      }
      
      // Determine API endpoint based on platform
      const apiEndpoint = platform === 'meta' 
        ? '/api/fetch-live-data'
        : '/api/fetch-google-ads-live-data';
      
      const requestBody = {
        dateRange,
        clientId,
        platform,
        forceFresh: false, // Let smart cache system decide
        reason: 'standardized-data-fetcher-with-caching'
      };
      
      console.log(`🚀 Calling live API with caching: ${apiEndpoint}`);
      
      const headers: Record<string, string> = {
        'Content-Type': 'application/json'
      };
      
      const response = await fetch(apiEndpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(requestBody)
      });
      
      if (!response.ok) {
        console.log(`⚠️ Live API call failed: ${response.status} ${response.statusText}`);
        return { success: false };
      }
      
      const result = await response.json();
      console.log(`📊 Live API response:`, { 
        success: result.success, 
        hasData: !!result.data,
        source: result.debug?.source || 'unknown'
      });
      
      if (result.success && result.data) {
        // Transform and return data
        const transformedData = {
          stats: result.data.stats || this.getZeroData().stats,
          conversionMetrics: result.data.conversionMetrics || this.getZeroData().conversionMetrics,
          campaigns: result.data.campaigns || []
        };
        
        console.log(`✅ Live API data transformed and cached for ${platform}`);
        
        return {
          success: true,
          data: transformedData
        };
      } else {
        console.log(`⚠️ Live API returned no data`);
        return { success: false };
      }
      
    } catch (error) {
      console.log(`⚠️ Live API error: ${error}`);
      return { success: false };
    }
  }
  
  /**
   * PRIORITY 2: Fetch from campaign_summaries (proven working system)
   * Uses same logic as the working loadFromDatabase function
   */
  private static async fetchFromCachedSummaries(
    clientId: string,
    dateRange: { start: string; end: string },
    platform: string
  ): Promise<Partial<StandardizedDataResult>> {
    
    console.log(`📊 Loading from campaign_summaries for ${clientId} (${dateRange.start} to ${dateRange.end}) - Platform: ${platform}`);

    // Stored rows hold whole weeks/months; for a partial range (e.g. 1–5.12
    // year-over-year) they would return the whole period.
    if (!rangeIsWholePeriods(dateRange.start, dateRange.end)) {
      console.log('⏭️ Range is not whole weeks/months — skipping campaign_summaries', dateRange);
      return { success: false };
    }
    
    // ✅ CRITICAL FIX: Use admin client to bypass RLS policies
    // Server-side queries need supabaseAdmin to access all client data
    const dbClient = (typeof window === 'undefined' && supabaseAdmin) ? supabaseAdmin : supabase;
    const usingAdmin = (typeof window === 'undefined' && supabaseAdmin) ? true : false;
    
    console.log(`🔑 Using ${usingAdmin ? 'ADMIN' : 'ANON'} client for database query (server-side: ${typeof window === 'undefined'})`);
    
    // Determine if this is a weekly or monthly request based on date range
    const start = new Date(dateRange.start);
    const end = new Date(dateRange.end);
    const daysDiff = Math.ceil((end.getTime() - start.getTime()) / (1000 * 60 * 60 * 24)) + 1;
    const summaryType = daysDiff <= 7 ? 'weekly' : 'monthly';
    
    console.log(`📊 Detected ${summaryType} request (${daysDiff} days) for ${platform} platform`);
    
    let storedSummary, error;
    
    if (summaryType === 'weekly') {
      // 📅 WEEKLY DATA: Use the exact same Monday calculation system as BackgroundDataCollector
      // ✅ CRITICAL: Must use week-helpers.getMondayOfWeek (same as data collector)
      const { getMondayOfWeek, formatDateISO, validateIsMonday } = await import('./week-helpers');
      
      // ✅ FIX: dateRange.start from parseWeekPeriodId should already be Monday, but verify and normalize
      // Use week-helpers to ensure we get the exact same Monday that BackgroundDataCollector uses
      const requestedStartDate = new Date(dateRange.start);
      const weekMonday = getMondayOfWeek(requestedStartDate); // ✅ SAME SYSTEM as BackgroundDataCollector
      const weekMondayStr = formatDateISO(weekMonday);
      
      // ✅ VALIDATE: Ensure we calculated a Monday (same validation as BackgroundDataCollector)
      try {
        validateIsMonday(weekMonday);
      } catch (validationError) {
        console.error(`❌ VALIDATION FAILED: Calculated date is not Monday: ${weekMondayStr}`, validationError);
        error = validationError as Error;
        return { success: false };
      }
      
      console.log(`📅 Searching for weekly data in campaign_summaries:`, {
        clientId,
        platform,
        requestedRange: `${dateRange.start} to ${dateRange.end}`,
        calculatedMonday: weekMondayStr,
        query: {
          client_id: clientId,
          summary_type: 'weekly',
          platform,
          summary_date: weekMondayStr
        },
        calculationMethod: 'week-helpers.getMondayOfWeek (SAME AS BackgroundDataCollector)',
        note: 'summary_date is always the Monday of the week (ISO 8601)'
      });
      
      const { data: weeklyResults, error: weeklyError } = await dbClient
        .from('campaign_summaries')
        .select('*')
        .eq('client_id', clientId)
        .eq('summary_type', 'weekly')
        .eq('platform', platform)
        .eq('summary_date', weekMondayStr) // ✅ FIX: Query for exact Monday match (same system as storage)
        .limit(1);
      
      if (weeklyResults && weeklyResults.length > 0) {
        storedSummary = weeklyResults[0];
        console.log(`✅ Found weekly summary for week starting ${weekMondayStr}:`, {
          summaryDate: storedSummary?.summary_date,
          totalSpend: storedSummary?.total_spend,
          reservations: (storedSummary as any)?.reservations,
          periodMatch: storedSummary?.summary_date === weekMondayStr
        });
      } else {
        error = weeklyError;
        console.log(`⚠️ No weekly summary found for week starting ${weekMondayStr} (requested range: ${dateRange.start} to ${dateRange.end})`);
        
        // 🔍 DEBUG: Try broader search to see what's available
        const { data: debugResults } = await dbClient
          .from('campaign_summaries')
          .select('summary_date, total_spend')
          .eq('client_id', clientId)
          .eq('summary_type', 'weekly')
          .eq('platform', platform)
          .order('summary_date', { ascending: false })
          .limit(5);
        
        if (debugResults && debugResults.length > 0) {
          console.log(`🔍 DEBUG: Available weekly summaries (nearest 5):`, debugResults);
        }
      }
    } else if (monthStartsInRange(dateRange.start, dateRange.end).length > 1) {
      // 📅 MULTI-MONTH RANGE: aggregate one stored row per month. Returning only
      // the first month's row (the old behaviour) under-reported the range.
      const monthStarts = monthStartsInRange(dateRange.start, dateRange.end);
      const { data: monthRows, error: monthsError } = await dbClient
        .from('campaign_summaries')
        .select('*')
        .eq('client_id', clientId)
        .eq('summary_type', 'monthly')
        .eq('platform', platform)
        .in('summary_date', monthStarts);

      if (monthsError) {
        console.log('⚠️ Multi-month campaign_summaries query failed', monthsError.message);
        return { success: false };
      }

      const byMonth = new Map<string, any>();
      for (const row of monthRows || []) {
        byMonth.set(String(row.summary_date).slice(0, 10), row);
      }
      const missing = monthStarts.filter((m) => !byMonth.has(m));
      const partial = monthStarts.filter((m) => {
        const row = byMonth.get(m);
        return row && wasCollectedBeforePeriodEnded(row.last_updated, summaryPeriodEnd('monthly', m));
      });
      if (missing.length > 0 || partial.length > 0) {
        // Never return a partial sum as the whole range: fall through to a complete source.
        console.warn('⚠️ Multi-month range not fully covered by campaign_summaries — not using a partial sum', {
          clientId,
          platform,
          missing,
          partial,
        });
        return { success: false };
      }

      storedSummary = aggregateMonthlySummaries(monthStarts.map((m) => byMonth.get(m)), dateRange.start);
      // Each month row was already checked for completeness above.
      (storedSummary as any).last_updated = null;
    } else {
      // 📅 MONTHLY DATA: Search for monthly data in campaign_summaries
      console.log(`📅 Searching for monthly data in campaign_summaries for ${dateRange.start}`);
      
      const { data: monthlyResults, error: monthlyError } = await dbClient
        .from('campaign_summaries')
        .select('*')
        .eq('client_id', clientId)
        .eq('summary_type', 'monthly')
        .eq('platform', platform)
        .eq('summary_date', dateRange.start)
        .limit(1);
      
      console.log(`🔍 DATABASE QUERY RESULT:`, {
        resultsCount: monthlyResults?.length || 0,
        requestedPlatform: platform,
        dateRange: dateRange.start,
        results: monthlyResults?.map(r => ({
          platform: r.platform,
          click_to_call: (r as any).click_to_call,
          ad_calls: (r as any).ad_calls,
          summary_date: r.summary_date
        }))
      });
      
      if (monthlyResults && monthlyResults.length > 0) {
        storedSummary = monthlyResults[0];
        console.log(`✅ Found monthly summary for ${dateRange.start}:`, {
          summaryDate: storedSummary?.summary_date,
          totalSpend: storedSummary?.total_spend,
          totalImpressions: storedSummary?.total_impressions,
          totalClicks: storedSummary?.total_clicks,
          reservations: (storedSummary as any)?.reservations,
          click_to_call: (storedSummary as any)?.click_to_call,
          ad_calls: (storedSummary as any)?.ad_calls,
          campaignCount: storedSummary?.campaign_data ? (storedSummary.campaign_data as any[]).length : 0,
          periodMatch: storedSummary?.summary_date === dateRange.start,
          requestedPeriod: dateRange.start,
          actualPeriod: storedSummary?.summary_date,
          requestedPlatform: platform,
          actualPlatform: storedSummary?.platform,
          platformMatch: storedSummary?.platform === platform
        });
      } else {
        error = monthlyError;
        console.log(`⚠️ No monthly summary found for ${dateRange.start} (requested period)`, {
          clientId: clientId.substring(0, 8) + '...',
          platform,
          summaryType: 'monthly',
          requestedDate: dateRange.start,
          error: monthlyError?.message,
          note: 'Check if data exists in database with this exact date'
        });
      }
    }
      
    // A row written before its period ended holds only part of it (e.g. a week
    // stored mid-week). Never serve it as the full period; let the caller fall
    // through to a complete source.
    if (
      !error &&
      storedSummary &&
      wasCollectedBeforePeriodEnded(
        (storedSummary as any).last_updated,
        summaryPeriodEnd(summaryType, String(storedSummary.summary_date))
      )
    ) {
      console.warn('⚠️ campaign_summaries row was collected before its period ended — ignoring as partial', {
        clientId,
        platform,
        summaryType,
        summaryDate: storedSummary.summary_date,
        lastUpdated: (storedSummary as any).last_updated
      });
      return { success: false };
    }

    if (error || !storedSummary) {
      console.log('⚠️ No campaign_summaries data available', {
        error: error?.message,
        hasStoredSummary: !!storedSummary,
        clientId: clientId.substring(0, 8) + '...',
        platform,
        summaryType
      });
      return { success: false };
    }
    
    console.log('✅ Using campaign_summaries data (proven working system)', {
      summaryDate: storedSummary.summary_date,
      totalSpend: storedSummary.total_spend,
      campaignsCount: Array.isArray(storedSummary.campaign_data) ? storedSummary.campaign_data.length : 0,
      hasCampaignData: !!storedSummary.campaign_data
    });
    
    // ✅ FIX: Ensure campaigns is always an array and add conversion_value to each campaign
    const rawCampaigns = Array.isArray(storedSummary.campaign_data) 
      ? storedSummary.campaign_data 
      : (storedSummary.campaign_data ? [storedSummary.campaign_data] : []);
    
    // ✅ FIX: Transform campaigns to add conversion_value (for Meta, same as reservation_value)
    const campaigns = mergeCampaignsById(rawCampaigns).map((campaign: any) => ({
      ...campaign,
      // For Meta Ads, conversion_value = reservation_value (from omni_purchase action)
      conversion_value: campaign.conversion_value ?? campaign.reservation_value ?? 0,
      total_conversion_value: campaign.total_conversion_value ?? campaign.reservation_value ?? 0
    }));
    
    // ✅ CRITICAL FIX: Convert all database values to numbers to prevent string concatenation
    const sanitizeNumber = (value: any): number => {
      if (value === null || value === undefined) return 0;
      if (typeof value === 'string') {
        const cleaned = value.replace(/[^0-9.-]/g, '');
        const num = parseFloat(cleaned);
        return Number.isFinite(num) ? num : 0;
      }
      const num = Number(value);
      return Number.isFinite(num) ? num : 0;
    };
    
    const totalSpend = sanitizeNumber(storedSummary.total_spend);
    const totalImpressions = sanitizeNumber(storedSummary.total_impressions);
    const totalClicks = sanitizeNumber(storedSummary.total_clicks);
    const totalConversions = sanitizeNumber(storedSummary.total_conversions);
    const reservationValue = sanitizeNumber((storedSummary as any).reservation_value);
    const reservations = sanitizeNumber((storedSummary as any).reservations);
    
    return {
      success: true,
      data: {
        stats: {
          totalSpend: totalSpend,
          totalImpressions: totalImpressions,
          totalClicks: totalClicks,
          totalConversions: Math.round(totalConversions), // ✅ Round to integer
          averageCtr: sanitizeNumber(storedSummary.average_ctr),
          averageCpc: sanitizeNumber(storedSummary.average_cpc)
        },
        // ✅ CRITICAL FIX: Round conversion counts to integers for consistent display
        // ✅ FIX: Add conversion_value and total_conversion_value (same as reservation_value for Meta)
        // This ensures ConversionFunnel displays the value correctly for historical periods
        conversionMetrics: {
          click_to_call: Math.round(sanitizeNumber((storedSummary as any).click_to_call)),
          ad_calls: Math.round(sanitizeNumber((storedSummary as any).ad_calls)),
          email_contacts: Math.round(sanitizeNumber((storedSummary as any).email_contacts)),
          booking_step_1: Math.round(sanitizeNumber((storedSummary as any).booking_step_1)),
          booking_step_2: Math.round(sanitizeNumber((storedSummary as any).booking_step_2)),
          booking_step_3: Math.round(sanitizeNumber((storedSummary as any).booking_step_3)),
          reservations: Math.round(reservations),
          reservation_value: Math.round(reservationValue * 100) / 100, // Round to 2 decimal places
          // ✅ FIX: For Meta, conversion_value = reservation_value (from action_values omni_purchase)
          conversion_value: Math.round(reservationValue * 100) / 100,
          total_conversion_value: Math.round(reservationValue * 100) / 100,
          roas: reservationValue && totalSpend ? Math.round((reservationValue / totalSpend) * 100) / 100 : 0,
          cost_per_reservation: reservations && totalSpend ? Math.round((totalSpend / reservations) * 100) / 100 : 0,
          reach: Math.round(sanitizeNumber((storedSummary as any).reach)),
          frequency: sanitizeNumber((storedSummary as any).frequency),
          inline_link_clicks: Math.round(sanitizeNumber((storedSummary as any).inline_link_clicks)),
          lead: Math.round(sanitizeNumber((storedSummary as any).lead)),
          purchase: Math.round(sanitizeNumber((storedSummary as any).purchase)),
          purchase_value: Math.round(sanitizeNumber((storedSummary as any).purchase_value) * 100) / 100,
        },
        campaigns: campaigns, // ✅ FIX: Always return array
        // A row with spend but no campaign rows cannot feed campaign sections.
        campaignDataAvailable: campaigns.length > 0 || totalSpend === 0
      },
      debug: {
        source: 'campaign-summaries-database',
        cachePolicy: 'database-first-historical',
        responseTime: 0, // Response time tracked at higher level
        reason: 'standardized-fetch',
        dataSourcePriority: ['campaign_summaries'],
        periodType: summaryType === 'weekly' ? 'historical-week' : 'historical-month'
      },
      validation: {
        actualSource: 'campaign_summaries',
        expectedSource: 'campaign_summaries',
        isConsistent: true
      }
    };
  }
  
  /**
   * Get zero data as fallback
   */
  private static getZeroData() {
    return {
      stats: {
        totalSpend: 0,
        totalImpressions: 0,
        totalClicks: 0,
        totalConversions: 0,
        averageCtr: 0,
        averageCpc: 0
      },
      conversionMetrics: {
        click_to_call: 0,
        ad_calls: 0,
        email_contacts: 0,
        booking_step_1: 0,
        booking_step_2: 0,
        booking_step_3: 0,
        reservations: 0,
        reservation_value: 0,
        conversion_value: 0,
        total_conversion_value: 0,
        roas: 0,
        cost_per_reservation: 0,
        reach: 0,
        frequency: 0,
        inline_link_clicks: 0,
        lead: 0,
        purchase: 0,
        purchase_value: 0
      },
      campaigns: [],
      dynamicMetricValues: {},
    };
  }
}
