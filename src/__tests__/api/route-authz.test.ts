/**
 * @jest-environment node
 *
 * Route-level authorization for routes that used to answer without (enough) auth:
 *  - GET /api/admin/google-ads-settings returned the Google Ads OAuth secrets to
 *    any signed-in user; it now requires an admin.
 *  - GET /api/previous-month-metrics answered anyone; it now requires a signed-in
 *    user who may access the requested client.
 */

import { NextRequest } from 'next/server';

jest.mock('../../lib/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() },
}));

// Supabase stub: from(table) returns a chain whose terminal call resolves to the
// next queued result for that table. getUser drives the real authenticateRequest.
const getUser = jest.fn();
const tableResults: Record<string, Array<{ data: any; error: any }>> = {};
const from = jest.fn((table: string) => {
  const next = () => Promise.resolve(tableResults[table]?.shift() ?? { data: null, error: null });
  const chain: any = {};
  for (const m of ['select', 'eq', 'in', 'order', 'limit', 'insert', 'update']) chain[m] = () => chain;
  chain.single = next;
  chain.maybeSingle = next;
  chain.then = (resolve: any, reject: any) => next().then(resolve, reject);
  return chain;
});
jest.mock('@supabase/supabase-js', () => ({
  createClient: jest.fn(() => ({ auth: { getUser: (...a: unknown[]) => getUser(...a) }, from: (t: string) => from(t) })),
}));

import { GET as getGoogleAdsSettings } from '../../app/api/admin/google-ads-settings/route';
import { GET as getPreviousMonthMetrics } from '../../app/api/previous-month-metrics/route';

function signInAs(user: { id: string; email: string }, role: 'admin' | 'client') {
  getUser.mockResolvedValue({ data: { user }, error: null });
  (tableResults.profiles ||= []).push({ data: { role }, error: null });
}

function get(url: string, token?: string) {
  return new NextRequest(url, { headers: token ? { authorization: `Bearer ${token}` } : {} });
}

const tablesRead = () => from.mock.calls.map(([table]) => table);

beforeEach(() => {
  jest.clearAllMocks();
  for (const key of Object.keys(tableResults)) delete tableResults[key];
  global.fetch = jest.fn().mockRejectedValue(new Error('network calls are not allowed in this test'));
});

describe('GET /api/admin/google-ads-settings', () => {
  const URL_ = 'http://localhost/api/admin/google-ads-settings';

  it('returns 401 without auth', async () => {
    const response = await getGoogleAdsSettings(get(URL_));

    expect(response.status).toBe(401);
    expect(tablesRead()).not.toContain('system_settings');
  });

  it('returns 403 for an authenticated non-admin user and never reads the secrets', async () => {
    signInAs({ id: 'u1', email: 'hotel@example.com' }, 'client');

    const response = await getGoogleAdsSettings(get(URL_, 'client-token'));

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'Admin access required' });
    expect(tablesRead()).not.toContain('system_settings');
  });

  it('lets an admin through', async () => {
    signInAs({ id: 'a1', email: 'admin@example.com' }, 'admin');
    tableResults.system_settings = [
      { data: [{ key: 'google_ads_manager_customer_id', value: '"123-456-7890"' }], error: null },
      { data: [{ updated_at: '2026-12-01T00:00:00Z' }], error: null },
    ];

    const response = await getGoogleAdsSettings(get(URL_, 'admin-token'));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.settings.google_ads_manager_customer_id).toBe('123-456-7890');
  });
});

describe('GET /api/previous-month-metrics', () => {
  const URL_ = 'http://localhost/api/previous-month-metrics?clientId=client-1&platform=meta';

  it('returns 401 without auth and does not read campaign data', async () => {
    const response = await getPreviousMonthMetrics(get(URL_));

    expect(response.status).toBe(401);
    expect(tablesRead()).not.toContain('campaign_summaries');
  });

  it("returns 403 for a client user asking for another client's metrics", async () => {
    signInAs({ id: 'u2', email: 'other@example.com' }, 'client');
    tableResults.clients = [{ data: { id: 'client-1', email: 'hotel@example.com' }, error: null }];

    const response = await getPreviousMonthMetrics(get(URL_, 'client-token'));

    expect(response.status).toBe(403);
    expect(tablesRead()).not.toContain('campaign_summaries');
  });

  it('returns the stored metrics to the owning client user', async () => {
    signInAs({ id: 'u1', email: 'hotel@example.com' }, 'client');
    tableResults.clients = [{ data: { id: 'client-1', email: 'hotel@example.com' }, error: null }];
    tableResults.campaign_summaries = [
      { data: { booking_step_1: 120, reservations: 7, reservation_value: 14000, summary_date: '2026-11-01', platform: 'meta' }, error: null },
    ];

    const response = await getPreviousMonthMetrics(get(URL_, 'client-token'));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({ found: true, booking_step_1: 120, reservations: 7, reservation_value: 14000 });
  });

  it('returns 400 when clientId is missing', async () => {
    const response = await getPreviousMonthMetrics(get('http://localhost/api/previous-month-metrics'));

    expect(response.status).toBe(400);
  });
});
