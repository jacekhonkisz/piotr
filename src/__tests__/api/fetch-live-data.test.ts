/**
 * @jest-environment node
 *
 * Tests for the fetch-live-data API endpoint.
 */

import { NextRequest } from 'next/server';

jest.mock('../../lib/auth-middleware', () => ({
  authenticateRequest: jest.fn(),
  canAccessClient: jest.fn(),
  createErrorResponse: jest.fn(
    (error: string, status: number) => new Response(JSON.stringify({ error }), { status })
  ),
}));

// The route creates one Supabase client at import time, so the stub must be a single shared
// instance. Each test sets `supabaseResults[table]` to the { data, error } a query returns.
const supabaseResults: Record<string, { data: any; error: any }> = {};
const supabaseUpserts: Array<{ table: string; row: any }> = [];

jest.mock('@supabase/supabase-js', () => {
  const resultFor = (table: string) =>
    Promise.resolve(supabaseResults[table] ?? { data: null, error: null });
  const query = (table: string): any =>
    new Proxy(
      {},
      {
        get: (_target, prop) => {
          if (prop === 'then') {
            return (resolve: any, reject: any) => resultFor(table).then(resolve, reject);
          }
          if (prop === 'single' || prop === 'maybeSingle') return () => resultFor(table);
          if (prop === 'upsert') {
            return (row: any) => {
              supabaseUpserts.push({ table, row });
              return Promise.resolve({ error: null });
            };
          }
          return () => query(table);
        },
      }
    );
  return { createClient: jest.fn(() => ({ from: (table: string) => query(table) })) };
});

jest.mock('../../lib/meta-api-optimized', () => ({
  MetaAPIService: jest.fn(),
}));

jest.mock('../../lib/smart-cache-helper', () => ({
  getSmartCacheData: jest.fn(),
  getSmartWeekCacheData: jest.fn(),
  fetchFreshCurrentMonthData: jest.fn(),
}));

jest.mock('../../lib/client-conversion-mappings-server', () => ({
  loadClientConversionMappings: jest.fn().mockResolvedValue(null),
}));

jest.mock('../../lib/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() },
}));

jest.mock('../../lib/performance', () => ({
  performanceMonitor: { recordAPICall: jest.fn() },
}));

import { POST } from '../../app/api/fetch-live-data/route';
import { authenticateRequest, canAccessClient } from '../../lib/auth-middleware';
import { MetaAPIService } from '../../lib/meta-api-optimized';
import { getSmartCacheData } from '../../lib/smart-cache-helper';

const mockAuthenticateRequest = authenticateRequest as jest.Mock;
const mockCanAccessClient = canAccessClient as jest.Mock;
const mockMetaAPIService = MetaAPIService as unknown as jest.Mock;
const mockGetSmartCacheData = getSmartCacheData as jest.Mock;

const admin = { id: 'user123', email: 'admin@example.com', role: 'admin' };
const clientRow = {
  id: 'client123',
  name: 'Test Hotel',
  email: 'client@example.com',
  meta_access_token: 'token123',
  ad_account_id: 'act_123',
};

// A custom range in the past: with bypassAllCache the route goes straight to the Meta API.
const customRange = { start: '2024-01-03', end: '2024-01-17' };

