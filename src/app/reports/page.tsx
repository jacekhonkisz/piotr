'use client';

import React, { useState, useEffect, useRef, useMemo } from 'react';
import { useRouter } from 'next/navigation';
import { motion } from 'framer-motion';
import { 
  Calendar,
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  RefreshCw,
  AlertCircle,
  Clock,
  BarChart3,
  Database as DatabaseIcon,
  Code,
  Target
} from 'lucide-react';
import WeeklyReportView from '../../components/WeeklyReportView';
import InteractivePDFButton from '../../components/InteractivePDFButton';
import AdsDataToggle from '../../components/AdsDataToggle';
import GoogleAdsTables from '../../components/GoogleAdsTables';
import MetaAdsTables from '../../components/MetaAdsTables';
import ClientSelector from '../../components/ClientSelector';
import DesktopViewHint from '../../components/DesktopViewHint';
import { downloadBlob } from '../../lib/download-blob';

import { useAuth } from '../../components/AuthProvider';
import { supabase } from '../../lib/supabase';
import type { Database } from '../../lib/database.types';
import { getMonthBoundaries, getWeekBoundaries, getISOWeekStartDate, getWeeksInYear } from '../../lib/date-range-utils';
import { selectMetaPhoneClicks, extractMetaContactFromConversions } from '../../lib/meta-actions-parser';
import { isCurrentWeekPeriod, parseWeekPeriodId } from '../../lib/week-utils';
import { cpcFromStats, ctrPercentFromStats } from '../../lib/ctr-from-stats';
import { getDefaultAdsProvider, hasGoogleAds as clientHasGoogleAds, hasMetaAds as clientHasMetaAds } from '../../lib/ads-provider-utils';
import { useMetricsConfig } from '../../lib/useMetricsConfig';
import { useReportSectionNav } from '../../hooks/useReportSectionNav';
import { META_GRAPH_BASE_URL } from '../../lib/meta-graph-version';

type Client = Database['public']['Tables']['clients']['Row'];

// Helper function to format date ranges for display
const formatDateRange = (start: string, end: string): string => {
  if (!start || !end) return '';
  
  const startDate = new Date(start);
  const endDate = new Date(end);
  
  if (isNaN(startDate.getTime()) || isNaN(endDate.getTime())) {
    return 'Nieprawidłowy zakres dat';
  }
  
  return `${startDate.toLocaleDateString('pl-PL')} - ${endDate.toLocaleDateString('pl-PL')}`;
};

