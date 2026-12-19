/**
 * @jest-environment node
 *
 * When the Meta API fails, fetchFreshCurrentMonthData must throw instead of returning
 * substitute numbers: the previous fallback invented reservations/value (× 350 zł) that
 * executeSmartCacheRequest then cached as fresh current-month data.
 */

jest.mock('../../lib/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() },
}));

jest.mock('../../lib/meta-api-optimized', () => ({
  MetaAPIServiceOptimized: jest.fn().mockImplementation(() => ({
    clearCache: jest.fn(),
    getCampaignInsights: jest.fn().mockRejectedValue(new Error('(#17) User request limit reached')),
    getCampaigns: jest.fn().mockRejectedValue(new Error('(#17) User request limit reached')),
    getAccountInsights: jest.fn().mockRejectedValue(new Error('(#17) User request limit reached')),
  })),
}));

import { fetchFreshCurrentMonthData } from '../../lib/smart-cache-helper';

describe('fetchFreshCurrentMonthData on Meta API failure', () => {
  const client = { id: 'client-1', name: 'Test Hotel', meta_access_token: 'token', ad_account_id: 'act_123' };

  it('throws the API error instead of returning fallback data', async () => {
    await expect(fetchFreshCurrentMonthData(client)).rejects.toThrow(/User request limit reached/);
  });
});
