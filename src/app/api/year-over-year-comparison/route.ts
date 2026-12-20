import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { getISOWeekStartDate } from '../../../lib/date-range-utils';
import { getISOWeekNumber, getMondayOfWeek, formatDateISO } from '../../../lib/week-helpers';
import { rangeIsWholePeriods } from '../../../lib/summary-freshness';
import { authorizeClientAccess } from '../../../lib/auth-middleware';

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
);

function formatUTCDate(date: Date): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function parseUTCDate(dateStr: string): Date {
  return new Date(dateStr + 'T00:00:00.000Z');
}

function isCurrentMonthRange(start: Date, end: Date): boolean {
  const now = new Date();
  return (
    start.getUTCFullYear() === now.getFullYear() &&
    start.getUTCMonth() === now.getMonth() &&
    end.getUTCFullYear() === now.getFullYear() &&
    end.getUTCMonth() === now.getMonth()
  );
}

function isCurrentWeekRange(start: Date, end: Date): boolean {
  const now = new Date();
  const currentMonday = getMondayOfWeek(now);
  const rangeMonday = getMondayOfWeek(start);
  return formatDateISO(currentMonday) === formatDateISO(rangeMonday);
}

const calculateChange = (current: number, previous: number): number => {
  if (current === 0 || previous === 0) {
    return -999;
  }
  return ((current - previous) / previous) * 100;
};

/**
 * Meta calls from ads (`ad_calls`) have been stored separately since this deploy
 * (migration 20261207_ad_calls.sql, column default 0). A row written before it
 * holds 0 because the value was never collected, not because there were no calls:
 * report it as missing (null) so no comparison is drawn against a fake zero.
 */
const AD_CALLS_COLLECTED_SINCE = '2026-12-07T12:33:45Z';

function adCallsFromSummary(summary: any): number | null {
  const updated = summary?.last_updated || summary?.updated_at || summary?.created_at;
  if (!updated || String(updated) < AD_CALLS_COLLECTED_SINCE) return null;
  const v = Number(summary?.ad_calls);
  return Number.isFinite(v) ? v : null;
}

/** % change that stays hidden (-999) when either side is missing data. */
const calculateChangeOrMissing = (current: number | null, previous: number | null): number =>
  current === null || previous === null ? -999 : calculateChange(current, previous);

const sumContacts = (email: number, phone: number, adCalls: number | null): number | null =>
  adCalls === null ? null : email + phone + adCalls;

function extractSummaryMetrics(summary: any) {
  const spend = summary.total_spend || 0;
  const reservations = summary.reservations || 0;
  const reservationValue = summary.reservation_value || 0;
  const totalConversionValue = summary.total_conversion_value || summary.conversion_value || reservationValue;
  const emailContacts = summary.email_contacts || summary.total_email_clicks || summary.email_clicks || 0;
  const phoneContacts = summary.click_to_call || summary.total_phone_clicks || summary.phone_clicks || 0;
  return {
    spend,
    impressions: summary.total_impressions || 0,
    clicks: summary.total_clicks || 0,
    email_contacts: emailContacts,
    click_to_call: phoneContacts,
    ad_calls: adCallsFromSummary(summary),
    booking_step_1: summary.booking_step_1 || 0,
    booking_step_2: summary.booking_step_2 || 0,
    booking_step_3: summary.booking_step_3 || 0,
    reservations,
    reservation_value: reservationValue,
    total_conversion_value: totalConversionValue,
    roas: spend > 0 ? totalConversionValue / spend : 0,
    cost_per_reservation: reservations > 0 ? spend / reservations : 0,
  };
}

function selectBestSummary(summaries: any[], summaryType: string): any {
  if (summaries.length === 1) return summaries[0];

  if (summaryType === 'monthly') {
    const firstOfMonth = summaries.find((r) => {
      const d = parseUTCDate(r.summary_date);
      return d.getUTCDate() === 1;
    });
    return firstOfMonth || summaries[0];
  }

  return summaries[0];
}

