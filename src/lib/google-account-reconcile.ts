/**
 * Google Ads: campaign rows do not always add up to the account total.
 *
 * Some spend (e.g. video campaigns later removed, July/Sept 2026 for Lambert:
 * ~100 zł/day for two weeks) is part of the ACCOUNT total — what the Google Ads
 * UI shows as the account's cost — but is absent from `FROM campaign` queries.
 * Summing campaigns therefore under-reported spend, impressions and clicks.
 *
 * Stored period totals take spend / impressions / clicks from the account level
 * whenever it is higher than the campaign sum. Campaign rows stay untouched
 * (per-campaign tables show what is attributable to campaigns). Totals are only
 * ever raised, never lowered.
 */
import logger from './logger';

export interface ReconcilableTotals {
  spend: number;
  impressions: number;
  clicks: number;
  ctr?: number;
  cpc?: number;
  [key: string]: any;
}

export interface AccountTotalsLike {
  spend?: number;
  impressions?: number;
  clicks?: number;
}

/** Pure: raise totals to the account totals when the gap is material (>0.5% and >1 zł). */
export function raiseToAccountTotals<T extends ReconcilableTotals>(
  totals: T,
  account: AccountTotalsLike | null | undefined
): { totals: T; adjusted: boolean } {
  const accountSpend = Number(account?.spend || 0);
  const gap = accountSpend - Number(totals.spend || 0);
  if (!(accountSpend > 0) || gap <= 1 || gap <= 0.005 * accountSpend) {
    return { totals, adjusted: false };
  }
  const spend = accountSpend;
  const impressions = Math.max(Number(totals.impressions || 0), Number(account?.impressions || 0));
  const clicks = Math.max(Number(totals.clicks || 0), Number(account?.clicks || 0));
  return {
    totals: {
      ...totals,
      spend,
      impressions,
      clicks,
      ctr: impressions > 0 ? (clicks / impressions) * 100 : 0,
      cpc: clicks > 0 ? spend / clicks : 0,
    },
    adjusted: true,
  };
}

/** Fetch the account-level totals and raise the campaign-summed totals to them. */
export async function reconcileWithAccountTotals<T extends ReconcilableTotals>(
  service: { getAccountPerformance(start: string, end: string): Promise<AccountTotalsLike> },
  startDate: string,
  endDate: string,
  totals: T
): Promise<{ totals: T; adjusted: boolean; accountSpend: number }> {
  try {
    const account = await service.getAccountPerformance(startDate, endDate);
    const result = raiseToAccountTotals(totals, account);
    if (result.adjusted) {
      logger.info(
        `📈 Google totals raised to account level ${startDate}..${endDate}: spend ${Number(totals.spend).toFixed(2)} → ${Number(account?.spend).toFixed(2)}`
      );
    }
    return { ...result, accountSpend: Number(account?.spend || 0) };
  } catch (error) {
    // Non-fatal: keep campaign-summed values.
    logger.warn('⚠️ Account-level reconcile skipped (account query failed)', error);
    return { totals, adjusted: false, accountSpend: 0 };
  }
}
