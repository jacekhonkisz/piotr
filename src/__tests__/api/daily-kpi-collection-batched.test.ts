/**
 * @jest-environment node
 *
 * Daily KPI cron: which days it collects, which clients it takes, and how it
 * treats an empty (no delivery) answer from Meta.
 */
import { NextRequest } from 'next/server';
import type { SupabaseFake } from '../__helpers__/supabase-fake';

jest.mock('@/lib/supabase', () => {
  const { createSupabaseFake } = require('../__helpers__/supabase-fake');
  const fake = createSupabaseFake();
  return { supabaseAdmin: fake.client, __fake: fake };
});

const getCampaignInsights = jest.fn();
const getAccountInsights = jest.fn();
jest.mock('@/lib/meta-api-optimized', () => ({
  MetaAPIService: jest.fn().mockImplementation(() => ({ getCampaignInsights, getAccountInsights })),
}));

jest.mock('@/lib/client-conversion-mappings-server', () => ({
  loadClientConversionMappings: jest.fn().mockResolvedValue({}),
}));

jest.mock('@/lib/cron-auth', () => ({
  verifyCronAuth: jest.fn(() => true),
  createUnauthorizedResponse: jest.fn(),
}));

const db: SupabaseFake = require('@/lib/supabase').__fake;
const { POST } = require('../../app/api/automated/daily-kpi-collection-batched/route');

const CLIENT = {
  id: 'client-1',
  name: 'Hotel Test',
  email: 'hotel@example.com',
  ad_account_id: 'act_123',
  meta_access_token: null,
  system_user_token: 'system-token',
  api_status: 'valid',
};

const CAMPAIGN = {
  campaign_id: '1',
  campaign_name: 'Kampania',
  spend: '100.50',
  impressions: '1000',
  clicks: '20',
  inline_link_clicks: '15',
  reach: '800',
  actions: [],
};

function request(query = 'offset=0&limit=5', body?: unknown) {
  return new NextRequest(`http://localhost/api/automated/daily-kpi-collection-batched?${query}`, {
    method: 'POST',
    body: body ? JSON.stringify(body) : undefined,
    headers: { authorization: 'Bearer test' },
  });
}

function upsertsFor(table: string) {
  return db.queries
    .filter(q => q.table === table)
    .flatMap(q => q.calls.filter(([m]) => m === 'upsert').map(([, args]) => args[0] as any));
}

describe('daily-kpi-collection-batched', () => {
  beforeEach(() => {
    jest.useFakeTimers({
      now: new Date('2026-12-20T03:00:00Z'),
      doNotFake: ['setTimeout', 'setInterval', 'setImmediate', 'nextTick', 'queueMicrotask'],
    });
    db.reset();
    getCampaignInsights.mockReset();
    getAccountInsights.mockReset();
    getAccountInsights.mockResolvedValue({ reach: '900' });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('skips clients without an ad account and orders batches by id', async () => {
    db.queue('clients', { data: [], error: null });

    await POST(request());

    const clientQuery = db.queries.find(q => q.table === 'clients')!;
    expect(clientQuery.calls).toContainEqual(['not', ['ad_account_id', 'is', null]]);
    expect(clientQuery.calls).toContainEqual(['order', ['id', { ascending: true }]]);
  });

  it('refreshes the last 3 days and fills missing days from the 14-day lookback', async () => {
    db.queue('clients', { data: [CLIENT], error: null });
    // Stored rows for 4..14 days ago, except 2026-12-14 (6 days ago) and 2026-12-11 (9 days ago).
    const stored = [];
    for (let i = 4; i <= 14; i++) {
      const d = new Date('2026-12-20T00:00:00Z');
      d.setUTCDate(d.getUTCDate() - i);
      const day = d.toISOString().split('T')[0];
      if (day !== '2026-12-14' && day !== '2026-12-11') {
        stored.push({ client_id: CLIENT.id, date: day, total_spend: 50 });
      }
    }
    db.queue('daily_kpi_data', { data: stored, error: null });
    getCampaignInsights.mockResolvedValue([CAMPAIGN]);

    const res = await POST(request());
    const json = await res.json();

    const requestedDays = getCampaignInsights.mock.calls.map(c => c[1]);
    expect(requestedDays).toEqual(['2026-12-19', '2026-12-18', '2026-12-17', '2026-12-14', '2026-12-11']);
    expect(getCampaignInsights.mock.calls[0][0]).toBe('123'); // act_ prefix stripped
    expect(json.mode).toBe('refresh-and-gaps');

    const written = upsertsFor('daily_kpi_data');
    expect(written.map(r => r.date)).toEqual(requestedDays);
    expect(written[0]).toMatchObject({ client_id: CLIENT.id, data_source: 'meta_api', total_spend: 100.5, reach: 900 });
  });

  it('stores an empty (no delivery) day as zeros, but never replaces stored real numbers with it', async () => {
    db.queue('clients', { data: [CLIENT], error: null });
    db.queue('daily_kpi_data', {
      data: [{ client_id: CLIENT.id, date: '2026-12-18', total_spend: 321 }],
      error: null,
    });
    getCampaignInsights.mockResolvedValue([]);

    await POST(request('offset=0&limit=5&days=3'));

    const written = upsertsFor('daily_kpi_data');
    // 2026-12-18 already has real spend -> kept; the other two days become zero rows.
    expect(written.map(r => r.date).sort()).toEqual(['2026-12-17', '2026-12-19']);
    for (const row of written) {
      expect(row).toMatchObject({ total_spend: 0, total_impressions: 0, campaigns_count: 0 });
    }
  });

  it('collects every day of a ?days=N backfill window', async () => {
    db.queue('clients', { data: [CLIENT], error: null });
    db.queue('daily_kpi_data', { data: [], error: null });
    getCampaignInsights.mockResolvedValue([CAMPAIGN]);

    const res = await POST(request('offset=0&limit=5&days=5'));
    const json = await res.json();

    expect(getCampaignInsights.mock.calls.map(c => c[1])).toEqual([
      '2026-12-19', '2026-12-18', '2026-12-17', '2026-12-16', '2026-12-15',
    ]);
    expect(json.mode).toBe('backfill');
    expect(json.successCount).toBe(5);
  });

  it('collects only the explicit body.date when given', async () => {
    db.queue('clients', { data: [CLIENT], error: null });
    db.queue('daily_kpi_data', { data: [], error: null });
    getCampaignInsights.mockResolvedValue([CAMPAIGN]);

    await POST(request('offset=0&limit=5', { date: '2026-12-01' }));

    expect(getCampaignInsights.mock.calls.map(c => c[1])).toEqual(['2026-12-01']);
  });
});
