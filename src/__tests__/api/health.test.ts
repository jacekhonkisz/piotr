/**
 * @jest-environment node
 *
 * Tests for the health check endpoint: rate limited, authenticated, admin only.
 */

import { NextRequest } from 'next/server';

const authenticateRequest = jest.fn();
jest.mock('../../lib/auth-middleware', () => ({
  authenticateRequest: (...args: unknown[]) => authenticateRequest(...args),
}));

const rateLimit = jest.fn();
jest.mock('../../lib/rate-limit', () => ({
  rateLimit: (...args: unknown[]) => rateLimit(...args),
  rateLimitConfigs: { health: { maxRequests: 120, windowMs: 60_000 } },
  createRateLimitHeaders: (r: { remaining: number; retryAfter?: number }) => ({
    'X-RateLimit-Remaining': String(r.remaining),
    ...(r.retryAfter !== undefined ? { 'Retry-After': String(r.retryAfter) } : {}),
  }),
}));

import { GET } from '../../app/api/health/route';

const request = () => new NextRequest('http://localhost/api/health', { headers: { authorization: 'Bearer t' } });

describe('/api/health', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    rateLimit.mockResolvedValue({ allowed: true, remaining: 119, resetTime: Date.now() + 60_000 });
  });

  it('returns ok with rate limit headers for an admin', async () => {
    authenticateRequest.mockResolvedValue({ success: true, user: { id: 'a1', email: 'admin@example.com', role: 'admin' } });

    const response = await GET(request());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({ status: 'ok', authenticated: true, user: 'admin@example.com' });
    expect(new Date(body.timestamp).toString()).not.toBe('Invalid Date');
    expect(response.headers.get('X-RateLimit-Remaining')).toBe('119');
  });

  it('returns 401 without authentication', async () => {
    authenticateRequest.mockResolvedValue({ success: false, error: 'Missing or invalid authorization header', statusCode: 401 });

    const response = await GET(request());

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'Authentication required' });
  });

  it('returns 403 for a non-admin user', async () => {
    authenticateRequest.mockResolvedValue({ success: true, user: { id: 'u1', email: 'hotel@example.com', role: 'client' } });

    const response = await GET(request());

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'Admin access required' });
  });

  it('returns 429 when rate limited, before authenticating', async () => {
    rateLimit.mockResolvedValue({ allowed: false, remaining: 0, resetTime: Date.now() + 30_000, retryAfter: 30 });

    const response = await GET(request());

    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ error: 'Rate limit exceeded', retryAfter: 30 });
    expect(response.headers.get('Retry-After')).toBe('30');
    expect(authenticateRequest).not.toHaveBeenCalled();
  });

  it('returns 500 on unexpected errors', async () => {
    authenticateRequest.mockRejectedValue(new Error('boom'));

    const response = await GET(request());

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Health check failed', details: 'boom' });
  });
});
