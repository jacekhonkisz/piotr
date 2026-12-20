/**
 * @jest-environment node
 *
 * A whole-months range spanning several months (e.g. a quarter) must be served
 * from campaign_summaries only when every month has a complete stored row: the
 * rows are summed and the ratios recomputed from the sums. If any month is
 * missing (or was stored before it ended) the stored rows must not be used,
 * so the range is never under-reported as a partial sum.
 */

type Row = Record<string, any>;
const tables: Record<string, Row[]> = {};
const inCalls: Array<{ table: string; field: string; values: unknown[] }> = [];

// Minimal PostgREST stub that honours eq()/in() filters so the month lookup is real.
function builder(table: string) {
  const filters: Array<(r: Row) => boolean> = [];
  const rows = () => (tables[table] || []).filter(r => filters.every(f => f(r)));
  const b: any = {
    select: () => b,
    order: () => b,
    gte: () => b,
    lte: () => b,
    limit: () => b,
    eq: (field: string, value: unknown) => {
      filters.push(r => r[field] === value);
      return b;
    },
    in: (field: string, values: unknown[]) => {
      inCalls.push({ table, field, values });
      filters.push(r => values.includes(r[field]));
      return b;
    },
    single: () => Promise.resolve({ data: rows()[0] ?? null, error: rows()[0] ? null : { message: 'none' } }),
    maybeSingle: () => Promise.resolve({ data: rows()[0] ?? null, error: null }),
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
  aggregateConversionMetrics: () => ({ reservations: 0, reservation_value: 0 }),
}));
jest.mock('../../lib/dynamic-conversion-discovery', () => ({ metaCampaignsToDynamicMetricMap: () => ({}) }));
jest.mock('../../lib/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));

import { StandardizedDataFetcher } from '../../lib/standardized-data-fetcher';

const CLIENT = 'client-1';
const QUARTER = { start: '2026-07-01', end: '2026-09-30' };

function monthRow(summaryDate: string, overrides: Row = {}): Row {
  return {
    client_id: CLIENT,
    summary_type: 'monthly',
    platform: 'meta',
    summary_date: summaryDate,
    last_updated: '2026-10-05T03:00:00Z', // collected after every month in the quarter ended
    ...overrides,
  };
}

const JULY = monthRow('2026-07-01', {
  total_spend: 1000, total_impressions: 100000, total_clicks: 1000, total_conversions: 10,
  reservations: 4, reservation_value: 8000, booking_step_1: 50, click_to_call: 3, reach: 40000,
  average_ctr: 1, average_cpc: 1, roas: 8,
  campaign_data: [{ campaign_id: '120200000000000001', campaign_name: 'Lato', spend: 1000 }],
});
const AUGUST = monthRow('2026-08-01', {
  total_spend: '2000.50', total_impressions: 50000, total_clicks: 2000, total_conversions: 20,
  reservations: 6, reservation_value: 12000, booking_step_1: 70, click_to_call: 2, reach: 55000,
  average_ctr: 4, average_cpc: 1.0003, roas: 6,
  campaign_data: [{ campaign_id: '120200000000000001', campaign_name: 'Lato', spend: 2000.5 }],
});
const SEPTEMBER = monthRow('2026-09-01', {
  total_spend: 3000, total_impressions: 150000, total_clicks: 1000, total_conversions: 5,
  reservations: 0, reservation_value: 0, booking_step_1: 30, click_to_call: 0, reach: 30000,
  average_ctr: 0.67, average_cpc: 3, roas: 0,
  campaign_data: [{ campaign_id: '120200000000000002', campaign_name: 'Jesień', spend: 3000 }],
});

const fetchFromCachedSummaries = (dateRange: { start: string; end: string }, platform = 'meta') =>
  (StandardizedDataFetcher as any).fetchFromCachedSummaries(CLIENT, dateRange, platform);

beforeAll(() => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.useFakeTimers({ now: new Date('2026-12-14T05:00:00Z'), doNotFake: ['setTimeout', 'setImmediate', 'nextTick'] });
});
afterAll(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

beforeEach(() => {
  getMonthlyReport.mockReset();
  inCalls.length = 0;
  tables.campaign_summaries = [];
  tables.daily_kpi_data = [];
  tables.clients = [{ id: CLIENT, name: 'Hotel', ad_account_id: 'act_123', system_user_token: 't' }];
});

describe('multi-month whole-period range from campaign_summaries', () => {
  it('sums every month and recomputes the ratios from the sums', async () => {
    tables.campaign_summaries = [JULY, AUGUST, SEPTEMBER];

    const result = await fetchFromCachedSummaries(QUARTER);

    expect(result.success).toBe(true);
    expect(inCalls).toEqual([
      { table: 'campaign_summaries', field: 'summary_date', values: ['2026-07-01', '2026-08-01', '2026-09-01'] },
    ]);

    const { stats, conversionMetrics, campaigns } = result.data;
    expect(stats.totalSpend).toBeCloseTo(6000.5, 2);
    expect(stats.totalImpressions).toBe(300000);
    expect(stats.totalClicks).toBe(4000);
    expect(stats.totalConversions).toBe(35);
    // Ratios recomputed from the sums, not averaged or taken from one month.
    expect(stats.averageCtr).toBeCloseTo((4000 / 300000) * 100, 6);
    expect(stats.averageCpc).toBeCloseTo(6000.5 / 4000, 6);
    expect(conversionMetrics.reservations).toBe(10);
    expect(conversionMetrics.reservation_value).toBe(20000);
    expect(conversionMetrics.roas).toBeCloseTo(20000 / 6000.5, 2);
    expect(conversionMetrics.cost_per_reservation).toBeCloseTo(600.05, 2);
    expect(conversionMetrics.booking_step_1).toBe(150);
    expect(conversionMetrics.click_to_call).toBe(5);
    // Reach is not additive: max monthly reach is kept as a lower bound.
    expect(conversionMetrics.reach).toBe(55000);
    expect(conversionMetrics.frequency).toBe(0);
    // Campaigns merged across months by id.
    const byId = Object.fromEntries(campaigns.map((c: any) => [c.campaign_id, c.spend]));
    expect(byId).toEqual({ '120200000000000001': 3000.5, '120200000000000002': 3000 });
  });

  it('does not return a partial sum when one month is missing', async () => {
    tables.campaign_summaries = [JULY, SEPTEMBER];

    const result = await fetchFromCachedSummaries(QUARTER);

    expect(result).toEqual({ success: false });
  });

  it('does not return a partial sum when one month was stored before it ended', async () => {
    tables.campaign_summaries = [JULY, { ...AUGUST, last_updated: '2026-08-20T03:00:00Z' }, SEPTEMBER];

    const result = await fetchFromCachedSummaries(QUARTER);

    expect(result).toEqual({ success: false });
  });

  it('only uses rows for the requested platform', async () => {
    tables.campaign_summaries = [JULY, { ...AUGUST, platform: 'google' }, SEPTEMBER];

    expect(await fetchFromCachedSummaries(QUARTER)).toEqual({ success: false });
  });

  it('fetchData falls through to the live API instead of serving the partial sum', async () => {
    tables.campaign_summaries = [JULY, SEPTEMBER];
    getMonthlyReport.mockResolvedValue([
      { campaign_id: '120200000000000001', campaign_name: 'Lato', spend: '7000', impressions: '400000', inline_link_clicks: '5000' },
    ]);

    const result = await StandardizedDataFetcher.fetchData({ clientId: CLIENT, dateRange: QUARTER, platform: 'meta', reason: 'test' });

    expect(result.debug?.source).not.toBe('campaign-summaries-database');
    expect(getMonthlyReport).toHaveBeenCalledWith('123', QUARTER.start, QUARTER.end);
    expect(result.data.stats.totalSpend).toBeCloseTo(7000, 2);
  });

  it('fetchData serves the summed months when every month is stored', async () => {
    tables.campaign_summaries = [JULY, AUGUST, SEPTEMBER];

    const result = await StandardizedDataFetcher.fetchData({ clientId: CLIENT, dateRange: QUARTER, platform: 'meta', reason: 'test' });

    expect(result.success).toBe(true);
    expect(result.debug.source).toBe('campaign-summaries-database');
    expect(result.data.stats.totalSpend).toBeCloseTo(6000.5, 2);
    expect(getMonthlyReport).not.toHaveBeenCalled();
  });
});