async function fetchSummaryData(
  clientId: string,
  dbPlatform: string,
  summaryType: string,
  dateRangeStart: string,
  dateRangeEnd: string,
  requestId: string,
  label: string
) {
  const { data, error } = await supabase
    .from('campaign_summaries')
    .select('*')
    .eq('client_id', clientId)
    .eq('summary_type', summaryType)
    .eq('platform', dbPlatform)
    .gte('summary_date', dateRangeStart)
    .lte('summary_date', dateRangeEnd)
    .order('summary_date', { ascending: false });

  console.log(`🔍 [${requestId}] ${label} summaries query:`, {
    clientId: clientId.substring(0, 8),
    summaryType,
    platform: dbPlatform,
    searchRange: [dateRangeStart, dateRangeEnd],
    foundRecords: data?.length || 0,
    error: error?.message || null,
  });

  if (!data || data.length === 0) return null;

  const selected = selectBestSummary(data, summaryType);
  const metrics = extractSummaryMetrics(selected);

  console.log(`✅ [${requestId}] ${label} data from summaries:`, {
    spend: metrics.spend,
    impressions: metrics.impressions,
    clicks: metrics.clicks,
    funnel: `${metrics.booking_step_1}→${metrics.booking_step_2}→${metrics.booking_step_3}→${metrics.reservations}`,
    summaryDate: selected.summary_date,
  });

  return metrics;
}

/**
 * Metrics for an arbitrary (partial) date range via the standardized fetchers,
 * mapped to the same shape as extractSummaryMetrics.
 */
async function fetchPartialRangeMetrics(
  clientId: string,
  dbPlatform: string,
  range: { start: string; end: string },
  sessionToken: string,
  requestId: string
) {
  try {
    let stats: any;
    let conv: any;
    if (dbPlatform === 'google') {
      const { GoogleAdsStandardizedDataFetcher } = await import('../../../lib/google-ads-standardized-data-fetcher');
      const r = await GoogleAdsStandardizedDataFetcher.fetchData({
        clientId,
        dateRange: range,
        reason: 'yoy-previous-partial',
        sessionToken
      });
      if (!r.success || !r.data) return null;
      stats = r.data.stats;
      conv = r.data.conversionMetrics || {};
    } else {
      const { StandardizedDataFetcher } = await import('../../../lib/standardized-data-fetcher');
      const r = await StandardizedDataFetcher.fetchData({
        clientId,
        dateRange: range,
        platform: 'meta',
        reason: 'yoy-previous-partial',
        sessionToken
      });
      if (!r.success || !r.data) return null;
      stats = r.data.stats;
      conv = r.data.conversionMetrics || {};
    }
    const spend = stats?.totalSpend || 0;
    const reservations = conv.reservations || 0;
    const reservationValue = conv.reservation_value || 0;
    const totalConversionValue = conv.total_conversion_value || conv.conversion_value || reservationValue;
    console.log(`✅ [${requestId}] Previous year partial range ${range.start}..${range.end} from fetchers`, { spend });
    return {
      spend,
      impressions: stats?.totalImpressions || 0,
      clicks: stats?.totalClicks || 0,
      booking_step_1: conv.booking_step_1 || 0,
      booking_step_2: conv.booking_step_2 || 0,
      booking_step_3: conv.booking_step_3 || 0,
      reservations,
      reservation_value: reservationValue,
      email_contacts: conv.email_contacts || 0,
      click_to_call: conv.click_to_call || 0,
      ad_calls: Number.isFinite(Number(conv.ad_calls)) ? Number(conv.ad_calls) : null,
      total_conversion_value: totalConversionValue,
      roas: spend > 0 ? totalConversionValue / spend : 0,
      cost_per_reservation: reservations > 0 ? spend / reservations : 0,
    };
  } catch (err) {
    console.error(`❌ [${requestId}] Previous year partial fetch failed`, err);
    return null;
  }
}