const postRequest = (body: unknown) =>
  new NextRequest('http://localhost:3000/api/fetch-live-data', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

const toISODate = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

describe('/api/fetch-live-data', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    for (const table of Object.keys(supabaseResults)) delete supabaseResults[table];
    supabaseUpserts.length = 0;
  });

  it('returns 401 for an unauthenticated request', async () => {
    mockAuthenticateRequest.mockResolvedValue({ success: false, error: 'Authentication failed', statusCode: 401 });

    const response = await POST(postRequest({ clientId: 'test-client' }));

    expect(response.status).toBe(401);
  });

  it('returns 400 when the client ID is missing', async () => {
    mockAuthenticateRequest.mockResolvedValue({ success: true, user: admin });

    const response = await POST(postRequest({}));

    expect(response.status).toBe(400);
  });

  it('returns 404 for a client that does not exist', async () => {
    mockAuthenticateRequest.mockResolvedValue({ success: true, user: admin });
    supabaseResults.clients = { data: null, error: { message: 'Client not found' } };

    const response = await POST(postRequest({ clientId: 'non-existent-client' }));

    expect(response.status).toBe(404);
  });

  it('returns 403 when the user may not access the client', async () => {
    mockAuthenticateRequest.mockResolvedValue({
      success: true,
      user: { id: 'user123', email: 'client@example.com', role: 'client' },
    });
    supabaseResults.clients = { data: { ...clientRow, email: 'otherclient@example.com' }, error: null };
    mockCanAccessClient.mockReturnValue(false);

    const response = await POST(postRequest({ clientId: 'client123' }));

    expect(response.status).toBe(403);
  });

  it('serves the current month from the smart cache', async () => {
    mockAuthenticateRequest.mockResolvedValue({ success: true, user: admin });
    supabaseResults.clients = { data: clientRow, error: null };
    mockCanAccessClient.mockReturnValue(true);

    const cached = {
      campaigns: [],
      stats: { totalSpend: 1000, totalImpressions: 10000, totalClicks: 100, totalConversions: 10, averageCtr: 1, averageCpc: 10 },
      conversionMetrics: { click_to_call: 5, ad_calls: 0, email_contacts: 3, booking_step_1: 8, reservations: 2, reservation_value: 500 },
      fromCache: true,
    };
    mockGetSmartCacheData.mockResolvedValue({ success: true, data: cached, source: 'cache' });

    const now = new Date();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const monthEnd = new Date(now.getFullYear(), now.getMonth() + 1, 0);

    const response = await POST(
      postRequest({ clientId: 'client123', dateRange: { start: toISODate(monthStart), end: toISODate(monthEnd) } })
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.success).toBe(true);
    expect(mockGetSmartCacheData).toHaveBeenCalledWith('client123', false, 'meta');
    expect(body.debug.source).toContain('cache');
    expect(body.data.stats.totalSpend).toBe(1000);
  });

  it('returns 400 when the Meta token is invalid', async () => {
    mockAuthenticateRequest.mockResolvedValue({ success: true, user: admin });
    supabaseResults.clients = { data: { ...clientRow, meta_access_token: 'invalid_token' }, error: null };
    mockCanAccessClient.mockReturnValue(true);
    mockMetaAPIService.mockImplementation(() => ({
      validateToken: jest.fn().mockResolvedValue({ valid: false, error: 'Invalid token' }),
      getTokenInfo: jest.fn().mockResolvedValue({ success: false }),
      clearCache: jest.fn(),
    }));

    const response = await POST(
      postRequest({ clientId: 'client123', dateRange: customRange, forceFresh: true, bypassAllCache: true })
    );
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body.error).toBe('Invalid Meta Ads token');
  });

  it('fetches live data with a valid token', async () => {
    mockAuthenticateRequest.mockResolvedValue({ success: true, user: admin });
    supabaseResults.clients = { data: clientRow, error: null };
    mockCanAccessClient.mockReturnValue(true);

    const insights = [
      {
        campaign_id: 'camp123',
        campaign_name: 'Test Campaign',
        spend: '100',
        impressions: '1000',
        clicks: '10',
        inline_link_clicks: '10',
        ctr: '1.0',
        cpc: '10.0',
      },
    ];
    mockMetaAPIService.mockImplementation(() => ({
      validateToken: jest.fn().mockResolvedValue({ valid: true }),
      getTokenInfo: jest.fn().mockResolvedValue({ success: true, info: { scopes: ['ads_read'] }, isLongLived: true }),
      getCampaignInsights: jest.fn().mockResolvedValue(insights),
      getMonthlyCampaignInsights: jest.fn().mockResolvedValue(insights),
      getCampaigns: jest.fn().mockResolvedValue([]),
      getAccountInfo: jest.fn().mockResolvedValue({ currency: 'PLN', timezone_name: 'Europe/Warsaw', account_status: 1 }),
      clearCache: jest.fn(),
    }));

    const response = await POST(
      postRequest({ clientId: 'client123', dateRange: customRange, forceFresh: true, bypassAllCache: true })
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data.campaigns).toHaveLength(1);
    expect(body.data.stats.totalSpend).toBe(100);
    expect(body.debug.tokenValid).toBe(true);
    // A past range is never written to the current-month cache.
    expect(supabaseUpserts.filter((u) => u.table === 'current_month_cache')).toHaveLength(0);
  });

  it('returns 500 when an unexpected error is thrown', async () => {
    mockAuthenticateRequest.mockRejectedValue(new Error('Database connection failed'));

    const response = await POST(postRequest({ clientId: 'client123' }));
    const body = await response.json();

    expect(response.status).toBe(500);
    expect(body.error).toBe('Internal server error');
  });
});
