/**
 * @jest-environment node
 *
 * Social insights are per client (clients.facebook_page_id). A client without a
 * configured page must get "not configured" — never another client's page,
 * which is what the old hard-coded fallback page id did.
 */

import fs from 'fs';
import path from 'path';
import { NextRequest } from 'next/server';

jest.mock('../../lib/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() },
}));

const authenticateRequest = jest.fn();
jest.mock('../../lib/auth-middleware', () => ({
  authenticateRequest: (...args: unknown[]) => authenticateRequest(...args),
  canAccessClient: (user: { role: string; email: string }, clientEmail: string) =>
    user.role === 'admin' || user.email === clientEmail,
  createErrorResponse: (error: string, status: number) =>
    new Response(JSON.stringify({ error }), { status, headers: { 'Content-Type': 'application/json' } }),
}));

let clientRow: Record<string, unknown> | null = null;
jest.mock('@supabase/supabase-js', () => {
  const chain: any = {
    select: () => chain,
    eq: () => chain,
    single: () => Promise.resolve(clientRow ? { data: clientRow, error: null } : { data: null, error: { message: 'none' } }),
  };
  return { createClient: jest.fn(() => ({ from: () => chain })) };
});

import { POST } from '../../app/api/fetch-social-insights/route';
import { SocialInsightsService } from '../../lib/social-insights-api';

const HARDCODED_PAGE_ID = '662055110314035';
const ADMIN = { id: 'admin-1', email: 'admin@example.com', role: 'admin' };

function request(body: unknown) {
  return new NextRequest('http://localhost/api/fetch-social-insights', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test' },
    body: JSON.stringify(body),
  });
}

const BODY = { clientId: 'client-1', dateRange: { start: '2026-11-01', end: '2026-11-30' } };

beforeEach(() => {
  jest.clearAllMocks();
  global.fetch = jest.fn().mockRejectedValue(new Error('network calls are not allowed in this test'));
  authenticateRequest.mockResolvedValue({ success: true, user: ADMIN });
  clientRow = {
    id: 'client-1',
    name: 'Hotel',
    email: 'hotel@example.com',
    system_user_token: 'token',
    facebook_page_id: null,
  };
});

describe('POST /api/fetch-social-insights', () => {
  it.each([null, '', '   ', undefined])(
    'returns {success:false, notConfigured:true} for a client without facebook_page_id (%p)',
    async facebookPageId => {
      clientRow = { ...clientRow, facebook_page_id: facebookPageId };

      const response = await POST(request(BODY));
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body).toMatchObject({ success: false, notConfigured: true, data: null });
      // No Graph API call at all - in particular not for a fallback page.
      expect(global.fetch).not.toHaveBeenCalled();
    }
  );

  it('returns 401 without authentication', async () => {
    authenticateRequest.mockResolvedValue({ success: false, error: 'Missing or invalid authorization header', statusCode: 401 });

    const response = await POST(request(BODY));

    expect(response.status).toBe(401);
  });

  it("returns 403 when a client user asks for another client's social data", async () => {
    authenticateRequest.mockResolvedValue({ success: true, user: { id: 'u2', email: 'other@example.com', role: 'client' } });

    const response = await POST(request(BODY));

    expect(response.status).toBe(403);
  });
});

describe('SocialInsightsService.getSocialMetrics', () => {
  it.each([null, undefined, '', '  '])('reports not configured (no fetch) when pageId is %p', async pageId => {
    const service = new SocialInsightsService('token');

    const result = await service.getSocialMetrics(pageId, '2026-11-01', '2026-11-30');

    expect(result).toEqual({
      configured: false,
      pageId: null,
      facebook: null,
      instagram: null,
      unavailableReason: 'facebook_page_not_configured',
      dateRange: { start: '2026-11-01', end: '2026-11-30' },
    });
    expect(global.fetch).not.toHaveBeenCalled();
  });
});

describe('hard-coded Facebook page id', () => {
  function sourceFiles(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sourceFiles(full);
      return /\.(ts|tsx|js|jsx)$/.test(entry.name) ? [full] : [];
    });
  }

  it(`no longer appears anywhere in src/ (was ${HARDCODED_PAGE_ID})`, () => {
    const srcDir = path.resolve(__dirname, '../..');
    const offenders = sourceFiles(srcDir).filter(file => fs.readFileSync(file, 'utf8').includes(HARDCODED_PAGE_ID));

    expect(offenders).toEqual([]);
  });
});
