/**
 * @jest-environment node
 *
 * Tests for the API auth middleware: authenticateRequest, canAccessClient and the
 * per-client authorization helpers verifyClientAccess / authorizeClientAccess.
 * (node environment: next/server needs the Fetch API globals, absent in jsdom.)
 */

import { NextRequest } from 'next/server';

const getUser = jest.fn();
// Results returned by the next terminal call (single/maybeSingle/await) per table.
const tableResults: Record<string, Array<{ data: any; error: any }>> = {};
const fromCalls: Array<{ table: string; builder: any }> = [];

function makeBuilder(table: string) {
  const builder: any = {};
  for (const m of ['select', 'eq', 'limit', 'insert', 'update', 'order', 'in']) {
    builder[m] = jest.fn(() => builder);
  }
  const next = () => Promise.resolve(tableResults[table]?.shift() ?? { data: null, error: null });
  builder.single = jest.fn(next);
  builder.maybeSingle = jest.fn(next);
  return builder;
}

jest.mock('@supabase/supabase-js', () => ({
  createClient: jest.fn(() => ({
    auth: { getUser: (...args: unknown[]) => getUser(...args) },
    from: (table: string) => {
      const builder = makeBuilder(table);
      fromCalls.push({ table, builder });
      return builder;
    },
  })),
}));

jest.mock('../../lib/logger', () => ({
  __esModule: true,
  default: { error: jest.fn(), info: jest.fn(), warn: jest.fn(), debug: jest.fn() },
}));

import {
  authenticateRequest,
  authorizeClientAccess,
  canAccessClient,
  requireAdmin,
  verifyClientAccess,
  type AuthenticatedUser,
} from '../../lib/auth-middleware';

const admin: AuthenticatedUser = { id: 'admin-1', email: 'admin@example.com', role: 'admin' };
const clientUser: AuthenticatedUser = { id: 'user-1', email: 'hotel@example.com', role: 'client' };

function request(token?: string) {
  return new NextRequest('http://localhost:3000/api/test', {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
}

function queue(table: string, ...results: Array<{ data: any; error: any }>) {
  tableResults[table] = [...(tableResults[table] || []), ...results];
}

beforeEach(() => {
  jest.clearAllMocks();
  for (const key of Object.keys(tableResults)) delete tableResults[key];
  fromCalls.length = 0;
});

describe('authenticateRequest', () => {
  it('rejects a missing authorization header', async () => {
    const result = await authenticateRequest(request());

    expect(result).toEqual({ success: false, error: 'Missing or invalid authorization header', statusCode: 401 });
    expect(getUser).not.toHaveBeenCalled();
  });

  it('rejects a non-Bearer authorization header', async () => {
    const req = new NextRequest('http://localhost:3000/api/test', {
      headers: { authorization: 'Basic abc' },
    });

    const result = await authenticateRequest(req);

    expect(result.success).toBe(false);
    expect(result.statusCode).toBe(401);
  });

  it('rejects an invalid token', async () => {
    getUser.mockResolvedValue({ data: { user: null }, error: { message: 'Invalid token' } });

    const result = await authenticateRequest(request('bad'));

    expect(result.success).toBe(false);
    expect(result.error).toBe('Unauthorized - Invalid token: Invalid token');
    expect(result.statusCode).toBe(401);
  });

  it('creates a default client profile when none exists', async () => {
    getUser.mockResolvedValue({ data: { user: { id: 'new-1', email: 'new@example.com' } }, error: null });
    queue('profiles', { data: null, error: { message: 'not found' } }, { data: { role: 'client' }, error: null });

    const result = await authenticateRequest(request('valid'));

    expect(result).toEqual({ success: true, user: { id: 'new-1', email: 'new@example.com', role: 'client' } });
    const insertCall = fromCalls.find(c => c.builder.insert.mock.calls.length > 0);
    expect(insertCall?.builder.insert).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'new-1', email: 'new@example.com', role: 'client' })
    );
  });

  it('returns 404 when the missing profile cannot be created', async () => {
    getUser.mockResolvedValue({ data: { user: { id: 'new-1', email: 'new@example.com' } }, error: null });
    queue('profiles', { data: null, error: { message: 'not found' } }, { data: null, error: { code: '42501', message: 'denied' } });

    const result = await authenticateRequest(request('valid'));

    expect(result).toEqual({
      success: false,
      error: 'User profile not found and could not be created',
      statusCode: 404,
    });
  });

  it('rejects an unknown role with 403', async () => {
    getUser.mockResolvedValue({ data: { user: { id: 'u1', email: 'x@example.com' } }, error: null });
    queue('profiles', { data: { role: 'invalid_role' }, error: null });

    const result = await authenticateRequest(request('valid'));

    expect(result).toEqual({ success: false, error: 'Access denied - Invalid user role', statusCode: 403 });
  });

  it.each([
    ['admin', admin],
    ['client', clientUser],
  ])('authenticates a %s user', async (role, user) => {
    getUser.mockResolvedValue({ data: { user: { id: user.id, email: user.email } }, error: null });
    queue('profiles', { data: { role }, error: null });

    const result = await authenticateRequest(request('valid'));

    expect(result).toEqual({ success: true, user });
  });

  it('returns 500 on unexpected errors', async () => {
    getUser.mockRejectedValue(new Error('Database connection failed'));

    const result = await authenticateRequest(request('valid'));

    expect(result).toEqual({ success: false, error: 'Internal authentication error', statusCode: 500 });
  });
});

