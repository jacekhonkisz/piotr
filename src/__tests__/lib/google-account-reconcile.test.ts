import { raiseToAccountTotals } from '../../lib/google-account-reconcile';

jest.mock('../../lib/logger', () => ({
  info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn(),
}));

const campaignSum = { spend: 27483.03, impressions: 842779, clicks: 31758, reservations: 87 };

describe('raiseToAccountTotals', () => {
  it('raises spend, impressions and clicks to the account total (Lambert, July 2026)', () => {
    const { totals, adjusted } = raiseToAccountTotals(campaignSum, {
      spend: 28980.38, impressions: 1268734, clicks: 44870,
    });
    expect(adjusted).toBe(true);
    expect(totals.spend).toBeCloseTo(28980.38, 2);
    expect(totals.impressions).toBe(1268734);
    expect(totals.clicks).toBe(44870);
    expect(totals.cpc).toBeCloseTo(28980.38 / 44870, 6);
    expect(totals.reservations).toBe(87); // other fields are left alone
  });

  it('does nothing when campaigns already add up (within 0.5%)', () => {
    const { totals, adjusted } = raiseToAccountTotals(campaignSum, {
      spend: 27483.03 + 20, impressions: 842800, clicks: 31760,
    });
    expect(adjusted).toBe(false);
    expect(totals).toBe(campaignSum);
  });

  it('never lowers totals when the account is lower than the campaign sum', () => {
    const { totals, adjusted } = raiseToAccountTotals(campaignSum, { spend: 20000, impressions: 1, clicks: 1 });
    expect(adjusted).toBe(false);
    expect(totals.spend).toBe(27483.03);
  });

  it('raises when only impressions/clicks fall short (Lambert, Oct 2026: spend within 0.5%)', () => {
    const { totals, adjusted } = raiseToAccountTotals(
      { spend: 24000, impressions: 661325, clicks: 25345 },
      { spend: 24010, impressions: 676126, clicks: 25948 }
    );
    expect(adjusted).toBe(true);
    expect(totals.impressions).toBe(676126);
    expect(totals.clicks).toBe(25948);
  });

  it('ignores a missing or empty account result', () => {
    expect(raiseToAccountTotals(campaignSum, null).adjusted).toBe(false);
    expect(raiseToAccountTotals(campaignSum, { spend: 0 }).adjusted).toBe(false);
  });
});
