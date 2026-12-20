/**
 * @jest-environment node
 *
 * GET/POST /api/clients (admin client list and client onboarding).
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

const validateAndConvertToken = jest.fn();
const validateAdAccount = jest.fn();
jest.mock('../../lib/meta-api-optimized', () => ({
  MetaAPIService: jest.fn().mockImplementation(() => ({ validateAndConvertToken, validateAdAccount })),
}));

jest.mock('../../lib/user-credentials', () => ({
  generatePassword: jest.fn(() => 'generated-password'),
}));

const waitUntil = jest.fn();
jest.mock('@vercel/functions', () => ({ waitUntil: (p: Promise<unknown>) => waitUntil(p) }));

const initializeClientData = jest.fn().mockResolvedValue(undefined);
jest.mock('@/lib/client-data-initializer', () => ({ initializeClientData: (id: string) => initializeClientData(id) }));

import { GET, POST } from '../../app/api/clients/route';

const ADMIN = { id: 'admin-1', email: 'admin@example.com' };

function req(method: 'GET' | 'POST', url = 'http://localhost/api/clients', body?: unknown, token: string | null = 'valid-token') {
  return new NextRequest(url, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

function signedInAs(role: 'admin' | 'client') {
  db.auth.getUser.mockResolvedValue({ data: { user: ADMIN }, error: null });
  db.queue('profiles', { data: { role }, error: null });
}

beforeEach(() => {
  jest.clearAllMocks();
  db.reset();
});

describe('GET /api/clients', () => {
  test('returns 401 without authentication', async () => {
    const response = await GET(req('GET', undefined, undefined, null));

    expect(response.status).toBe(401);
    expect((await response.json()).error).toBe('Missing or invalid authorization header');
  });

  test('returns 401 with an invalid token', async () => {
    db.auth.getUser.mockResolvedValue({ data: { user: null }, error: { message: 'Invalid token' } });

    const response = await GET(req('GET'));

    expect(response.status).toBe(401);
    expect((await response.json()).error).toBe('Unauthorized');
  });

  test('returns 403 for a non-admin user', async () => {
    signedInAs('client');

    const response = await GET(req('GET'));

    expect(response.status).toBe(403);
    expect((await response.json()).error).toBe('Access denied');
  });

  test("returns the admin's own clients with pagination", async () => {
    signedInAs('admin');
    const clients = [
      { id: '1', name: 'Client 1', email: 'client1@example.com' },
      { id: '2', name: 'Client 2', email: 'client2@example.com' },
    ];
    db.queue('clients', { data: clients, error: null, count: 2 });

    const response = await GET(req('GET'));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.clients).toEqual(clients);
    expect(body.pagination).toEqual({ page: 1, limit: 50, total: 2, totalPages: 1 });
    expect(db.callsTo('clients', 'eq')).toContainEqual(['admin_id', ADMIN.id]);
    expect(db.callsTo('clients', 'range')).toEqual([[0, 49]]);
  });

  test('applies a quoted search filter', async () => {
    signedInAs('admin');
    db.queue('clients', { data: [], error: null, count: 0 });

    await GET(req('GET', 'http://localhost/api/clients?search=test'));

    expect(db.callsTo('clients', 'or')).toEqual([
      ['name.ilike."%test%",email.ilike."%test%",company.ilike."%test%"'],
    ]);
  });

  test('strips PostgREST filter metacharacters from the search (no filter injection)', async () => {
    signedInAs('admin');
    db.queue('clients', { data: [], error: null, count: 0 });

    await GET(req('GET', `http://localhost/api/clients?search=${encodeURIComponent('x",id.neq.0,(*)')}`));

    expect(db.callsTo('clients', 'or')).toEqual([
      ['name.ilike."%xid.neq.0%",email.ilike."%xid.neq.0%",company.ilike."%xid.neq.0%"'],
    ]);
  });

  test('applies the status filter', async () => {
    signedInAs('admin');
    db.queue('clients', { data: [], error: null, count: 0 });

    await GET(req('GET', 'http://localhost/api/clients?status=valid'));

    expect(db.callsTo('clients', 'eq')).toContainEqual(['api_status', 'valid']);
  });

  test('returns 500 when the query fails', async () => {
    signedInAs('admin');
    db.queue('clients', { data: null, error: { message: 'db down' } });

    const response = await GET(req('GET'));

    expect(response.status).toBe(500);
  });
});

describe('POST /api/clients', () => {
  const validClientData = {
    name: 'Test Client',
    email: 'test@example.com',
    ad_account_id: 'act_123456789',
    meta_access_token: 'valid-token',
    company: 'Test Company',
    reporting_frequency: 'monthly',
    notes: 'Test notes',
  };

  beforeEach(() => {
    validateAndConvertToken.mockResolvedValue({
      valid: true,
      convertedToken: 'converted-token',
      isLongLived: true,
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    validateAdAccount.mockResolvedValue({ valid: true, account: { name: 'Test Account' } });
    db.auth.admin.listUsers.mockResolvedValue({ data: { users: [] }, error: null });
    db.auth.admin.createUser.mockResolvedValue({ data: { user: { id: 'new-user-1', email: 'test@example.com' } }, error: null });
  });

  test('returns 401 without authentication', async () => {
    const response = await POST(req('POST', undefined, validClientData, null));

    expect(response.status).toBe(401);
    expect((await response.json()).error).toBe('Missing or invalid authorization header');
  });

  test('returns 403 for a non-admin user', async () => {
    signedInAs('client');

    const response = await POST(req('POST', undefined, validClientData));

    expect(response.status).toBe(403);
    expect((await response.json()).error).toBe('Access denied');
  });

  test('requires at least one configured platform', async () => {
    signedInAs('admin');

    const response = await POST(req('POST', undefined, { name: 'X', email: 'x@example.com' }));

    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/At least one platform/);
  });

  test('rejects a duplicate client name (409)', async () => {
    signedInAs('admin');
    db.queue('clients', { data: [{ id: 'c1', name: '  test client ', ad_account_id: '999', google_ads_customer_id: null }], error: null });

    const response = await POST(req('POST', undefined, validClientData));
    const body = await response.json();

    expect(response.status).toBe(409);
    expect(body.code).toBe('DUPLICATE_CLIENT_NAME');
    expect(db.auth.admin.createUser).not.toHaveBeenCalled();
  });

  test('rejects a Meta ad account already assigned to another client (409)', async () => {
    signedInAs('admin');
    db.queue('clients', { data: [{ id: 'c1', name: 'Other', ad_account_id: '123456789', google_ads_customer_id: null }], error: null });

    const response = await POST(req('POST', undefined, validClientData));

    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe('DUPLICATE_META_ACCOUNT');
  });

  test('creates the client, its user and profile, and starts data initialization', async () => {
    signedInAs('admin');
    const newClient = { id: 'client-1', name: 'Test Client', email: 'test@example.com' };
    db.queue('clients', { data: [], error: null }, { data: newClient, error: null });
    db.queue('profiles', { data: null, error: null }, { data: null, error: null });
    db.queue('system_settings', { data: { value: '5' }, error: null });

    const response = await POST(req('POST', undefined, validClientData));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.client).toEqual(newClient);
    expect(body.credentials).toEqual({ username: 'test@example.com', password: 'generated-password' });
    expect(body.tokenInfo).toEqual({ converted: true, isLongLived: true });

    expect(db.auth.admin.createUser).toHaveBeenCalledWith(
      expect.objectContaining({ email: 'test@example.com', password: 'generated-password', email_confirm: true })
    );
    expect(db.callsTo('profiles', 'insert')).toEqual([
      [expect.objectContaining({ id: 'new-user-1', email: 'test@example.com', role: 'client' })],
    ]);
    const [inserted] = db.callsTo('clients', 'insert')[0] as [Record<string, unknown>];
    expect(inserted).toMatchObject({
      name: 'Test Client',
      admin_id: ADMIN.id,
      ad_account_id: 'act_123456789',
      meta_access_token: 'converted-token',
      google_ads_enabled: false,
      contact_emails: ['test@example.com'],
    });
    expect(waitUntil).toHaveBeenCalledTimes(1);
    expect(initializeClientData).toHaveBeenCalledWith('client-1');
  });

  test('rejects an email that already has a user account', async () => {
    signedInAs('admin');
    db.queue('clients', { data: [], error: null });
    db.auth.admin.listUsers.mockResolvedValue({ data: { users: [{ email: 'test@example.com' }] }, error: null });

    const response = await POST(req('POST', undefined, validClientData));

    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain('already exists');
    expect(db.auth.admin.createUser).not.toHaveBeenCalled();
  });

  test('rejects an invalid Meta token', async () => {
    signedInAs('admin');
    db.queue('clients', { data: [], error: null });
    validateAndConvertToken.mockResolvedValue({ valid: false, error: 'Invalid token' });

    const response = await POST(req('POST', undefined, validClientData));

    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe('Meta API token validation failed: Invalid token');
    expect(db.auth.admin.createUser).not.toHaveBeenCalled();
  });

  test('rejects an inaccessible ad account', async () => {
    signedInAs('admin');
    db.queue('clients', { data: [], error: null });
    validateAdAccount.mockResolvedValue({ valid: false, error: 'Invalid ad account' });

    const response = await POST(req('POST', undefined, validClientData));

    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe('Ad account validation failed: Invalid ad account');
  });

  test('removes the created user when the client record cannot be inserted', async () => {
    signedInAs('admin');
    db.queue('clients', { data: [], error: null }, { data: null, error: { message: 'insert failed', code: '23502' } });

    const response = await POST(req('POST', undefined, validClientData));

    expect(response.status).toBe(400);
    expect(db.auth.admin.deleteUser).toHaveBeenCalledWith('new-user-1');
    expect(waitUntil).not.toHaveBeenCalled();
  });
});
