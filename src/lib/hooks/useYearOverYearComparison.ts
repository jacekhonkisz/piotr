import { useState, useEffect, useRef } from 'react';
import logger from '@/lib/logger';
import { supabase } from '@/lib/supabase';

// 🔧 PRODUCTION FIX: Only log in development to prevent performance issues
const isDev = process.env.NODE_ENV === 'development';
const devLog = isDev ? console.log : () => {};
const devWarn = isDev ? console.warn : () => {};

// ✅ GLOBAL deduplication cache - shared across ALL component instances
const globalFetchCache = new Map<string, {
  inProgress: boolean;
  timestamp: number;
  promise?: Promise<any>;
}>();

// Manual cleanup function (called inline, not with setInterval in SSR)
function cleanupOldEntries() {
  const now = Date.now();
  for (const [key, value] of globalFetchCache.entries()) {
    if (now - value.timestamp > 30000) {
      globalFetchCache.delete(key);
    }
  }
}

interface YearOverYearData {
  current: {
    spend: number;
    impressions: number;
    clicks: number;
    email_contacts: number;
    click_to_call: number;
    /** Meta calls from ads; null = not collected for that period (not a zero). */
    ad_calls?: number | null;
    total_contacts: number | null;
    reservations: number;
    reservation_value: number;
    total_conversion_value: number;
    roas: number;
    cost_per_reservation: number;
    booking_step_1: number;
    booking_step_2: number;
    booking_step_3: number;
  };
  previous: {
    spend: number;
    impressions: number;
    clicks: number;
    email_contacts: number;
    click_to_call: number;
    /** Meta calls from ads; null = not collected for that period (not a zero). */
    ad_calls?: number | null;
    total_contacts: number | null;
    reservations: number;
    reservation_value: number;
    total_conversion_value: number;
    roas: number;
    cost_per_reservation: number;
    booking_step_1: number;
    booking_step_2: number;
    booking_step_3: number;
  };
  changes: {
    spend: number;
    impressions: number;
    clicks: number;
    email_contacts: number;
    click_to_call: number;
    ad_calls?: number;
    total_contacts: number;
    reservations: number;
    reservation_value: number;
    total_conversion_value: number;
    roas: number;
    cost_per_reservation: number;
    booking_step_1: number;
    booking_step_2: number;
    booking_step_3: number;
  };
  blocked?: boolean;
  reason?: string;
}

interface UseYearOverYearComparisonProps {
  clientId: string;
  dateRange: {
    start: string;
    end: string;
  };
  enabled?: boolean;
  platform?: 'meta' | 'google';
}

