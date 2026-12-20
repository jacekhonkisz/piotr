import { NextRequest, NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';
import { MetaAPIService } from '@/lib/meta-api-optimized';
import { enhanceCampaignsWithConversions } from '@/lib/meta-actions-parser';
import logger from '@/lib/logger';
import { DataValidator } from '@/lib/data-validation';
import { withRetry } from '@/lib/retry-helper';
import { verifyCronAuth, createUnauthorizedResponse } from '@/lib/cron-auth';

// 🔒 SECURITY: This endpoint is PROTECTED with CRON_SECRET authentication
// 🆕 BATCHED VERSION: Processes clients in batches to avoid Vercel timeout (10s on Hobby plan)
// Query params: ?offset=0&limit=5[&days=N]
//
// Each run collects, per client:
//  - the last REFRESH_DAYS days ending yesterday (Meta keeps revising spend and
//    conversions for a few days, so a single pass on "yesterday" left stale values),
//  - plus up to MAX_GAP_DAYS missing days from the last GAP_LOOKBACK_DAYS days
//    (a failed or skipped night used to leave a permanent hole).
// `?days=N` (max 62) collects every one of the last N days instead - for a
// one-off backfill. A POST body `{ date: 'YYYY-MM-DD' }` collects just that day.

export const maxDuration = 300;

const REFRESH_DAYS = 3;
const GAP_LOOKBACK_DAYS = 14;
const MAX_GAP_DAYS = 7;
const MAX_BACKFILL_DAYS = 62;

function isoDaysAgo(daysAgo: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - daysAgo);
  return d.toISOString().split('T')[0]!;
}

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
  if (!verifyCronAuth(request)) {
    return createUnauthorizedResponse();
  }
  
  try {
    // 🆕 GET BATCH PARAMETERS from URL
    const { searchParams } = new URL(request.url);
    const offset = parseInt(searchParams.get('offset') || '0');
    const limit = parseInt(searchParams.get('limit') || '5');
    
    logger.info(`🚀 Starting BATCHED daily KPI collection (offset: ${offset}, limit: ${limit})...`);
    
    if (!supabaseAdmin) {
      return NextResponse.json({ error: 'Database connection error' }, { status: 500 });
    }

    // Which days to collect: an explicit body.date, a ?days=N backfill window,
    // or the default rolling refresh plus gap filling (see header comment).
    const body = await request.json().catch(() => ({}));
    const explicitDate: string | null =
      typeof body.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.date) ? body.date : null;
    const backfillDaysParam = parseInt(searchParams.get('days') || '0');
    const backfillDays = Number.isFinite(backfillDaysParam)
      ? Math.min(Math.max(backfillDaysParam, 0), MAX_BACKFILL_DAYS)
      : 0;

    console.log(`📅 Collection mode: ${explicitDate ? `single day ${explicitDate}` : backfillDays ? `backfill last ${backfillDays} days` : `refresh ${REFRESH_DAYS} days + gaps (${GAP_LOOKBACK_DAYS}-day lookback)`}`);

    // 🆕 Get clients with OFFSET and LIMIT for batching
    // ✅ FIX: Select BOTH meta_access_token AND system_user_token
    const { data: clients, error: clientError } = await supabaseAdmin
      .from('clients')
      .select('id, name, email, ad_account_id, meta_access_token, system_user_token, api_status')
      .eq('api_status', 'valid')
      // Clients without an ad account have nothing to collect; letting them take
      // batch slots pushed real clients past the last batch.
      .not('ad_account_id', 'is', null)
      .order('id', { ascending: true }) // stable order so offset batches don't skip/repeat clients
      .range(offset, offset + limit - 1); // Supabase uses range(start, end)

    if (clientError) {
      console.error('❌ Error fetching clients:', clientError);
      return NextResponse.json({ error: 'Failed to fetch clients' }, { status: 500 });
    }

    if (!clients || clients.length === 0) {
      logger.info(`⚠️ No clients found in batch (offset: ${offset}, limit: ${limit})`);
      return NextResponse.json({ 
        success: true, 
        message: 'No clients in this batch',
        offset,
        limit,
        processed: 0 
      });
    }

    console.log(`👥 Processing ${clients.length} clients in this batch (offset: ${offset})`);

    const results = [];
    let successCount = 0;
    let failureCount = 0;
    let skippedCount = 0;

    // Rows already stored for this batch, to find gaps and to never replace real
    // numbers with an empty API answer.
    const lookbackDays = Math.max(GAP_LOOKBACK_DAYS, backfillDays);
    const { data: existingRows, error: existingError } = await supabaseAdmin
      .from('daily_kpi_data')
      .select('client_id, date, total_spend')
      .eq('data_source', 'meta_api')
      .in('client_id', clients.map(c => c.id))
      .gte('date', isoDaysAgo(lookbackDays))
      .lte('date', isoDaysAgo(1));
    if (existingError) {
      console.error('❌ Error reading existing daily KPI rows:', existingError);
      return NextResponse.json({ error: 'Failed to read existing daily KPI rows' }, { status: 500 });
    }
    const existingSpend = new Map<string, number>();
    for (const row of existingRows || []) {
      existingSpend.set(`${row.client_id}:${row.date}`, Number(row.total_spend) || 0);
    }

    const datesForClient = (clientId: string): string[] => {
      if (explicitDate) return [explicitDate];
      if (backfillDays > 0) {
        return Array.from({ length: backfillDays }, (_, i) => isoDaysAgo(i + 1));
      }
      const refresh = Array.from({ length: REFRESH_DAYS }, (_, i) => isoDaysAgo(i + 1));
      const gaps: string[] = [];
      for (let i = REFRESH_DAYS + 1; i <= GAP_LOOKBACK_DAYS && gaps.length < MAX_GAP_DAYS; i++) {
        const day = isoDaysAgo(i);
        if (!existingSpend.has(`${clientId}:${day}`)) gaps.push(day);
      }
      return [...refresh, ...gaps];
    };

    // Process each client with retry logic
    for (const client of clients) {
      // ✅ FIX: Check for EITHER system_user_token OR meta_access_token
      const metaToken = (client as any).system_user_token || client.meta_access_token;
      const tokenType = (client as any).system_user_token ? 'system_user (permanent)' : 'access_token (60-day)';
      
      // Skip clients without required Meta credentials
      if (!metaToken || !client.ad_account_id) {
        console.log(`⏭️ Skipping ${client.name} - missing Meta credentials`);
        skippedCount++;
        results.push({
          clientId: client.id,
          clientName: client.name,
          success: false,
          error: 'Missing Meta credentials',
          skipped: true
        });
        continue;
      }
      
      console.log(`\n📝 Processing: ${client.name} (using ${tokenType})`);

      for (const targetDate of datesForClient(client.id)) {
        const result = await withRetry(async () => {
          // ✅ FIX: Use the correct token (system_user_token preferred)
          const metaAPI = new MetaAPIService(metaToken!);

          const adAccountId = client.ad_account_id.startsWith('act_')
            ? client.ad_account_id.substring(4)
            : client.ad_account_id;

          // Fetch campaigns data for the target date. Throws MetaApiError on API
          // failure, so a failed call never writes a zero row.
          const rawCampaigns = await metaAPI.getCampaignInsights(
            adAccountId,
            targetDate,
            targetDate
          );
          
          // An empty but successful answer means no delivery that day: store it as a
          // zero day so it is not a gap - unless real numbers are already stored
          // (then keep them rather than trusting an empty answer).
          if ((!rawCampaigns || rawCampaigns.length === 0) && (existingSpend.get(`${client.id}:${targetDate}`) || 0) > 0) {
            return {
              clientId: client.id,
              clientName: client.name,
              date: targetDate,
              keptExisting: true,
              campaigns: 0,
              spend: existingSpend.get(`${client.id}:${targetDate}`) || 0,
              clicks: 0,
              impressions: 0,
              conversions: 0
            };
          }

          // Parse actions arrays into structured funnel metrics
          const { loadClientConversionMappings } = await import('../../../../lib/client-conversion-mappings-server');
          const conversionMappings = await loadClientConversionMappings(client.id);
          const campaigns = enhanceCampaignsWithConversions(rawCampaigns, conversionMappings);

          console.log(`📊 Found ${campaigns.length} campaigns for ${client.name}`);

          // Aggregate daily totals INCLUDING conversion metrics.
          // Canonical contract v1 (Meta): total_clicks = inline_link_clicks ?? clicks
          // (matches Meta Business Suite "Link clicks").
          const dailyTotals = campaigns.reduce((totals: any, campaign: any) => ({
              totalClicks: totals.totalClicks + (parseInt(campaign.inline_link_clicks ?? campaign.clicks ?? 0) || 0),
              totalImpressions: totals.totalImpressions + (parseInt(campaign.impressions) || 0),
              totalSpend: totals.totalSpend + (parseFloat(campaign.spend) || 0),
              totalConversions: totals.totalConversions + (parseInt(campaign.conversions) || 0),
              campaignsCount: totals.campaignsCount + 1,
              clickToCall: totals.clickToCall + (parseInt(campaign.click_to_call) || 0),
              adCalls: totals.adCalls + (parseInt(campaign.ad_calls) || 0),
              emailContacts: totals.emailContacts + (parseInt(campaign.email_contacts) || 0),
              bookingStep1: totals.bookingStep1 + (parseInt(campaign.booking_step_1) || 0),
              bookingStep2: totals.bookingStep2 + (parseInt(campaign.booking_step_2) || 0),
              bookingStep3: totals.bookingStep3 + (parseInt(campaign.booking_step_3) || 0),
              reservations: totals.reservations + (parseInt(campaign.reservations) || 0),
              reservationValue: totals.reservationValue + (parseFloat(campaign.reservation_value) || 0),
              // Reach is NOT additive (one person can be reached by several campaigns):
              // keep the largest campaign reach as a lower bound; replaced below by the
              // account-level reach from the API when available.
              reach: Math.max(totals.reach, parseInt(campaign.reach) || 0)
            }), {
              totalClicks: 0,
              totalImpressions: 0,
              totalSpend: 0,
              totalConversions: 0,
              campaignsCount: 0,
              clickToCall: 0,
              adCalls: 0,
              emailContacts: 0,
              bookingStep1: 0,
              bookingStep2: 0,
              bookingStep3: 0,
              reservations: 0,
              reservationValue: 0,
              reach: 0
            });

            // Account-level (deduplicated) reach for the day straight from the API.
            try {
              const accountInsights = await metaAPI.getAccountInsights(adAccountId, targetDate, targetDate);
              const accountReach = parseInt(accountInsights?.reach) || 0;
              if (accountReach > 0) {
                dailyTotals.reach = accountReach;
              }
            } catch (reachError) {
              console.warn(`⚠️ Account-level reach unavailable for ${client.name}; using max campaign reach (lower bound)`, reachError);
            }

            // Calculate derived metrics
            const averageCTR = dailyTotals.totalImpressions > 0 ? 
              (dailyTotals.totalClicks / dailyTotals.totalImpressions) * 100 : 0;
            const averageCPC = dailyTotals.totalClicks > 0 ? 
              dailyTotals.totalSpend / dailyTotals.totalClicks : 0;

            // Prepare database record
            const dailyRecord = {
              client_id: client.id,
              date: targetDate,
              total_clicks: dailyTotals.totalClicks,
              total_impressions: dailyTotals.totalImpressions,
              total_spend: Math.round(dailyTotals.totalSpend * 100) / 100,
              total_conversions: dailyTotals.totalConversions,
              average_ctr: Math.round(averageCTR * 100) / 100,
              average_cpc: Math.round(averageCPC * 100) / 100,
              campaigns_count: dailyTotals.campaignsCount,
              data_source: 'meta_api',
              created_at: new Date().toISOString(),
              click_to_call: dailyTotals.clickToCall,
              ad_calls: dailyTotals.adCalls,
              email_contacts: dailyTotals.emailContacts,
              booking_step_1: dailyTotals.bookingStep1,
              booking_step_2: dailyTotals.bookingStep2,
              booking_step_3: dailyTotals.bookingStep3,
              reservations: dailyTotals.reservations,
              reservation_value: Math.round(dailyTotals.reservationValue * 100) / 100,
              reach: dailyTotals.reach
            };

            // Validate data before saving
            console.log(`🛡️ Validating data for ${client.name}...`);
            const validation = DataValidator.validate(dailyRecord);
            
            if (!validation.isValid) {
              const errorMsg = validation.errors.map(e => `${e.field}: ${e.message}`).join('; ');
              throw new Error(`Data validation failed: ${errorMsg}`);
            }
            
            if (validation.warnings.length > 0) {
              console.warn(`⚠️ Validation warnings for ${client.name}:`, validation.warnings);
            }
            
          console.log(`✅ Data validation passed for ${client.name}`);

          // Store in database
          const { error: insertError } = await supabaseAdmin!
            .from('daily_kpi_data')
            .upsert(dailyRecord, {
              onConflict: 'client_id,date,data_source'
            });

          if (insertError) {
            throw new Error(`Failed to store daily KPI: ${insertError.message}`);
          }

          console.log(`✅ Successfully processed ${client.name}: ${dailyTotals.campaignsCount} campaigns, $${dailyTotals.totalSpend.toFixed(2)} spend`);
          
          return {
            clientId: client.id,
            clientName: client.name,
            date: targetDate,
            campaigns: dailyTotals.campaignsCount,
            spend: dailyTotals.totalSpend,
            clicks: dailyTotals.totalClicks,
            impressions: dailyTotals.totalImpressions,
            conversions: dailyTotals.totalConversions
          };
        }, {
          maxRetries: 2, // Reduced retries for batched version (to stay under timeout)
          baseDelay: 1000, // Faster retries
          enableJitter: true,
          onRetry: (attempt, error, delay) => {
            console.log(`⏳ ${client.name} retry #${attempt} in ${Math.round(delay/1000)}s: ${error.message}`);
          }
        });

        // Handle retry result
        if (result.success && result.data) {
          successCount++;
          results.push({
            ...result.data,
            success: true,
            attempts: result.attempts,
            totalTime: `${Math.round(result.totalTime/1000)}s`
          });
        } else {
          failureCount++;
          results.push({
            clientId: client.id,
            clientName: client.name,
            date: targetDate,
            success: false,
            error: result.error?.message || 'Unknown error',
            attempts: result.attempts,
            totalTime: `${Math.round((result.totalTime || 0)/1000)}s`
          });
        }
      }
      
      // Shorter delay between clients (batched processing)
      if (clients.indexOf(client) < clients.length - 1) {
        await new Promise(resolve => setTimeout(resolve, 500)); // 500ms vs 1000ms
      }
    }

    logger.info('\n📊 Batch Collection Summary:');
    console.log(`✅ Successful: ${successCount}`);
    console.log(`❌ Failed: ${failureCount}`);
    console.log(`⏭️ Skipped: ${skippedCount}`);
    console.log(`📈 Batch size: ${clients.length}`);
    console.log(`🔢 Offset: ${offset}, Limit: ${limit}`);

    return NextResponse.json({
      success: true,
      mode: explicitDate ? 'single-day' : backfillDays ? 'backfill' : 'refresh-and-gaps',
      batch: {
        offset,
        limit,
        processed: clients.length
      },
      successCount,
      failureCount,
      skippedCount,
      results
    });

  } catch (error) {
    console.error('❌ Batched daily collection failed:', error);
    return NextResponse.json({ 
      error: 'Internal server error',
      details: error instanceof Error ? error.message : 'Unknown error'
    }, { status: 500 });
  }
}



