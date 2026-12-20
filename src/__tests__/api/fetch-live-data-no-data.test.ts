/**
 * @jest-environment node
 *
 * A failed Meta insights request must come back as "no data" (503, success: false,
 * data: null), not as a success with zero totals that reports, PDFs and e-mails would show
 * as real zeros.
 */

import { NextRequest } from 'next/server';

jest.mock('../../lib/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() },
}));

jest.mock('../../lib/performance', () => ({
  performanceMonitor: { recordAPICall: jest.fn() },
}));

jest.mock('../../lib/auth-middleware', () => ({
  authenticateRequest: jest.fn().mockResolvedValue({ success: true, user: { id: 'u1', email: 'admin@example.com', role: 'admin' } }),
  canAccessClient: jest.fn().mockReturnValue(true),
  createErrorResponse: jest.fn((error: string, status: number) => new Response(JSON.stringify({ error }), { status })),
}));

const client = {
  id: 'client-1',
  name: 'Test Hotel',
  email: 'hotel@example.com',
  admin_id: 'u1',
  ad_account_id: 'act_123',
  meta_access_token: 'token',
};

// Chainable Supabase stub: every query resolves to the client row (only clients is read here).
jest.mock('@supabase/supabase-js', () => {
  const result = () => Promise.resolve({ data: client, error: null });
  const chain: any = new Proxy(
    {},
    {
      get: (_t, prop) => {
        if (prop === 'then') return (res: any, rej: any) => result().then(res, rej);
        if (prop === 'single' || prop === 'maybeSingle') return () => result();
        return () => chain;
      },
    }
  );
  return { createClient: jest.fn(() => ({ from: () => chain })) };
});

const getCampaigns = jest.fn().mockResolvedValue([
  { id: 'c1', name: 'Campaign 1', status: 'ACTIVE' },
  { id: 'c2', name: 'Campaign 2', status: 'ACTIVE' },
]);

jest.mock('../../lib/meta-api-optimized', () => ({
  MetaAPIService: jest.fn().mockImplementation(() => ({
    clearCache: jest.fn(),
    validateToken: jest.fn().mockResolvedValue({ valid: true }),
    getTokenInfo: jest.fn().mockResolvedValue({ success: true }),
    getCampaignInsights: jest.fn().mockRejectedValue(new Error('(#17) User request limit reached')),
    getMonthlyCampaignInsights: jest.fn().mockRejectedValue(new Error('(#17) User request limit reached')),
    getCampaigns,
    getAccountInfo: jest.fn().mockResolvedValue({ currency: 'PLN' }),
  })),
}));

import { POST } from '../../app/api/fetch-live-data/route';

describe('/api/fetch-live-data when Meta insights fail', () => {
  it('returns 503 "no data" instead of zero totals', async () => {
    const request = new NextRequest('http://localhost/api/fetch-live-data', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test' },
      body: JSON.stringify({
        clientId: client.id,
        dateRange: { start: '2026-11-03', end: '2026-11-17' },
        forceFresh: true,
        bypassAllCache: true,
        reason: 'custom-date-direct-api-no-cache',
      }),
    });

    const response = await POST(request);
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body.success).toBe(false);
    expect(body.noData).toBe(true);
    expect(body.data).toBeNull();
    expect(body.details).toMatch(/User request limit reached/);
  });
});
