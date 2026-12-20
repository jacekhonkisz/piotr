/**
 * @jest-environment node
 *
 * GET/POST /api/reports: admins see/create reports for any client, client users
 * only for the client matching their email.
 */

import { NextRequest } from 'next/server';
import type { SupabaseFake } from '../__helpers__/supabase-fake';

// The route builds a service-role client and a per-request JWT client; both
// resolve to the same fake (auth.getUser answers for the JWT client).
jest.mock('@supabase/supabase-js', () => {
  const { createSupabaseFake } = require('../__helpers__/supabase-fake');
  const fake = createSupabaseFake();
  return { createClient: jest.fn(() => fake.client), __fake: fake };
});
const db: SupabaseFake = require('@supabase/supabase-js').__fake;
const { createClient } = require('@supabase/supabase-js');

import { GET, POST } from '../../app/api/reports/route';

const ADMIN = { id: 'admin-1', email: 'admin@example.com' };
const CLIENT_USER = { id: 'user-1', email: 'hotel@example.com' };
const REPORTS = [
  { id: 'r1', client_id: 'client-1', generated_at: '2026-12-01T00:00:00Z' },
  { id: 'r2', client_id: 'client-2', generated_at: '2026-11-01T00:00:00Z' },
];

function req(method: 'GET' | 'POST', url = 'http://localhost/api/reports', body?: unknown, token: string | null = 'valid-token') {
  return new NextRequest(url, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

function signedInAs(user: { id: string; email: string }, role: string | null) {
  db.auth.getUser.mockResolvedValue({ data: { user }, error: null });
  db.queue('profiles', { data: role ? { role } : null, error: null });
}

beforeEach(() => {
  jest.clearAllMocks();
  db.reset();
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('GET /api/reports', () => {
  test('returns 401 without authentication', async () => {
    const response = await GET(req('GET', undefined, undefined, null));

    expect(response.status).toBe(401);
    expect((await response.json()).error).toBe('Missing or invalid authorization header');
  });

  test('returns 401 with an invalid token, verified against the caller JWT', async () => {
    db.auth.getUser.mockResolvedValue({ data: { user: null }, error: { message: 'Invalid token' } });

    const response = await GET(req('GET', undefined, undefined, 'bad-token'));

    expect(response.status).toBe(401);
    expect((await response.json()).error).toBe('Unauthorized');
    expect(createClient).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      { global: { headers: { Authorization: 'Bearer bad-token' } } }
    );
  });

  test('returns 403 for a user without a role', async () => {
    signedInAs(CLIENT_USER, null);

    const response = await GET(req('GET'));

    expect(response.status).toBe(403);
    expect((await response.json()).error).toBe('Access denied');
  });

  test('admin gets all reports', async () => {
    signedInAs(ADMIN, 'admin');
    db.queue('reports', { data: REPORTS, error: null });

    const response = await GET(req('GET'));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toEqual({ success: true, reports: REPORTS });
    expect(db.callsTo('reports', 'eq')).toEqual([]);
  });

  test('admin gets reports for a specific client', async () => {
    signedInAs(ADMIN, 'admin');
    db.queue('reports', { data: [REPORTS[0]], error: null });

    const response = await GET(req('GET', 'http://localhost/api/reports?clientId=client-1'));

    expect(response.status).toBe(200);
    expect((await response.json()).reports).toEqual([REPORTS[0]]);
    expect(db.callsTo('reports', 'eq')).toEqual([['client_id', 'client-1']]);
  });

  test('client user gets only their own reports, whatever clientId they pass', async () => {
    signedInAs(CLIENT_USER, 'client');
    db.queue('clients', { data: { id: 'client-1' }, error: null });
    db.queue('reports', { data: [REPORTS[0]], error: null });

    const response = await GET(req('GET', 'http://localhost/api/reports?clientId=client-2'));

    expect(response.status).toBe(200);
    expect((await response.json()).reports).toEqual([REPORTS[0]]);
    expect(db.callsTo('clients', 'eq')).toEqual([['email', CLIENT_USER.email]]);
    expect(db.callsTo('reports', 'eq')).toEqual([['client_id', 'client-1']]);
  });

  test('returns 404 when the client user has no client record', async () => {
    signedInAs(CLIENT_USER, 'client');
    db.queue('clients', { data: null, error: null });

    const response = await GET(req('GET'));

    expect(response.status).toBe(404);
    expect((await response.json()).error).toBe('Client not found');
  });

  test('returns 500 when the reports query fails', async () => {
    signedInAs(ADMIN, 'admin');
    db.queue('reports', { data: null, error: new Error('db down') });

    const response = await GET(req('GET'));

    expect(response.status).toBe(500);
  });
});

describe('POST /api/reports', () => {
  const validReportData = {
    clientId: 'client-1',
    dateRangeStart: '2026-11-01',
    dateRangeEnd: '2026-11-30',
    reportData: {
      campaigns: [{ campaign_id: 'c1', campaign_name: 'Lato', spend: 100, impressions: 1000, clicks: 10 }],
    },
  };
  const REPORT = { id: 'report-1', client_id: 'client-1', date_range_start: '2026-11-01', date_range_end: '2026-11-30' };

  test('returns 401 without authentication', async () => {
    const response = await POST(req('POST', undefined, validReportData, null));

    expect(response.status).toBe(401);
  });

  test('returns 401 with an invalid token', async () => {
    db.auth.getUser.mockResolvedValue({ data: { user: null }, error: { message: 'Invalid token' } });

    const response = await POST(req('POST', undefined, validReportData));

    expect(response.status).toBe(401);
    expect((await response.json()).error).toBe('Unauthorized');
  });

  test('returns 403 for a user without a role', async () => {
    signedInAs(CLIENT_USER, null);

    const response = await POST(req('POST', undefined, validReportData));

    expect(response.status).toBe(403);
  });

  test('admin creates a report for any client and stores its campaigns', async () => {
    signedInAs(ADMIN, 'admin');
    db.queue('reports', { data: REPORT, error: null });

    const response = await POST(req('POST', undefined, validReportData));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, report: REPORT });
    expect(db.callsTo('reports', 'insert')).toEqual([
      [expect.objectContaining({ client_id: 'client-1', date_range_start: '2026-11-01', date_range_end: '2026-11-30' })],
    ]);
    expect(db.callsTo('campaigns', 'insert')).toEqual([
      [[expect.objectContaining({ client_id: 'client-1', report_id: 'report-1', campaign_id: 'c1', spend: 100, conversions: 0 })]],
    ]);
  });

  test('admin must provide clientId', async () => {
    signedInAs(ADMIN, 'admin');

    const response = await POST(req('POST', undefined, { ...validReportData, clientId: undefined }));

    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe('Client ID required for admin');
  });

  test('client user creates a report for their own client only', async () => {
    signedInAs(CLIENT_USER, 'client');
    db.queue('clients', { data: { id: 'client-1' }, error: null });
    db.queue('reports', { data: REPORT, error: null });

    const response = await POST(req('POST', undefined, { ...validReportData, clientId: 'client-2' }));

    expect(response.status).toBe(200);
    expect(db.callsTo('reports', 'insert')).toEqual([[expect.objectContaining({ client_id: 'client-1' })]]);
  });

  test('returns 404 when the client user has no client record', async () => {
    signedInAs(CLIENT_USER, 'client');
    db.queue('clients', { data: null, error: null });

    const response = await POST(req('POST', undefined, validReportData));

    expect(response.status).toBe(404);
    expect((await response.json()).error).toBe('Client not found');
  });

  test('returns 500 when the report cannot be created', async () => {
    signedInAs(ADMIN, 'admin');
    db.queue('reports', { data: null, error: { message: 'insert failed' } });

    const response = await POST(req('POST', undefined, validReportData));

    expect(response.status).toBe(500);
    expect((await response.json()).error).toBe('Failed to create report');
  });

  test('still succeeds when storing the campaign rows fails', async () => {
    signedInAs(ADMIN, 'admin');
    db.queue('reports', { data: REPORT, error: null });
    db.queue('campaigns', { data: null, error: { message: 'campaign insert failed' } });

    const response = await POST(req('POST', undefined, validReportData));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, report: REPORT });
  });
});
