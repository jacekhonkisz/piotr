/**
 * @jest-environment node
 */

// Belmonte Krynica, week 07–13.12.2026: no usable weekly campaign_summaries row,
// complete daily_kpi_data. The report must show real campaigns (from the API)
// or none — never one "Daily Data YYYY-MM-DD" row per day.

const DAILY = [
  ['2026-12-07', 559.24, 67366], ['2026-12-08', 590.25, 741], ['2026-12-09', 462.77, 32822],
  ['2026-12-10', 448.32, 18784], ['2026-12-11', 474.31, 58587.78], ['2026-12-12', 408.81, 37857],
  ['2026-12-13', 639.06, 24004],
].map(([date, spend, value]) => ({
  client_id: 'belmonte', date, data_source: 'meta_api', total_spend: spend, total_impressions: 10000,
  total_clicks: 100, total_conversions: 1, reservations: 1, reservation_value: value,
}));

const tables: Record<string, any[]> = {};

function builder(table: string) {
  const rows = () => tables[table] || [];
  const b: any = {
    select: () => b, eq: () => b, gte: () => b, lte: () => b, order: () => b, in: () => b,
    limit: () => b,
    single: () => Promise.resolve({ data: rows()[0] ?? null, error: rows()[0] ? null : { message: 'none' } }),
    then: (resolve: any, reject: any) => Promise.resolve({ data: rows(), error: null }).then(resolve, reject),
  };
  return b;
}

jest.mock('../../lib/supabase', () => {
  const client = { from: (t: string) => builder(t), auth: { getSession: async () => ({ data: { session: null } }) } };
  return { supabase: client, supabaseAdmin: client };
});

const getMonthlyReport = jest.fn();
jest.mock('../../lib/meta-api-optimized', () => ({
  MetaAPIServiceOptimized: jest.fn().mockImplementation(() => ({
    getMonthlyReport,
    getAccountInsights: jest.fn().mockResolvedValue(null),
  })),
}));
jest.mock('../../lib/client-conversion-mappings-server', () => ({ loadClientConversionMappings: jest.fn().mockResolvedValue(null) }));
jest.mock('../../lib/meta-actions-parser', () => ({
  enhanceCampaignsWithConversions: (rows: any[]) => rows,
  aggregateConversionMetrics: (rows: any[]) => ({
    reservations: rows.reduce((s, r) => s + (r.reservations || 0), 0),
    reservation_value: rows.reduce((s, r) => s + (r.reservation_value || 0), 0),
  }),
}));
jest.mock('../../lib/dynamic-conversion-discovery', () => ({ metaCampaignsToDynamicMetricMap: () => ({}) }));
jest.mock('../../lib/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));

import { StandardizedDataFetcher } from '../../lib/standardized-data-fetcher';

const WEEK = { start: '2026-12-07', end: '2026-12-13' };

beforeAll(() => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.useFakeTimers({ now: new Date('2026-12-14T05:00:00Z'), doNotFake: ['setTimeout', 'setImmediate', 'nextTick'] });
});
afterAll(() => jest.useRealTimers());

beforeEach(() => {
  getMonthlyReport.mockReset();
  tables.campaign_summaries = [];
  tables.daily_kpi_data = DAILY;
  tables.clients = [{ id: 'belmonte', name: 'Hotel Belmonte Krynica-Zdrój', ad_account_id: '438600948208231', system_user_token: 't' }];
});

const isDayRow = (c: any) => /^Daily Data/.test(c.campaign_name || '') || String(c.campaign_id).startsWith('daily-');

it('uses real campaigns from the API when no weekly summary exists', async () => {
  getMonthlyReport.mockResolvedValue([
    { campaign_id: '1', campaign_name: '[PBM] HOT | Remarketing | www i SM', spend: '2000', impressions: '50000', inline_link_clicks: '600', reservations: 5, reservation_value: 150000 },
    { campaign_id: '2', campaign_name: '[PBM] Cold | Aktywność | Fani FB', spend: '1582.76', impressions: '20000', inline_link_clicks: '100', reservations: 1, reservation_value: 90161.78 },
  ]);
  const result = await StandardizedDataFetcher.fetchData({ clientId: 'belmonte', dateRange: WEEK, platform: 'meta', reason: 'test' });

  expect(result.success).toBe(true);
  expect(result.debug.source).toBe('live-api-with-cache-storage');
  expect(result.data.campaigns.map((c: any) => c.campaign_name)).toEqual([
    '[PBM] HOT | Remarketing | www i SM', '[PBM] Cold | Aktywność | Fani FB',
  ]);
  expect(result.data.campaigns.some(isDayRow)).toBe(false);
  expect(result.data.campaignDataAvailable).not.toBe(false);
  expect(result.data.stats.totalSpend).toBeCloseTo(3582.76, 2);
});

it('returns daily totals without fake campaigns when the API is unavailable', async () => {
  getMonthlyReport.mockRejectedValue(new Error('Meta API down'));
  const result = await StandardizedDataFetcher.fetchData({ clientId: 'belmonte', dateRange: WEEK, platform: 'meta', reason: 'test' });

  expect(result.success).toBe(true);
  expect(result.debug.source).toBe('daily-kpi-data');
  expect(result.data.campaigns).toEqual([]);
  expect(result.data.campaignDataAvailable).toBe(false);
  // Totals and conversions are still the full week
  expect(result.data.stats.totalSpend).toBeCloseTo(3582.76, 2);
  expect(result.data.conversionMetrics.reservation_value).toBeCloseTo(240161.78, 2);
});

it('drops placeholder rows and merges by campaign_id when serving a stored summary', async () => {
  tables.campaign_summaries = [{
    client_id: 'belmonte', summary_type: 'weekly', summary_date: '2026-12-07', platform: 'meta',
    last_updated: '2026-12-14T03:00:00Z', total_spend: 1000, total_impressions: 1, total_clicks: 1,
    campaign_data: [
      { campaign_id: '1', campaign_name: 'Stara nazwa', spend: 400, date_stop: '2026-12-09' },
      { campaign_id: '1', campaign_name: 'Nowa nazwa', spend: 600, date_stop: '2026-12-13' },
      { campaign_id: 'daily-campaign-2026-12-10', campaign_name: 'Daily Data 2026-12-10', spend: 448.32 },
    ],
  }];
  const result = await StandardizedDataFetcher.fetchData({ clientId: 'belmonte', dateRange: WEEK, platform: 'meta', reason: 'test' });

  expect(result.debug.source).toBe('campaign-summaries-database');
  expect(result.data.campaigns).toHaveLength(1);
  expect(result.data.campaigns[0].campaign_name).toBe('Nowa nazwa');
  expect(result.data.campaigns[0].spend).toBe(1000);
  expect(getMonthlyReport).not.toHaveBeenCalled();
});