describe('canAccessClient / requireAdmin', () => {
  it('allows admins to access any client', () => {
    expect(canAccessClient(admin, 'anyclient@example.com')).toBe(true);
    expect(requireAdmin(admin)).toBe(true);
  });

  it('allows a client user to access only their own client', () => {
    expect(canAccessClient(clientUser, 'hotel@example.com')).toBe(true);
    expect(canAccessClient(clientUser, 'other@example.com')).toBe(false);
    expect(requireAdmin(clientUser)).toBe(false);
  });

  it('denies an unknown role', () => {
    expect(canAccessClient({ ...clientUser, role: 'invalid' as any }, 'hotel@example.com')).toBe(false);
  });
});

describe('verifyClientAccess', () => {
  it.each([undefined, null, '', 42])('returns 400 when clientId is missing or not a string (%p)', async clientId => {
    const denied = await verifyClientAccess(admin, clientId);

    expect(denied?.status).toBe(400);
    expect(await denied?.json()).toEqual({ error: 'Client ID required' });
  });

  it('lets an admin through without a client lookup', async () => {
    expect(await verifyClientAccess(admin, 'client-1')).toBeNull();
    expect(fromCalls).toHaveLength(0);
  });

  it('lets a client user access their own client', async () => {
    queue('clients', { data: { id: 'client-1', email: 'hotel@example.com' }, error: null });

    expect(await verifyClientAccess(clientUser, 'client-1')).toBeNull();
    expect(fromCalls[0]?.table).toBe('clients');
    expect(fromCalls[0]?.builder.eq).toHaveBeenCalledWith('id', 'client-1');
  });

  it("returns 403 when a client user requests another client's data", async () => {
    queue('clients', { data: { id: 'client-2', email: 'other@example.com' }, error: null });

    const denied = await verifyClientAccess(clientUser, 'client-2');

    expect(denied?.status).toBe(403);
  });

  it('returns 404 for an unknown or malformed client id', async () => {
    queue('clients', { data: null, error: null }, { data: null, error: { code: '22P02', message: 'invalid uuid' } });

    expect((await verifyClientAccess(clientUser, 'missing'))?.status).toBe(404);
    expect((await verifyClientAccess(clientUser, 'not-a-uuid'))?.status).toBe(404);
  });

  it('returns 500 (not access) when the lookup fails', async () => {
    queue('clients', { data: null, error: { code: '08006', message: 'connection failure' } });

    expect((await verifyClientAccess(clientUser, 'client-1'))?.status).toBe(500);
  });
});

describe('authorizeClientAccess', () => {
  it('returns 401 without authentication', async () => {
    const result = await authorizeClientAccess(request(), 'client-1');

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.response.status).toBe(401);
  });

  it('lets an admin access any client', async () => {
    getUser.mockResolvedValue({ data: { user: { id: admin.id, email: admin.email } }, error: null });
    queue('profiles', { data: { role: 'admin' }, error: null });

    const result = await authorizeClientAccess(request('admin-token'), 'client-2');

    expect(result).toEqual({ ok: true, user: admin });
  });

  it('lets a client user access their own client', async () => {
    getUser.mockResolvedValue({ data: { user: { id: clientUser.id, email: clientUser.email } }, error: null });
    queue('profiles', { data: { role: 'client' }, error: null });
    queue('clients', { data: { id: 'client-1', email: 'hotel@example.com' }, error: null });

    const result = await authorizeClientAccess(request('client-token'), 'client-1');

    expect(result).toEqual({ ok: true, user: clientUser });
  });

  it('returns 403 for a client user accessing another client', async () => {
    getUser.mockResolvedValue({ data: { user: { id: clientUser.id, email: clientUser.email } }, error: null });
    queue('profiles', { data: { role: 'client' }, error: null });
    queue('clients', { data: { id: 'client-2', email: 'other@example.com' }, error: null });

    const result = await authorizeClientAccess(request('client-token'), 'client-2');

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.response.status).toBe(403);
  });

  it('returns 400 when clientId is missing', async () => {
    getUser.mockResolvedValue({ data: { user: { id: admin.id, email: admin.email } }, error: null });
    queue('profiles', { data: { role: 'admin' }, error: null });

    const result = await authorizeClientAccess(request('admin-token'), undefined);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.response.status).toBe(400);
  });
});
