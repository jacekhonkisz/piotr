/**
 * Comprehensive tests for optimized Meta API service
 */

import { MetaAPIServiceOptimized, MetaApiError, getGlobalCacheStats, clearGlobalCache } from '../../lib/meta-api-optimized';

// Mock fetch
global.fetch = jest.fn();
const mockFetch = fetch as jest.MockedFunction<typeof fetch>;

// Mock logger
jest.mock('../../lib/logger', () => ({
  info: jest.fn(),
  error: jest.fn(),
  warn: jest.fn(),
  debug: jest.fn()
}));

describe('Optimized Meta API Service', () => {
  let service: MetaAPIServiceOptimized;
  const mockToken = 'test-access-token-123';

  beforeEach(() => {
    jest.clearAllMocks();
    clearGlobalCache();
    service = new MetaAPIServiceOptimized(mockToken);
  });

  afterEach(() => {
    jest.clearAllTimers();
  });

  describe('Memory Management', () => {
    it('should track cache memory usage', () => {
      const stats = getGlobalCacheStats();
      
      expect(stats).toHaveProperty('entries');
      expect(stats).toHaveProperty('memoryUsageMB');
      expect(stats).toHaveProperty('maxMemoryMB');
      expect(stats).toHaveProperty('memoryUtilization');
      
      expect(typeof stats.entries).toBe('number');
      expect(typeof stats.memoryUsageMB).toBe('number');
      expect(typeof stats.maxMemoryMB).toBe('number');
      expect(typeof stats.memoryUtilization).toBe('number');
    });

    it('should prevent cache from exceeding memory limits', async () => {
      // Mock large response
      const largeData = Array(10000).fill(0).map((_, i) => ({
        id: `campaign-${i}`,
        name: `Campaign ${i}`,
        data: 'x'.repeat(1000) // 1KB per campaign
      }));

      mockFetch.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ data: largeData })
      } as Response);

      // Make multiple requests to fill cache
      for (let i = 0; i < 10; i++) {
        await service.getCampaigns(`account-${i}`, { start: '2024-01-01', end: '2024-01-31' });
      }

      const stats = getGlobalCacheStats();
      expect(stats.memoryUsageMB).toBeLessThan(stats.maxMemoryMB);
    });

    it('should evict least used entries when cache is full', async () => {
      const smallData = [{ id: 'campaign-1', name: 'Test Campaign' }];

      mockFetch.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ data: smallData })
      } as Response);

      // Fill cache beyond max entries
      const promises = [];
      for (let i = 0; i < 1100; i++) { // More than max size (1000)
        promises.push(service.getCampaigns(`account-${i}`, { start: '2024-01-01', end: '2024-01-31' }));
      }

      await Promise.all(promises);

      const stats = getGlobalCacheStats();
      expect(stats.entries).toBeLessThanOrEqual(1000); // Should not exceed max size
    });
  });

  describe('API Requests', () => {
    it('should make successful API request', async () => {
      const mockCampaigns = [
        { id: 'campaign-1', name: 'Test Campaign 1', status: 'ACTIVE' },
        { id: 'campaign-2', name: 'Test Campaign 2', status: 'PAUSED' }
      ];

      mockFetch.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ data: mockCampaigns })
      } as Response);

      const result = await service.getCampaigns('123456789', { start: '2024-01-01', end: '2024-01-31' });

      expect(result).toEqual(mockCampaigns);
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('act_123456789/campaigns'),
        expect.objectContaining({
          headers: expect.objectContaining({
            'Authorization': `Bearer ${mockToken}`
          })
        })
      );
    });

    it('should handle API errors gracefully', async () => {
      mockFetch.mockResolvedValue({
        ok: false,
        status: 400,
        json: () => Promise.resolve({
          error: {
            message: 'Invalid access token',
            type: 'OAuthException',
            code: 190
          }
        })
      } as Response);

      const result = await service.getCampaigns('123456789', { start: '2024-01-01', end: '2024-01-31' });

      expect(result).toEqual([]);
    });

    it('should handle network timeouts', async () => {
      // Mock timeout
      mockFetch.mockImplementation(() => 
        new Promise((_, reject) => 
          setTimeout(() => reject(new Error('Network timeout')), 100)
        )
      );

      const result = await service.getCampaigns('123456789', { start: '2024-01-01', end: '2024-01-31' });

      expect(result).toEqual([]);
    });

    it('should handle request timeout with AbortController', async () => {
      jest.useFakeTimers();
      try {
        // Long-running request that only settles when the service aborts it.
        mockFetch.mockImplementation((_url, init) =>
          new Promise((resolve, reject) => {
            const timer = setTimeout(() => resolve({
              ok: true,
              json: () => Promise.resolve({ data: [{ id: 'late' }] })
            } as Response), 35000); // 35 seconds - longer than the 30s timeout
            init?.signal?.addEventListener('abort', () => {
              clearTimeout(timer);
              const abortError = new Error('The operation was aborted');
              abortError.name = 'AbortError';
              reject(abortError);
            });
          })
        );

        const requestPromise = service.getCampaigns('123456789', { start: '2024-01-01', end: '2024-01-31' });

        // Fast-forward past the 30s request timeout
        await jest.advanceTimersByTimeAsync(31000);

        const result = await requestPromise;
        expect(result).toEqual([]);
        // A timeout is not a throttling error, so it is not retried.
        expect(mockFetch).toHaveBeenCalledTimes(1);
      } finally {
        jest.useRealTimers();
      }
    });
  });

  describe('Caching', () => {
    it('should cache successful responses', async () => {
      const mockCampaigns = [{ id: 'campaign-1', name: 'Test Campaign' }];

      mockFetch.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ data: mockCampaigns })
      } as Response);

      // First request
      const result1 = await service.getCampaigns('123456789', { start: '2024-01-01', end: '2024-01-31' });
      expect(result1).toEqual(mockCampaigns);
      expect(mockFetch).toHaveBeenCalledTimes(1);

      // Second request - should use cache
      const result2 = await service.getCampaigns('123456789', { start: '2024-01-01', end: '2024-01-31' });
      expect(result2).toEqual(mockCampaigns);
      expect(mockFetch).toHaveBeenCalledTimes(1); // No additional API call
    });

    it('should isolate cache between different tokens', async () => {
      const service2 = new MetaAPIServiceOptimized('different-token-456');
      const mockCampaigns = [{ id: 'campaign-1', name: 'Test Campaign' }];

      mockFetch.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ data: mockCampaigns })
      } as Response);

      // Request with first service
      await service.getCampaigns('123456789', { start: '2024-01-01', end: '2024-01-31' });
      expect(mockFetch).toHaveBeenCalledTimes(1);

      // Request with second service (different token) - should make new API call
      await service2.getCampaigns('123456789', { start: '2024-01-01', end: '2024-01-31' });
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('should clear cache for specific token', async () => {
      const mockCampaigns = [{ id: 'campaign-1', name: 'Test Campaign' }];

      mockFetch.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ data: mockCampaigns })
      } as Response);

      // Load data into cache
      await service.getCampaigns('123456789', { start: '2024-01-01', end: '2024-01-31' });
      expect(mockFetch).toHaveBeenCalledTimes(1);

      // Verify cache hit
      await service.getCampaigns('123456789', { start: '2024-01-01', end: '2024-01-31' });
      expect(mockFetch).toHaveBeenCalledTimes(1);

      // Clear cache
      service.clearCache();

      // Should make new API call
      await service.getCampaigns('123456789', { start: '2024-01-01', end: '2024-01-31' });
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });
  });

  describe('Token Validation', () => {
    it('should validate valid token', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ id: 'user-123', name: 'Test User' })
      } as Response);

      const result = await service.validateToken();

      expect(result.valid).toBe(true);
      expect(result.error).toBeUndefined();
    });

    it('should detect invalid token', async () => {
      mockFetch.mockResolvedValue({
        ok: false,
        status: 400,
        json: () => Promise.resolve({
          error: {
            message: 'Invalid access token',
            type: 'OAuthException',
            code: 190
          }
        })
      } as Response);

      const result = await service.validateToken();

      expect(result.valid).toBe(false);
      expect(result.error).toBe('Invalid access token');
    });

    it('should cache token validation results', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ id: 'user-123', name: 'Test User' })
      } as Response);

      // First validation
      const result1 = await service.validateToken();
      expect(result1.valid).toBe(true);
      expect(mockFetch).toHaveBeenCalledTimes(1);

      // Second validation - should use cache
      const result2 = await service.validateToken();
      expect(result2.valid).toBe(true);
      expect(mockFetch).toHaveBeenCalledTimes(1); // No additional API call
    });
  });

  describe('Performance', () => {
    it('should complete requests within reasonable time', async () => {
      const mockCampaigns = [{ id: 'campaign-1', name: 'Test Campaign' }];

      mockFetch.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ data: mockCampaigns })
      } as Response);

      const startTime = performance.now();
      const result = await service.getCampaigns('123456789', { start: '2024-01-01', end: '2024-01-31' });
      const endTime = performance.now();

      expect(result).toEqual(mockCampaigns);
      expect(endTime - startTime).toBeLessThan(1000); // Should complete within 1 second
    });

    it('should handle concurrent requests and cache the result', async () => {
      const mockCampaigns = [{ id: 'campaign-1', name: 'Test Campaign' }];

      mockFetch.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ data: mockCampaigns })
      } as Response);

      // Concurrent requests for the same data: there is no in-flight de-duplication,
      // so each may hit the API, but all must return the same data.
      const results = await Promise.all(
        Array(5).fill(0).map(() =>
          service.getCampaigns('123456789', { start: '2024-01-01', end: '2024-01-31' })
        )
      );

      results.forEach(result => {
        expect(result).toEqual(mockCampaigns);
      });
      const callsAfterConcurrent = mockFetch.mock.calls.length;
      expect(callsAfterConcurrent).toBeGreaterThanOrEqual(1);
      expect(callsAfterConcurrent).toBeLessThanOrEqual(5);

      // Once settled, the next request is served from cache.
      await service.getCampaigns('123456789', { start: '2024-01-01', end: '2024-01-31' });
      expect(mockFetch).toHaveBeenCalledTimes(callsAfterConcurrent);
    });
  });

  describe('getCampaignInsights (core totals must never silently become empty)', () => {
    const ACCOUNT = '123456789';
    const jsonResponse = (status: number, body: unknown) => ({
      ok: status >= 200 && status < 300,
      status,
      json: () => Promise.resolve(body)
    } as Response);
    const metaError = (code: number, message = 'Meta error') => ({
      error: { message, type: 'OAuthException', code, fbtrace_id: 'trace-1' }
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('returns every row across pages when pagination completes', async () => {
      mockFetch
        .mockResolvedValueOnce(jsonResponse(200, {
          data: [{ campaign_id: 'c1', spend: '10' }],
          paging: { next: 'https://graph.facebook.com/next-page-2' }
        }))
        .mockResolvedValueOnce(jsonResponse(200, { data: [{ campaign_id: 'c2', spend: '20' }] }));

      const rows = await service.getCampaignInsights(ACCOUNT, '2024-01-01', '2024-01-31');

      expect(rows.map(r => r.campaign_id)).toEqual(['c1', 'c2']);
      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(mockFetch.mock.calls[1]?.[0]).toBe('https://graph.facebook.com/next-page-2');
    });

    it('throws MetaApiError on an API error response instead of returning []', async () => {
      mockFetch.mockResolvedValue(jsonResponse(400, metaError(190, 'Invalid OAuth access token')));

      const error = await service.getCampaignInsights(ACCOUNT, '2024-01-01', '2024-01-31').catch(e => e);

      expect(error).toBeInstanceOf(MetaApiError);
      expect(error).toMatchObject({ code: 190, httpStatus: 400, partial: false, isRateLimit: false });
      expect(error.message).toContain('Invalid OAuth access token');
      // Non-throttling errors are not retried.
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('throws MetaApiError when a 200 response carries an error body', async () => {
      mockFetch.mockResolvedValue(jsonResponse(200, metaError(100, 'Invalid parameter')));

      await expect(service.getCampaignInsights(ACCOUNT, '2024-01-01', '2024-01-31'))
        .rejects.toMatchObject({ name: 'MetaApiError', code: 100 });
    });

    it('throws (no partial data) when a later pagination page fails, and does not cache it', async () => {
      mockFetch
        .mockResolvedValueOnce(jsonResponse(200, {
          data: [{ campaign_id: 'c1', spend: '10' }],
          paging: { next: 'https://graph.facebook.com/next-page-2' }
        }))
        .mockResolvedValueOnce(jsonResponse(400, metaError(100, 'Cursor expired')));

      const error = await service.getCampaignInsights(ACCOUNT, '2024-01-01', '2024-01-31').catch(e => e);

      expect(error).toBeInstanceOf(MetaApiError);
      expect(error.partial).toBe(true);
      expect(error.code).toBe(100);

      // The first page must not have been cached as a complete result.
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { data: [{ campaign_id: 'c1' }, { campaign_id: 'c2' }] }));
      const rows = await service.getCampaignInsights(ACCOUNT, '2024-01-01', '2024-01-31');
      expect(rows).toHaveLength(2);
      expect(mockFetch).toHaveBeenCalledTimes(3);
    });

    it('retries on Meta throttling code 17 and then succeeds', async () => {
      jest.useFakeTimers();
      mockFetch
        .mockResolvedValueOnce(jsonResponse(400, metaError(17, 'User request limit reached')))
        .mockResolvedValueOnce(jsonResponse(200, { data: [{ campaign_id: 'c1', spend: '10' }] }));

      const promise = service.getCampaignInsights(ACCOUNT, '2024-01-01', '2024-01-31');
      await jest.advanceTimersByTimeAsync(5000); // past the ~1s backoff

      await expect(promise).resolves.toEqual([{ campaign_id: 'c1', spend: '10' }]);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it.each([
      ['HTTP 429', jsonResponse(429, {})],
      ['HTTP 503', jsonResponse(503, {})],
      ['code 80004', jsonResponse(400, metaError(80004, 'Too many calls to this ad account'))],
    ])('retries on %s', async (_label, failure) => {
      jest.useFakeTimers();
      mockFetch
        .mockResolvedValueOnce(failure)
        .mockResolvedValueOnce(jsonResponse(200, { data: [{ campaign_id: 'c1' }] }));

      const promise = service.getCampaignInsights(ACCOUNT, '2024-01-01', '2024-01-31');
      await jest.advanceTimersByTimeAsync(5000);

      await expect(promise).resolves.toHaveLength(1);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('gives up after 3 throttled attempts and throws a rate-limit MetaApiError', async () => {
      jest.useFakeTimers();
      mockFetch.mockResolvedValue(jsonResponse(400, metaError(17, 'User request limit reached')));

      const promise = service.getCampaignInsights(ACCOUNT, '2024-01-01', '2024-01-31');
      const assertion = expect(promise).rejects.toMatchObject({ name: 'MetaApiError', code: 17, isRateLimit: true });
      await jest.advanceTimersByTimeAsync(10000);

      await assertion;
      expect(mockFetch).toHaveBeenCalledTimes(3);
    });
  });
});