// CACHE BUST: 2025-01-11 v2 - Force browser refresh - API FIXED
export function useYearOverYearComparison({
  clientId,
  dateRange,
  enabled = true,
  platform = 'meta'
}: UseYearOverYearComparisonProps) {
  const [data, setData] = useState<YearOverYearData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    // Ignore results once the client/period/platform changed or the component
    // unmounted, so a late response can never overwrite the current comparison.
    let cancelled = false;
    const setDataSafe = (value: YearOverYearData | null) => { if (!cancelled) setData(value); };
    const setLoadingSafe = (value: boolean) => { if (!cancelled) setLoading(value); };
    const setErrorSafe = (value: string | null) => { if (!cancelled) setError(value); };

    devLog('🔍 Hook useEffect triggered:', {
      enabled,
      clientId: clientId?.substring(0,8),
      dateRange,
      platform,
      hasRequiredData: !!(enabled && clientId && dateRange.start && dateRange.end),
      clientIdLength: clientId?.length,
      dateRangeStart: dateRange?.start,
      dateRangeEnd: dateRange?.end
    });
    
    if (!enabled) {
      devLog('🔍 Hook skipping fetch - disabled');
      setDataSafe(null);
      setErrorSafe(null);
      setLoadingSafe(false);
      return;
    }
    
    if (!clientId) {
      devLog('🔍 Hook skipping fetch - missing clientId');
      setDataSafe(null);
      setErrorSafe('Missing client ID');
      setLoadingSafe(false);
      return;
    }
    
    if (!dateRange?.start || !dateRange?.end) {
      devLog('🔍 Hook skipping fetch - missing date range:', { dateRange });
      setDataSafe(null);
      setErrorSafe('Missing date range');
      setLoadingSafe(false);
      return;
    }
    
    // ✅ GLOBAL FIX: Prevent duplicate calls across ALL component instances
    const fetchKey = `yoy-${clientId}-${dateRange.start}-${dateRange.end}-${platform}`;
    const now = Date.now();
    
    // Clean up old entries before checking
    cleanupOldEntries();
    
    const cached = globalFetchCache.get(fetchKey);
    
    if (cached && cached.inProgress) {
      devLog('🚫 YoY Hook: GLOBAL duplicate call prevented', { 
        fetchKey, 
        timeSinceStart: now - cached.timestamp 
      });
      
      // Wait for the existing promise to complete
      if (cached.promise) {
        setLoadingSafe(true);
        cached.promise.then(result => {
          setDataSafe(result);
          setLoadingSafe(false);
        }).catch(err => {
          setErrorSafe(err.message);
          setLoadingSafe(false);
        });
      }
      return () => {
        cancelled = true;
      };
    }

    const fetchYearOverYearData = async () => {
      // Mark as in progress GLOBALLY
      const fetchPromise = (async () => {
        setLoadingSafe(true);
        setErrorSafe(null);

        try {
          devLog(`🔄 Fetching production comparison data (NO TIMEOUT) for ${platform}...`);
        devLog(`🔄 API Request details:`, {
          clientId: clientId?.substring(0,8),
          dateRange,
          platform,
          url: '/api/year-over-year-comparison'
        });
        
        // Get the current session token from Supabase
        const { data: { session } } = await supabase.auth.getSession();
        if (!session?.access_token) {
          logger.error('❌ No authentication token available');
          throw new Error('No authentication token available');
        }
        
        // Clear previous data immediately when platform changes
        setDataSafe(null);
        
        // No timeout - let real data fetching take as long as needed
        const apiUrl = '/api/year-over-year-comparison';
        devLog(`🔄 Making API call to: ${apiUrl}`);
        const response = await fetch(apiUrl, {
          method: 'POST',
          headers: { 
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${session.access_token}`
          },
          body: JSON.stringify({ clientId, dateRange, platform })
        });
        
        devLog(`🔄 API Response received:`, {
          status: response.status,
          statusText: response.statusText,
          ok: response.ok
        });

        if (!response.ok) {
          if (response.status === 408) {
            devLog('⏰ API timed out - skipping comparisons');
            setDataSafe(null);
            setErrorSafe('Comparison API timed out - comparisons disabled');
            return;
          }
          const errorData = await response.json();
          throw new Error(errorData.error || 'Failed to fetch comparison data');
        }

        const result = await response.json();
        devLog(`🔄 API Response data:`, {
          hasResult: !!result,
          resultKeys: result ? Object.keys(result) : [],
          hasCurrent: !!result?.current,
          hasPrevious: !!result?.previous,
          hasChanges: !!result?.changes,
          currentSpend: result?.current?.spend,
          previousSpend: result?.previous?.spend
        });
        
        // Handle timeout response
        if (result.timeout) {
          devLog('⏰ API returned timeout - skipping comparisons');
          setDataSafe(null);
          setErrorSafe('Comparison API timed out - comparisons disabled');
          return;
        }
        
        // Handle API errors
        if (result.error) {
          logger.error('❌ API returned error:', result.error);
          setDataSafe(null);
          setErrorSafe(`API Error: ${result.error}`);
          return;
        }
        
        // ✅ PRODUCTION SYSTEM: Only set data if we have meaningful comparisons
        const hasComparison = result.current.spend > 0 || result.previous.spend > 0;
        
        devLog('🔍 Hook comparison data check:', {
          currentSpend: result.current.spend,
          previousSpend: result.previous.spend,
          hasComparison,
          willSetData: hasComparison
        });
        
        if (hasComparison) {
          setDataSafe(result);
          devLog('✅ Production comparison data fetched successfully');
        } else {
          setDataSafe(null);
          devLog('ℹ️ No comparison data available for this period (expected behavior)');
        }

          return result;
        } catch (err) {
          const errorMessage = err instanceof Error ? err.message : 'Unknown error';
          logger.error('❌ Error fetching comparison data:', errorMessage);
          setErrorSafe(errorMessage);
          setDataSafe(null); // Clear any existing data
          throw err;
        } finally {
          setLoadingSafe(false);
          // Clean up global cache
          globalFetchCache.delete(fetchKey);
        }
      })();
      
      // Store the promise in global cache
      globalFetchCache.set(fetchKey, {
        inProgress: true,
        timestamp: now,
        promise: fetchPromise
      });
      
      return fetchPromise;
    };

    fetchYearOverYearData().catch(err => {
      if (!cancelled) logger.error('YoY fetch error:', err);
    });

    return () => {
      cancelled = true;
    };
  }, [clientId, dateRange.start, dateRange.end, enabled, platform]);

  return {
    data,
    loading,
    error,
  };
}
