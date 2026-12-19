import { isSyntheticDailyCampaign, mergeCampaignsById } from '../../lib/campaign-rows';

describe('campaign-rows', () => {
  it('recognises the per-day placeholder rows built from daily_kpi_data', () => {
    expect(isSyntheticDailyCampaign({ campaign_id: 'daily-campaign-2026-12-10', campaign_name: 'Daily Data 2026-12-10' })).toBe(true);
    expect(isSyntheticDailyCampaign({ campaign_id: '120210000000001', campaign_name: 'Daily Data 2026-12-10' })).toBe(true);
    expect(isSyntheticDailyCampaign({ campaign_id: '120210000000001', campaign_name: '[PBM] HOT | Remarketing | www i SM' })).toBe(false);
    expect(isSyntheticDailyCampaign({ campaign_id: '1', campaign_name: 'Daily Data – oferta dzienna' })).toBe(false);
  });

  it('drops placeholder rows instead of showing days as campaigns', () => {
    const rows = [
      { campaign_id: 'daily-campaign-2026-12-07', campaign_name: 'Daily Data 2026-12-07', spend: 559.24 },
      { campaign_id: 'daily-campaign-2026-12-08', campaign_name: 'Daily Data 2026-12-08', spend: 590.25 },
    ];
    expect(mergeCampaignsById(rows)).toEqual([]);
  });

  it('keeps distinct campaigns untouched', () => {
    const rows = [
      { campaign_id: 'a', campaign_name: 'A', spend: 10, ctr: 1.5 },
      { campaign_id: 'b', campaign_name: 'B', spend: 20, ctr: 2.5 },
    ];
    expect(mergeCampaignsById(rows)).toEqual(rows);
  });

  it('groups a renamed campaign by campaign_id under its latest name, preserving totals', () => {
    const rows = [
      {
        campaign_id: '120210000000001', campaign_name: 'Ferie 2027 – test', date_start: '2026-12-07', date_stop: '2026-12-09',
        spend: 300, impressions: 10000, clicks: 200, reservations: 1, reservation_value: 1000, ctr: 2, cpc: 1.5, roas: 3.33, reach: 8000,
      },
      { campaign_id: '120210000000002', campaign_name: 'Remarketing', spend: 50, impressions: 1000, clicks: 10 },
      {
        campaign_id: '120210000000001', campaign_name: '[PBM] Konwersje | Ferie zimowe 2027', date_start: '2026-12-10', date_stop: '2026-12-13',
        spend: 700, impressions: 30000, clicks: 400, reservations: 2, reservation_value: 4000, ctr: 1.33, cpc: 1.75, roas: 5.71, reach: 20000,
      },
    ];
    const merged = mergeCampaignsById(rows);
    expect(merged).toHaveLength(2);
    const ferie = merged.find((c: any) => c.campaign_id === '120210000000001');
    expect(ferie.campaign_name).toBe('[PBM] Konwersje | Ferie zimowe 2027');
    expect(ferie.spend).toBe(1000);
    expect(ferie.impressions).toBe(40000);
    expect(ferie.clicks).toBe(600);
    expect(ferie.reservations).toBe(3);
    expect(ferie.reservation_value).toBe(5000);
    expect(ferie.ctr).toBeCloseTo(1.5);
    expect(ferie.cpc).toBeCloseTo(1000 / 600);
    expect(ferie.roas).toBeCloseTo(5);
    expect(ferie.date_start).toBe('2026-12-07');
    expect(ferie.date_stop).toBe('2026-12-13');
    // Reach is not additive across slices
    expect(ferie.reach).toBeUndefined();

    const sum = (field: string) => merged.reduce((s: number, c: any) => s + (c[field] || 0), 0);
    expect(sum('spend')).toBe(1050);
    expect(sum('reservation_value')).toBe(5000);
  });

  it('parses string metrics from stored JSON when merging', () => {
    const merged = mergeCampaignsById([
      { campaign_id: 'x', campaign_name: 'X', spend: '10.5', clicks: '3' },
      { campaign_id: 'x', campaign_name: 'X', spend: '4.5', clicks: '2' },
    ]);
    expect(merged[0].spend).toBe(15);
    expect(merged[0].clicks).toBe(5);
  });

  it('keeps rows without an id and tolerates empty input', () => {
    expect(mergeCampaignsById(undefined)).toEqual([]);
    expect(mergeCampaignsById([{ campaign_name: 'bez id', spend: 1 }])).toEqual([{ campaign_name: 'bez id', spend: 1 }]);
  });
});

describe('isCampaignListUnavailable', () => {
  const { isCampaignListUnavailable } = require('../../lib/campaign-rows');

  it('is unavailable when the source has account totals only', () => {
    expect(isCampaignListUnavailable({ campaignDataAvailable: false, campaigns: [], totalSpend: 3582.76 })).toBe(true);
  });

  it('is unavailable when there is spend but no campaign row', () => {
    expect(isCampaignListUnavailable({ campaigns: [], totalSpend: '2238.59' })).toBe(true);
  });

  it('is available for real campaign rows or a period without spend', () => {
    expect(isCampaignListUnavailable({ campaigns: [{ campaign_id: '1' }], totalSpend: 100 })).toBe(false);
    expect(isCampaignListUnavailable({ campaigns: [], totalSpend: 0 })).toBe(false);
  });
});

describe('mergeCampaignsById with Google Ads rows', () => {
  it('groups by campaignId and keeps the latest campaignName', () => {
    const merged = mergeCampaignsById([
      { campaignId: 21086046893, campaignName: 'GSN | Wesela (stara)', spend: 100, clicks: 10, impressions: 1000, date_stop: '2026-12-09' },
      { campaignId: 21126950781, campaignName: '[PBM] PMax | Wesele', spend: 50 },
      { campaignId: 21086046893, campaignName: '[PBM] GSN | Wesela', spend: 58.83, clicks: 5, impressions: 500, date_stop: '2026-12-13' },
    ]);
    expect(merged).toHaveLength(2);
    const wesela = merged.find((c: any) => c.campaignId === 21086046893);
    expect(wesela.campaignName).toBe('[PBM] GSN | Wesela');
    expect(wesela.spend).toBeCloseTo(158.83);
    expect(wesela.clicks).toBe(15);
  });
});
