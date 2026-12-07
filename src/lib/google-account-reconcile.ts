/**
 * Google Ads: campaign rows do not always add up to the account total.
 *
 * Some spend (e.g. video campaigns later removed, July/Sept 2026 for Lambert:
 * ~100 zł/day for two weeks) is part of the ACCOUNT total — what the Google Ads
 * UI shows as the account's cost — but is absent from `FROM campaign` queries.
 * Summing campaigns therefore under-reported spend, impressions and clicks.
 *
 * Stored period totals take spend / impressions / clicks from the account level
 * whenever any of them is materially higher than the campaign sum. Campaign rows stay untouched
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

/**
 * Pure: raise totals to the account totals when any of the gaps is material:
 * spend (>0.5% and >1 zł), impressions (>1% and >100) or clicks (>1% and >20).
 */
export function raiseToAccountTotals<T extends ReconcilableTotals>(
  totals: T,
  account: AccountTotalsLike | null | undefined
): { totals: T; adjusted: boolean } {
  const accountSpend = Number(account?.spend || 0);
  const accountImpr = Number(account?.impressions || 0);
  const accountClicks = Number(account?.clicks || 0);
  if (!(accountSpend > 0)) return { totals, adjusted: false };

  const spendGap = accountSpend - Number(totals.spend || 0);
  const imprGap = accountImpr - Number(totals.impressions || 0);
  const clickGap = accountClicks - Number(totals.clicks || 0);
  const material =
    (spendGap > 1 && spendGap > 0.005 * accountSpend) ||
    (imprGap > 100 && imprGap > 0.01 * accountImpr) ||
    (clickGap > 20 && clickGap > 0.01 * accountClicks);
  if (!material) return { totals, adjusted: false };

  const spend = Math.max(Number(totals.spend || 0), accountSpend);
  const impressions = Math.max(Number(totals.impressions || 0), accountImpr);
  const clicks = Math.max(Number(totals.clicks || 0), accountClicks);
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