function metricsToCurrentShape(m: any) {
  return {
    totalSpend: m.spend,
    totalImpressions: m.impressions,
    totalClicks: m.clicks,
    totalBookingStep1: m.booking_step_1,
    totalBookingStep2: m.booking_step_2,
    totalBookingStep3: m.booking_step_3,
    totalReservations: m.reservations,
    totalReservationValue: m.reservation_value,
    emailContacts: m.email_contacts,
    phoneContacts: m.click_to_call,
    adCalls: m.ad_calls ?? null,
    totalConversionValue: m.total_conversion_value,
    roas: m.roas,
    costPerReservation: m.cost_per_reservation,
  };
}

/** One retry: a transient API/rate-limit failure must not turn into "-99%" on screen. */
async function withRetry<T>(fn: () => Promise<T | null>): Promise<T | null> {
  const first = await fn();
  if (first) return first;
  await new Promise((r) => setTimeout(r, 1500));
  return fn();
}

export async function POST(request: NextRequest) {
  try {
    const { clientId, dateRange, platform } = await request.json();

    if (!clientId || !dateRange || !platform) {
      return NextResponse.json({ error: 'Missing required parameters' }, { status: 400 });
    }

    // Real authentication + client ownership check (not just header presence)
    const access = await authorizeClientAccess(request, clientId);
    if (!access.ok) {
      return access.response;
    }

    const requestId = Math.random().toString(36).substring(7);
    console.log(`🔄 [${requestId}] YoY Comparison Request:`, {
      clientId: clientId.substring(0, 8),
      dateRange,
      platform,
    });

    // authorizeClientAccess already verified a Bearer token is present
    const authHeader = request.headers.get('authorization') ?? '';

    // Parse dates in UTC to avoid timezone issues
    const currentStart = parseUTCDate(dateRange.start);
    const currentEnd = parseUTCDate(dateRange.end);
    const daysDiff =
      Math.ceil((currentEnd.getTime() - currentStart.getTime()) / (1000 * 60 * 60 * 24)) + 1;
    const isWeekly = daysDiff === 7;

    console.log(`🔍 [${requestId}] Date analysis:`, {
      currentStart: formatUTCDate(currentStart),
      currentEnd: formatUTCDate(currentEnd),
      daysDiff,
      isWeekly,
    });

    // Calculate previous year date range using centralized UTC-safe functions
    let prevDateRange: { start: string; end: string };

    if (isWeekly) {
      const currentWeekNumber = getISOWeekNumber(currentStart);
      const currentYear = currentStart.getUTCFullYear();
      const prevYear = currentYear - 1;
      const prevWeekStart = getISOWeekStartDate(prevYear, currentWeekNumber);
      const prevWeekEnd = new Date(prevWeekStart);
      prevWeekEnd.setUTCDate(prevWeekStart.getUTCDate() + 6);

      prevDateRange = {
        start: formatUTCDate(prevWeekStart),
        end: formatUTCDate(prevWeekEnd),
      };

      console.log(`🔄 [${requestId}] Weekly ISO week calculation:`, {
        currentWeekNumber,
        currentYear,
        prevYear,
        prevWeekStart: prevDateRange.start,
        prevWeekEnd: prevDateRange.end,
      });
    } else {
      const prevYearStart = new Date(
        Date.UTC(currentStart.getUTCFullYear() - 1, currentStart.getUTCMonth(), currentStart.getUTCDate())
      );
      const prevYearEnd = new Date(
        Date.UTC(currentEnd.getUTCFullYear() - 1, currentEnd.getUTCMonth(), currentEnd.getUTCDate())
      );

      prevDateRange = {
        start: formatUTCDate(prevYearStart),
        end: formatUTCDate(prevYearEnd),
      };
    }

    console.log(`🔍 [${requestId}] Previous year date range:`, prevDateRange);

    const dbPlatform = platform === 'google_ads' ? 'google' : platform;
    const summaryType = isWeekly ? 'weekly' : 'monthly';

    // Determine if we're viewing the current period or a historical one
    const isViewingCurrentPeriod = isWeekly
      ? isCurrentWeekRange(currentStart, currentEnd)
      : isCurrentMonthRange(currentStart, currentEnd);

    console.log(`🔍 [${requestId}] Period classification:`, {
      isViewingCurrentPeriod,
      isWeekly,
      strategy: isViewingCurrentPeriod ? 'LIVE (smart cache/API)' : 'DATABASE (campaign_summaries)',
    });

    // ===== FETCH CURRENT PERIOD DATA =====
    let currentData: any = null;

    if (isViewingCurrentPeriod) {
      // Current period: use smart cache / live APIs for the freshest data
      console.log(`🔄 [${requestId}] Fetching CURRENT period data from live source...`);

      const baseUrl =
        process.env.NODE_ENV === 'production'
          ? `${request.nextUrl.protocol}//${request.nextUrl.host}`
          : 'http://localhost:3000';

      if ((platform === 'google_ads' || platform === 'google') && !isWeekly) {
        try {
          const { getGoogleAdsSmartCacheData } = await import(
            '../../../lib/google-ads-smart-cache-helper'
          );
          const smartCacheResult = await getGoogleAdsSmartCacheData(clientId, false);

          if (smartCacheResult.success && smartCacheResult.data?.stats) {
            currentData = { ...smartCacheResult.data.stats };
            if (smartCacheResult.data.conversionMetrics) {
              currentData.totalBookingStep1 =
                smartCacheResult.data.conversionMetrics.booking_step_1 || 0;
              currentData.totalBookingStep2 =
                smartCacheResult.data.conversionMetrics.booking_step_2 || 0;
              currentData.totalBookingStep3 =
                smartCacheResult.data.conversionMetrics.booking_step_3 || 0;
              currentData.totalReservations =
                smartCacheResult.data.conversionMetrics.reservations || 0;
              currentData.totalReservationValue =
                smartCacheResult.data.conversionMetrics.reservation_value || 0;
              currentData.emailContacts =
                smartCacheResult.data.conversionMetrics.email_contacts || 0;
              currentData.phoneContacts =
                smartCacheResult.data.conversionMetrics.click_to_call || 0;
              currentData.adCalls = smartCacheResult.data.conversionMetrics.ad_calls ?? null;
              currentData.totalConversionValue =
                smartCacheResult.data.conversionMetrics.total_conversion_value ||
                smartCacheResult.data.conversionMetrics.conversion_value ||
                smartCacheResult.data.conversionMetrics.reservation_value ||
                0;
              currentData.roas =
                (currentData.totalSpend || 0) > 0 ? currentData.totalConversionValue / currentData.totalSpend : 0;
              currentData.costPerReservation =
                currentData.totalReservations > 0 ? currentData.totalSpend / currentData.totalReservations : 0;
            }
            console.log(`✅ [${requestId}] Google Ads current data from SMART CACHE`);
          }
        } catch (cacheError) {
          console.error(`❌ [${requestId}] Smart cache error:`, cacheError);
        }
      } else {
        try {
          const response = await fetch(`${baseUrl}/api/fetch-live-data`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: authHeader,
            },
            body: JSON.stringify({
              clientId,
              dateRange,
              platform: 'meta',
              reason: 'yoy-comparison-current',
            }),
          });

          if (response.ok) {
            const data = await response.json();
            if (data.success && data.data?.stats) {
              currentData = { ...data.data.stats };
              if (data.data.conversionMetrics) {
                currentData.totalBookingStep1 =
                  data.data.conversionMetrics.booking_step_1 || 0;
                currentData.totalBookingStep2 =
                  data.data.conversionMetrics.booking_step_2 || 0;
                currentData.totalBookingStep3 =
                  data.data.conversionMetrics.booking_step_3 || 0;
                currentData.totalReservations =
                  data.data.conversionMetrics.reservations || 0;
                currentData.totalReservationValue =
                  data.data.conversionMetrics.reservation_value || 0;
                currentData.emailContacts =
                  data.data.conversionMetrics.email_contacts || 0;
                currentData.phoneContacts =
                  data.data.conversionMetrics.click_to_call || 0;
                currentData.adCalls = data.data.conversionMetrics.ad_calls ?? null;
                currentData.totalConversionValue =
                  data.data.conversionMetrics.total_conversion_value ||
                  data.data.conversionMetrics.conversion_value ||
                  data.data.conversionMetrics.reservation_value ||
                  0;
                currentData.roas =
                  (currentData.totalSpend || 0) > 0 ? currentData.totalConversionValue / currentData.totalSpend : 0;
                currentData.costPerReservation =
                  currentData.totalReservations > 0 ? currentData.totalSpend / currentData.totalReservations : 0;
              }
            }
          }
        } catch (fetchError) {
          console.error(`❌ [${requestId}] Meta live fetch error:`, fetchError);
        }
      }
      if (!currentData) {
        const todayStr = formatUTCDate(new Date());
        const liveEnd = dateRange.end < todayStr ? dateRange.end : todayStr;
        const live = await withRetry(() =>
          fetchPartialRangeMetrics(
            clientId,
            dbPlatform,
            { start: dateRange.start, end: liveEnd },
            authHeader.replace(/^Bearer\s+/i, ''),
            requestId
          )
        );
        if (live) currentData = metricsToCurrentShape(live);
      }
    } else {
      // Historical period: use campaign_summaries (same source as previous year data)
      console.log(
        `🔄 [${requestId}] Fetching HISTORICAL current data from campaign_summaries (same source as previous year)...`
      );

      const summaryMetrics = await fetchSummaryData(
        clientId,
        dbPlatform,
        summaryType,
        dateRange.start,
        dateRange.end,
        requestId,
        'Current (historical)'
      );

      if (summaryMetrics) {
        currentData = {
          totalSpend: summaryMetrics.spend,
          totalImpressions: summaryMetrics.impressions,
          totalClicks: summaryMetrics.clicks,
          totalBookingStep1: summaryMetrics.booking_step_1,
          totalBookingStep2: summaryMetrics.booking_step_2,
          totalBookingStep3: summaryMetrics.booking_step_3,
          totalReservations: summaryMetrics.reservations,
          totalReservationValue: summaryMetrics.reservation_value,
          emailContacts: summaryMetrics.email_contacts,
          phoneContacts: summaryMetrics.click_to_call,
          adCalls: summaryMetrics.ad_calls,
          totalConversionValue: summaryMetrics.total_conversion_value,
          roas: summaryMetrics.roas,
          costPerReservation: summaryMetrics.cost_per_reservation,
        };
      } else {
        // No stored summary (new client, or not collected yet): ask the API for the
        // exact range instead of showing zeros, which rendered as "-99%".
        const live = await withRetry(() =>
          fetchPartialRangeMetrics(
            clientId,
            dbPlatform,
            { start: dateRange.start, end: dateRange.end },
            authHeader.replace(/^Bearer\s+/i, ''),
            requestId
          )
        );
        if (live) currentData = metricsToCurrentShape(live);
      }
    }

    console.log(`✅ [${requestId}] Current data resolved:`, {
      source: isViewingCurrentPeriod ? 'live' : 'campaign_summaries',
      totalSpend: currentData?.totalSpend || 0,
      totalImpressions: currentData?.totalImpressions || 0,
      totalClicks: currentData?.totalClicks || 0,
      funnel: `${currentData?.totalBookingStep1 || 0}→${currentData?.totalBookingStep2 || 0}→${currentData?.totalBookingStep3 || 0}→${currentData?.totalReservations || 0}`,
    });

    // ===== FETCH PREVIOUS YEAR DATA =====
    // A running period must be compared with the same days a year earlier
    // (e.g. 1–5.12.2026 vs 1–5.12.2025). Stored rows hold whole weeks/months,
    // so a partial range goes through the standardized fetchers instead;
    // comparing month-to-date with all of last December showed −88%.
    if (isViewingCurrentPeriod) {
      const todayStr = formatUTCDate(new Date());
      const effectiveEnd = dateRange.end < todayStr ? dateRange.end : todayStr;
      const elapsedDays = Math.max(
        0,
        Math.round((parseUTCDate(effectiveEnd).getTime() - currentStart.getTime()) / 86_400_000)
      );
      const prevEnd = parseUTCDate(prevDateRange.start);
      prevEnd.setUTCDate(prevEnd.getUTCDate() + elapsedDays);
      const cappedEnd = formatUTCDate(prevEnd);
      if (cappedEnd < prevDateRange.end) {
        prevDateRange = { start: prevDateRange.start, end: cappedEnd };
      }
    }

    let previousMetrics = rangeIsWholePeriods(prevDateRange.start, prevDateRange.end)
      ? await fetchSummaryData(
          clientId,
          dbPlatform,
          summaryType,
          prevDateRange.start,
          prevDateRange.end,
          requestId,
          'Previous year'
        )
      : await withRetry(() =>
          fetchPartialRangeMetrics(
            clientId,
            dbPlatform,
            prevDateRange,
            authHeader.replace(/^Bearer\s+/i, ''),
            requestId
          )
        );

    if (!previousMetrics && rangeIsWholePeriods(prevDateRange.start, prevDateRange.end)) {
      // Whole-period summary missing for last year: fall back to the API for that range.
      previousMetrics = await withRetry(() =>
        fetchPartialRangeMetrics(
          clientId,
          dbPlatform,
          prevDateRange,
          authHeader.replace(/^Bearer\s+/i, ''),
          requestId
        )
      );
    }

    const previousData = previousMetrics || {
      spend: 0,
      impressions: 0,
      clicks: 0,
      booking_step_1: 0,
      booking_step_2: 0,
      booking_step_3: 0,
      reservations: 0,
      reservation_value: 0,
      email_contacts: 0,
      click_to_call: 0,
      ad_calls: null as number | null,
      total_conversion_value: 0,
      roas: 0,
      cost_per_reservation: 0,
    };

    // Calls from ads exist only on Meta; Google's click_to_call already includes call assets.
    const isMetaPlatform = !(platform === 'google_ads' || platform === 'google');
    const currentAdCalls: number | null = isMetaPlatform
      ? (Number.isFinite(Number(currentData?.adCalls)) ? Number(currentData.adCalls) : null)
      : 0;
    const previousAdCalls: number | null = isMetaPlatform ? (previousData.ad_calls ?? null) : 0;
    const currentTotalContacts = sumContacts(
      currentData?.emailContacts || 0, currentData?.phoneContacts || 0, currentAdCalls
    );
    const previousTotalContacts = sumContacts(
      previousData.email_contacts, previousData.click_to_call, previousAdCalls
    );

    // ===== CALCULATE CHANGES =====
    const changes = {
      spend: calculateChange(currentData?.totalSpend || 0, previousData.spend),
      impressions: calculateChange(currentData?.totalImpressions || 0, previousData.impressions),
      clicks: calculateChange(currentData?.totalClicks || 0, previousData.clicks),
      booking_step_1: calculateChange(
        currentData?.totalBookingStep1 || 0,
        previousData.booking_step_1
      ),
      booking_step_2: calculateChange(
        currentData?.totalBookingStep2 || 0,
        previousData.booking_step_2
      ),
      booking_step_3: calculateChange(
        currentData?.totalBookingStep3 || 0,
        previousData.booking_step_3
      ),
      reservations: calculateChange(
        currentData?.totalReservations || 0,
        previousData.reservations
      ),
      reservation_value: calculateChange(
        currentData?.totalReservationValue || 0,
        previousData.reservation_value
      ),
      email_contacts: calculateChange(currentData?.emailContacts || 0, previousData.email_contacts),
      click_to_call: calculateChange(currentData?.phoneContacts || 0, previousData.click_to_call),
      ad_calls: calculateChangeOrMissing(currentAdCalls, previousAdCalls),
      total_contacts: calculateChangeOrMissing(currentTotalContacts, previousTotalContacts),
      total_conversion_value: calculateChange(
        currentData?.totalConversionValue || currentData?.totalReservationValue || 0,
        previousData.total_conversion_value || previousData.reservation_value
      ),
      roas: calculateChange(currentData?.roas || 0, previousData.roas),
      cost_per_reservation: calculateChange(
        currentData?.costPerReservation || 0,
        previousData.cost_per_reservation
      ),
    };

    const responsePayload = {
      current: {
        spend: currentData?.totalSpend || 0,
        impressions: currentData?.totalImpressions || 0,
        clicks: currentData?.totalClicks || 0,
        booking_step_1: currentData?.totalBookingStep1 || 0,
        booking_step_2: currentData?.totalBookingStep2 || 0,
        booking_step_3: currentData?.totalBookingStep3 || 0,
        reservations: currentData?.totalReservations || 0,
        reservation_value: currentData?.totalReservationValue || 0,
        email_contacts: currentData?.emailContacts || 0,
        click_to_call: currentData?.phoneContacts || 0,
        ad_calls: currentAdCalls,
        total_contacts: currentTotalContacts,
        total_conversion_value: currentData?.totalConversionValue || currentData?.totalReservationValue || 0,
        roas: currentData?.roas || 0,
        cost_per_reservation: currentData?.costPerReservation || 0,
      },
      previous: {
        spend: previousData.spend,
        impressions: previousData.impressions,
        clicks: previousData.clicks,
        booking_step_1: previousData.booking_step_1,
        booking_step_2: previousData.booking_step_2,
        booking_step_3: previousData.booking_step_3,
        reservations: previousData.reservations,
        reservation_value: previousData.reservation_value,
        email_contacts: previousData.email_contacts,
        click_to_call: previousData.click_to_call,
        ad_calls: previousAdCalls,
        total_contacts: previousTotalContacts,
        total_conversion_value: previousData.total_conversion_value || previousData.reservation_value,
        roas: previousData.roas,
        cost_per_reservation: previousData.cost_per_reservation,
      },
      changes: {
        spend: changes.spend || 0,
        impressions: changes.impressions || 0,
        clicks: changes.clicks || 0,
        booking_step_1: changes.booking_step_1 || 0,
        booking_step_2: changes.booking_step_2 || 0,
        booking_step_3: changes.booking_step_3 || 0,
        reservations: changes.reservations || 0,
        reservation_value: changes.reservation_value || 0,
        email_contacts: changes.email_contacts || 0,
        click_to_call: changes.click_to_call || 0,
        ad_calls: changes.ad_calls || 0,
        total_contacts: changes.total_contacts || 0,
        total_conversion_value: changes.total_conversion_value || 0,
        roas: changes.roas || 0,
        cost_per_reservation: changes.cost_per_reservation || 0,
      },
      _metadata: {
        platformRequested: platform,
        platformUsed: dbPlatform,
        isWeekly,
        summaryType,
        isViewingCurrentPeriod,
        currentDateRange: dateRange,
        previousDateRange: prevDateRange,
        currentDataSource: isViewingCurrentPeriod ? 'live' : 'campaign_summaries',
        previousDataSource: 'campaign_summaries',
        previousDataFound: !!previousMetrics,
      },
    };

    console.log(`✅ [${requestId}] YoY Comparison Response:`, {
      currentSpend: responsePayload.current.spend,
      previousSpend: responsePayload.previous.spend,
      spendChange: responsePayload.changes.spend,
      currentRange: dateRange,
      previousRange: prevDateRange,
    });

    return NextResponse.json(responsePayload);
  } catch (error) {
    console.error('YoY Comparison Error:', error);
    return NextResponse.json(
      {
        error: 'Internal server error',
        details: error instanceof Error ? error.message : 'Unknown error',
      },
      { status: 500 }
    );
  }
}
