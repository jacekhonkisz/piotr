/**
 * @jest-environment node
 *
 * validateMetaCampaignSummaryWrite must never let an all-zero result (typically
 * the product of a failed Meta API call) overwrite a stored summary row that has
 * real data, unless the API positively succeeded and answered "nothing".
 */

import {
  detectSyntheticCampaignMarkers,
  isRealMetaCampaignId,
  validateMetaCampaignSummaryWrite,
} from '../../lib/campaign-summary-guard';

const ZERO = { spend: 0, impressions: 0, clicks: 0 };
const EXISTING = { spend: 1234.56, impressions: 50000, clicks: 900 };
const REAL_CAMPAIGN = { campaign_id: '120210000000000001', campaign_name: 'Lato 2026' };

describe('validateMetaCampaignSummaryWrite - zero overwrite protection', () => {
  it('blocks an all-zero write over an existing non-zero row when the API outcome is unknown', () => {
    const result = validateMetaCampaignSummaryWrite({
      totals: ZERO,
      campaigns: [],
      liveApiCampaignCount: 0,
      existingTotals: EXISTING,
    });

    expect(result).toEqual({ allowed: false, reason: 'zero_result_would_overwrite_existing_data', markers: [] });
  });

  it('blocks an all-zero write over an existing non-zero row when the API call failed', () => {
    const result = validateMetaCampaignSummaryWrite({
      totals: ZERO,
      liveApiCampaignCount: 0,
      existingTotals: EXISTING,
      apiResponseSucceeded: false,
    });

    expect(result.allowed).toBe(false);
    expect(result.reason).toBe('zero_result_would_overwrite_existing_data');
  });

  it('treats an existing row with only impressions as real data', () => {
    const result = validateMetaCampaignSummaryWrite({
      totals: ZERO,
      existingTotals: { spend: 0, impressions: 500 },
    });

    expect(result.allowed).toBe(false);
  });

  it('allows the zero write when the API positively succeeded with no rows', () => {
    const result = validateMetaCampaignSummaryWrite({
      totals: ZERO,
      campaigns: [],
      liveApiCampaignCount: 0,
      existingTotals: EXISTING,
      apiResponseSucceeded: true,
    });

    expect(result).toEqual({ allowed: true, reason: 'ok', markers: [] });
  });

  it.each([
    ['no existing row (undefined)', undefined],
    ['no existing row (null)', null],
    ['existing row is itself zero', ZERO],
    ['existing row below the noise thresholds', { spend: 0.5, impressions: 5 }],
  ])('allows a zero write when there is nothing real to overwrite: %s', (_label, existingTotals) => {
    const result = validateMetaCampaignSummaryWrite({
      totals: ZERO,
      liveApiCampaignCount: 0,
      existingTotals,
    });

    expect(result.allowed).toBe(true);
  });

  it('allows a non-zero write over an existing row when live campaigns are present', () => {
    const result = validateMetaCampaignSummaryWrite({
      totals: { spend: 2000, impressions: 60000 },
      campaigns: [REAL_CAMPAIGN],
      liveApiCampaignCount: 1,
      existingTotals: EXISTING,
    });

    expect(result.allowed).toBe(true);
  });
});

describe('validateMetaCampaignSummaryWrite - phantom / synthetic data', () => {
  it('blocks non-zero totals when the live API returned no campaigns', () => {
    const result = validateMetaCampaignSummaryWrite({
      totals: { spend: 500, impressions: 1000 },
      campaigns: [REAL_CAMPAIGN],
      liveApiCampaignCount: 0,
    });

    expect(result.allowed).toBe(false);
    expect(result.reason).toBe('live_meta_api_empty_with_nonzero_totals');
  });

  it('blocks non-zero totals built only from synthetic placeholder campaigns', () => {
    const result = validateMetaCampaignSummaryWrite({
      totals: { spend: 500, impressions: 1000 },
      campaigns: [
        { campaign_id: 'campaign_1', campaign_name: 'Hotel - Campaign 1' },
        { campaign_id: 'campaign_2', campaign_name: 'Hotel - Campaign 2' },
      ],
    });

    expect(result.allowed).toBe(false);
    expect(result.reason).toBe('synthetic_campaign_data_without_real_meta_ids');
    expect(result.markers).toEqual(
      expect.arrayContaining(['generic_campaign_names', 'synthetic_campaign_ids', 'likely_populate_script'])
    );
  });
});

describe('helpers', () => {
  it('recognises real Meta campaign ids', () => {
    expect(isRealMetaCampaignId('120210000000000001')).toBe(true);
    expect(isRealMetaCampaignId('campaign_1')).toBe(false);
    expect(isRealMetaCampaignId('123')).toBe(false);
    expect(isRealMetaCampaignId(null)).toBe(false);
  });

  it('returns no markers for real campaign data', () => {
    expect(detectSyntheticCampaignMarkers([REAL_CAMPAIGN])).toEqual([]);
    expect(detectSyntheticCampaignMarkers(undefined)).toEqual([]);
  });
});
