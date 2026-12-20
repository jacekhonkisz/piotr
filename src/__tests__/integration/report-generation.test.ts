/**
 * @jest-environment node
 *
 * Admin onboarding → report workflow across routes, against one in-memory
 * Supabase fake: create a client (POST /api/clients), create a report for it
 * (POST /api/reports), and the access rules of POST /api/generate-report.
 *
 * Client-creation error cases (duplicate user, Meta validation, non-admin) are
 * covered in api/clients.test.ts.
 */

import { NextRequest } from 'next/server';
import type { SupabaseFake } from '../__helpers__/supabase-fake';

jest.mock('@supabase/supabase-js', () => {
  const { createSupabaseFake } = require('../__helpers__/supabase-fake');
  const fake = createSupabaseFake();
  return { createClient: jest.fn(() => fake.client), __fake: fake };
});
const db: SupabaseFake = require('@supabase/supabase-js').__fake;

jest.mock('../../lib/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../lib/performance', () => ({ performanceMonitor: { recordAPICall: jest.fn() } }));
jest.mock('../../lib/google-ads-api', () => ({ GoogleAdsAPIService: jest.fn() }));
jest.mock('../../lib/meta-api-optimized', () => ({
  MetaAPIService: jest.fn().mockImplementation(() => ({
    validateAndConvertToken: jest.fn().mockResolvedValue({ valid: true, convertedToken: 'long-lived', isLongLived: true }),
    validateAdAccount: jest.fn().mockResolvedValue({ valid: true, account: { name: 'Hotel Ads' } }),
  })),
}));
jest.mock('../../lib/user-credentials', () => ({ generatePassword: jest.fn(() => 'generated-password') }));
jest.mock('@vercel/functions', () => ({ waitUntil: jest.fn() }));
jest.mock('@/lib/client-data-initializer', () => ({ initializeClientData: jest.fn().mockResolvedValue(undefined) }));

import { POST as createClientRoute } from '../../app/api/clients/route';
import { POST as createReport } from '../../app/api/reports/route';
import { POST as generateReport } from '../../app/api/generate-report/route';

const ADMIN = { id: 'admin-1', email: 'admin@example.com' };

function post(path: string, body: unknown, token: string | null = 'admin-token') {
  return new NextRequest(`http://localhost${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  db.reset();
  global.fetch = jest.fn().mockRejectedValue(new Error('network calls are not allowed in this test'));
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('Report generation workflow', () => {
  test('admin creates a client and then a report for it', async () => {
    db.auth.getUser.mockResolvedValue({ data: { user: ADMIN }, error: null });
    db.auth.admin.listUsers.mockResolvedValue({ data: { users: [] }, error: null });
    db.auth.admin.createUser.mockResolvedValue({ data: { user: { id: 'client-user-1', email: 'client@example.com' } }, error: null });

    // 1) POST /api/clients
    const newClient = { id: 'client-1', name: 'Test Client', email: 'client@example.com', admin_id: ADMIN.id };
    db.queue('profiles',
      { data: { role: 'admin' }, error: null }, // caller role
      { data: null, error: null },              // no auto-created profile for the new user
      { data: null, error: null });             // profile insert
    db.queue('clients', { data: [], error: null }, { data: newClient, error: null });
    db.queue('system_settings', { data: { value: '5' }, error: null });

    const createClientResponse = await createClientRoute(post('/api/clients', {
      name: 'Test Client',
      email: 'client@example.com',
      ad_account_id: 'act_123456789',
      meta_access_token: 'short-lived-token',
      reporting_frequency: 'monthly',
    }));
    const createClientResult = await createClientResponse.json();

    expect(createClientResponse.status).toBe(200);
    expect(createClientResult.success).toBe(true);
    expect(createClientResult.client).toEqual(newClient);

    // 2) POST /api/reports for the new client
    const report = { id: 'report-1', client_id: newClient.id, date_range_start: '2026-11-01', date_range_end: '2026-11-30' };
    db.queue('profiles', { data: { role: 'admin' }, error: null });
    db.queue('reports', { data: report, error: null });

    const createReportResponse = await createReport(post('/api/reports', {
      clientId: createClientResult.client.id,
      dateRangeStart: '2026-11-01',
      dateRangeEnd: '2026-11-30',
    }));
    const createReportResult = await createReportResponse.json();

    expect(createReportResponse.status).toBe(200);
    expect(createReportResult).toEqual({ success: true, report });
    expect(db.callsTo('reports', 'insert')).toEqual([[expect.objectContaining({ client_id: 'client-1' })]]);
  });

  describe('POST /api/generate-report access rules', () => {
    const body = { clientId: 'client-1', dateRange: { start: '2026-11-01', end: '2026-11-30' } };

    test('rejects unauthenticated requests', async () => {
      const response = await generateReport(post('/api/generate-report', body, null));

      expect(response.status).toBe(401);
      expect(db.client.from).not.toHaveBeenCalled();
    });

    test('rejects a user without an admin/client role', async () => {
      db.auth.getUser.mockResolvedValue({ data: { user: { id: 'u9', email: 'x@example.com' } }, error: null });
      db.queue('profiles', { data: { role: 'client' }, error: null }, { data: { role: 'guest' }, error: null });

      const response = await generateReport(post('/api/generate-report', body, 'token'));

      expect(response.status).toBe(403);
    });

    test('requires clientId for admins', async () => {
      db.auth.getUser.mockResolvedValue({ data: { user: ADMIN }, error: null });
      db.queue('profiles', { data: { role: 'admin' }, error: null }, { data: { role: 'admin' }, error: null });

      const response = await generateReport(post('/api/generate-report', { dateRange: body.dateRange }));

      expect(response.status).toBe(400);
      expect((await response.json()).error).toBe('Client ID is required for admin access');
    });

    test('returns 404 for an unknown client', async () => {
      db.auth.getUser.mockResolvedValue({ data: { user: ADMIN }, error: null });
      db.queue('profiles', { data: { role: 'admin' }, error: null }, { data: { role: 'admin' }, error: null });
      db.queue('clients', { data: null, error: { message: 'not found' } });

      const response = await generateReport(post('/api/generate-report', body));

      expect(response.status).toBe(404);
    });

    test('scopes a client user to their own client record (by email)', async () => {
      db.auth.getUser.mockResolvedValue({ data: { user: { id: 'u1', email: 'client@example.com' } }, error: null });
      db.queue('profiles', { data: { role: 'client' }, error: null }, { data: { role: 'client' }, error: null });
      db.queue('clients', { data: null, error: { message: 'not found' } });

      const response = await generateReport(post('/api/generate-report', { ...body, clientId: 'someone-elses-client' }, 'token'));

      expect(response.status).toBe(404);
      expect(db.callsTo('clients', 'eq')).toEqual([['email', 'client@example.com']]);
    });

    test('rejects an invalid date range', async () => {
      db.auth.getUser.mockResolvedValue({ data: { user: ADMIN }, error: null });
      db.queue('profiles', { data: { role: 'admin' }, error: null }, { data: { role: 'admin' }, error: null });
      db.queue('clients', { data: { id: 'client-1', name: 'Hotel', email: 'client@example.com' }, error: null });

      const response = await generateReport(post('/api/generate-report', { clientId: 'client-1', dateRange: { start: '2026-11-30', end: '2026-11-01' } }));

      expect(response.status).toBe(400);
      expect((await response.json()).error).toBe('Invalid date range');
    });
  });
});