// 🔧 STANDARDIZED DATA FETCHING: Use StandardizedDataFetcher for all report data requests
const fetchReportDataUnified = async (params: {
  dateRange: { start: string; end: string };
  clientId: string;
  platform?: string;
  forceFresh?: boolean;
  reason?: string;
  session?: any;
}) => {
  const { dateRange, clientId, platform = 'meta', forceFresh = false, reason, session } = params;
  
  console.log('📡 🔧 STANDARDIZED DATA FETCH (REPORTS):', {
    dateRange,
    clientId,
    platform,
    forceFresh,
    reason,
    timestamp: new Date().toISOString()
  });

  console.log('🎯 STANDARDIZED REPORTS FETCH: Using consistent logic for all periods');

  try {
    let result;
    
    // 🔧 FORCE FRESH: If forceFresh is true, check if it's a custom date range
    // For current periods: use smart cache (fast) even with forceFresh
    // For custom date ranges: bypass all cache and call API directly
    const isCustomDateRange = reason?.includes('custom-date');
    
    if (forceFresh && isCustomDateRange) {
      // 🔧 CUSTOM DATE RANGE: Bypass all cache and call API directly
      console.log('🚀 CUSTOM DATE RANGE MODE: Bypassing all cache, calling API directly...');
      
      if (platform === 'google') {
        // Client-side: call Google Ads API endpoint directly with forceFresh
        const { createClient } = await import('@supabase/supabase-js');
        const supabase = createClient(
          process.env.NEXT_PUBLIC_SUPABASE_URL!,
          process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
        );
        const { data: { session: clientSession } } = await supabase.auth.getSession();
        
        const response = await fetch('/api/fetch-google-ads-live-data', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${clientSession?.access_token || ''}`
          },
          body: JSON.stringify({
            clientId,
            dateRange,
            forceRefresh: true, // Google Ads uses forceRefresh
            bypassAllCache: true, // 🔧 Only bypass for custom date ranges
            reason: reason || 'custom-date-direct-api-no-cache'
          })
        });
        
        if (!response.ok) {
          throw new Error(`Google Ads API call failed: ${response.status}`);
        }
        
        result = await response.json();
      } else {
        // Meta: call Meta API endpoint directly with forceFresh
        const { createClient } = await import('@supabase/supabase-js');
        const supabase = createClient(
          process.env.NEXT_PUBLIC_SUPABASE_URL!,
          process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
        );
        const { data: { session: clientSession } } = await supabase.auth.getSession();
        
        const response = await fetch('/api/fetch-live-data', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${clientSession?.access_token || ''}`
          },
          body: JSON.stringify({
            clientId,
            dateRange,
            forceFresh: true, // Meta uses forceFresh
            bypassAllCache: true, // 🔧 Only bypass for custom date ranges
            reason: reason || 'custom-date-direct-api-no-cache'
          })
        });
        
        if (!response.ok) {
          throw new Error(`Meta API call failed: ${response.status}`);
        }
        
        const apiResult = await response.json();
        
        // Transform API response to match StandardizedDataFetcher format
        if (apiResult.success && apiResult.data) {
          result = {
            success: true,
            data: {
              campaigns: apiResult.data.campaigns || [],
              campaignDataAvailable: apiResult.data.campaignDataAvailable,
              stats: apiResult.data.stats,
              conversionMetrics: apiResult.data.conversionMetrics
            },
            debug: {
              source: 'live-api-force-fresh',
              cachePolicy: 'force-fresh',
              responseTime: apiResult.debug?.responseTime || 0,
              reason: reason || 'meta-reports-force-fresh'
            },
            validation: apiResult.validation
          };
        } else {
          throw new Error('Meta API returned no data');
        }
      }
    } else if (forceFresh && !isCustomDateRange) {
      // ✅ FIX: Check if this is a refresh button request
      // Only bypass cache for explicit refresh requests, otherwise use smart cache
      const isRefreshRequest = reason?.includes('refresh') || reason?.includes('dashboard-refresh') || reason?.includes('reports-refresh') || reason?.includes('odśwież');
      
      if (isRefreshRequest) {
        // ✅ REFRESH BUTTON: Bypass cache and use live API
        console.log('🚀 REFRESH BUTTON: Bypassing cache, using live API...');
        
        if (platform === 'google') {
          console.log('🎯 Refresh: Using live Google Ads API (bypassing cache)...');
          
          if (typeof window === 'undefined') {
            const { GoogleAdsStandardizedDataFetcher } = await import('../../lib/google-ads-standardized-data-fetcher');
            result = await GoogleAdsStandardizedDataFetcher.fetchData({
              clientId,
              dateRange,
              reason: reason || 'google-ads-refresh-live-api',
              sessionToken: session?.access_token,
              forceRefresh: true // ✅ Bypass smart cache for refresh
            });
          } else {
            const { createClient } = await import('@supabase/supabase-js');
            const supabase = createClient(
              process.env.NEXT_PUBLIC_SUPABASE_URL!,
              process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
            );
            const { data: { session: clientSession } } = await supabase.auth.getSession();
            
            const response = await fetch('/api/fetch-google-ads-live-data', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${clientSession?.access_token || ''}`
              },
              body: JSON.stringify({
                clientId,
                dateRange,
                forceFresh: true,
                bypassAllCache: true, // ✅ Bypass all caches for refresh
                reason: reason || 'google-ads-refresh-live-api'
              })
            });
            
            if (!response.ok) {
              throw new Error(`Google Ads API call failed: ${response.status}`);
            }
            
            result = await response.json();
          }
        } else {
          // Meta refresh
          console.log('🎯 Refresh: Using live Meta API (bypassing cache)...');
          const { StandardizedDataFetcher } = await import('../../lib/standardized-data-fetcher');
          result = await StandardizedDataFetcher.fetchData({
            clientId,
            dateRange,
            platform: 'meta',
            reason: reason || 'meta-refresh-live-api',
            sessionToken: session?.access_token,
            forceFresh: true // ✅ Bypass cache for refresh
          });
        }
      } else {
        // ✅ DEFAULT: Use smart cache (fast, 3-hour refresh)
        // This happens when switching providers or normal operations
        console.log('🚀 CURRENT PERIOD: Using smart cache (default behavior)...');
        
        if (platform === 'google') {
          console.log('🎯 Using GoogleAdsStandardizedDataFetcher (smart cache)...');
          
          if (typeof window === 'undefined') {
            const { GoogleAdsStandardizedDataFetcher } = await import('../../lib/google-ads-standardized-data-fetcher');
            result = await GoogleAdsStandardizedDataFetcher.fetchData({
              clientId,
              dateRange,
              reason: reason || 'google-ads-smart-cache',
              sessionToken: session?.access_token,
              forceRefresh: false // ✅ Use smart cache by default
            });
          } else {
            const { createClient } = await import('@supabase/supabase-js');
            const supabase = createClient(
              process.env.NEXT_PUBLIC_SUPABASE_URL!,
              process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
            );
            const { data: { session: clientSession } } = await supabase.auth.getSession();
            
            const response = await fetch('/api/fetch-google-ads-live-data', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${clientSession?.access_token || ''}`
              },
              body: JSON.stringify({
                clientId,
                dateRange,
                // ✅ NO forceFresh/bypassAllCache - use smart cache
                reason: reason || 'google-ads-smart-cache'
              })
            });
            
            if (!response.ok) {
              throw new Error(`Google Ads API call failed: ${response.status}`);
            }
            
            result = await response.json();
          }
        } else {
          // Use Meta smart cache system
          console.log('🎯 Using StandardizedDataFetcher for Meta (smart cache)...');
          const { StandardizedDataFetcher } = await import('../../lib/standardized-data-fetcher');
          
          result = await StandardizedDataFetcher.fetchData({
            clientId,
            dateRange,
            platform: 'meta',
            reason: reason || 'meta-smart-cache',
            sessionToken: session?.access_token
          });
        }
      }
    } else {
      // Normal mode: Use StandardizedDataFetcher with smart caching
      if (platform === 'google') {
        // Use separate Google Ads system (server-side only)
        console.log('🎯 Using GoogleAdsStandardizedDataFetcher for Google Ads reports...');
        
        if (typeof window === 'undefined') {
          // Server-side: use Google Ads fetcher directly
          const { GoogleAdsStandardizedDataFetcher } = await import('../../lib/google-ads-standardized-data-fetcher');
          
          result = await GoogleAdsStandardizedDataFetcher.fetchData({
            clientId,
            dateRange,
            reason: reason || 'google-ads-reports-standardized',
            sessionToken: session?.access_token
          });
        } else {
          // Client-side: redirect to API endpoint with authentication
          const { createClient } = await import('@supabase/supabase-js');
          const supabase = createClient(
            process.env.NEXT_PUBLIC_SUPABASE_URL!,
            process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
          );
          const { data: { session: clientSession } } = await supabase.auth.getSession();
          
          const response = await fetch('/api/fetch-google-ads-live-data', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${clientSession?.access_token || ''}`
            },
            body: JSON.stringify({
              clientId,
              dateRange,
              reason: reason || 'google-ads-reports-standardized'
            })
          });
          
          if (!response.ok) {
            throw new Error(`Google Ads API call failed: ${response.status}`);
          }
          
          result = await response.json();
        }
      } else {
        // Use Meta system
        console.log('🎯 Using StandardizedDataFetcher for Meta reports...');
        const { StandardizedDataFetcher } = await import('../../lib/standardized-data-fetcher');
        
        result = await StandardizedDataFetcher.fetchData({
          clientId,
          dateRange,
          platform: 'meta',
          reason: reason || 'meta-reports-standardized',
          sessionToken: session?.access_token
        });
      }
    }
    
    // Transform StandardizedDataFetcher result to match expected format
    if (result.success && result.data) {
      const transformedResult = {
        success: true,
        data: {
          campaigns: result.data.campaigns || [],
          campaignDataAvailable: result.data.campaignDataAvailable,
          stats: result.data.stats,
          conversionMetrics: result.data.conversionMetrics,
          // 🔧 FIX: Pass through googleAdsTables to avoid duplicate API calls
          googleAdsTables: result.data.googleAdsTables || null,
          dataSourceValidation: {
            // ✅ FIX: Use actual validation from fetcher, not hardcoded values
            expectedSource: result.validation?.expectedSource || 'unknown',
            actualSource: result.validation?.actualSource || result.debug?.source || 'unknown',
            isConsistent: result.validation?.isConsistent || false
          }
        },
        debug: {
          source: result.debug?.source || 'standardized-fetcher',
          // ✅ FIX: Use actual cache policy from fetcher, better default for unknown
          cachePolicy: result.debug?.cachePolicy || (platform === 'google' ? 'google-ads-smart-cache' : 'database-first-standardized'),
          responseTime: result.debug?.responseTime || 0,
          reason: result.debug?.reason || reason,
          periodType: result.debug?.periodType || 'unknown'
        },
        validation: result.validation
      };
      
      console.log('✅ STANDARDIZED REPORTS FETCH SUCCESS:', {
        source: transformedResult.debug.source,
        periodType: transformedResult.debug.periodType,
        totalSpend: transformedResult.data.stats?.totalSpend,
        reservations: transformedResult.data.conversionMetrics?.reservations,
        hasGoogleAdsTables: !!transformedResult.data.googleAdsTables
      });
      
      return transformedResult;
    } else {
      throw new Error('StandardizedDataFetcher returned no data');
    }
    
  } catch (error) {
    console.error('❌ Standardized reports fetch failed:', error);
    throw error;
  }
};



interface Campaign {
  id: string;
  campaign_id: string;
  campaign_name: string;
  spend: number;
  impressions: number;
  clicks: number;
  conversions: number;
  ctr?: number;
  cpc?: number;
  cpa?: number;
  frequency?: number;
  reach?: number;
  relevance_score?: number;
  landing_page_view?: number;
  ad_type?: string;
  objective?: string;
  
  // Conversion tracking metrics
  click_to_call?: number;
  ad_calls?: number;
  email_contacts?: number;
  booking_step_1?: number;
  reservations?: number;
  reservation_value?: number;
  booking_step_2?: number;
  booking_step_3?: number;
  // Conversion value fields (funnel "Łączna wartość konwersji" fallback sums these)
  conversion_value?: number;
  total_conversion_value?: number;
}

interface MonthlyReport {
  id: string;
  date_range_start: string;
  date_range_end: string;
  generated_at?: string;
  campaigns: Campaign[];
  conversionMetrics?: {
    click_to_call: number;
    ad_calls?: number;
    email_contacts: number;
    booking_step_1: number;
    reservations: number;
    reservation_value: number;
    conversion_value?: number;
    total_conversion_value?: number;
    booking_step_2: number;
    booking_step_3: number;
    roas: number;
    cost_per_reservation: number;
    reach: number;
    offline_reservations: number;
    offline_value: number;
  };
  /** false: account totals only, no campaign rows for this period */
  campaignDataAvailable?: boolean;
  stats?: {
    totalSpend: number;
    totalImpressions: number;
    totalClicks: number;
    totalConversions: number; // ✅ For Google Ads: use this instead of summing campaign.conversions
    averageCtr: number;
    averageCpc: number;
  };
  googleAdsTables?: Record<string, unknown> | null;
}

interface WeeklyReport {
  id: string;
  date_range_start: string;
  date_range_end: string;
  generated_at?: string;
  campaigns: Campaign[];
  conversionMetrics?: {
    click_to_call: number;
    ad_calls?: number;
    email_contacts: number;
    booking_step_1: number;
    reservations: number;
    reservation_value: number;
    conversion_value?: number;
    total_conversion_value?: number;
    booking_step_2: number;
    booking_step_3: number;
    roas: number;
    cost_per_reservation: number;
    reach: number;
    offline_reservations: number;
    offline_value: number;
  };
  /** false: account totals only, no campaign rows for this period */
  campaignDataAvailable?: boolean;
  stats?: {
    totalSpend: number;
    totalImpressions: number;
    totalClicks: number;
    totalConversions: number; // ✅ For Google Ads: use this instead of summing campaign.conversions
    averageCtr: number;
    averageCpc: number;
  };
}

const formatDate = (dateString: string) => {
  const date = new Date(dateString);
  return date.toLocaleDateString('pl-PL', {
    year: 'numeric',
    month: 'long'
  });
};

// Helper function to get week start and end dates - STANDARDIZED TO ISO
const getWeekDateRange = (year: number, week: number) => {
  // 🔧 STANDARDIZED: Use the same ISO week calculation as API and WeeklyReportView
  const yearNum = year;
  
  // January 4th is always in week 1 of the ISO year (SAME AS API)
  const jan4 = new Date(yearNum, 0, 4);
  
  // Find the Monday of week 1 (SAME AS API)
  const startOfWeek1 = new Date(jan4);
  startOfWeek1.setDate(jan4.getDate() - ((jan4.getDay() + 6) % 7));
  
  // Calculate the start date of the target week (SAME AS API)
  const weekStartDate = new Date(startOfWeek1);
  weekStartDate.setDate(startOfWeek1.getDate() + (week - 1) * 7);
  
  // Use timezone-safe date calculation (adds 6 days)
  const endDate = new Date(weekStartDate);
  endDate.setDate(weekStartDate.getDate() + 6);
  
  const formatDateForDisplay = (date: Date) => {
    // Use timezone-safe formatting to avoid UTC conversion issues
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${day}.${month}`;
  };
  
  const result = `${formatDateForDisplay(weekStartDate)} - ${formatDateForDisplay(endDate)}.${year}`;
  // Helper function for consistent date formatting
  const formatDateForAPI = (date: Date) => {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  };
  
  console.log(`🔧 DROPDOWN ISO: Week ${week} of ${year} = ${result} (startDate: ${formatDateForAPI(weekStartDate)}, endDate: ${formatDateForAPI(endDate)})`);
  
  return result;
};



import { ReportsLoading } from '../../components/LoadingSpinner';

// Main Reports Component
function ReportsPageContent() {
  const router = useRouter();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [client, setClient] = useState<Client | null>(null);
  const [selectedClient, setSelectedClient] = useState<Client | null>(null);
  const [profile, setProfile] = useState<any>(null);
  const [reports, setReports] = useState<{ [key: string]: MonthlyReport | WeeklyReport }>({});
  const [selectedPeriod, setSelectedPeriod] = useState<string>('');
  const [availablePeriods, setAvailablePeriods] = useState<string[]>([]);
  const [loadingPeriod, setLoadingPeriod] = useState<string | null>(null);
  // 🔧 DEFAULT: Start with monthly view to show current month by default
  const [viewType, setViewType] = useState<'monthly' | 'weekly' | 'all-time' | 'custom'>('monthly');
  const [apiCallInProgress, setApiCallInProgress] = useState(false);
  const [customDateRange, setCustomDateRange] = useState<{ start: string; end: string }>({
    start: '',
    end: ''
  });
  const [isGeneratingCustomReport, setIsGeneratingCustomReport] = useState(false);
  const [isGeneratingDevReport, setIsGeneratingDevReport] = useState(false);
  const [isGeneratingAllTimeReport, setIsGeneratingAllTimeReport] = useState(false);
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [metaTablesData, setMetaTablesData] = useState<{
    placementPerformance: any[];
    demographicPerformance: any[];
    adRelevanceResults: any[];
    geographicPerformance: any[];
  } | null>(null);
  const [activeAdsProvider, setActiveAdsProvider] = useState<'meta' | 'google'>('google');
  const { metaEnabled, googleEnabled } = useMetricsConfig(selectedClient?.id ?? client?.id ?? null);
  const reportFlags = useMemo(
    () => ({ metaEnabled, googleEnabled }),
    [metaEnabled, googleEnabled]
  );

  // Loading timeout mechanism to prevent infinite loading states
  useEffect(() => {
    let timeoutId: NodeJS.Timeout;
    
    if (loadingPeriod) {
      console.log(`⏰ Setting 60-second timeout for loading period: ${loadingPeriod}`);
      timeoutId = setTimeout(() => {
        console.log(`⏰ TIMEOUT: Clearing loading state for ${loadingPeriod} after 120 seconds`);
        setLoadingPeriod(null);
        setApiCallInProgress(false);
        loadingRef.current = false;
        setError(`Loading timeout: ${activeAdsProvider} API request took too long. Please try again.`);
      }, 120000); // 120 seconds timeout for Google Ads (slower than Meta)
    }
    
    return () => {
      if (timeoutId) {
        clearTimeout(timeoutId);
      }
    };
  }, [loadingPeriod, activeAdsProvider]);

  useEffect(() => {
    if (selectedClient) {
      setActiveAdsProvider(getDefaultAdsProvider(selectedClient, reportFlags));
    }
  }, [selectedClient?.id, reportFlags]);

  // Refresh data when provider changes
  // 🔧 FIX: Store previous provider to detect actual changes
  const prevProviderRef = useRef(activeAdsProvider);
  
  useEffect(() => {
    // Skip if provider hasn't actually changed
    if (prevProviderRef.current === activeAdsProvider) {
      return;
    }
    
    console.log(`🔄 PROVIDER CHANGED: ${prevProviderRef.current} → ${activeAdsProvider}`);
    prevProviderRef.current = activeAdsProvider;
    
    if (!selectedClient) {
      console.log('⏭️ No client selected, skipping provider change refresh');
      return;
    }

    // 🔧 FIX: Always refresh for monthly/weekly views - don't check if data exists
    // The old data is for the PREVIOUS provider, so we need fresh data for the NEW provider
    const currentViewType = viewType;
    const currentPeriod = selectedPeriod;
    const currentClient = selectedClient;
    
    console.log('🔄 Provider change state:', {
      activeAdsProvider,
      currentViewType,
      currentPeriod,
      clientId: currentClient?.id
    });

    // 🔧 UX FIX: Set loading state IMMEDIATELY before clearing data
    // This prevents "Brak danych" from flashing while data loads
    const loadingTarget = currentViewType === 'custom' 
      ? 'custom' 
      : currentViewType === 'all-time' 
        ? 'all-time' 
        : currentPeriod || 'loading';
    
    console.log(`🔄 Provider switching: showing loading state for ${loadingTarget}`);
    setLoadingPeriod(loadingTarget);
    
    // 🔧 CRITICAL FIX: Clear ALL reports when switching providers
    // This forces fresh data fetch for the new provider
    setReports({});
    
    // Reset API state to allow fresh calls
    setApiCallInProgress(false);
    loadingRef.current = false;
    
    // Clear ALL API call trackers for this client to allow fresh calls
    if ((window as any).apiCallTracker) {
      (window as any).apiCallTracker = {};
      console.log('🧹 Cleared ALL API call trackers for provider switch');
    }

    // 🔧 CRITICAL FIX: Capture provider at this exact moment
    const currentProvider = activeAdsProvider;

    // 🔧 FIX: Execute data loading immediately (removed 100ms delay that caused UI flash)
    const switchProvider = async () => {
      console.log(`🔄 Provider switch executing with currentProvider: ${currentProvider}`);
      
      // Handle different view types
      if (currentViewType === 'custom' && customDateRange.start && customDateRange.end) {
        console.log(`🔄 Provider changed to ${currentProvider}, refreshing custom date data`);
        await loadCustomDateData(customDateRange.start, customDateRange.end);
      } else if (currentPeriod && (currentViewType === 'monthly' || currentViewType === 'weekly')) {
        console.log(`🔄 Provider changed to ${currentProvider}, refreshing data for period: ${currentPeriod}`);
        
        // Load the newly selected provider through its normal cache/database path.
        // The reports state was already cleared above, so this does not reuse
        // the previous provider's data. `forceClearCache=true` only bypasses
        // frontend duplicate guards here; the non-refresh reason still uses
        // smart cache/database in fetchReportDataUnified.
        console.log(`🔄 Loading ${currentProvider} provider via smart cache/database`);
        await loadPeriodDataWithClient(currentPeriod, currentClient, true, currentProvider, 'provider-switch-smart-cache');
      } else if (currentViewType === 'all-time') {
        console.log(`🔄 Provider changed to ${currentProvider}, refreshing all-time data`);
        await loadAllTimeData();
      } else {
        // 🔧 FIX: Generate periods and load initial data if no period is selected
        console.log(`🔧 No period selected, generating periods for ${currentViewType} view`);
        const periods = generatePeriodOptions(currentViewType);
        if (periods.length > 0) {
          const initialPeriod = periods[0]!;
          setAvailablePeriods(periods);
          setSelectedPeriod(initialPeriod);
          setLoadingPeriod(initialPeriod);
          await loadPeriodDataWithClient(initialPeriod, currentClient, true, currentProvider, 'provider-switch-smart-cache');
        }
      }
    };
    
    switchProvider();
  }, [activeAdsProvider, selectedClient?.id, viewType, selectedPeriod]);

  // Note: Mock Google Ads data removed - now using real API calls

  
  // Add refs to prevent duplicate calls
  const loadingRef = useRef(false);
  const clientLoadingRef = useRef(false);
  const mountedRef = useRef(false);
  const initialClientLoadRef = useRef(false);
  const initialDataLoadedRef = useRef(false); // 🔧 Track if initial data load has been completed

  // Handle client change for admin users
  const handleClientChange = async (newClient: Client) => {
    console.log('🔄 Client changed in reports:', newClient.name);
    
    // 🔧 CRITICAL FIX: Reset ALL loading states BEFORE switching clients
    // This prevents Layer 1 blocking in loadPeriodDataWithClient
    loadingRef.current = false;
    setApiCallInProgress(false);
    setLoadingPeriod(null);
    
    // 🔧 CRITICAL FIX: Clear API call trackers to prevent Layer 2 blocking
    if ((window as any).apiCallTracker) {
      // Clear ALL trackers to ensure fresh data load for new client
      (window as any).apiCallTracker = {};
      console.log('🧹 Cleared ALL API call trackers for client switch');
    }
    
    // Update client state
    setSelectedClient(newClient);
    setClient(newClient);
    const defaultProvider = getDefaultAdsProvider(newClient, reportFlags);
    setActiveAdsProvider(defaultProvider);
    
    // Clear existing reports for the new client
    setReports({});
    
    // Show loading state immediately
    if (selectedPeriod) {
      setLoadingPeriod(selectedPeriod);
    }
    
    // Reload data for the current period with the new client
    // 🔧 FIX: Use smart cache when switching clients for consistent data sources
    // Changed from forceClearCache=true to false to use same data source as initial load
    if (selectedPeriod) {
      console.log('📊 Reloading data for new client:', newClient.name, '(using smart cache)');
      await loadPeriodDataWithClient(selectedPeriod, newClient, false, defaultProvider);
    }
  };

  // Get current user and profile
  const getCurrentUser = async () => {
    try {
      const { data: { session }, error } = await supabase.auth.getSession();
      if (error) throw error;
      return session?.user || null;
    } catch (error) {
      console.error('Error getting session:', error);
      return null;
    }
  };

  // Get client data based on user role and query parameters
  const getClientData = async (currentUser: any, profileData: any) => {
    // Check if we have a clientId in the URL (for admin users viewing specific client)
    const urlParams = new URLSearchParams(window.location.search);
    const clientIdFromUrl = urlParams.get('clientId') || urlParams.get('clientid');
    
    if (profileData.role === 'admin') {
      if (clientIdFromUrl) {
      // Admin viewing specific client
      console.log('🔍 Admin viewing specific client:', clientIdFromUrl);
      const { data: clientData, error: clientError } = await supabase
        .from('clients')
        .select('*')
        .eq('id', clientIdFromUrl)
        .single();

      if (clientError) {
        console.error('Admin client fetch error:', clientError);
        throw new Error('Client not found or access denied');
      }
      
      return clientData;
      } else {
        // Admin without specific client - find first client with recent data
        console.log('🔍 Admin without clientId - finding client with recent data');
        
        // Get current month range for data check
        const now = new Date();
        const currentMonthStart = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-01`;
        const today = now.toISOString().split('T')[0];
        
        // Find clients with data in current month
        const { data: clientsWithData, error: dataError } = await supabase
          .from('daily_kpi_data')
          .select('client_id, clients!inner(*)')
          .gte('date', currentMonthStart)
          .lte('date', today)
          .order('date', { ascending: false })
          .limit(1);
        
        if (!dataError && clientsWithData && clientsWithData.length > 0) {
          const clientWithData = clientsWithData[0]?.clients;
          if (clientWithData) {
            console.log(`✅ Found client with current month data: ${clientWithData.name}`);
            return clientWithData;
          }
        }
        
        // Fallback: Find client with any recent data (last 30 days)
        const thirtyDaysAgo = new Date();
        thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
        const thirtyDaysAgoStr = thirtyDaysAgo.toISOString().split('T')[0];
        
        const { data: recentDataClients, error: recentError } = await supabase
          .from('daily_kpi_data')
          .select('client_id, clients!inner(*)')
          .gte('date', thirtyDaysAgoStr)
          .order('date', { ascending: false })
          .limit(1);
        
        if (!recentError && recentDataClients && recentDataClients.length > 0) {
          const clientWithRecentData = recentDataClients[0]?.clients;
          if (clientWithRecentData) {
            console.log(`✅ Found client with recent data: ${clientWithRecentData.name}`);
            return clientWithRecentData;
          }
        }
        
        // Final fallback: First available client
        console.log('🔄 No clients with recent data, using first available client');
        const { data: fallbackClient, error: fallbackError } = await supabase
          .from('clients')
          .select('*')
          .order('created_at', { ascending: true })
          .limit(1)
          .single();
        
        if (fallbackError) {
          throw new Error('Failed to load any client data');
        }
        
        console.log(`⚠️ Using fallback client: ${fallbackClient.name} (may not have current data)`);
        return fallbackClient;
      }
    } else if (profileData.role === 'client') {
      // Client viewing their own data
      console.log('🔍 Client viewing their own data');
      const { data: clientData, error: clientError } = await supabase
        .from('clients')
        .select('*')
        .eq('email', currentUser.email) // Match by email for client users
        .single();

      if (clientError) {
        console.error('Client data fetch error:', clientError);
        throw new Error('Failed to load client data');
      }
      
      return clientData;
    } else {
      throw new Error('Invalid user role or missing client ID');
    }
  };

  // Generate period ID for a given date
  const generatePeriodId = (date: Date, type: 'monthly' | 'weekly') => {
    if (type === 'monthly') {
      return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
    } else {
      // For weekly, use proper ISO week format
      const year = date.getFullYear();
      const week = getWeekNumber(date);
      return `${year}-W${String(week).padStart(2, '0')}`;
    }
  };

  // Load all-time data by fetching month by month
  const loadAllTimeData = async () => {
    console.log('🚀 loadAllTimeData function called!');
    
    if (!selectedClient) {
      console.log('⚠️ Selected client not loaded yet, cannot load all-time data');
      return;
    }

    console.log('📊 Loading all-time data for client:', {
      id: selectedClient.id,
      name: selectedClient.name,
      email: selectedClient.email,
      adAccountId: selectedClient.ad_account_id,
      hasMetaToken: !!selectedClient.meta_access_token,
      tokenLength: selectedClient.meta_access_token?.length || 0
    });
    
    // Prevent duplicate calls (but allow all-time to override)
    if (loadingRef.current || apiCallInProgress) {
      console.log('⚠️ Already loading data, but this is all-time request - proceeding anyway');
      // For all-time requests, we want to proceed even if other data is loading
      // Reset the loading state to allow all-time to proceed
      loadingRef.current = false;
      setApiCallInProgress(false);
    }

    try {
      loadingRef.current = true;
      setApiCallInProgress(true);
      setLoadingPeriod('all-time');
      setIsGeneratingAllTimeReport(true);
      setError(null); // Clear any previous errors
      
      // Get session for API calls
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) {
        throw new Error('No access token available');
      }

      // For all-time, we need to determine the effective start date
      // First, get campaign creation dates to find the earliest campaign
      console.log('🔍 Getting campaign creation dates to determine effective start date...');
      
      const adAccountId = selectedClient.ad_account_id.startsWith('act_') 
        ? selectedClient.ad_account_id.substring(4)
        : selectedClient.ad_account_id;
      
      // Get campaigns to find earliest creation date with better error handling
      let earliestCampaignDate = null;
      let campaignsData = null;
      
      try {
        const campaignsResponse = await fetch(`${META_GRAPH_BASE_URL}/act_${adAccountId}/campaigns?access_token=${selectedClient.meta_access_token}&fields=id,name,created_time,status`, {
          method: 'GET',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${session.access_token}`
          }
        });

        if (campaignsResponse.ok) {
          campaignsData = await campaignsResponse.json();
          if (campaignsData.data && campaignsData.data.length > 0) {
            console.log(`📊 Found ${campaignsData.data.length} campaigns in account`);
            
            // Find the earliest campaign creation date
            const campaignDates = campaignsData.data.map((c: any) => new Date(c.created_time));
            earliestCampaignDate = new Date(Math.min(...campaignDates));
            console.log(`📅 Earliest campaign created: ${earliestCampaignDate.toISOString().split('T')[0]}`);
            
            // Log campaign details for debugging
            campaignsData.data.forEach((campaign: any) => {
              const createdDate = new Date(campaign.created_time);
              console.log(`📊 Campaign: ${campaign.name} (${campaign.id}) - Created: ${createdDate.toISOString().split('T')[0]}, Status: ${campaign.status}`);
            });
          } else {
            console.log('⚠️ No campaigns found in account');
          }
        } else {
          console.log(`⚠️ Failed to fetch campaigns: ${campaignsResponse.status} ${campaignsResponse.statusText}`);
        }
      } catch (campaignError) {
        console.log('⚠️ Error fetching campaigns:', campaignError);
        // Continue with fallback logic
      }

      // Calculate effective start date with improved logic
      const currentDate = new Date();
      const maxPastDate = new Date();
      maxPastDate.setMonth(maxPastDate.getMonth() - 37); // Meta API limit: 37 months
      
      // Get client's business start date (when they were created in the system)
      const clientStartDate = new Date(selectedClient.created_at);
      console.log(`📅 Client business start date: ${clientStartDate.toISOString().split('T')[0]}`);
      console.log(`📅 Meta API limit date: ${maxPastDate.toISOString().split('T')[0]}`);
      
      // Use the earliest campaign date if available, otherwise use client start date
      let effectiveStartDate;
      if (earliestCampaignDate) {
        // Use the earliest campaign date as the start date
        effectiveStartDate = earliestCampaignDate;
        console.log(`📅 Using campaign-based start date: ${effectiveStartDate.toISOString().split('T')[0]}`);
      } else {
        // Fallback to client start date
        effectiveStartDate = clientStartDate;
        console.log(`📅 Using client-based start date: ${effectiveStartDate.toISOString().split('T')[0]}`);
      }
      
      // Use the 37-month Meta API limit as the effective start date for all-time requests
      // This ensures we get the maximum available data without hitting API limits
      const metaApiLimitDate = new Date();
      metaApiLimitDate.setMonth(metaApiLimitDate.getMonth() - 37);
      
      // For all-time requests, ALWAYS use the 37-month limit to avoid API errors
      // This is the maximum historical data available from Meta API
      effectiveStartDate = metaApiLimitDate;
      
      console.log(`📅 All-time date calculation (37-month limit enforced):`, {
        originalEffectiveStart: effectiveStartDate.toISOString().split('T')[0],
        metaApiLimit: metaApiLimitDate.toISOString().split('T')[0],
        finalStart: effectiveStartDate.toISOString().split('T')[0],
        reason: 'Using 37-month Meta API limit for all-time requests'
      });
      
      console.log(`📅 Effective start date: ${effectiveStartDate.toISOString().split('T')[0]}`);
      
      // Format dates properly for API
      const formatDateForAPI = (date: Date): string => {
        const year = date.getFullYear();
        const month = String(date.getMonth() + 1).padStart(2, '0');
        const day = String(date.getDate()).padStart(2, '0');
        return `${year}-${month}-${day}`;
      };

      const startDate = formatDateForAPI(effectiveStartDate);
      const endDate = formatDateForAPI(currentDate);
      
      console.log(`📅 OPTIMIZED: Fetching all-time data in single API call from ${startDate} to ${endDate}`);
      console.log(`📅 Business perspective: Fetching from earliest available date (37-month Meta API limit)`);
      console.log(`📅 API limitation: Meta API only allows data from last 37 months - cannot go further back`);
      
      // Additional validation to ensure we're within API limits
      const startDateObj = new Date(startDate);
      const endDateObj = new Date(endDate);
      const currentDateObj = new Date();
      const validationMaxPastDate = new Date();
      validationMaxPastDate.setMonth(validationMaxPastDate.getMonth() - 37);
      
      console.log(`📅 Date validation:`, {
        startDate,
        endDate,
        startDateObj: startDateObj.toISOString(),
        endDateObj: endDateObj.toISOString(),
        currentDateObj: currentDateObj.toISOString(),
        validationMaxPastDate: validationMaxPastDate.toISOString(),
        isStartWithinLimit: startDateObj >= validationMaxPastDate,
        isEndNotFuture: endDateObj <= currentDateObj,
        daysDiff: Math.ceil((endDateObj.getTime() - startDateObj.getTime()) / (1000 * 60 * 60 * 24)) + 1
      });
      
      // OPTIMIZATION: Single API call instead of month-by-month
      const requestBody = {
        dateRange: {
          start: startDate,
          end: endDate
        },
        clientId: selectedClient.id,
        // forceFresh: true, // 🔧 REMOVED: Let system decide database vs live API
        reason: 'booking_steps_testing_all_time'
      };
      
      console.log(`📡 Making OPTIMIZED single API call for entire date range:`, requestBody);
      
      // 🎯 USE STANDARDIZED DATA FETCHER (loadAllTimeData)
      console.log('🎯 Using StandardizedDataFetcher for all-time data...');
      
      const response = await fetchReportDataUnified({
        dateRange: {
          start: startDate,
          end: endDate
        },
        clientId: selectedClient.id,
        platform: activeAdsProvider,
        forceFresh: false, // Use cached data for all-time reports (was causing rate limits)
        reason: 'all-time-standardized-cached',
        session
      });

      console.log(`✅ StandardizedDataFetcher all-time response:`, {
        success: response.success,
        source: response.debug?.source,
        cachePolicy: response.debug?.cachePolicy
      });

      if (response.success) {
        const data = response;
        console.log(`📊 Optimized all-time data result:`, {
          hasData: !!data,
          hasDataProperty: !!data.data,
          campaignsInData: data.data?.campaigns?.length || 0,
          campaignsDirect: data.data?.campaigns?.length || 0,
          dataKeys: Object.keys(data || {})
        });
        
        const allCampaigns = data.data?.campaigns || [];
        
        console.log(`📊 All-time data collection complete. Total campaigns found: ${allCampaigns.length}`);
        
        // Transform campaigns to match expected format
        const transformedCampaigns: Campaign[] = allCampaigns.map((campaign: any, index: number) => {
          // Parse conversion tracking data from actions array
          let click_to_call = 0;
          let ad_calls = 0;
          let email_contacts = 0;
          let reservations = 0;
          let reservation_value = 0;
          let booking_step_1 = 0;
          let booking_step_2 = 0;
          let booking_step_3 = 0;

          // ✅ CRITICAL FIX: Build action lookup to use omni_* as single source of truth
          // Meta API returns the SAME event under multiple action types (omni_*, fb_pixel_*, base names)
          // We must use ONLY omni_* variants to avoid double/triple counting!
          const actionMap = new Map<string, number>();
          const actionValueMap = new Map<string, number>();
          
          if (campaign.actions && Array.isArray(campaign.actions)) {
            campaign.actions.forEach((action: any) => {
              const actionType = (action.action_type || '').toLowerCase();
              const value = parseInt(action.value || '0');
              if (!isNaN(value) && value >= 0) {
                actionMap.set(actionType, (actionMap.get(actionType) || 0) + value);
              }
            });
          }
          
          if (campaign.action_values && Array.isArray(campaign.action_values)) {
            campaign.action_values.forEach((av: any) => {
              const actionType = (av.action_type || '').toLowerCase();
              const value = parseFloat(av.value || '0');
              if (!isNaN(value) && value >= 0) {
                actionValueMap.set(actionType, (actionValueMap.get(actionType) || 0) + value);
              }
            });
          }
          
          // 1-2. Kontakty: kliknięcia w numer / e-mail liczone ze zdarzeń PIKSELA (conversions[]),
          // połączenia z reklam (call ads) osobno. Konwersje niestandardowe nie są używane.
          const pixelContact = extractMetaContactFromConversions(campaign.conversions || []);
          click_to_call = pixelContact.click_to_call;
          email_contacts = pixelContact.email_contacts;
          ad_calls = selectMetaPhoneClicks(actionMap);
          
          // 3. Booking Step 1 (Search) - use ONLY omni_search
          booking_step_1 = actionMap.get('omni_search') || 
                          actionMap.get('offsite_conversion.fb_pixel_search') || 0;
          
          // 4. Rezerwacje (Purchase) - use ONLY omni_purchase ("zakupy w witrynie")
          reservations = actionMap.get('omni_purchase') || 
                        actionMap.get('offsite_conversion.fb_pixel_purchase') || 0;
          
          // 5. Booking Step 2 (View Content) - use ONLY omni_view_content
          booking_step_2 = actionMap.get('omni_view_content') || 
                          actionMap.get('offsite_conversion.fb_pixel_view_content') || 0;
          
          // 6. Booking Step 3 (Initiate Checkout) - use ONLY omni_initiated_checkout
          booking_step_3 = actionMap.get('omni_initiated_checkout') || 
                          actionMap.get('offsite_conversion.fb_pixel_initiate_checkout') || 0;
          
          // 7. Wartość rezerwacji - use ONLY omni_purchase value
          reservation_value = actionValueMap.get('omni_purchase') || 
                             actionValueMap.get('offsite_conversion.fb_pixel_purchase') || 0;

          return {
            id: campaign.campaign_id || `campaign-${index}`,
            campaign_id: campaign.campaign_id || '',
            campaign_name: campaign.campaign_name || campaign.campaignName || campaign.name || 'Unknown Campaign',
            spend: parseFloat(campaign.spend || '0'),
            impressions: parseInt(campaign.impressions || '0'),
            clicks: parseInt(campaign.clicks || '0'),
            conversions: parseInt(campaign.conversions || '0'),
            ctr: parseFloat(campaign.ctr || '0'),
            cpc: parseFloat(campaign.cpc || '0'),
            cpa: campaign.cpa ? parseFloat(campaign.cpa) : undefined,
            frequency: campaign.frequency ? parseFloat(campaign.frequency) : undefined,
            reach: campaign.reach ? parseInt(campaign.reach) : undefined,
            relevance_score: campaign.relevance_score ? parseFloat(campaign.relevance_score) : undefined,
            landing_page_view: campaign.landing_page_view ? parseInt(campaign.landing_page_view) : undefined,
            ad_type: campaign.ad_type || undefined,
            objective: campaign.objective || undefined,
            // Conversion tracking fields (parsed from actions)
            click_to_call,
            ad_calls,
            email_contacts,
            reservations,
            reservation_value,
            booking_step_1,
            booking_step_2,
            booking_step_3
          };
        });
        
        console.log(`📊 Transformed ${transformedCampaigns.length} campaigns for all-time view`);
        
        // Calculate totals for validation
        const totalSpend = transformedCampaigns.reduce((sum, campaign) => sum + campaign.spend, 0);
        const totalImpressions = transformedCampaigns.reduce((sum, campaign) => sum + campaign.impressions, 0);
        const totalClicks = transformedCampaigns.reduce((sum, campaign) => sum + campaign.clicks, 0);
        
        console.log(`📊 Aggregated totals: ${totalSpend.toFixed(2)} PLN, ${totalImpressions.toLocaleString()} impressions, ${totalClicks.toLocaleString()} clicks`);
        
        // Create the all-time report with improved validation
        const report: MonthlyReport | WeeklyReport = {
          id: 'all-time',
          date_range_start: startDate,
          date_range_end: endDate,
          generated_at: new Date().toISOString(),
          campaigns: transformedCampaigns
        };

        console.log('💾 Setting all-time report:', report);
        console.log('📊 Report details:', {
          id: report.id,
          date_range_start: report.date_range_start,
          date_range_end: report.date_range_end,
          campaignsCount: report.campaigns.length,
          totalSpend: totalSpend.toFixed(2),
          totalImpressions: totalImpressions.toLocaleString(),
          totalClicks: totalClicks.toLocaleString(),
          hasValidDates: !!(report.date_range_start && report.date_range_end)
        });
        
        // Validate that we have meaningful data
        if (transformedCampaigns.length === 0) {
          console.log('⚠️ No campaigns found in the date range - this might be normal if no campaigns were active');
        } else if (totalSpend === 0) {
          console.log('⚠️ Campaigns found but no spend data - this might indicate campaigns were paused or had no activity');
        } else {
          console.log('✅ Successfully loaded all-time data with meaningful spend information');
        }
        
        setReports(prev => {
          const newReports = { ...prev, 'all-time': report };
          console.log('💾 Updated reports state:', newReports);
          return newReports;
        });

      } else {
        console.log(`⚠️ Standardized fetch failed:`, response.debug?.reason);
        console.log(`❌ Error details:`, response.debug);
        
        // Fallback to empty report
        const emptyReport: MonthlyReport | WeeklyReport = {
          id: 'all-time',
          date_range_start: startDate,
          date_range_end: endDate,
          generated_at: new Date().toISOString(),
          campaigns: []
        };
        
        console.log('💾 Setting empty all-time report due to API failure');
        setReports(prev => ({ ...prev, 'all-time': emptyReport }));
      }

    } catch (error) {
      console.error('❌ Error loading all-time data:', error);
      
      // Show a more user-friendly error message with specific guidance
      let errorMessage = 'Failed to load all-time data';
      let errorDetails = '';
      
      if (error instanceof Error) {
        if (error.message.includes('Meta API Error')) {
          errorMessage = 'Meta API error: Unable to fetch campaign data';
          errorDetails = 'This might be due to token permissions, API limits, or no campaigns in the date range.';
        } else if (error.message.includes('timeout')) {
          errorMessage = 'Request timed out: Meta API is taking too long to respond';
          errorDetails = 'Please try again. If the problem persists, the date range might be too large.';
        } else if (error.message.includes('No access token')) {
          errorMessage = 'Authentication error: No access token available';
          errorDetails = 'Please refresh the page and try again.';
        } else {
          errorMessage = `Error: ${error.message}`;
          errorDetails = 'Please check your internet connection and try again.';
        }
      }
      
      console.log(`❌ Error details: ${errorMessage} - ${errorDetails}`);
      setError(`${errorMessage}. ${errorDetails}`);
      
      // Show empty report instead of completely failing
      const emptyReport: MonthlyReport | WeeklyReport = {
        id: 'all-time',
        date_range_start: '',
        date_range_end: '',
        generated_at: new Date().toISOString(),
        campaigns: []
      };
      
      console.log('💾 Setting empty all-time report due to error');
      setReports(prev => ({ ...prev, 'all-time': emptyReport }));
    } finally {
      loadingRef.current = false;
      setApiCallInProgress(false);
      setLoadingPeriod(null);
      setIsGeneratingAllTimeReport(false);
    }
  };

  // Load custom date range data
  const loadCustomDateData = async (startDate: string, endDate: string) => {
    if (!client) {
      console.log('⚠️ Client not loaded yet, cannot load custom date data');
      return;
    }

    console.log('📊 Loading custom date data:', { startDate, endDate });
    
    // Prevent duplicate calls
    if (loadingRef.current || apiCallInProgress) {
      console.log('⚠️ Already loading data, skipping duplicate call');
      return;
    }

    try {
      loadingRef.current = true;
      setApiCallInProgress(true);
      setLoadingPeriod('custom');
      setIsGeneratingCustomReport(true);
      
      // Get session for API calls
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) {
        throw new Error('No access token available');
      }

      const requestBody = {
        dateRange: {
          start: startDate,
          end: endDate
        },
        clientId: client.id
      };
      
      console.log('📡 Making custom date API call with request body:', requestBody);
      
      // Determine API endpoint based on active provider
      // 🎯 USE STANDARDIZED DATA FETCHER (loadCustomDateData)
      // 🔧 FORCE FRESH: Custom date ranges should always fetch fresh data from API
      console.log('🎯 Using StandardizedDataFetcher for custom date data with FORCE FRESH...');
      
      const data = await fetchReportDataUnified({
        dateRange: requestBody.dateRange,
        clientId: requestBody.clientId,
        platform: activeAdsProvider,
        forceFresh: true, // 🔧 Always force fresh API call for custom date ranges
        reason: 'custom-date-force-fresh-bypass-cache', // 🔧 Avoid 'standardized' to bypass cache routing
        session
      });

      if (!data.success) {
        throw new Error(data.debug?.reason || 'Failed to load custom date data');
      }
      const rawCampaigns = data.data?.campaigns || data.data?.campaigns || [];
      
      // 🔧 CRITICAL: Extract conversionMetrics from API response
      const apiConversionMetrics = data.data?.conversionMetrics || {};
      console.log('📊 API returned conversionMetrics:', apiConversionMetrics);
      
      const campaigns: Campaign[] = rawCampaigns.map((campaign: any, index: number) => {
        // Use already-parsed conversion tracking data from API response
        // The Meta API service already processes the actions and action_values
        const click_to_call = campaign.click_to_call || 0;
        const ad_calls = campaign.ad_calls || 0;
        const email_contacts = campaign.email_contacts || 0;
        const reservations = campaign.reservations || 0;
        const reservation_value = campaign.reservation_value || 0;
        const booking_step_1 = campaign.booking_step_1 || 0;
        const booking_step_2 = campaign.booking_step_2 || 0;
        const booking_step_3 = campaign.booking_step_3 || 0;
        // ✅ FIX: preserve conversion value fields (Meta: default to reservation_value)
        const conversion_value = campaign.conversion_value ?? reservation_value;
        const total_conversion_value = campaign.total_conversion_value ?? reservation_value;

        return {
          id: campaign.campaign_id || `campaign-${index}`,
          campaign_id: campaign.campaign_id || '',
          campaign_name: campaign.campaign_name || campaign.campaignName || campaign.name || 'Unknown Campaign',
          spend: parseFloat(campaign.spend || '0'),
          impressions: parseInt(campaign.impressions || '0'),
          clicks: parseInt(campaign.clicks || '0'),
          conversions: parseInt(campaign.conversions || '0'),
          ctr: parseFloat(campaign.ctr || '0'),
          cpc: parseFloat(campaign.cpc || '0'),
          cpa: campaign.cpa ? parseFloat(campaign.cpa) : undefined,
          frequency: campaign.frequency ? parseFloat(campaign.frequency) : undefined,
          reach: campaign.reach ? parseInt(campaign.reach) : undefined,
          relevance_score: campaign.relevance_score ? parseFloat(campaign.relevance_score) : undefined,
          landing_page_view: campaign.landing_page_view ? parseInt(campaign.landing_page_view) : undefined,
          ad_type: campaign.ad_type || undefined,
          objective: campaign.objective || undefined,
          // Conversion tracking fields (parsed from actions)
          click_to_call,
          ad_calls,
          email_contacts,
          reservations,
          reservation_value,
          booking_step_1,
          booking_step_2,
          booking_step_3,
          conversion_value,
          total_conversion_value
        };
      });
      
      // 🔧 CRITICAL FIX: Include conversionMetrics from API response
      const totalSpend = campaigns.reduce((sum, c) => sum + c.spend, 0);
      const report: MonthlyReport | WeeklyReport = {
        id: 'custom',
        date_range_start: startDate,
        date_range_end: endDate,
        generated_at: new Date().toISOString(),
        campaigns: campaigns,
        conversionMetrics: {
          click_to_call: apiConversionMetrics.click_to_call || 0,
          ad_calls: apiConversionMetrics.ad_calls || 0,
          email_contacts: apiConversionMetrics.email_contacts || 0,
          booking_step_1: apiConversionMetrics.booking_step_1 || 0,
          reservations: apiConversionMetrics.reservations || 0,
          reservation_value: apiConversionMetrics.reservation_value || 0,
          booking_step_2: apiConversionMetrics.booking_step_2 || 0,
          booking_step_3: apiConversionMetrics.booking_step_3 || 0,
          roas: apiConversionMetrics.roas || (totalSpend > 0 ? (apiConversionMetrics.reservation_value || 0) / totalSpend : 0),
          cost_per_reservation: apiConversionMetrics.cost_per_reservation || (apiConversionMetrics.reservations > 0 ? totalSpend / apiConversionMetrics.reservations : 0),
          reach: data.data?.stats?.reach || campaigns.reduce((sum, c) => sum + (c.reach || 0), 0),
          offline_reservations: apiConversionMetrics.offline_reservations || 0,
          offline_value: apiConversionMetrics.offline_value || 0
        }
      };

      console.log('💾 Setting custom date report:', report);
      setReports(prev => ({ ...prev, 'custom': report }));

    } catch (error) {
      console.error('❌ Error loading custom date data:', error);
      
      // Show a more user-friendly error message
      let errorMessage = 'Failed to load custom date data';
      if (error instanceof Error) {
        if (error.message.includes('Meta API Error')) {
          errorMessage = 'Meta API error: The date range might be too large or there might be no data for this period.';
        } else if (error.message.includes('timeout')) {
          errorMessage = 'Request timed out: The Meta API is taking too long to respond. Please try again.';
        } else {
          errorMessage = `Error: ${error.message}`;
        }
      }
      
      setError(errorMessage);
      
      // Show empty report instead of completely failing
      const emptyReport: MonthlyReport | WeeklyReport = {
        id: 'custom',
        date_range_start: startDate,
        date_range_end: endDate,
        generated_at: new Date().toISOString(),
        campaigns: []
      };
      
      console.log('💾 Setting empty custom report due to error');
      setReports(prev => ({ ...prev, 'custom': emptyReport }));
    } finally {
      loadingRef.current = false;
      setApiCallInProgress(false);
      setLoadingPeriod(null);
      setIsGeneratingCustomReport(false);
    }
  };

  // Generate custom report - triggers data fetch for Meta/Google Ads
  const generateCustomReport = async () => {
    if (!selectedClient) {
      setError('Proszę wybrać klienta przed generowaniem raportu');
      return;
    }

    if (!customDateRange.start || !customDateRange.end) {
      setError('Proszę wybrać datę początkową i końcową');
      return;
    }

    // Validate date range
    const startDate = new Date(customDateRange.start);
    const endDate = new Date(customDateRange.end);
    
    if (startDate > endDate) {
      setError('Data początkowa nie może być późniejsza niż data końcowa');
      return;
    }

    // Check Meta API limit (37 months)
    const maxPastDate = new Date();
    maxPastDate.setMonth(maxPastDate.getMonth() - 37);
    
    if (startDate < maxPastDate && activeAdsProvider === 'meta') {
      setError(`Meta API ogranicza dostęp do danych do ostatnich 37 miesięcy. Najwcześniejsza dostępna data: ${maxPastDate.toLocaleDateString('pl-PL')}`);
      return;
    }

    console.log('📊 Generating custom report:', {
      start: customDateRange.start,
      end: customDateRange.end,
      provider: activeAdsProvider,
      client: selectedClient.name
    });

    // Clear any existing error
    setError(null);

    // Load data using the same standardized method as other periods
    await loadCustomDateData(customDateRange.start, customDateRange.end);
  };

  // Get ISO week number
  const getWeekNumber = (date: Date) => {
    const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
    const dayNum = d.getUTCDay() || 7;
    d.setUTCDate(d.getUTCDate() + 4 - dayNum);
    const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
    return Math.ceil((((d.getTime() - yearStart.getTime()) / 86400000) + 1) / 7);
  };

  // Generate period options based on view type
  const generatePeriodOptions = (type: 'monthly' | 'weekly' | 'all-time' | 'custom') => {
    if (type === 'all-time' || type === 'custom') {
      return []; // No periods for all-time and custom
    }
    
    const periods: string[] = [];
    const currentDate = new Date();
    const limit = type === 'monthly' ? 24 : 52; // 2 years for monthly, 1 year for weekly
    
    console.log(`📅 Generating periods using actual current date: ${currentDate.toISOString().split('T')[0]}`);
    
    for (let i = 0; i < limit; i++) {
      let periodDate: Date;
      
      if (type === 'monthly') {
        // For monthly, go back from current month
        periodDate = new Date(currentDate.getFullYear(), currentDate.getMonth() - i, 1);
      } else {
        // For weekly, use proper ISO week calculation (standardized)
        // Instead of simple Monday-based weeks, use ISO week boundaries
        
        // Get current ISO week
        const currentWeekNumber = getWeekNumber(currentDate);
        const currentYear = currentDate.getFullYear();
        
        // Calculate the target week number (go back i weeks from current)
        let targetWeek = currentWeekNumber - i;
        let targetYear = currentYear;
        
        // Handle year boundaries (ISO weeks can span years)
        if (targetWeek <= 0) {
          targetYear = currentYear - 1;
          targetWeek = getWeeksInYear(targetYear) + targetWeek;
        }
        
        // Calculate the actual date for this ISO week
        periodDate = getISOWeekStartDate(targetYear, targetWeek);
        
        console.log(`📅 ISO Weekly period ${i}: targetYear=${targetYear}, targetWeek=${targetWeek}, periodDate=${periodDate.toISOString().split('T')[0]}`);
      }
      
      // Validate that the period is not in the future
      if (periodDate > currentDate) {
        console.log(`⚠️ Skipping future period: ${generatePeriodId(periodDate, type)}`);
        continue;
      }
      
      // 🔧 REALISTIC DATE VALIDATION: Skip periods outside reasonable historical limits
      // Use system date but validate against Meta API limits (37 months back)
      const maxPastDate = new Date(currentDate);
      maxPastDate.setMonth(maxPastDate.getMonth() - 37); // Meta API limit: 37 months back
      
      // Only skip periods that are too far in the past (beyond Meta API limits)
      if (periodDate < maxPastDate) {
        console.log(`⚠️ Skipping period too far in the past: ${generatePeriodId(periodDate, type)}`, {
          periodDate: periodDate.toISOString().split('T')[0],
          currentDate: currentDate.toISOString().split('T')[0],
          maxPastDate: maxPastDate.toISOString().split('T')[0]
        });
        continue;
      }
      
      const periodId = generatePeriodId(periodDate, type);
      periods.push(periodId);
      
      // Special logging for the first few periods (current and recent)
      if (i < 3) {
        console.log(`📅 Generated period ${i} (${type}): ${periodId} from date ${periodDate.toISOString().split('T')[0]}`);
      }
    }
    
    console.log(`📅 Generated ${periods.length} periods for ${type} view`);
    console.log(`📅 First 5 ${type} periods:`, periods.slice(0, 5));
    return periods;
  };

  // Load data for a specific period with explicit client data
  // 🔧 FIX: Added optional `platform` parameter to avoid stale closure issues when switching providers
  const loadPeriodDataWithClient = async (periodId: string, clientData: Client, forceClearCache: boolean = false, platform?: string, reason?: string) => {
    // 🔧 CRITICAL FIX: Use explicit platform if provided, otherwise use current state
    // This avoids stale closure issues when provider changes
    const effectivePlatform = platform || activeAdsProvider;
    const clearBlockedLoadingState = (layer: string) => {
      console.log(`🧹 Clearing loading state after blocked load (${layer})`, {
        periodId,
        effectivePlatform,
      });
      setLoadingPeriod(null);
      setApiCallInProgress(false);
      loadingRef.current = false;
    };
    
    console.log(`🔄 loadPeriodDataWithClient called:`, {
      periodId,
      clientId: clientData.id,
      forceClearCache,
      explicitPlatform: platform,
      effectivePlatform,
      stateAdsProvider: activeAdsProvider
    });
    
    console.log(`🎯 PLATFORM CHECK:`, {
      platform: effectivePlatform,
      willFetchMetaData: effectivePlatform === 'meta',
      willFetchGoogleData: effectivePlatform === 'google',
      expectedPhoneClicks: effectivePlatform === 'meta' ? 21 : 18,
      note: 'If you see 39, the platform filter is NOT being applied!'
    });
    
    // 🔧 FORCE CORRECT VIEW TYPE: Auto-fix view type mismatch to prevent January dates
    const detectedViewType = periodId.includes('-W') ? 'weekly' : 'monthly';
    if (viewType !== detectedViewType) {
      console.warn(`⚠️ VIEW TYPE MISMATCH: Period ${periodId} is ${detectedViewType} but current view is ${viewType}`);
      console.warn(`🔧 AUTO-FIXING: Switching to ${detectedViewType} view to prevent January dates`);
      
      // ✅ FIX: Force switch AND continue with data loading
      setViewType(detectedViewType);
      
      // ⚠️ CRITICAL: Update availablePeriods for the new view type
      const newPeriods = generatePeriodOptions(detectedViewType);
      setAvailablePeriods(newPeriods);
      
      // Don't return early - continue loading with corrected view type
      console.log(`✅ View type corrected: ${viewType} → ${detectedViewType}, continuing with data load`);
    }
    
    // 🔧 FIX: Use detectedViewType instead of viewType to avoid race condition
    const activeViewType = detectedViewType; // Always use detected type, not state (state updates async)
    
    console.log(`📊 Loading ${activeViewType} data for period: ${periodId} with explicit client`, { periodId, clientId: clientData.id, forceClearCache, effectivePlatform });
    
    // CRITICAL: Prevent ALL duplicate calls with multiple layers of protection
    // 🔧 FIX: Use effectivePlatform instead of activeAdsProvider for consistent key
    const callKey = `${periodId}-${effectivePlatform}-${clientData.id}`;
    
    // Layer 1: Check loading refs (but allow if forcing clear cache)
    if (!forceClearCache && (loadingRef.current || apiCallInProgress)) {
      console.log('🚫 BLOCKED: Already loading data (Layer 1)', {
        loadingRef: loadingRef.current,
        apiCallInProgress,
        periodId,
        effectivePlatform,
        forceClearCache
      });
      if (loadingPeriod === periodId) {
        clearBlockedLoadingState('Layer 1');
      }
      return;
    }
    
    // Layer 2: Check recent calls (prevent calls within 2 seconds, but allow if forcing clear cache)
    const now = Date.now();
    if (!(window as any).apiCallTracker) (window as any).apiCallTracker = {};
    
    if (!forceClearCache && (window as any).apiCallTracker[callKey] && (now - (window as any).apiCallTracker[callKey]) < 2000) {
      console.log('🚫 BLOCKED: Recent call detected (Layer 2)', { 
        periodId, 
        effectivePlatform,
        timeSinceLastCall: now - (window as any).apiCallTracker[callKey],
        forceClearCache
      });
      if (loadingPeriod === periodId) {
        clearBlockedLoadingState('Layer 2');
      }
      return;
    }
    
    // Layer 3: Check if we already have this data and it's not forced
    const existingReport = reports[periodId];
    if (!forceClearCache && existingReport && existingReport.campaigns && existingReport.campaigns.length > 0) {
      console.log('🚫 BLOCKED: Data already exists (Layer 3)', {
        periodId,
        campaignCount: existingReport.campaigns.length
      });
      if (loadingPeriod === periodId) {
        clearBlockedLoadingState('Layer 3');
      }
      return;
    }
    
    // Track this call immediately
    (window as any).apiCallTracker[callKey] = now;
    console.log('✅ ALLOWED: API call proceeding', { periodId, effectivePlatform, callKey });

    // Check if this is the current period (month or week)
    const isCurrentPeriod = (() => {
      if (activeViewType === 'monthly') {
        const [year, month] = periodId.split('-').map(Number);
        const currentDate = new Date();
        return year === currentDate.getFullYear() && month === (currentDate.getMonth() + 1);
      } else if (activeViewType === 'weekly') {
        return isCurrentWeekPeriod(periodId);
      }
      return false;
    })();

    // For previous periods, check if we already have this data
    // 🔧 DISABLED: Allow API calls for historical weeks to get fresh database data
    // if (!isCurrentPeriod && reports[periodId]) {
    //   console.log('✅ Data already loaded for previous period, skipping API call');
    //   return;
    // }

    if (isCurrentPeriod) {
      console.log(`🔄 Current ${activeViewType.slice(0, -2)} detected - using SMART CACHING system`);
      // Let smart caching handle current period data optimization
    } else {
      console.log(`📚 Previous ${activeViewType.slice(0, -2)} detected - will use stored data if available`);
    }

    // Check if this period is in the future (which won't have data)
    const [year, month] = periodId.split('-').map(Number);
    const periodDate = new Date(year || new Date().getFullYear(), (month || 1) - 1, 1);
    const currentDate = new Date();
    
    if (periodDate > currentDate) {
      console.log('⚠️ Period is in the future, showing empty data');
      const emptyReport: MonthlyReport | WeeklyReport = {
        id: periodId,
        date_range_start: periodDate.toISOString().split('T')[0] || '',
        date_range_end: new Date(year || new Date().getFullYear(), month || 1, 0).toISOString().split('T')[0] || '',
        generated_at: new Date().toISOString(),
        campaigns: []
      };
      setReports(prev => ({ ...prev, [periodId]: emptyReport }));
      return;
    }

    // 🔧 REALISTIC DATE VALIDATION: Prevent API calls for periods beyond realistic data range
    // Use system date but validate against reasonable historical limits
    const maxPastDate = new Date(currentDate);
    maxPastDate.setMonth(maxPastDate.getMonth() - 37); // Meta API limit: 37 months back
    
    // Only block periods that are too far in the past (beyond Meta API limits)
    if (periodDate < maxPastDate) {
      console.log('⚠️ Period is too far in the past (beyond Meta API limits), showing empty data', {
        periodId,
        periodDate: periodDate.toISOString().split('T')[0],
        currentDate: currentDate.toISOString().split('T')[0],
        maxPastDate: maxPastDate.toISOString().split('T')[0]
      });
      const emptyReport: MonthlyReport | WeeklyReport = {
        id: periodId,
        date_range_start: periodDate.toISOString().split('T')[0] || '',
        date_range_end: new Date(year || new Date().getFullYear(), month || 1, 0).toISOString().split('T')[0] || '',
        generated_at: new Date().toISOString(),
        campaigns: []
      };
      setReports(prev => ({ ...prev, [periodId]: emptyReport }));
      return;
    }

    // Declare date variables at function level
    let periodStartDate = '';
    let periodEndDate = '';

    try {
      loadingRef.current = true;
      setApiCallInProgress(true);
      setLoadingPeriod(periodId);
      setError(null);
      console.log(`📡 Loading data for ${activeViewType} period: ${periodId}`);
      console.log(`👤 Using explicit client:`, clientData);
      console.log(`🎯 Data source: ${isCurrentPeriod ? 'LIVE API (current period)' : 'API (previous period)'}`);
      
      // Get session for API calls
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) {
        throw new Error('No access token available');
      }

      let dateRange: { start: string; end: string };

      // 🔧 FIX: Use activeViewType (detected from periodId) instead of viewType state
      if (activeViewType === 'monthly') {
        // Parse month ID to get start and end dates
        const [year, month] = periodId.split('-').map(Number);
        
        // Check if this is the current month
        const currentDate = new Date();
        const isCurrentMonth = year === currentDate.getFullYear() && month === (currentDate.getMonth() + 1);
        
        // 🔧 FIX: Always use full month boundaries for consistency
        // The API will handle date validation and capping internally
        dateRange = getMonthBoundaries(year || new Date().getFullYear(), month || 1);
        
        console.log(`📅 Month date parsing (STANDARDIZED):`, {
          periodId,
          year,
          month,
          startDate: dateRange.start,
          endDate: dateRange.end,
          isCurrentMonth: isCurrentMonth,
          note: 'Using full month boundaries - API handles date validation'
        });
      } else {
        // Parse week ID to get start and end dates using standardized week calculation
        const [year, weekStr] = periodId.split('-W');
        const week = parseInt(weekStr || '1');
        const yearNum = parseInt(year || new Date().getFullYear().toString());
        
        // 🔧 FIX: Use standardized week calculation from week-utils
        const { parseWeekPeriodId } = await import('../../lib/week-utils');
        const weekInfo = parseWeekPeriodId(periodId);
        
        dateRange = {
          start: weekInfo.startDate,
          end: weekInfo.endDate
        };
        
        console.log(`📅 Standardized Week parsing for ${periodId}:`, {
          periodId,
          year: yearNum,
          week,
          dateRange,
          calculatedStart: dateRange.start,
          calculatedEnd: dateRange.end,
          calculationMethod: 'STANDARDIZED week-utils'
        });
      }
      
      // Use standardized date formatting
      periodStartDate = dateRange.start;
      periodEndDate = dateRange.end;
      
      console.log(`📅 Generated date range for ${periodId}: ${periodStartDate} to ${periodEndDate}`);
      
      // Fetch data from Meta API (current month always fresh, previous months may be cached)
      console.log(`📡 Fetching data from Meta API...`);
    
      // All clients now use real data - demo client logic removed for production deployment
      console.log(`🔍 Client ID: ${clientData?.id} - using real data`);
      if (false) { // Demo logic disabled for production
        console.log(`🎭 Demo client, skipping API call and showing demo data`);
        
        // Show demo data for demo client
        const demoCampaigns: Campaign[] = [
          {
            id: `demo-campaign-1-${periodId}`,
            campaign_id: 'demo-campaign-1',
            campaign_name: 'Summer Sale Campaign',
            spend: 2450.75,
            impressions: 125000,
            clicks: 3125,
            conversions: 156,
            ctr: 2.5,
            cpc: 0.78,
            cpa: 15.71,
            frequency: 2.34,
            reach: 53420,
            landing_page_view: 2845,
            ad_type: 'IMAGE',
            objective: 'CONVERSIONS'
          },
          {
            id: `demo-campaign-2-${periodId}`,
            campaign_id: 'demo-campaign-2',
            campaign_name: 'Brand Awareness Drive',
            spend: 1875.50,
            impressions: 98750,
            clicks: 2468,
            conversions: 89,
            ctr: 2.1,
            cpc: 0.76,
            cpa: 21.07,
            frequency: 1.89,
            reach: 52230,
            landing_page_view: 2156,
            ad_type: 'VIDEO',
            objective: 'LEAD_GENERATION'
          }
        ];

        const demoReport: MonthlyReport | WeeklyReport = {
          id: periodId,
          date_range_start: periodStartDate,
          date_range_end: periodEndDate,
          generated_at: new Date().toISOString(),
          campaigns: demoCampaigns
        };

        console.log('💾 Setting demo report in state:', demoReport);
        setReports(prev => {
          const newState = { ...prev, [periodId]: demoReport };
          console.log('💾 New reports state:', newState);
          return newState;
        });
        return;
      }
    
      // Make API call for the specific period
      const requestBody = {
        dateRange: {
          start: periodStartDate,
          end: periodEndDate
        },
        clientId: clientData.id, // Always send the client ID for real clients
        platform: effectivePlatform, // 🔧 FIX: Use effectivePlatform instead of state
        ...(forceClearCache && { 
          [effectivePlatform === 'google' ? 'forceRefresh' : 'forceFresh']: true 
        }) // Use correct force parameter based on provider
      };
      
      // 🚨 CRITICAL DEBUG: Verify what dates are being sent to API
      console.log('🚨 CRITICAL API REQUEST:', {
        periodId,
        viewType,
        periodStartDate,
        periodEndDate,
        requestBody,
        isWeekly: viewType === 'weekly',
        isCurrentPeriod,
        forceClearCache
      });
      
            // 🎯 DATA SOURCE DECISION DEBUG
      console.log('🎯 DATA SOURCE DECISION:', {
        periodId,
        isCurrentPeriod,
        viewType,
        forceClearCache,
        expectedSource: isCurrentPeriod ? 'SMART_CACHE' : 'DATABASE',
        reason: isCurrentPeriod ? 'Current period uses smart cache' : 'Historical period uses database'
      });
      
      console.log('📡 Making API call with request body:', requestBody);
      
      console.log('⏱️ Starting API call (no timeout - allowing full completion)...');
      
      // Add specific loading message for current vs historical periods
      if (isCurrentPeriod) {
        console.log(`📅 Current ${activeViewType.slice(0, -2)} detected - using smart cache (should be fast)`);
      } else {
        console.log(`📅 Previous ${activeViewType.slice(0, -2)} detected - using database (should be fast)`);
      }
      
      // 🎯 USE STANDARDIZED DATA FETCHER (loadPeriodDataWithClient)
      console.log('🎯 Using StandardizedDataFetcher for period data...', { effectivePlatform, forceClearCache });
      
      // ✅ DEBUG: Log refresh request details
      if (forceClearCache || reason?.includes('refresh')) {
        console.log('🔄 REFRESH REQUEST DETAILS:', {
          forceClearCache,
          reason,
          effectivePlatform,
          periodId,
          dateRange,
          note: 'This should bypass all caches and fetch live data'
        });
      }
      
      const response = await fetchReportDataUnified({
        dateRange,
        clientId: clientData.id,
        platform: effectivePlatform, // 🔧 FIX: Use effectivePlatform to avoid stale closure
        forceFresh: forceClearCache,
        reason: reason || `period-${periodId}-standardized-${effectivePlatform}`, // ✅ Use provided reason or default
        session
      });
      
      console.log('✅ StandardizedDataFetcher completed, processing response...');

      console.log('✅ StandardizedDataFetcher response:', {
        success: response.success,
        source: response.debug?.source,
        cachePolicy: response.debug?.cachePolicy,
        statsTotalConversions: response.data?.stats?.totalConversions,
        note: 'For Google Ads, this should be 52 for Havet January 2026'
      });

      if (!response.success) {
        const errorReason = response.debug?.reason || 'Unknown error';
        console.error(`❌ StandardizedDataFetcher failed for ${periodId}:`, errorReason);
        
        // Show error message
        setError(`Failed to load ${effectivePlatform} data for ${periodId}: ${errorReason}`);
        
        // Add empty period if fetch fails
        const emptyReport: MonthlyReport | WeeklyReport = {
          id: periodId,
          date_range_start: periodStartDate,
          date_range_end: periodEndDate,
          generated_at: new Date().toISOString(),
          campaigns: []
        };

        console.log(`💾 Setting empty report for failed ${periodId}:`, emptyReport);
        setReports(prev => ({ ...prev, [periodId]: emptyReport }));
        setLoadingPeriod(null); // Clear loading after setting empty state
        return;
      }

      const data = response; // fetchReportDataUnified already returns processed data
      console.log(`✅ StandardizedDataFetcher successful for ${periodId}:`, data);
      console.log(`🎯 STANDARDIZED DATA received for ${periodId}`);
        
        // 🔧 DEBUG: Check if API returned empty campaigns despite cache having data
      const apiCampaigns = data.data?.campaigns || data.data?.campaigns || [];
        console.log(`🔍 API RESPONSE ANALYSIS:`, {
          periodId,
          apiSuccess: data.success,
          apiCampaignCount: apiCampaigns.length,
        apiFromCache: 'standardized-fetch',
        apiDateRange: 'standardized-fetch',
          expectedCacheData: '11 campaigns, 1723.33 PLN (from audit)',
          possibleIssue: apiCampaigns.length === 0 ? 'API not returning cached data properly' : 'API data looks good'
        });
        
        // 🚨 CRITICAL DEBUG: Check what the API actually returned
        console.log(`🚨 CRITICAL API RESPONSE:`, {
          periodId,
          effectivePlatform,
          responseSuccess: data.success,
        apiDateRange: 'standardized-fetch',
        apiFromCache: 'standardized-fetch',
        apiLastUpdated: 'standardized-fetch',
        apiSource: data.debug?.source || 'standardized-fetch',
        campaignsCount: data.data?.campaigns?.length || data.data?.campaigns?.length || 0,
          totalSpend: data.data?.stats?.totalSpend || 'not available',
          isCurrentPeriod: isCurrentPeriod,
        hasError: !data.success,
        errorMessage: data.debug?.reason || 'none'
        });
        
        // 🔍 GOOGLE ADS SPECIFIC DEBUG
        if (effectivePlatform === 'google') {
          console.log('🔍 GOOGLE ADS SPECIFIC DEBUG:', {
          success: data.success,
          source: data.debug?.source,
          cachePolicy: data.debug?.cachePolicy,
            hasDataProperty: !!data.data,
            dataKeys: data.data ? Object.keys(data.data) : [],
            campaignsInData: data.data?.campaigns?.length || 0,
            statsInData: data.data?.stats ? Object.keys(data.data.stats) : [],
            totalSpendInStats: data.data?.stats?.totalSpend
          });
        }
        
        console.log(`📊 Raw API response structure:`, {
          hasSuccess: !!data.success,
          hasData: !!data.data,
          dataKeys: data.data ? Object.keys(data.data) : [],
          campaignsInData: data.data?.campaigns?.length || 0,
        isPartialData: false,
        hasTimeoutError: false
      });

      // Transform API response to our report format  
      const rawCampaigns = data.data?.campaigns || [];
      console.log(`📊 Campaigns count: ${rawCampaigns.length}`);
      
      // 🔍 DEBUG: Log campaign field names
      if (rawCampaigns.length > 0) {
        console.log(`🔍 RAW CAMPAIGN FIELDS DEBUG:`, {
          firstCampaignKeys: Object.keys(rawCampaigns[0]),
          campaignName: rawCampaigns[0]?.campaignName,
          campaign_name: rawCampaigns[0]?.campaign_name,
          name: rawCampaigns[0]?.name,
          fullFirstCampaign: rawCampaigns[0]
        });
      }
      
      console.log(`📊 Data structure:`, {
        hasData: !!data,
        hasCampaigns: !!rawCampaigns,
        campaignsLength: rawCampaigns.length || 0,
        dataKeys: Object.keys(data || {})
      });
      
      console.log(`📊 Processing campaigns:`, {
        hasData: !!data,
        hasDataProperty: !!data.data,
        campaignsFromData: data.data?.campaigns?.length || 0,
        rawCampaigns: rawCampaigns.length
      });
      
      // 🔍 DEBUG: Check raw campaign data structure
      if (rawCampaigns.length > 0) {
        console.log(`🔍 RAW CAMPAIGN DATA DEBUG - Sample from API:`, {
          campaignName: rawCampaigns[0]?.campaign_name,
          spend: rawCampaigns[0]?.spend,
          click_to_call: rawCampaigns[0]?.click_to_call,
          email_contacts: rawCampaigns[0]?.email_contacts,
          booking_step_1: rawCampaigns[0]?.booking_step_1,
          reservations: rawCampaigns[0]?.reservations,
          reservation_value: rawCampaigns[0]?.reservation_value,
          booking_step_2: rawCampaigns[0]?.booking_step_2,
          booking_step_3: rawCampaigns[0]?.booking_step_3,
          allKeys: Object.keys(rawCampaigns[0] || {})
        });
      }
      
      // 🔧 ENHANCED: Check if we have conversionMetrics from the enhanced API
      const hasEnhancedConversionMetrics = !!data.data?.conversionMetrics;
      const enhancedConversionMetrics = data.data?.conversionMetrics;
      
      console.log(`🔧 Enhanced conversion metrics check:`, {
        hasEnhancedConversionMetrics,
        enhancedConversionMetrics: enhancedConversionMetrics ? Object.keys(enhancedConversionMetrics) : 'none',
        source: data.debug?.source || 'unknown'
      });
      
      // Transform campaigns to match frontend interface
      const campaigns: Campaign[] = rawCampaigns.map((campaign: any, index: number) => {
        // 🔧 FIXED: Always use campaign-level data, enhanced metrics are applied separately
        // The bug was applying enhanced totals to EACH campaign instead of using them as totals
        const click_to_call = campaign.click_to_call || 0;
        const ad_calls = campaign.ad_calls || 0;
        const email_contacts = campaign.email_contacts || 0;
        const reservations = campaign.reservations || 0;
        const reservation_value = campaign.reservation_value || 0;
        const booking_step_1 = campaign.booking_step_1 || 0;
        const booking_step_2 = campaign.booking_step_2 || 0;
        const booking_step_3 = campaign.booking_step_3 || 0;
        // ✅ FIX: preserve conversion value fields — the funnel's fallback sums
        // campaigns[].total_conversion_value, so dropping them rendered 0,00 zł
        // for historical periods (Meta: default to reservation_value)
        const conversion_value = campaign.conversion_value ?? reservation_value;
        const total_conversion_value = campaign.total_conversion_value ?? reservation_value;

        return {
          id: campaign.campaign_id || campaign.campaignId || `campaign-${index}`,
          campaign_id: campaign.campaign_id || campaign.campaignId || '',
          campaign_name: campaign.campaign_name || campaign.campaignName || campaign.name || 'Unknown Campaign',
          spend: parseFloat(campaign.spend || '0'),
          impressions: parseInt(campaign.impressions || '0'),
          clicks: parseInt(campaign.clicks || '0'),
          conversions: parseInt(campaign.conversions || '0'),
          ctr: parseFloat(campaign.ctr || '0'),
          cpc: parseFloat(campaign.cpc || '0'),
          cpa: campaign.cpa ? parseFloat(campaign.cpa) : undefined,
          frequency: campaign.frequency ? parseFloat(campaign.frequency) : undefined,
          reach: campaign.reach ? parseInt(campaign.reach) : undefined,
          relevance_score: campaign.relevance_score ? parseFloat(campaign.relevance_score) : undefined,
          landing_page_view: campaign.landing_page_view ? parseInt(campaign.landing_page_view) : undefined,
          ad_type: campaign.ad_type || undefined,
          objective: campaign.objective || undefined,
          // Conversion tracking fields (parsed from actions)
          click_to_call,
          ad_calls,
          email_contacts,
          reservations,
          reservation_value,
          booking_step_1,
          booking_step_2,
          booking_step_3,
          conversion_value,
          total_conversion_value
        };
      });
      
      console.log(`📊 Transformed campaigns:`, campaigns.length, 'campaigns');
      
      // 🔧 ENHANCED: Log conversion metrics summary
      if (hasEnhancedConversionMetrics && enhancedConversionMetrics) {
        console.log(`🔧 ENHANCED CONVERSION METRICS SUMMARY:`, {
          reservations: enhancedConversionMetrics.reservations || 0,
          reservation_value: enhancedConversionMetrics.reservation_value || 0,
          booking_step_1: enhancedConversionMetrics.booking_step_1 || 0,
          booking_step_2: enhancedConversionMetrics.booking_step_2 || 0,
          booking_step_3: enhancedConversionMetrics.booking_step_3 || 0,
          source: data.debug?.source || 'unknown'
        });
      }
      
      if (campaigns.length > 0) {
        console.log(`📊 Sample campaign:`, campaigns[0]);
        console.log(`🔍 CONVERSION DATA DEBUG - Sample campaign:`, {
          campaignName: campaigns[0]?.campaign_name,
          click_to_call: campaigns[0]?.click_to_call,
          email_contacts: campaigns[0]?.email_contacts,
          booking_step_1: campaigns[0]?.booking_step_1,
          reservations: campaigns[0]?.reservations,
          reservation_value: campaigns[0]?.reservation_value,
          booking_step_2: campaigns[0]?.booking_step_2,
          booking_step_3: campaigns[0]?.booking_step_3
        });
        
        // 🔍 DATA FRESHNESS AUDIT
        console.log(`🕐 DATA FRESHNESS AUDIT:`, {
          dataSource: data.debug?.source || 'unknown',
          generatedAt: new Date().toISOString(),
          isFromCache: false,
          cacheAge: 'standardized-fetch',
          totalCampaigns: campaigns.length,
          totalSpend: campaigns.reduce((sum, c) => sum + c.spend, 0),
          dateRange: `${periodStartDate} to ${periodEndDate}`,
          isCurrentWeek: (() => {
            const currentDate = new Date();
            const currentYear = currentDate.getFullYear();
            const currentWeekNumber = getWeekNumber(currentDate);
            const currentWeekId = `${currentYear}-W${currentWeekNumber}`;
            return periodId === currentWeekId;
          })(),
          shouldBeFreshData: (() => {
            const currentDate = new Date();
            const currentYear = currentDate.getFullYear();
            const currentWeekNumber = getWeekNumber(currentDate);
            const currentWeekId = `${currentYear}-W${currentWeekNumber}`;
            return periodId === currentWeekId ? 'YES - Current week' : 'NO - Historical';
          })()
        });
      }
      
      // 🚨 FIX: For weekly reports, ALWAYS use the calculated dates, not API response dates
      // The API might return wrong date ranges for weekly data
      let correctStartDate, correctEndDate;
      
      if (viewType === 'weekly') {
        // For weekly reports, use the calculated dates from the period parsing
        correctStartDate = periodStartDate;
        correctEndDate = periodEndDate;
        console.log(`🔧 WEEKLY OVERRIDE: Using calculated dates for ${periodId}`, {
          calculatedStart: periodStartDate,
          calculatedEnd: periodEndDate,
          reason: 'Weekly reports must use exact week boundaries',
          spend: campaigns.reduce((sum, c) => sum + c.spend, 0),
          campaignCount: campaigns.length
        });
      } else {
        // For monthly reports, use the period dates (StandardizedDataFetcher doesn't return dateRange)
        correctStartDate = periodStartDate;
        correctEndDate = periodEndDate;
      }
      
      console.log(`🔧 REPORT OBJECT FIX:`, {
        periodId,
        originalStart: periodStartDate,
        originalEnd: periodEndDate,
        usingStart: correctStartDate,
        usingEnd: correctEndDate,
        viewType: viewType,
        dateSource: viewType === 'weekly' ? 'calculated' : 'api_or_calculated'
      });
      
      // ✅ DEBUG: Log stats before creating report
      if (effectivePlatform === 'google' && data.data?.stats) {
        console.log('🎯 GOOGLE ADS STATS FROM API:', {
          totalConversions: data.data.stats.totalConversions,
          totalSpend: data.data.stats.totalSpend,
          totalClicks: data.data.stats.totalClicks,
          source: data.debug?.source,
          note: 'This should be 52 for Havet January 2026'
        });
      }
      
      const report: MonthlyReport | WeeklyReport = {
        id: periodId,
        date_range_start: correctStartDate,
        date_range_end: correctEndDate,
        generated_at: new Date().toISOString(),
        campaigns: campaigns,
        conversionMetrics: {
          ...data.data?.conversionMetrics,
          reach: 0,
          offline_reservations: 0,
          offline_value: 0
        },
        // ✅ FIX: Store stats for Google Ads conversions (use stats.totalConversions instead of summing campaign.conversions)
        // ✅ CRITICAL: Preserve undefined for averageCtr/averageCpc so components can check for existence (including 0)
        stats: data.data?.stats ? {
          totalSpend: data.data.stats.totalSpend || 0,
          totalImpressions: data.data.stats.totalImpressions || 0,
          totalClicks: data.data.stats.totalClicks || 0,
          totalConversions: data.data.stats.totalConversions || 0, // ✅ For Google Ads: this is metrics.conversions
          // ✅ Preserve API values as-is (including 0) so components can check for existence
          averageCtr: data.data.stats.averageCtr !== undefined && data.data.stats.averageCtr !== null ? data.data.stats.averageCtr : undefined,
          averageCpc: data.data.stats.averageCpc !== undefined && data.data.stats.averageCpc !== null ? data.data.stats.averageCpc : undefined
        } : undefined,
        campaignDataAvailable: data.data?.campaignDataAvailable,
        // 🔧 FIX: Include Google Ads tables data to avoid duplicate API calls
        googleAdsTables: data.data?.googleAdsTables || null
      };
      
      // ✅ DEBUG: Log report stats after creation
      if (effectivePlatform === 'google' && report.stats) {
        console.log('🎯 GOOGLE ADS REPORT STATS:', {
          totalConversions: report.stats.totalConversions,
          note: 'This value will be used for Konwersje display'
        });
      }

      console.log(`💾 Setting successful report for ${periodId}:`, report);
      console.log(`💾 Report campaigns count:`, report.campaigns.length);
      console.log(`💾 Report conversionMetrics:`, report.conversionMetrics);
      console.log(`💾 Report googleAdsTables:`, !!report.googleAdsTables);
      console.log(`🔍 PHONE CLICKS DEBUG:`, {
        periodId,
        platform: effectivePlatform,
        conversionMetrics_click_to_call: report.conversionMetrics?.click_to_call,
        campaigns_length: report.campaigns.length,
        aggregated_from_campaigns: report.campaigns.reduce((sum, c) => sum + (c.click_to_call || 0), 0),
        expectedValue: effectivePlatform === 'meta' ? 21 : 18,
        actualValue: report.conversionMetrics?.click_to_call,
        isCorrect: report.conversionMetrics?.click_to_call === (effectivePlatform === 'meta' ? 21 : 18),
        BUG: report.conversionMetrics?.click_to_call === 39 ? '❌ RETURNING COMBINED DATA!' : 'OK'
      });
      if (report.campaigns.length > 0) {
        console.log(`💾 Sample campaign:`, report.campaigns[0]);
      }
      console.log(`🎯 ${isCurrentPeriod ? 'LIVE API DATA' : 'API DATA'} set for ${periodId} with ${campaigns.length} campaigns`);
      
      // 🔧 FIX: Set reports AND clear loading in same state update batch
      // This prevents the "Brak danych" flash between loading and data display
      setReports(prev => {
        const newState = { ...prev, [periodId]: report };
        console.log('💾 Updated reports state:', {
          periodId,
          totalReports: Object.keys(newState).length,
          allPeriods: Object.keys(newState),
          dataSource: isCurrentPeriod ? 'LIVE API' : 'API',
          selectedPeriodData: newState[periodId]?.campaigns?.length || 0
        });
        return newState;
      });
      
      // 🔧 FIX: Clear loading state IMMEDIATELY after setReports (same tick)
      // This ensures React batches both updates together
      setLoadingPeriod(null);
      setError(null);
      console.log('✅ Data loaded and loading state cleared for:', periodId);
      
    } catch (error) {
      console.error(`❌ Error loading ${activeViewType} data for ${periodId}:`, error);
      
      // Check if this is current month
      const isCurrentMonth = (() => {
        if (activeViewType === 'monthly') {
          const [year, month] = periodId.split('-').map(Number);
          const currentDate = new Date();
          return year === currentDate.getFullYear() && month === (currentDate.getMonth() + 1);
        }
        return false;
      })();
      
      // Check if it's a timeout error
      if (error instanceof Error && error.message.includes('timeout')) {
        setError(`API request timed out for ${periodId}. This might be due to Meta API being slow or the date range having no data. Please try again or select a different period.`);
      }
      
      if (isCurrentMonth) {
        // For current month, provide better error handling and retry option
        console.log('🔄 Current month API failed - providing retry option');
        const emptyReport: MonthlyReport | WeeklyReport = {
          id: periodId,
          date_range_start: periodStartDate || '',
          date_range_end: periodEndDate || '',
          generated_at: new Date().toISOString(),
          campaigns: []
        };

        console.log('💾 Setting empty report for current month API failure:', emptyReport);
        setReports(prev => ({ ...prev, [periodId]: emptyReport }));
        setLoadingPeriod(null); // Clear loading after setting error state
        
        const errorMessage = error instanceof Error ? error.message : 'Unknown error';
        if (errorMessage.includes('timeout')) {
          setError(`Current month data loading timed out. This can happen with live Meta API calls. Please try refreshing the page or contact support if the issue persists.`);
        } else {
          setError(`API Error for current month: ${errorMessage}. Please try again or contact support.`);
        }
      } else {
        // ❌ REMOVED: No more mockup fallback data!
        // For previous periods, show empty state with clear message
        console.log('⚠️ Previous period API failed - showing empty state (NO MOCKUP DATA)');
        
        // Create empty report structure (no fake campaigns)
        const emptyReport: MonthlyReport | WeeklyReport = {
          id: periodId,
          date_range_start: periodStartDate || '',
          date_range_end: periodEndDate || '',
          generated_at: new Date().toISOString(),
          campaigns: [] // Empty - no fake data
        };

        console.log('💾 Setting empty report for previous period:', { periodId, reason: 'No data in database - run background collection' });
        setReports(prev => ({ ...prev, [periodId]: emptyReport }));
        setLoadingPeriod(null);
        
        const errorMessage = error instanceof Error ? error.message : 'Unknown error';
        setError(`No data available for ${periodId}. Historical data needs to be collected. (${errorMessage})`);
      }
    } finally {
      // 🔧 FIX: Only reset refs and API state, NOT loading period
      // Loading period is cleared in try block (success) or catch block (error)
      loadingRef.current = false;
      setApiCallInProgress(false);
      // Note: setLoadingPeriod is handled in try/catch blocks to ensure proper batching
    }
  };

  // Load data for a specific period
  const loadPeriodData = async (periodId: string) => {
    console.log(`📊 Loading ${viewType} data for period: ${periodId}`, { periodId, client: selectedClient?.id });
    
    // Guard: Ensure selectedClient is loaded before making API calls
    if (!selectedClient || !selectedClient.id) {
      console.warn('⚠️ Selected client not loaded yet, skipping API call');
      return;
    }

    // Use the explicit client function to avoid race conditions
    await loadPeriodDataWithClient(periodId, selectedClient);
  };

  // Load data for a specific period with cache clearing (removed to fix ESLint)

    // Dev function to generate fresh report bypassing cache - uses EXACTLY the same logic as loadPeriodDataWithClient
  const generateDevReport = async () => {
    if (!selectedClient) {
      console.log('⚠️ Selected client not loaded yet, cannot generate dev report');
      return;
    }

    console.log('🔧 DEV: Generating fresh report bypassing cache for client:', selectedClient.name);
    
    // Prevent duplicate calls
    if (loadingRef.current || apiCallInProgress) {
      console.log('⚠️ Already loading data, skipping duplicate dev call');
      return;
    }

    // Use the exact same logic as loadPeriodDataWithClient but with forceFresh: true
    if (viewType === 'all-time') {
      // For all-time, use the same logic as loadAllTimeData
      console.log('🔧 DEV: Using all-time logic with force fresh');
      await loadAllTimeData();
    } else if (viewType === 'custom') {
      // For custom, use the same logic as loadCustomDateData
      if (!customDateRange.start || !customDateRange.end) {
        setError('Proszę wybrać zakres dat dla raportu deweloperskiego');
        return;
      }
      console.log('🔧 DEV: Using custom date logic with force fresh');
      await loadCustomDateData(customDateRange.start, customDateRange.end);
    } else {
      // For monthly/weekly, use the same logic as loadPeriodDataWithClient
      if (!selectedPeriod) {
        setError('Proszę wybrać okres dla raportu deweloperskiego');
        return;
      }
      
      console.log('🔧 DEV: Using period logic with force fresh for period:', selectedPeriod);
      
      // Use the exact same logic as loadPeriodDataWithClient but with forceFresh: true
      const loadPeriodDataWithClientDev = async (periodId: string, clientData: Client) => {
        console.log(`🔧 DEV: Loading ${viewType} data for period: ${periodId} with force fresh`, { periodId, clientId: clientData.id });
        
        // Prevent duplicate calls
        if (loadingRef.current || apiCallInProgress) {
          console.log('⚠️ Already loading data, skipping duplicate dev call');
          return;
        }

        // Note: isCurrentMonth logic removed as it was unused

        // Check if this period is in the future (same logic as original)
        const [year, month] = periodId.split('-').map(Number);
        const periodDate = new Date(year || new Date().getFullYear(), (month || 1) - 1, 1);
        const currentDate = new Date();
        
        if (periodDate > currentDate) {
          console.log('⚠️ Period is in the future, showing empty data');
          const emptyReport: MonthlyReport | WeeklyReport = {
            id: periodId,
            date_range_start: periodDate.toISOString().split('T')[0] || '',
            date_range_end: new Date(year || new Date().getFullYear(), month || 1, 0).toISOString().split('T')[0] || '',
            generated_at: new Date().toISOString(),
            campaigns: []
          };
          setReports(prev => ({ ...prev, [periodId]: emptyReport }));
          return;
        }

        // 🔧 REALISTIC DATE VALIDATION: Prevent API calls for periods beyond realistic data range (DEV)
        // Use system date but validate against reasonable historical limits
        const maxPastDate = new Date(currentDate);
        maxPastDate.setMonth(maxPastDate.getMonth() - 37); // Meta API limit: 37 months back
        
        // Only block periods that are too far in the past (beyond Meta API limits)
        if (periodDate < maxPastDate) {
          console.log('🔧 DEV: Period is too far in the past (beyond Meta API limits), showing empty data', {
            periodId,
            periodDate: periodDate.toISOString().split('T')[0],
            currentDate: currentDate.toISOString().split('T')[0],
            maxPastDate: maxPastDate.toISOString().split('T')[0]
          });
          const emptyReport: MonthlyReport | WeeklyReport = {
            id: periodId,
            date_range_start: periodDate.toISOString().split('T')[0] || '',
            date_range_end: new Date(year || new Date().getFullYear(), month || 1, 0).toISOString().split('T')[0] || '',
            generated_at: new Date().toISOString(),
            campaigns: []
          };
          setReports(prev => ({ ...prev, [periodId]: emptyReport }));
          return;
        }

        // Declare date variables at function level (same as original)
        let periodStartDate = '';
        let periodEndDate = '';

        try {
          loadingRef.current = true;
          setApiCallInProgress(true);
          setIsGeneratingDevReport(true);
          setError(null);
          setLoadingPeriod(periodId);
          console.log(`🔧 DEV: Loading data for ${viewType} period: ${periodId}`);
          console.log(`👤 Using explicit client:`, clientData);
          console.log(`🎯 Data source: DEV FRESH API (bypassing cache)`);
          
          // Get session for API calls
          const { data: { session } } = await supabase.auth.getSession();
          if (!session?.access_token) {
            throw new Error('No access token available');
          }

          let dateRange: { start: string; end: string };

          if (viewType === 'monthly') {
            // Parse month ID to get start and end dates (EXACTLY same logic as original)
            const [year, month] = periodId.split('-').map(Number);
            
            // Check if this is the current month (same logic as original)
            const currentDate = new Date();
            const isCurrentMonth = year === currentDate.getFullYear() && month === (currentDate.getMonth() + 1);
            
            if (isCurrentMonth) {
              // 🔧 FIX: For current month, cap end date to today to avoid future date API errors
              const monthBoundaries = getMonthBoundaries(year || new Date().getFullYear(), month || 1);
              const todayISO = new Date().toISOString().split('T')[0];
              const today: string = todayISO || new Date().toISOString().substring(0, 10); // Ensure string type
              
              dateRange = {
                start: monthBoundaries.start,
                end: today // Cap to today to avoid "future date" API errors (e.g., Sept 1-8 if today is Sept 8)
              };
              
              console.log(`🔧 DEV: Current month date parsing (FIXED):`, {
                periodId,
                year,
                month,
                startDate: dateRange.start,
                endDate: dateRange.end,
                isCurrentMonth: true,
                note: 'Capped end date to today to avoid future date API errors'
              });
            } else {
              // For past months: use the full month boundaries
              dateRange = getMonthBoundaries(year || new Date().getFullYear(), month || 1);
              
              console.log(`🔧 DEV: Past month date parsing:`, {
                periodId,
                year,
                month,
                startDate: dateRange.start,
                endDate: dateRange.end,
                isCurrentMonth: false,
                note: 'Using full month boundaries for past months'
              });
            }
          } else {
            // Parse week ID to get start and end dates using proper ISO week calculation (same logic as original)
            const [year, weekStr] = periodId.split('-W');
            const week = parseInt(weekStr || '1');
            
            // Proper ISO week calculation - find the start date of the given ISO week
            const yearNum = parseInt(year || new Date().getFullYear().toString());
            
            // January 4th is always in week 1 of the ISO year
            const jan4 = new Date(yearNum, 0, 4);
            
            // Find the Monday of week 1
            const startOfWeek1 = new Date(jan4);
            startOfWeek1.setDate(jan4.getDate() - ((jan4.getDay() + 6) % 7));
            
            // Calculate the start date of the target week
            const weekStartDate = new Date(startOfWeek1);
            weekStartDate.setDate(startOfWeek1.getDate() + (week - 1) * 7);
            
            dateRange = getWeekBoundaries(weekStartDate);
            
            console.log(`🔧 DEV: ISO Week parsing for ${periodId}:`, {
              periodId,
              year: yearNum,
              week,
              jan4: jan4.toISOString().split('T')[0],
              startOfWeek1: startOfWeek1.toISOString().split('T')[0],
              weekStartDate: weekStartDate.toISOString().split('T')[0],
              dateRange
            });
          }
          
          // Use standardized date formatting (same logic as original)
          periodStartDate = dateRange.start;
          periodEndDate = dateRange.end;
          
          console.log(`🔧 DEV: Generated date range for ${periodId}: ${periodStartDate} to ${periodEndDate}`);
          
          // Fetch data with smart routing - current periods from API, historical from database
          console.log(`🔧 DEV: Fetching data with smart routing (current: API, historical: database)...`);
        
          // All clients now use real data - demo client logic removed for production deployment
          console.log(`🔍 Client ID: ${clientData?.id} - using real data`);
          if (false) { // Demo logic disabled for production
            console.log(`🎭 Demo client, skipping API call and showing demo data`);
            
            // Show demo data for demo client (same logic as original)
            const demoCampaigns: Campaign[] = [
              {
                id: `demo-campaign-1-${periodId}`,
                campaign_id: 'demo-campaign-1',
                campaign_name: 'Summer Sale Campaign',
                spend: 2450.75,
                impressions: 125000,
                clicks: 3125,
                conversions: 156,
                ctr: 2.5,
                cpc: 0.78,
                cpa: 15.71,
                frequency: 2.34,
                reach: 53420,
                landing_page_view: 2845,
                ad_type: 'IMAGE',
                objective: 'CONVERSIONS'
              },
              {
                id: `demo-campaign-2-${periodId}`,
                campaign_id: 'demo-campaign-2',
                campaign_name: 'Brand Awareness Drive',
                spend: 1875.50,
                impressions: 98750,
                clicks: 2468,
                conversions: 89,
                ctr: 2.1,
                cpc: 0.76,
                cpa: 21.07,
                frequency: 1.89,
                reach: 52230,
                landing_page_view: 2156,
                ad_type: 'VIDEO',
                objective: 'LEAD_GENERATION'
              }
            ];

            const demoReport: MonthlyReport | WeeklyReport = {
              id: periodId,
              date_range_start: periodStartDate,
              date_range_end: periodEndDate,
              generated_at: new Date().toISOString(),
              campaigns: demoCampaigns
            };

            console.log('💾 Setting demo report in state:', demoReport);
            setReports(prev => {
              const newState = { ...prev, [periodId]: demoReport };
              console.log('💾 New reports state:', newState);
              return newState;
            });
            return;
          }
        
          // Make API call for the specific period - FIXED: Respect database for historical periods
          // Check if this is the current period (month or week)
          const isCurrentPeriod = (() => {
            if (viewType === 'monthly') {
              const [year, month] = periodId.split('-').map(Number);
              const currentDate = new Date();
              return year === currentDate.getFullYear() && month === (currentDate.getMonth() + 1);
            } else if (viewType === 'weekly') {
              return isCurrentWeekPeriod(periodId);
            }
            return false;
          })();
          
          const requestBody = {
            dateRange: {
              start: periodStartDate,
              end: periodEndDate
            },
            clientId: clientData.id, // Always send the client ID for real clients
            // FIXED: Let smart routing decide database vs live API based on data availability
            // ...(isCurrentPeriod && { forceFresh: true }) // REMOVED: Causing live API calls for August 2025
          };
          console.log('🔧 DEV: Making API call with smart routing:', {
            ...requestBody,
            isCurrentPeriod,
            willForceFresh: isCurrentPeriod,
            expectedSource: isCurrentPeriod ? 'LIVE_API' : 'DATABASE'
          });
          
          console.log('⏱️ Starting API call (no timeout - allowing full completion)...');
          
          // 🎯 USE STANDARDIZED DATA FETCHER (dev function)
          console.log('🎯 Using StandardizedDataFetcher for dev fresh data...');
          
          const response = await fetchReportDataUnified({
            dateRange,
            clientId: clientData.id,
            platform: activeAdsProvider,
            forceFresh: true, // Dev function always forces fresh
            reason: `dev-${periodId}-standardized`,
            session
          });
          
          console.log('✅ StandardizedDataFetcher completed, processing response...');

          console.log('✅ StandardizedDataFetcher response:', {
            success: response.success,
            source: response.debug?.source,
            cachePolicy: response.debug?.cachePolicy
          });

          if (!response.success) {
            const errorReason = response.debug?.reason || 'Unknown error';
            console.error(`❌ StandardizedDataFetcher failed for ${periodId}:`, errorReason);
            
            setError(`Failed to load ${activeAdsProvider} data for ${periodId}: ${errorReason}`);
            
            // Add empty period if fetch fails
            const emptyReport: MonthlyReport | WeeklyReport = {
              id: periodId,
              date_range_start: periodStartDate,
              date_range_end: periodEndDate,
              generated_at: new Date().toISOString(),
              campaigns: []
            };

            console.log(`💾 Setting empty report for failed ${periodId}:`, emptyReport);
            setReports(prev => ({ ...prev, [periodId]: emptyReport }));
            return;
          }

          const data = response; // fetchReportDataUnified already returns processed data
          console.log(`✅ StandardizedDataFetcher successful for ${periodId}:`, data);
          console.log(`🎯 DEV STANDARDIZED DATA received for ${periodId}`);
          console.log(`📊 Standardized response structure:`, {
              hasSuccess: !!data.success,
              hasData: !!data.data,
              dataKeys: data.data ? Object.keys(data.data) : [],
              campaignsInData: data.data?.campaigns?.length || 0,
            source: data.debug?.source
          });
          console.log(`📊 Campaigns count: ${data.data?.campaigns?.length || 0}`);
          console.log(`📊 Data structure:`, {
            hasData: !!data,
            hasCampaigns: !!data.data?.campaigns,
            campaignsLength: data.data?.campaigns?.length || 0,
            dataKeys: Object.keys(data || {})
          });

          // Transform API response to our report format (same logic as original)
          const rawCampaigns = data.data?.campaigns || data.data?.campaigns || [];
          
          console.log(`📊 Processing campaigns:`, {
            hasData: !!data,
            hasDataProperty: !!data.data,
            campaignsFromData: data.data?.campaigns?.length || 0,
            campaignsDirect: data.data?.campaigns?.length || 0,
            rawCampaigns: rawCampaigns.length
          });
          
          // Transform campaigns to match frontend interface (same logic as original)
          const campaigns: Campaign[] = rawCampaigns.map((campaign: any, index: number) => {
            // Use already-parsed conversion tracking data from API response
            const click_to_call = campaign.click_to_call || 0;
            const ad_calls = campaign.ad_calls || 0;
            const email_contacts = campaign.email_contacts || 0;
            const reservations = campaign.reservations || 0;
            const reservation_value = campaign.reservation_value || 0;
            const booking_step_1 = campaign.booking_step_1 || 0;
            const booking_step_2 = campaign.booking_step_2 || 0;
            const booking_step_3 = campaign.booking_step_3 || 0;
            // ✅ FIX: preserve conversion value fields (Meta: default to reservation_value)
            const conversion_value = campaign.conversion_value ?? reservation_value;
            const total_conversion_value = campaign.total_conversion_value ?? reservation_value;

            // 🔍 DEBUG: Log campaign name resolution for first 3 campaigns (weekly path)
            if (index < 3) {
              console.log(`🔍 WEEKLY CAMPAIGN NAME DEBUG #${index}:`, {
                'campaign_name': campaign.campaign_name,
                'campaignName': campaign.campaignName,
                'name': campaign.name,
                'campaign_id': campaign.campaign_id,
                'campaignId': campaign.campaignId,
                'resolved_name': campaign.campaign_name || campaign.campaignName || campaign.name || 'Unknown Campaign',
                'all_keys': Object.keys(campaign)
              });
            }

            return {
              id: campaign.campaign_id || campaign.campaignId || `campaign-${index}`,
              campaign_id: campaign.campaign_id || campaign.campaignId || '',
              campaign_name: campaign.campaign_name || campaign.campaignName || campaign.name || 'Unknown Campaign',
              spend: parseFloat(campaign.spend || '0'),
              impressions: parseInt(campaign.impressions || '0'),
              clicks: parseInt(campaign.clicks || '0'),
              conversions: parseInt(campaign.conversions || '0'),
              ctr: parseFloat(campaign.ctr || '0'),
              cpc: parseFloat(campaign.cpc || '0'),
              cpa: campaign.cpa ? parseFloat(campaign.cpa) : undefined,
              frequency: campaign.frequency ? parseFloat(campaign.frequency) : undefined,
              reach: campaign.reach ? parseInt(campaign.reach) : undefined,
              relevance_score: campaign.relevance_score ? parseFloat(campaign.relevance_score) : undefined,
              landing_page_view: campaign.landing_page_view ? parseInt(campaign.landing_page_view) : undefined,
              ad_type: campaign.ad_type || undefined,
              objective: campaign.objective || undefined,
              // Conversion tracking fields (parsed from actions)
              click_to_call,
              ad_calls,
              email_contacts,
              reservations,
              reservation_value,
              booking_step_1,
              booking_step_2,
              booking_step_3,
              conversion_value,
              total_conversion_value
            };
          });
          
          console.log(`📊 Transformed campaigns:`, campaigns.length, 'campaigns');
          if (campaigns.length > 0) {
            console.log(`📊 Sample campaign:`, campaigns[0]);
          }
          
          // 🚨 FIX: Use period dates (StandardizedDataFetcher doesn't return dateRange)
          const correctStartDate = periodStartDate;
          const correctEndDate = periodEndDate;
          
          console.log(`🔧 REPORT OBJECT FIX:`, {
            periodId,
            originalStart: periodStartDate,
            originalEnd: periodEndDate,
            apiReturnedStart: 'standardized-fetch',
            apiReturnedEnd: 'standardized-fetch',
            usingStart: correctStartDate,
            usingEnd: correctEndDate,
            isUsingAPIResponse: false
          });
          
          const report: MonthlyReport | WeeklyReport = {
            id: periodId,
            date_range_start: correctStartDate,
            date_range_end: correctEndDate,
            generated_at: new Date().toISOString(),
            campaigns: campaigns
          };

          console.log(`💾 Setting successful dev report for ${periodId}:`, report);
          console.log(`🎯 DEV FRESH API DATA set for ${periodId} with ${campaigns.length} campaigns`);
          setReports(prev => {
            const newState = { ...prev, [periodId]: report };
            console.log('💾 Updated reports state:', {
              periodId,
              totalReports: Object.keys(newState).length,
              allPeriods: Object.keys(newState),
              dataSource: 'DEV FRESH API'
            });
            return newState;
          });

          // Generate PDF with fresh data (same logic as InteractivePDFButton)
          console.log('🔧 DEV: Generating PDF with fresh data...');
          try {
            const totals = campaigns.reduce((acc, campaign) => ({
              spend: acc.spend + (campaign.spend || 0),
              impressions: acc.impressions + (campaign.impressions || 0),
              clicks: acc.clicks + (campaign.clicks || 0),
              conversions: acc.conversions + (campaign.conversions || 0)
            }), { spend: 0, impressions: 0, clicks: 0, conversions: 0 });

            // Calculate derived metrics
            const ctr = totals.impressions > 0 ? (totals.clicks / totals.impressions) * 100 : 0;
            const cpc = totals.clicks > 0 ? totals.spend / totals.clicks : 0;
            const cpa = totals.conversions > 0 ? totals.spend / totals.conversions : 0;
            const calculatedTotals = { ...totals, ctr, cpc, cpa };

            // Fetch Meta tables data for PDF generation
            console.log('🔧 DEV: Fetching Meta tables data for PDF...');
            let metaTablesData = null;
            try {
              const metaTablesResponse = await fetch('/api/fetch-meta-tables', {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  'Authorization': `Bearer ${session.access_token}`
                },
                body: JSON.stringify({
                  dateRange: {
                    start: periodStartDate,
                    end: periodEndDate
                  },
                  clientId: clientData.id
                })
              });

              if (metaTablesResponse.ok) {
                const metaTablesResult = await metaTablesResponse.json();
                if (metaTablesResult.success) {
                  metaTablesData = metaTablesResult.data.metaTables; // Extract just the metaTables part
                  console.log('✅ DEV: Meta tables data fetched for PDF:', {
                    placementCount: metaTablesData.placementPerformance?.length || 0,
                    demographicCount: metaTablesData.demographicPerformance?.length || 0,
                    adRelevanceCount: metaTablesData.adRelevanceResults?.length || 0
                  });
                }
              }
            } catch (metaError) {
              console.error('⚠️ DEV: Failed to fetch Meta tables for PDF:', metaError);
            }

            const pdfRequestBody = {
              clientId: clientData.id,
              dateRange: {
                start: periodStartDate,
                end: periodEndDate
              }
              // Removed direct data - PDF will use smart caching for consistency
            };

            console.log('🔧 DEV: Making PDF generation request:', pdfRequestBody);

            const pdfResponse = await fetch('/api/generate-pdf', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${session.access_token}`
              },
              body: JSON.stringify(pdfRequestBody)
            });

            if (!pdfResponse.ok) {
              const errorData = await pdfResponse.json().catch(() => ({}));
              console.error('❌ PDF generation failed:', errorData);
              throw new Error(errorData.error || `PDF generation failed: ${pdfResponse.status}`);
            }

            // Get the PDF blob
            const pdfBlob = await pdfResponse.blob();
            
            // Extract filename from Content-Disposition header or construct it
            let filename = '';
            const contentDisposition = pdfResponse.headers.get('Content-Disposition');
            if (contentDisposition) {
              const filenameMatch = contentDisposition.match(/filename[^;=\n]*=((['"]).*?\2|[^;\n]*)/);
              if (filenameMatch && filenameMatch[1]) {
                filename = decodeURIComponent(filenameMatch[1].replace(/['"]/g, ''));
              }
            }
            
            // If header extraction failed, construct filename
            if (!filename) {
              // Format date range for filename (DD.MM.YYYY-DD.MM.YYYY)
              const formatDateForFilename = (dateString: string) => {
                const date = new Date(dateString);
                const day = String(date.getDate()).padStart(2, '0');
                const month = String(date.getMonth() + 1).padStart(2, '0');
                const year = date.getFullYear();
                return `${day}.${month}.${year}`;
              };
              
              const startDate = formatDateForFilename(periodStartDate);
              const endDate = formatDateForFilename(periodEndDate);
              const okresRaportu = `${startDate}-${endDate}`;
              const sanitizedClientName = clientData.name?.replace(/[^\w\s-]/g, '').trim() || 'Klient';
              filename = `Raport Reklamowy PBM - ${sanitizedClientName} - ${okresRaportu}.pdf`;
            }
            
            downloadBlob(pdfBlob, filename);

            console.log('✅ DEV: PDF generated and downloaded successfully!');
          } catch (pdfError) {
            console.error('❌ Error generating PDF in dev mode:', pdfError);
            // Don't throw error, just log it - the data refresh was successful
          }

        } catch (error) {
          console.error(`❌ Error loading ${viewType} data for ${periodId}:`, error);
          
          // Check if this is current month (same logic as original)
          const isCurrentMonth = (() => {
            if (viewType === 'monthly') {
              const [year, month] = periodId.split('-').map(Number);
              const currentDate = new Date();
              return year === currentDate.getFullYear() && month === (currentDate.getMonth() + 1);
            }
            return false;
          })();
          
          // Check if it's a timeout error (same logic as original)
          if (error instanceof Error && error.message.includes('timeout')) {
            setError(`API request timed out for ${periodId}. This might be due to Meta API being slow or the date range having no data. Please try again or select a different period.`);
          }
          
          if (isCurrentMonth) {
            // For current month, don't show fallback data - show empty state instead (same logic as original)
            console.log('🔄 Current month API failed - showing empty state instead of fallback data');
            const emptyReport: MonthlyReport | WeeklyReport = {
              id: periodId,
              date_range_start: periodStartDate || '',
              date_range_end: periodEndDate || '',
              generated_at: new Date().toISOString(),
              campaigns: []
            };

            console.log('💾 Setting empty report for current month API failure:', emptyReport);
            setReports(prev => ({ ...prev, [periodId]: emptyReport }));
            
            setError(`API Error for current month: ${error instanceof Error ? error.message : 'Unknown error'}. Please try again or contact support.`);
          } else {
            // ❌ REMOVED: No more mockup fallback data!
            // For previous periods, show empty state with clear message
            console.log('⚠️ Previous period API failed - showing empty state (NO MOCKUP DATA)');
            
            const emptyReport: MonthlyReport | WeeklyReport = {
              id: periodId,
              date_range_start: periodStartDate || '',
              date_range_end: periodEndDate || '',
              generated_at: new Date().toISOString(),
              campaigns: [] // Empty - no fake data
            };

            console.log('💾 Setting empty report for previous period:', { periodId, reason: 'No data in database - run background collection' });
            setReports(prev => ({ ...prev, [periodId]: emptyReport }));
            
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            setError(`No data available for ${periodId}. Historical data needs to be collected. (${errorMessage})`);
          }
        } finally {
          loadingRef.current = false;
          setApiCallInProgress(false);
          setLoadingPeriod(null);
          setIsGeneratingDevReport(false);
        }
      };
      
      // Call the dev version of the function
      await loadPeriodDataWithClientDev(selectedPeriod, selectedClient);
    }
  };

  // Handle period change
  const handlePeriodChange = (event: React.ChangeEvent<HTMLSelectElement>) => {
    const newPeriod = event.target.value;
    console.log('📅 Period changed to:', newPeriod);
    setSelectedPeriod(newPeriod);
    
    // ✅ FIX: Always reload weekly data to ensure fresh database fetch
    const isWeeklyPeriod = newPeriod.includes('-W');
    const shouldReload = !reports[newPeriod] || isWeeklyPeriod;
    
    if (newPeriod && shouldReload && selectedClient) {
      console.log(`📊 Loading data for ${isWeeklyPeriod ? 'weekly' : 'new'} period:`, newPeriod);
      loadPeriodData(newPeriod);
    } else if (newPeriod && reports[newPeriod] && !isWeeklyPeriod) {
      console.log('✅ Data already available for period:', newPeriod);
    } else if (newPeriod && !selectedClient) {
      console.log('⚠️ Selected client not loaded yet, cannot load period data');
    }
  };

  // Handle view type change
  const handleViewTypeChange = (newViewType: 'monthly' | 'weekly' | 'all-time' | 'custom') => {
    console.log('🔄 View type changed to:', newViewType);
    
    // 🚨 TEMPORARY FIX: Clear ALL state for weekly reports to fix date corruption
    if (newViewType === 'weekly') {
      console.log('🚨 WEEKLY VIEW: Clearing all state to fix date corruption');
      setReports({});
      setSelectedPeriod('');
      setAvailablePeriods([]);
    }
    
    setViewType(newViewType);
    setReports({}); // Clear existing reports
    
    if (newViewType === 'all-time' || newViewType === 'custom') {
      // For all-time and custom, we don't use periods
      setAvailablePeriods([]);
      setSelectedPeriod('');
      
      if (newViewType === 'all-time' && selectedClient) {
        console.log('🚀 Calling loadAllTimeData from handleViewTypeChange');
        // Load all-time data immediately
        loadAllTimeData();
      } else if (newViewType === 'all-time' && !selectedClient) {
        console.log('⚠️ Cannot load all-time data: selected client not loaded');
      }
    } else {
      // For monthly and weekly, use period-based approach
      const newPeriods = generatePeriodOptions(newViewType);
      setAvailablePeriods(newPeriods);
      
      if (newPeriods.length > 0) {
        const firstPeriod = newPeriods[0];
        if (firstPeriod) {
          setSelectedPeriod(firstPeriod);
          loadPeriodData(firstPeriod);
        }
      }
    }
  };

  // Handle refresh
  const handleRefresh = () => {
    console.log('🔴 REFRESH BUTTON CLICKED ON REPORTS PAGE');
    
    if (!selectedClient) {
      console.log('⚠️ Cannot refresh: selected client not loaded');
      return;
    }
    
    if (viewType === 'all-time') {
      console.log('🔄 Refreshing all-time data');
      setReports(prev => {
        const newReports = { ...prev };
        delete newReports['all-time'];
        return newReports;
      });
      loadingRef.current = false;
      loadAllTimeData();
    } else if (viewType === 'custom') {
      console.log('🔄 Refreshing custom date data');
      if (customDateRange.start && customDateRange.end) {
        setReports(prev => {
          const newReports = { ...prev };
          delete newReports['custom'];
          return newReports;
        });
        loadingRef.current = false;
        loadCustomDateData(customDateRange.start, customDateRange.end);
      } else {
        setError('Proszę wybrać zakres dat przed odświeżeniem');
      }
    } else if (selectedPeriod) {
      console.log('🔄 REFRESH BUTTON: Refreshing data for period:', selectedPeriod);
      
      // ✅ Set loading state to show visual feedback
      setLoadingPeriod(selectedPeriod);
      setApiCallInProgress(true);
      loadingRef.current = true;
      
      // Clear existing data for this period
      setReports(prev => {
        const newReports = { ...prev };
        delete newReports[selectedPeriod];
        return newReports;
      });
      
      // Reset loading state and load fresh data WITH forceClearCache
      // ✅ FIX: Pass forceClearCache: true and reason to trigger live API fetch
      loadPeriodDataWithClient(selectedPeriod, selectedClient, true, activeAdsProvider, 'reports-refresh-button')
        .catch(error => {
          console.error('❌ Refresh error:', error);
          setLoadingPeriod(null);
          setApiCallInProgress(false);
          loadingRef.current = false;
        });
    } else {
      console.log('⚠️ Cannot refresh: no period selected');
    }
  };

  // Get selected report
  const selectedReport = viewType === 'all-time' 
    ? reports['all-time'] 
    : viewType === 'custom' 
    ? reports['custom'] 
    : selectedPeriod 
    ? reports[selectedPeriod] 
    : null;

  const activePeriodLabel = (() => {
    if (viewType === 'all-time') return 'Cały okres';
    if (viewType === 'custom') {
      return customDateRange.start && customDateRange.end
        ? formatDateRange(customDateRange.start, customDateRange.end)
        : 'Własny zakres';
    }
    if (!selectedPeriod) return 'Wybierz okres';
    if (viewType === 'weekly') {
      const [year, weekStr] = selectedPeriod.split('-W');
      const week = parseInt(weekStr || '1');
      return getWeekDateRange(parseInt(year || new Date().getFullYear().toString()), week);
    }
    const [year, month] = selectedPeriod.split('-').map(Number);
    if (!year || !month) return selectedPeriod;
    return new Date(year, month - 1, 1).toLocaleDateString('pl-PL', {
      month: 'long',
      year: 'numeric',
    });
  })();

  const hasMetaAds = clientHasMetaAds(selectedClient, reportFlags);
  const hasGoogleAds = clientHasGoogleAds(selectedClient, reportFlags);
  const showPlatformToggle = hasMetaAds && hasGoogleAds;

  const reportNavItems = useMemo(
    () => [
      { sectionId: 'overview', label: 'Przegląd', icon: BarChart3 },
      { sectionId: 'conversions', label: 'Konwersje', icon: Target },
      { sectionId: 'campaigns', label: 'Kampanie', icon: DatabaseIcon },
      ...(activeAdsProvider === 'google'
        ? [
            { sectionId: 'google-regions', label: 'Regiony', icon: CalendarDays },
            { sectionId: 'google-cities', label: 'Miasta', icon: DatabaseIcon },
            { sectionId: 'google-devices', label: 'Urządzenia', icon: Code },
            { sectionId: 'google-demographics', label: 'Demografia', icon: BarChart3 },
            { sectionId: 'advanced-data', label: 'Zaawansowane', icon: DatabaseIcon },
          ]
        : [
            { sectionId: 'meta-placements', label: 'Umiejscowienia', icon: Target },
            // The Meta view has no "advanced-data" section; that entry scrolled nowhere.
            { sectionId: 'meta-regions', label: 'Regiony', icon: CalendarDays },
            { sectionId: 'meta-demographics', label: 'Demografia', icon: BarChart3 },
          ]),
    ],
    [activeAdsProvider]
  );

  const reportSectionIds = useMemo(
    () => reportNavItems.map((item) => item.sectionId),
    [reportNavItems]
  );

  const { activeSection, scrollToSection } = useReportSectionNav(
    reportSectionIds,
    `${selectedPeriod}-${activeAdsProvider}-${loadingPeriod ?? 'idle'}`
  );

  // Keep the active section chip visible in the horizontally scrolling mobile nav.
  // scrollLeft only, so the page itself never jumps vertically.
  const mobileSectionNavRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const nav = mobileSectionNavRef.current;
    const chip = nav?.querySelector<HTMLElement>(`[data-section-chip="${activeSection}"]`);
    if (!nav || !chip || nav.offsetParent === null) return;
    const target = chip.offsetLeft - (nav.clientWidth - chip.offsetWidth) / 2;
    nav.scrollTo({ left: Math.max(0, target), behavior: 'smooth' });
  }, [activeSection]);

  console.log('🔍 Selected report logic:', {
    viewType,
    selectedPeriod,
    allTimeReport: reports['all-time'],
    customReport: reports['custom'],
    periodReport: selectedPeriod ? reports[selectedPeriod] : null,
    finalSelectedReport: selectedReport,
    allReportKeys: Object.keys(reports)
  });

  // Debug selected report
  console.log('🔍 Selected report debug:', {
    selectedPeriod,
    hasSelectedReport: !!selectedReport,
    reportId: selectedReport?.id,
    campaignsCount: selectedReport?.campaigns?.length || 0,
    campaigns: selectedReport?.campaigns || [],
    allReports: Object.keys(reports),
    reportsState: reports
  });

  // Calculate totals for selected period
  const getSelectedPeriodTotals = () => {
    console.log('🔍 getSelectedPeriodTotals called');
    console.log('🔍 selectedReport:', selectedReport);
    console.log('🔍 campaigns length:', selectedReport?.campaigns?.length || 0);
    
    if (!selectedReport || !selectedReport.campaigns.length) {
      console.log('⚠️ No selected report or no campaigns, returning zeros');
      console.log('⚠️ selectedReport exists:', !!selectedReport);
      console.log('⚠️ campaigns array:', selectedReport?.campaigns);
      return {
        spend: 0,
        impressions: 0,
        clicks: 0,
        conversions: 0,
        ctr: 0,
        cpc: 0,
        cpa: 0,
        reach: 0,
        landing_page_view: 0,
        reservations: 0,
        reservation_value: 0,
        email_contacts: 0,
        click_to_call: 0,
        ad_calls: 0,
        booking_step_1: 0,
        booking_step_2: 0,
        booking_step_3: 0
      };
    }

    console.log('📊 Calculating totals from campaigns:', selectedReport.campaigns);
    
    // ✅ FIX: For Google Ads, use stats.totalConversions instead of summing campaign.conversions
    // This ensures we use metrics.conversions (cross-platform comparable) not all_conversions
    const useStatsConversions = activeAdsProvider === 'google' && selectedReport.stats?.totalConversions !== undefined;
    
    if (useStatsConversions) {
      console.log('🎯 GOOGLE ADS: Using stats.totalConversions instead of summing campaign.conversions:', {
        statsTotalConversions: selectedReport.stats?.totalConversions,
        summedConversions: selectedReport.campaigns.reduce((sum, c) => sum + (c.conversions || 0), 0)
      });
    }
    
    // 🔧 Calculate all metrics including funnel data
    const totals = selectedReport.campaigns.reduce((acc, campaign) => ({
      spend: acc.spend + (campaign.spend || 0),
      impressions: acc.impressions + (campaign.impressions || 0),
      clicks: acc.clicks + (campaign.clicks || 0),
      conversions: acc.conversions + (campaign.conversions || 0), // Will be overridden for Google Ads below
      reach: acc.reach + (campaign.reach || 0),
      landing_page_view: acc.landing_page_view + (campaign.landing_page_view || 0),
      reservations: acc.reservations + (campaign.reservations || 0),
      reservation_value: acc.reservation_value + (campaign.reservation_value || 0),
      email_contacts: acc.email_contacts + (campaign.email_contacts || 0),
      click_to_call: acc.click_to_call + (campaign.click_to_call || 0),
      ad_calls: acc.ad_calls + (campaign.ad_calls || 0),
      booking_step_1: acc.booking_step_1 + (campaign.booking_step_1 || 0),
      booking_step_2: acc.booking_step_2 + (campaign.booking_step_2 || 0),
      booking_step_3: acc.booking_step_3 + (campaign.booking_step_3 || 0)
    }), { 
      spend: 0, 
      impressions: 0, 
      clicks: 0, 
      conversions: 0,
      reach: 0,
      landing_page_view: 0,
      reservations: 0,
      reservation_value: 0,
      email_contacts: 0,
      click_to_call: 0,
      ad_calls: 0,
      booking_step_1: 0,
      booking_step_2: 0,
      booking_step_3: 0
    });

    // ✅ FIX: Override conversions for Google Ads with stats.totalConversions
    if (useStatsConversions && selectedReport.stats) {
      const oldValue = totals.conversions;
      totals.conversions = selectedReport.stats.totalConversions;
      console.log('✅ GOOGLE ADS: Overriding conversions with stats.totalConversions:', {
        oldValue: oldValue,
        newValue: totals.conversions,
        expectedFromGoogleConsole: 52,
        matchesExpected: totals.conversions === 52,
        warning: totals.conversions !== 52 ? `⚠️ MISMATCH: Expected 52, got ${totals.conversions}` : '✅ MATCH: Value matches Google Console'
      });
    } else {
      console.log('⚠️ GOOGLE ADS: NOT using stats.totalConversions:', {
        useStatsConversions,
        hasStats: !!selectedReport.stats,
        hasTotalConversions: !!selectedReport.stats?.totalConversions,
        activeAdsProvider,
        summedValue: totals.conversions,
        note: 'This might be incorrect - should use stats.totalConversions for Google Ads'
      });
    }
    
    // ✅ USE stats.averageCtr / stats.averageCpc when present (same contract as fetchers/PDF), else derive from totals
    // ✅ FIX: Check for existence (including 0) using !== undefined, not truthiness — applies to Meta and Google
    const hasApiCtr = selectedReport.stats?.averageCtr !== undefined && selectedReport.stats?.averageCtr !== null;
    const hasApiCpc = selectedReport.stats?.averageCpc !== undefined && selectedReport.stats?.averageCpc !== null;
    
    const ctr = ctrPercentFromStats(
      selectedReport.stats?.averageCtr,
      totals.clicks,
      totals.impressions
    );

    console.log('🔍 CTR/CPC Calculation Debug:', {
      activeAdsProvider,
      hasStats: !!selectedReport.stats,
      averageCtr: selectedReport.stats?.averageCtr,
      averageCpc: selectedReport.stats?.averageCpc,
      hasApiCtr,
      hasApiCpc,
      calculatedCtr: ctrPercentFromStats(undefined, totals.clicks, totals.impressions),
      calculatedCpc: cpcFromStats(undefined, totals.spend, totals.clicks),
      usingApiValues: hasApiCtr && hasApiCpc
    });
    const cpc = cpcFromStats(
      selectedReport.stats?.averageCpc,
      totals.spend,
      totals.clicks
    );
    const cpa = totals.conversions > 0 ? totals.spend / totals.conversions : 0;

    // ✅ CRITICAL: Include averageCtr and averageCpc in result so components can use API values directly
    const result = { 
      ...totals, 
      ctr, 
      cpc, 
      cpa,
      // ✅ Always include stats values if available (even if 0), so components can check for existence
      averageCtr: hasApiCtr ? selectedReport.stats!.averageCtr : undefined,
      averageCpc: hasApiCpc ? selectedReport.stats!.averageCpc : undefined,
      // Also include calculated values for fallback
      totalSpend: totals.spend,
      totalImpressions: totals.impressions,
      totalClicks: totals.clicks,
      totalConversions: totals.conversions
    };
    console.log('📊 Calculated totals:', result);
    console.log('✅ API Values included:', { averageCtr: result.averageCtr, averageCpc: result.averageCpc });
    return result;
  };

  /**
   * Campaign totals for the Poland region map header.
   * Uses the same wartość source as WeeklyReportView (conversionMetrics first),
   * not a raw sum of campaign rows (those fields are often stripped on transform).
   */
  const getGoogleMapCampaignTotals = (
    report: MonthlyReport | WeeklyReport | null,
  ): { spend: number; clicks: number; conversions: number; conversion_value: number } | null => {
    if (!report) return null;

    const campaigns = report.campaigns || [];
    const cm = report.conversionMetrics;
    const spend = campaigns.reduce((sum, c) => sum + (c.spend || 0), 0);
    const clicks = campaigns.reduce((sum, c) => sum + (c.clicks || 0), 0);
    const conversions =
      report.stats?.totalConversions ??
      campaigns.reduce((sum, c) => sum + (c.conversions || 0), 0);

    const fromMetrics =
      cm?.total_conversion_value ?? cm?.conversion_value ?? cm?.reservation_value;
    const fromCampaigns = campaigns.reduce(
      (sum, c) =>
        sum +
        (Number(
          (c as Campaign & { total_conversion_value?: number; conversion_value?: number })
            .total_conversion_value ??
            (c as Campaign & { conversion_value?: number }).conversion_value ??
            c.reservation_value,
        ) || 0),
      0,
    );

    const conversion_value =
      fromMetrics !== undefined && fromMetrics > 0 ? fromMetrics : fromCampaigns > 0 ? fromCampaigns : fromMetrics ?? 0;

    if (spend === 0 && clicks === 0 && conversions === 0 && conversion_value === 0) {
      return null;
    }

    return { spend, clicks, conversions, conversion_value };
  };

  // Initialize reports on component mount
  useEffect(() => {
    if (mountedRef.current) {
      console.log('⚠️ Component already mounted, skipping initialization');
      return;
    }
    
    mountedRef.current = true;
    const initializeReports = async () => {
      console.log('🔄 Initializing reports...');
      
      // Prevent duplicate initialization
      if (clientLoadingRef.current) {
        console.log('⚠️ Already initializing reports, skipping duplicate call');
        return;
      }
      
      clientLoadingRef.current = true;
      setLoading(true);
      setError(null);

      try {
        // Get current user and profile
        const currentUser = await getCurrentUser();
        if (!currentUser) {
          router.push('/auth/login');
          return;
        }

        // Get user profile
        const { data: profileData, error: profileError } = await supabase
          .from('profiles')
          .select('role')
          .eq('id', currentUser.id)
          .single();

        if (profileError) throw profileError;
        setProfile(profileData);

        // Get client data
        const clientData = await getClientData(currentUser, profileData);
        const defaultProvider = getDefaultAdsProvider(clientData, reportFlags);
        setClient(clientData);
        setSelectedClient(clientData);
        setActiveAdsProvider(defaultProvider);
        console.log('✅ Client loaded successfully:', {
          id: clientData.id,
          name: clientData.name,
          email: clientData.email,
          adAccountId: clientData.ad_account_id,
          hasMetaToken: !!clientData.meta_access_token
        });
        initialClientLoadRef.current = true;

        // Generate period options
        const periods = generatePeriodOptions(viewType);
        setAvailablePeriods(periods);

        // 🔧 PROGRESSIVE LOADING: Show content structure immediately
        // Set loading to false early so the page renders with loading indicators per section
        clientLoadingRef.current = false;
        setLoading(false);
        console.log('✅ Page structure visible, starting data fetch...');

        // Set initial period and load data
        if (periods.length > 0) {
          // Use the first period (current month) as the initial period
          const initialPeriod = periods[0];
          
          if (initialPeriod) {
            console.log('📅 Setting initial period:', initialPeriod);
            setSelectedPeriod(initialPeriod);
            setLoadingPeriod(initialPeriod); // 🔧 Show per-section loading indicators
            
            // Load data - page is already visible at this point
            console.log('📊 Loading initial data for period:', initialPeriod);
            await loadPeriodDataWithClient(initialPeriod, clientData, false, defaultProvider);
            // 🔧 Mark initial data as loaded AFTER the call completes
            initialDataLoadedRef.current = true;
            console.log('✅ Initial data load completed, marking initialDataLoadedRef as true');
          }
        } else {
          console.log('⚠️ No periods generated');
          initialDataLoadedRef.current = true; // Still mark as complete even if no periods
        }

        // Small delay to ensure state is fully updated
        setTimeout(() => {
          console.log('✅ Initialization complete, viewType effects can now run');
        }, 100);

      } catch (error) {
        console.error('Error initializing reports:', error);
        setError(`Failed to initialize reports: ${error instanceof Error ? error.message : 'Unknown error'}`);
        setLoading(false); // Ensure loading is false even on error
      }
    };

    initializeReports();
  }, [router]);

  // Cleanup function to reset refs on unmount
  useEffect(() => {
    return () => {
      mountedRef.current = false;
      loadingRef.current = false;
      clientLoadingRef.current = false;
      initialClientLoadRef.current = false;
      initialDataLoadedRef.current = false;
    };
  }, []);

  // DISABLED: Monitor state changes to prevent excessive logging
  // This was causing console spam every time state changed
  // useEffect(() => {
  //   console.log('🔄 State changed - reports:', Object.keys(reports), 'selectedPeriod:', selectedPeriod);
  // }, [reports, selectedPeriod]);

  // Update periods when view type changes
  useEffect(() => {
    // Skip during initial load
    if (loading) {
      console.log('⚠️ Still loading, skipping viewType update');
      return;
    }
    
    if (!client) {
      console.log('⚠️ Client not loaded yet, skipping viewType update');
      return;
    }
    
    // Skip if this is the initial client load (handled in initializeReports)
    if (!initialClientLoadRef.current) {
      console.log('⚠️ Initial client load not complete, skipping viewType update');
      return;
    }
    
    // Skip if we're still in the initial loading process
    if (clientLoadingRef.current) {
      console.log('⚠️ Client loading in progress, skipping viewType update');
      return;
    }
    
    // 🔧 FIX: Skip if initial data load hasn't completed yet
    // This prevents duplicate data fetching when loading state changes
    if (!initialDataLoadedRef.current) {
      console.log('⚠️ Initial data load not complete, skipping viewType update');
      return;
    }
    
    console.log('🔄 View type changed, updating periods...');
    const periods = generatePeriodOptions(viewType);
    setAvailablePeriods(periods);
    
    if (periods.length > 0) {
      const initialPeriod = periods[0];
      if (initialPeriod) {
        setSelectedPeriod(initialPeriod);
        // 🔧 FIX: Always load data for the new period when view type changes
        // The existing data might be for a different provider or stale
        console.log('📊 Loading data for new view type period:', initialPeriod);
        loadPeriodData(initialPeriod);
      }
    }
  }, [viewType, selectedClient]);

  // Keyboard support for period navigation
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement) {
        return; // Don't interfere with form inputs
      }

      if ((viewType === 'monthly' || viewType === 'weekly') && selectedPeriod && availablePeriods.length > 0) {
        const currentIndex = availablePeriods.indexOf(selectedPeriod);
        
        if (e.key === 'ArrowLeft' && currentIndex < availablePeriods.length - 1) {
          e.preventDefault();
          const nextPeriod = availablePeriods[currentIndex + 1];
          if (nextPeriod) {
            setSelectedPeriod(nextPeriod);
            if (!reports[nextPeriod]) {
              loadPeriodData(nextPeriod);
            }
          }
        } else if (e.key === 'ArrowRight' && currentIndex > 0) {
          e.preventDefault();
          const prevPeriod = availablePeriods[currentIndex - 1];
          if (prevPeriod) {
            setSelectedPeriod(prevPeriod);
            if (!reports[prevPeriod]) {
              loadPeriodData(prevPeriod);
            }
          }
        } else if ((e.key === 'Enter' || e.key === ' ') && !dropdownOpen) {
          e.preventDefault();
          setDropdownOpen(true);
        } else if (e.key === 'Escape' && dropdownOpen) {
          e.preventDefault();
          setDropdownOpen(false);
        }
      }

      // Dev mode shortcut
      if (process.env.NODE_ENV === 'development' && e.ctrlKey && e.shiftKey && e.key === 'D') {
        e.preventDefault();
        generateDevReport();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [viewType, selectedPeriod, availablePeriods, reports, dropdownOpen, generateDevReport]);

  if (loading) {
    return <ReportsLoading />;
  }

  // Previous / next period stepping, shared by the desktop sidebar and the mobile controls.
  // availablePeriods is ordered newest first, so "previous" means a higher index.
  const stepPeriod = (direction: 'older' | 'newer') => {
    if (!selectedPeriod) return;
    const currentIndex = availablePeriods.indexOf(selectedPeriod);
    const targetIndex = direction === 'older' ? currentIndex + 1 : currentIndex - 1;
    if (targetIndex < 0 || targetIndex >= availablePeriods.length) return;
    const target = availablePeriods[targetIndex];
    if (target) {
      setSelectedPeriod(target);
      if (!reports[target]) loadPeriodData(target);
    }
  };
  const canStepOlder =
    !!selectedPeriod &&
    availablePeriods.indexOf(selectedPeriod) < availablePeriods.length - 1 &&
    loadingPeriod === null;
  const canStepNewer =
    !!selectedPeriod && availablePeriods.indexOf(selectedPeriod) > 0 && loadingPeriod === null;

  /**
   * Platform toggle, view type and period stepper. The desktop sidebar (≥ lg) renders the
   * dark variant; phones and tablets get the light variant in the page header, because the
   * sidebar is hidden below lg and these were the only way to change the period.
   */
  const renderPeriodControls = (variant: 'sidebar' | 'mobile') => {
    const dark = variant === 'sidebar';
    const viewTypes = [
      { id: 'monthly' as const, label: 'Miesiąc', icon: Calendar },
      { id: 'weekly' as const, label: 'Tydzień', icon: CalendarDays },
      { id: 'all-time' as const, label: 'Cały okres', icon: BarChart3 },
      { id: 'custom' as const, label: 'Własny', icon: Calendar },
    ];
    const toggleBtn = (active: boolean) =>
      dark
        ? `flex flex-1 items-center justify-center gap-1 rounded-md px-2 py-1.5 text-[11px] font-medium transition ${
            active ? 'bg-white text-slate-900' : 'text-slate-400 hover:text-white'
          }`
        : `flex min-h-[40px] flex-1 items-center justify-center gap-1.5 rounded-md px-2 text-[13px] font-medium transition ${
            active ? 'bg-white text-slate-900 shadow-sm ring-1 ring-slate-200' : 'text-slate-500'
          }`;
    const stepBtn = dark
      ? 'flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-white/10 transition hover:bg-white/15 disabled:cursor-not-allowed disabled:opacity-30'
      : 'flex h-11 w-11 shrink-0 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-700 transition active:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-30';

    return (
      <>
        {showPlatformToggle && (
          <div className={dark ? 'mt-3 flex rounded-lg bg-white/5 p-0.5' : 'flex rounded-lg bg-slate-100 p-1'}>
            <button
              type="button"
              onClick={() => setActiveAdsProvider('meta')}
              className={toggleBtn(activeAdsProvider === 'meta')}
              aria-pressed={activeAdsProvider === 'meta'}
            >
              <BarChart3 className={dark ? 'h-3 w-3' : 'h-4 w-4'} />
              Meta
            </button>
            <button
              type="button"
              onClick={() => setActiveAdsProvider('google')}
              className={toggleBtn(activeAdsProvider === 'google')}
              aria-pressed={activeAdsProvider === 'google'}
            >
              <Target className={dark ? 'h-3 w-3' : 'h-4 w-4'} />
              Google
            </button>
          </div>
        )}

        {!showPlatformToggle && dark && (
          <span className="mt-2 inline-block rounded-full bg-white/10 px-2 py-0.5 text-[11px] text-slate-300">
            {activeAdsProvider === 'meta' ? 'Meta Ads' : 'Google Ads'}
          </span>
        )}

        <div className={dark ? 'mt-3 grid grid-cols-2 gap-1' : 'mt-2 grid grid-cols-4 gap-1 rounded-lg bg-slate-100 p-1'}>
          {viewTypes.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              onClick={() => handleViewTypeChange(id)}
              disabled={id === 'all-time' && isGeneratingAllTimeReport}
              aria-pressed={viewType === id}
              className={
                dark
                  ? `flex items-center justify-center gap-1 rounded-md px-2 py-1.5 text-[11px] font-medium transition ${
                      viewType === id
                        ? 'bg-white/15 text-white ring-1 ring-white/20'
                        : 'text-slate-400 hover:bg-white/10 hover:text-white'
                    } ${id === 'all-time' && isGeneratingAllTimeReport ? 'cursor-wait opacity-50' : ''}`
                  : `flex min-h-[40px] items-center justify-center rounded-md px-1 text-[12px] font-medium leading-tight transition ${
                      viewType === id ? 'bg-white text-slate-900 shadow-sm ring-1 ring-slate-200' : 'text-slate-500'
                    } ${id === 'all-time' && isGeneratingAllTimeReport ? 'cursor-wait opacity-50' : ''}`
              }
            >
              {id === 'all-time' && isGeneratingAllTimeReport ? (
                <div className="h-3 w-3 animate-spin rounded-full border-2 border-current border-t-transparent" />
              ) : dark ? (
                <Icon className="h-3 w-3 shrink-0" />
              ) : null}
              <span className={dark ? 'truncate' : 'text-center'}>{label}</span>
            </button>
          ))}
        </div>

        {(viewType === 'monthly' || viewType === 'weekly') && (
          <div className={dark ? 'mt-3 flex items-center gap-1' : 'mt-2 flex items-center gap-2'}>
            <button
              type="button"
              onClick={() => stepPeriod('older')}
              disabled={!canStepOlder}
              className={stepBtn}
              aria-label="Poprzedni okres"
            >
              <ChevronLeft className={dark ? 'h-3.5 w-3.5' : 'h-5 w-5'} />
            </button>
            <div className="relative min-w-0 flex-1">
              <select
                value={selectedPeriod || ''}
                onChange={handlePeriodChange}
                disabled={loadingPeriod !== null}
                className={
                  dark
                    ? 'h-7 w-full cursor-pointer appearance-none truncate rounded-md border border-white/10 bg-white/5 px-2 pr-6 text-center text-[11px] font-medium text-white focus:border-white/30 focus:outline-none focus:ring-1 focus:ring-white/30 disabled:opacity-50'
                    : 'h-11 w-full cursor-pointer appearance-none truncate rounded-lg border border-slate-200 bg-white px-3 pr-8 text-center text-base font-medium text-slate-900 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500 disabled:opacity-50'
                }
                aria-label="Wybierz okres"
              >
                {availablePeriods.map((periodId) => {
                  if (viewType === 'monthly') {
                    const [year, month] = periodId.split('-').map(Number);
                    if (year && month) {
                      const date = new Date(year, month - 1, 1);
                      return (
                        <option key={periodId} value={periodId} className="text-slate-900">
                          {formatDate(date.toISOString())}
                        </option>
                      );
                    }
                  } else {
                    const [year, weekStr] = periodId.split('-W');
                    const week = parseInt(weekStr || '1');
                    return (
                      <option key={periodId} value={periodId} className="text-slate-900">
                        {getWeekDateRange(parseInt(year || new Date().getFullYear().toString()), week)}
                      </option>
                    );
                  }
                  return null;
                })}
              </select>
              <ChevronDown
                className={`pointer-events-none absolute top-1/2 -translate-y-1/2 text-slate-400 ${
                  dark ? 'right-1.5 h-3 w-3' : 'right-3 h-4 w-4'
                }`}
              />
              {loadingPeriod && (
                <div className={`absolute top-1/2 -translate-y-1/2 ${dark ? 'left-1.5' : 'left-3'}`}>
                  <div
                    className={`h-3 w-3 animate-spin rounded-full border-2 border-t-transparent ${
                      dark ? 'border-white' : 'border-blue-600'
                    }`}
                  />
                </div>
              )}
            </div>
            <button
              type="button"
              onClick={() => stepPeriod('newer')}
              disabled={!canStepNewer}
              className={stepBtn}
              aria-label="Następny okres"
            >
              <ChevronRight className={dark ? 'h-3.5 w-3.5' : 'h-5 w-5'} />
            </button>
          </div>
        )}
      </>
    );
  };

  return (
    <div className="min-h-screen" style={{ backgroundColor: '#F7F9FC' }}>
      {error && (
        <div className="bg-red-50 border-l-4 border-red-400 p-4 mb-6">
          <div className="flex">
            <AlertCircle className="h-5 w-5 text-red-400 mr-2 flex-shrink-0 mt-0.5" />
            <div>
              <h3 className="text-sm font-medium text-red-800">Error Loading Data</h3>
              <p className="text-sm text-red-700 mt-1">{error}</p>
            </div>
          </div>
        </div>
      )}

      {/* All-Time Data Loading Modal */}
      {isGeneratingAllTimeReport && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50">
          <div className="bg-white rounded-lg p-8 max-w-lg mx-4 shadow-xl">
            <div className="flex flex-col items-center space-y-4">
              <div className="w-12 h-12 border-4 border-blue-200 border-t-blue-600 rounded-full animate-spin"></div>
              <h3 className="text-lg font-semibold text-gray-900">Ładowanie danych z cache</h3>
              <div className="text-sm text-gray-600 text-center space-y-2">
                <p>
                  Ładujemy dane z ostatnich 37 miesięcy z cache systemu.
                </p>
                <p className="text-xs text-gray-500">
                  <strong>Uwaga:</strong> Meta API ogranicza dostęp do danych do ostatnich 37 miesięcy. 
                  Nie można pobrać starszych danych z powrotu.
                </p>
                <div className="bg-blue-50 border border-blue-200 rounded-lg p-3 mt-3">
                  <p className="text-xs text-blue-800">
                    <strong>Zakres danych:</strong> {(() => {
                      const currentDate = new Date();
                      const startDate = new Date();
                      startDate.setMonth(startDate.getMonth() - 37);
                      return `${startDate.toLocaleDateString('pl-PL')} - ${currentDate.toLocaleDateString('pl-PL')}`;
                    })()}
                  </p>
                </div>
              </div>
              <div className="flex items-center space-x-2 text-xs text-gray-500">
                <div className="w-2 h-2 bg-blue-500 rounded-full animate-pulse"></div>
                <span>Łączenie z API...</span>
              </div>
            </div>
          </div>
        </div>
      )}

      <aside className="hidden lg:fixed lg:inset-y-0 lg:left-0 lg:z-30 lg:flex lg:w-60 lg:flex-col lg:border-r lg:border-white/10 lg:bg-slate-950 lg:text-white">
        <div className="border-b border-white/10 p-4">
          <div className="truncate text-sm font-semibold">{selectedClient?.name || 'Klient'}</div>
          <div className="mt-1 truncate text-[11px] text-slate-400">{activePeriodLabel}</div>

          {renderPeriodControls('sidebar')}
        </div>
        <nav className="flex-1 space-y-0.5 overflow-y-auto px-2.5 py-3 text-[13px]">
          {reportNavItems.map((item) => {
            const Icon = item.icon;
            const isActive = activeSection === item.sectionId;
            return (
              <button
                key={item.sectionId}
                type="button"
                onClick={() => scrollToSection(item.sectionId)}
                className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition ${
                  isActive
                    ? 'bg-white/10 text-white shadow-sm'
                    : 'text-slate-400 hover:bg-white/10 hover:text-white'
                }`}
                aria-current={isActive ? 'page' : undefined}
              >
                <Icon className="h-3.5 w-3.5" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>
        <div className="space-y-1 p-3 text-[11px] text-slate-500">
          <div className="flex items-center gap-1.5 text-green-300">
            <span className="h-1.5 w-1.5 rounded-full bg-green-400"></span>
            <span>Dane na żywo</span>
          </div>
          <div className="flex items-center gap-2">
            <Clock className="h-3 w-3" />
            <span>Aktualizacja: {new Date().toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' })}</span>
          </div>
        </div>
      </aside>

      <div className="lg:pl-60">
      <div className="mx-auto max-w-[1500px] px-4 py-3 sm:px-5 sm:py-4 xl:px-6">
        {/* Sticky on desktop only; on phones the section shortcuts below stay pinned instead,
            so the header does not cover a third of the screen. */}
        <div data-report-sticky-header
          className="z-[80] -mx-4 border-b border-slate-200/80 bg-slate-50/95 px-4 py-2 backdrop-blur sm:-mx-5 sm:px-5 lg:sticky lg:top-0 lg:mb-3 xl:-mx-6 xl:px-6">
          <div className="flex min-h-9 flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              {profile?.role === 'admin' ? (
                <ClientSelector
                  currentClient={selectedClient}
                  onClientChange={handleClientChange}
                  userRole={profile.role}
                  variant="compact"
                />
              ) : (
                <div className="truncate text-sm font-medium text-slate-700 lg:hidden">
                  {selectedClient?.name || 'Raport'}
                </div>
              )}
            </div>
            <div className="ml-auto flex flex-wrap items-center justify-end gap-1.5">
              <button
                type="button"
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  handleRefresh();
                }}
                disabled={loadingPeriod !== null}
                className={`inline-flex h-10 items-center gap-1.5 rounded-md px-3 text-xs font-medium transition lg:h-9 lg:px-2.5 ${
                  loadingPeriod
                    ? 'cursor-wait border border-blue-600 bg-blue-600 text-white'
                    : 'border border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                } disabled:opacity-50`}
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loadingPeriod ? 'animate-spin' : ''}`} />
                <span>{loadingPeriod ? 'Odświeżanie...' : 'Odśwież'}</span>
              </button>

              {selectedReport && selectedReport.campaigns.length > 0 && (
                <InteractivePDFButton
                  key={`pdf-button-${client?.id}-${selectedReport?.date_range_start}-${selectedReport?.date_range_end}`}
                  clientId={client?.id || ''}
                  dateStart={selectedReport?.date_range_start || ''}
                  dateEnd={selectedReport?.date_range_end || ''}
                  className="inline-flex h-10 items-center gap-1.5 rounded-md border border-slate-800 bg-slate-800 px-3 text-xs lg:h-9 font-medium text-white transition hover:bg-slate-900"
                  campaigns={selectedReport?.campaigns || []}
                  totals={getSelectedPeriodTotals()}
                  client={client}
                  metaTables={metaTablesData}
                  viewType={viewType}
                  includeMeta={hasMetaAds}
                  includeGoogle={hasGoogleAds}
                />
              )}

              <button
                onClick={() => router.push(profile?.role === 'admin' ? '/admin' : '/dashboard')}
                className="inline-flex h-10 items-center gap-1.5 rounded-md border border-transparent px-2.5 text-xs font-medium text-slate-600 lg:h-9 transition hover:border-slate-200 hover:bg-white hover:text-slate-900"
              >
                <ChevronLeft className="h-4 w-4" />
                <span>Powrót</span>
              </button>
            </div>
          </div>

        </div>

        {/* Section shortcuts — the desktop sidebar nav is hidden below lg */}
        <nav
          ref={mobileSectionNavRef}
          data-report-sticky-header
          className="sticky top-0 z-[80] -mx-4 mb-3 flex gap-1.5 overflow-x-auto border-b border-slate-200/80 bg-slate-50/95 px-4 py-2 backdrop-blur [scrollbar-width:none] sm:-mx-5 sm:px-5 lg:hidden [&::-webkit-scrollbar]:hidden"
          aria-label="Sekcje raportu"
        >
          {reportNavItems.map((item) => {
            const isActive = activeSection === item.sectionId;
            return (
              <button
                key={item.sectionId}
                type="button"
                data-section-chip={item.sectionId}
                onClick={() => scrollToSection(item.sectionId)}
                aria-current={isActive ? 'page' : undefined}
                className={`min-h-[36px] shrink-0 whitespace-nowrap rounded-full border px-3 text-[13px] font-medium transition ${
                  isActive
                    ? 'border-slate-900 bg-slate-900 text-white'
                    : 'border-slate-200 bg-white text-slate-600'
                }`}
              >
                {item.label}
              </button>
            );
          })}
        </nav>

        {/* Period and platform controls for phones and tablets */}
        <div
          data-mobile-report-controls
          className="mb-3 rounded-xl border border-slate-200/80 bg-white p-2 shadow-[0_1px_2px_rgba(15,23,42,0.04)] lg:hidden"
        >
          <div className="mb-2 flex items-baseline justify-between gap-2 px-1">
            <span className="truncate text-sm font-semibold text-slate-900">{selectedClient?.name || 'Raport'}</span>
            <span className="shrink-0 text-xs capitalize text-slate-500">{activePeriodLabel}</span>
          </div>
          {renderPeriodControls('mobile')}
        </div>

        <DesktopViewHint />

        {/* All Time Warning */}
        {viewType === 'all-time' && (
          <div className="bg-yellow-50 border-l-4 border-yellow-400 p-4 mb-6">
            <div className="flex">
              <div className="flex-shrink-0">
                <AlertCircle className="h-5 w-5 text-yellow-400" />
              </div>
              <div className="ml-3">
                <p className="text-sm text-yellow-700">
                  <strong>Uwaga:</strong> Widok &quot;Cały Okres&quot; pobiera dane z ostatnich 37 miesięcy (ograniczenie Meta API). 
                  Starsze dane nie są dostępne z powrotu z powodu ograniczeń API.
                </p>
                <p className="text-xs text-yellow-600 mt-1">
                  Zakres: {(() => {
                    const currentDate = new Date();
                    const startDate = new Date();
                    startDate.setMonth(startDate.getMonth() - 37);
                    return `${startDate.toLocaleDateString('pl-PL')} - ${currentDate.toLocaleDateString('pl-PL')}`;
                  })()}
                </p>
              </div>
            </div>
          </div>
        )}

        {/* Custom Date Range Selector */}
        {viewType === 'custom' && (
          <div className="bg-white rounded-lg p-6 mb-8">
            <div className="flex items-center justify-between mb-6">
              <div className="flex items-center space-x-3">
                <div className="p-2 bg-blue-100 rounded-lg">
                  <Calendar className="w-5 h-5 text-blue-600" />
                </div>
                <div>
                  <h2 className="text-lg font-bold text-gray-900">Własny Zakres Dat</h2>
                  <p className="text-sm text-gray-600">Wybierz początek i koniec okresu analizy</p>
                </div>
              </div>
            </div>

            <div className="flex flex-col md:flex-row items-center space-y-4 md:space-y-0 md:space-x-6">
              <div className="flex-1">
                <label className="block text-sm font-medium text-gray-700 mb-2">Data Początkowa</label>
                                  <input
                    type="date"
                    value={customDateRange.start}
                    onChange={(e) => setCustomDateRange(prev => ({ ...prev, start: e.target.value }))}
                  className="w-full px-4 py-3 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
                  />
              </div>

              <div className="flex-1">
                <label className="block text-sm font-medium text-gray-700 mb-2">Data Końcowa</label>
                                  <input
                    type="date"
                    value={customDateRange.end}
                    onChange={(e) => setCustomDateRange(prev => ({ ...prev, end: e.target.value }))}
                  className="w-full px-4 py-3 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
                  />
              </div>

              <div className="flex-shrink-0 md:mt-6">
                <button
                  onClick={generateCustomReport}
                  disabled={!customDateRange.start || !customDateRange.end || loadingPeriod !== null}
                  className="px-6 py-3 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-colors disabled:opacity-50 disabled:cursor-not-allowed font-medium"
                >
                  {loadingPeriod === 'custom' ? (
                    <>
                      <RefreshCw className="w-4 h-4 inline mr-2 animate-spin" />
                      Generowanie...
                    </>
                  ) : (
                    'Generuj Raport'
                  )}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* 🔧 PROGRESSIVE LOADING: Always show content structure, sections handle their own loading */}
        {/* Loading indicator - non-blocking overlay */}
        {loadingPeriod && (
          <div className="mb-4 p-3 bg-blue-50 border border-blue-200 rounded-lg flex items-center gap-3">
            <div className="animate-spin rounded-full h-5 w-5 border-b-2 border-blue-600"></div>
            <p className="text-blue-700 text-sm font-medium">
              Aktualizuję dane {
                viewType === 'monthly' ? 'miesięczne' :
                viewType === 'weekly' ? 'tygodniowe' :
                viewType === 'all-time' ? 'całego okresu' :
                'własnego zakresu'
              }...
            </p>
          </div>
        )}
        
        {(() => {
          const totals = getSelectedPeriodTotals();
          
          // Use the real report data regardless of provider
          // 🔧 FIX: If no report, create empty report with 0s to avoid "Brak danych"
          const reportData = selectedReport || {
            id: selectedPeriod || 'empty',
            date_range_start: '',
            date_range_end: '',
            generated_at: new Date().toISOString(),
            campaigns: []
          };
          
          return (
            <WeeklyReportView
              reports={{ 
                [viewType === 'all-time' ? 'all-time' : 
                 viewType === 'custom' ? 'custom' : 
                 `${viewType}-${selectedPeriod}`]: reportData 
              }}
              viewType={viewType}
              clientData={selectedClient ? {
                id: selectedClient.id,
                name: selectedClient.name,
                email: selectedClient.email
              } : undefined}
              platform={activeAdsProvider}
              isLoading={!!loadingPeriod}
            />
          );
        })()}
        
        {/* Conditional Ads Tables Section */}
        {selectedReport && selectedReport.date_range_start && selectedReport.date_range_end && (
          <div className="mt-8">
            {activeAdsProvider === 'meta' ? (
              <MetaAdsTables
                key={`meta-ads-${client?.id}-${selectedReport.date_range_start}-${selectedReport.date_range_end}`}
                dateStart={selectedReport.date_range_start}
                dateEnd={selectedReport.date_range_end}
                clientId={client?.id || ''}
                campaignTotals={getGoogleMapCampaignTotals(selectedReport)}
                onDataLoaded={(data) => {
                  setMetaTablesData(data);
                  console.log('Meta Ads tables data loaded:', data);
                }}
              />
            ) : (
              <>
                {/* Render GoogleAdsTables unconditionally so demographics,
                    devices-with-conversions, and the Poland regions map are
                    always visible under "Szczegóły Kampanii".

                    Previously this was gated behind preloaded data to avoid a
                    duplicate API call, but that left users stuck on a spinner
                    when the smart-cache payload didn't include the tables blob
                    (e.g. on first load or after cache invalidation). The
                    component already self-protects against duplicate fetches
                    via its internal `isRequestInProgress` guard and `useEffect`
                    dependency keying, and skips its fetch entirely when
                    preloadedTablesData is present. */}
                <GoogleAdsTables
                  key={`google-ads-${client?.id}-${selectedReport.date_range_start}-${selectedReport.date_range_end}`}
                  dateStart={selectedReport.date_range_start}
                  dateEnd={selectedReport.date_range_end}
                  clientId={client?.id || ''}
                  preloadedTablesData={(selectedReport as any)?.googleAdsTables || null}
                  campaignTotals={getGoogleMapCampaignTotals(selectedReport)}
                  onDataLoaded={(data) => {
                    console.log('Google Ads tables data loaded:', data);
                  }}
                />
              </>
            )}
          </div>
        )}

        {/* 🔧 REMOVED: "Brak danych" screen - now showing 0s instead when no data */}




      </div>
    </div>
    </div>
  );
}

export default function ReportsPage() {
  const { user, loading } = useAuth();

  if (loading) {
    return <ReportsLoading />;
  }

  if (!user) {
    return <ReportsLoading />;
  }

  return <ReportsPageContent />;
} 