/**
 * AI Summary Generator Tests
 *
 * Covers when the generator falls back to the local Polish summary instead of
 * calling OpenAI, and how the OpenAI call is made (bounded by an AbortController
 * signal, retried, rate-limited, cost-tracked).
 */

import { generateAISummary } from '../ai-summary-generator';

jest.mock('../logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

jest.mock('../ai-summary-config', () => ({
  getAISummaryConfig: jest.fn(() => ({
    openai: {
      model: 'gpt-3.5-turbo',
      maxTokens: 300,
      temperature: 0.5,
      maxRetries: 3,
      // Keep retry backoff tiny so the retry tests run fast with real timers.
      retryDelayMs: 1,
    },
    costControl: {
      maxDailyCost: 10.0,
      maxMonthlyCost: 300.0,
      costPerToken: 0.0015 / 1000,
    },
    fallback: {
      enabled: true,
      useInDevelopment: true,
      useInCheapMode: true,
    },
  })),
  validateConfig: jest.fn(() => ({ isValid: true, errors: [] })),
}));

// The generator uses the default-exported singletons (Class.getInstance()).
jest.mock('../ai-summary-rate-limiter', () => {
  const instance = {
    checkRateLimit: jest.fn(() => ({ allowed: true })),
    recordRequest: jest.fn(),
  };
  return { __esModule: true, default: { getInstance: () => instance } };
});

jest.mock('../ai-summary-cost-tracker', () => {
  const instance = {
    checkDailyLimit: jest.fn(() => ({ exceeded: false, current: 0, limit: 10 })),
    recordCost: jest.fn(),
  };
  return { __esModule: true, default: { getInstance: () => instance } };
});

const rateLimiter = () => require('../ai-summary-rate-limiter').default.getInstance();
const costTracker = () => require('../ai-summary-cost-tracker').default.getInstance();

// Fallback summaries open with "W okresie <dates> analizowaliśmy kampanie reklamowe".
// The date part is rendered in the process's local timezone, so match around it.
const FALLBACK_INTRO = /^W okresie .+ analizowaliśmy kampanie reklamowe/;

describe('AI Summary Generator', () => {
  const mockSummaryData = {
    totalSpend: 1000,
    totalImpressions: 10000,
    totalClicks: 100,
    totalConversions: 5,
    averageCtr: 1.0,
    averageCpc: 10.0,
    averageCpa: 200.0,
    currency: 'PLN',
    dateRange: {
      start: '2024-01-01',
      end: '2024-01-31',
    },
    clientName: 'Test Client',
    reservations: 5,
    reservationValue: 1000,
    roas: 1.0,
    costPerReservation: 200.0,
  };

  const env = process.env as Record<string, string | undefined>;
  const originalEnv = { ...process.env };

  beforeEach(() => {
    jest.clearAllMocks();
    global.fetch = jest.fn();
    env.NODE_ENV = 'production';
    env.OPENAI_API_KEY = 'test-key';
    // next/jest loads .env files; a localhost app URL would force dev-mode fallback.
    delete env.NEXT_PUBLIC_APP_URL;
    delete env.AI_CHEAP_MODE;
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  const okResponse = (content: string) => ({
    ok: true,
    status: 200,
    json: jest.fn().mockResolvedValue({ choices: [{ message: { content } }] }),
  });

  describe('fallback summary (no OpenAI call)', () => {
    it('is used in development mode', async () => {
      env.NODE_ENV = 'development';

      const result = await generateAISummary(mockSummaryData);

      expect(result).toMatch(FALLBACK_INTRO);
      expect(result).toContain('1000,00');
      expect(result).toContain('2024');
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it('is used when cheap mode is enabled', async () => {
      env.AI_CHEAP_MODE = 'true';

      const result = await generateAISummary(mockSummaryData);

      expect(result).toMatch(FALLBACK_INTRO);
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it('is used when the rate limit is exceeded', async () => {
      rateLimiter().checkRateLimit.mockReturnValueOnce({ allowed: false, reason: 'Rate limit exceeded' });

      const result = await generateAISummary(mockSummaryData);

      expect(result).toMatch(FALLBACK_INTRO);
      expect(global.fetch).not.toHaveBeenCalled();
      expect(rateLimiter().recordRequest).not.toHaveBeenCalled();
    });

    it('is used when the daily cost limit is exceeded', async () => {
      costTracker().checkDailyLimit.mockReturnValueOnce({ exceeded: true, current: 15, limit: 10 });

      const result = await generateAISummary(mockSummaryData);

      expect(result).toMatch(FALLBACK_INTRO);
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it.each([
      ['empty client name', { clientName: '' }],
      ['empty start date', { dateRange: { start: '', end: '2024-01-31' } }],
      ['negative spend', { totalSpend: -1000 }],
      ['non-numeric impressions', { totalImpressions: 'many' as unknown as number }],
    ])('is used for invalid input (%s)', async (_label, override) => {
      const result = await generateAISummary({ ...mockSummaryData, ...override });

      expect(result).toContain('analizowaliśmy kampanie reklamowe');
      expect(global.fetch).not.toHaveBeenCalled();
    });
  });

  describe('OpenAI call', () => {
    it('calls the chat completions API with a bounded (abortable) request', async () => {
      (global.fetch as jest.Mock).mockResolvedValue(okResponse('Test AI summary response'));

      const result = await generateAISummary(mockSummaryData);

      expect(global.fetch).toHaveBeenCalledTimes(1);
      expect(global.fetch).toHaveBeenCalledWith(
        'https://api.openai.com/v1/chat/completions',
        expect.objectContaining({
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer test-key',
          },
          body: expect.stringContaining('gpt-3.5-turbo'),
          signal: expect.any(AbortSignal),
        })
      );
      expect(result).toBe('Test AI summary response');
    });

    it('retries on server errors and falls back after the last attempt', async () => {
      (global.fetch as jest.Mock).mockResolvedValue({ ok: false, status: 500, statusText: 'Internal Server Error' });

      const result = await generateAISummary(mockSummaryData);

      expect(global.fetch).toHaveBeenCalledTimes(3);
      expect(result).toMatch(FALLBACK_INTRO);
    });

    it('succeeds on a later attempt after a transient error', async () => {
      (global.fetch as jest.Mock)
        .mockResolvedValueOnce({ ok: false, status: 502, statusText: 'Bad Gateway' })
        .mockResolvedValueOnce(okResponse('Second try'));

      const result = await generateAISummary(mockSummaryData);

      expect(global.fetch).toHaveBeenCalledTimes(2);
      expect(result).toBe('Second try');
    });

    it('retries 429 responses and falls back when every attempt is rate limited', async () => {
      (global.fetch as jest.Mock).mockResolvedValue({
        ok: false,
        status: 429,
        statusText: 'Too Many Requests',
        // No retry-after: exponential backoff based on retryDelayMs (1ms in this config).
        headers: { get: jest.fn().mockReturnValue(null) },
      });

      const result = await generateAISummary(mockSummaryData);

      expect(global.fetch).toHaveBeenCalledTimes(3);
      expect(result).toMatch(FALLBACK_INTRO);
    });

    it('records the request for rate limiting and the cost of a successful call', async () => {
      (global.fetch as jest.Mock).mockResolvedValue(okResponse('Test AI summary response'));

      await generateAISummary(mockSummaryData, 'test-client-id');

      expect(rateLimiter().checkRateLimit).toHaveBeenCalledWith('test-client-id');
      expect(rateLimiter().recordRequest).toHaveBeenCalledWith('test-client-id');
      expect(costTracker().recordCost).toHaveBeenCalledWith(expect.any(Number));
    });
  });
});
