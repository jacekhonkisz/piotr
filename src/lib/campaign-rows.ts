/**
 * Campaign-level rows shared by the dashboard, the reports page and the PDF.
 *
 * A campaign list must hold one row per real campaign. Two things used to
 * break that:
 *
 * 1. When a stored weekly/monthly summary was missing (or rejected as written
 *    before its period ended), the fetchers fell back to daily_kpi_data and
 *    turned each DAY into a fake campaign named "Daily Data YYYY-MM-DD". Those
 *    rows reached "Wyróżnione kampanie", "Wartość rezerwacji wg kampanii" and
 *    "Kampanie wg wydatków" (Belmonte, week 07–13.12.2026).
 * 2. Rows of the same campaign from different slices (e.g. a campaign renamed
 *    mid-period) were shown separately or under an old name.
 *
 * mergeCampaignsById() fixes both: synthetic day rows are dropped, rows are
 * grouped by campaign_id, additive metrics are summed and ratios recomputed,
 * and the name comes from the most recent row.
 */

/** True for the per-day placeholder rows built from daily_kpi_data. */
export function isSyntheticDailyCampaign(row: any): boolean {
  if (!row || typeof row !== 'object') return false;
  const id = String(row.campaign_id ?? row.campaignId ?? row.id ?? '');
  const name = String(row.campaign_name ?? row.campaignName ?? row.name ?? '');
  return id.startsWith('daily-campaign-') || /^Daily Data \d{4}-\d{2}-\d{2}$/.test(name);
}

/** Metrics that add up across slices of the same campaign. */
const ADDITIVE_FIELDS = [
  'spend',
  'impressions',
  'clicks',
  'inline_link_clicks',
  'conversions',
  'click_to_call',
  'ad_calls',
  'email_contacts',
  'booking_step_1',
  'booking_step_2',
  'booking_step_3',
  'reservations',
  'reservation_value',
  'conversion_value',
  'total_conversion_value',
  'landing_page_view',
  'lead',
  'purchase',
  'purchase_value',
] as const;

function num(value: unknown): number {
  if (value === null || value === undefined || value === '') return 0;
  const n = typeof value === 'number' ? value : parseFloat(String(value));
  return Number.isFinite(n) ? n : 0;
}

function campaignKey(row: any): string | null {
  // Meta rows use campaign_id, Google Ads rows campaignId.
  const id = row?.campaign_id ?? row?.campaignId ?? row?.id;
  if (id !== null && id !== undefined && String(id) !== '') return String(id);
  return null;
}

function rowRecency(row: any): string {
  return String(row?.date_stop ?? row?.date_end ?? row?.date ?? '');
}

/**
 * One row per campaign_id, synthetic day rows removed. Rows without any id
 * are kept as they are (nothing safe to group them by).
 */
export function mergeCampaignsById<T = any>(rows: T[] | null | undefined): T[] {
  if (!Array.isArray(rows) || rows.length === 0) return [];

  const groups = new Map<string, any[]>();
  const order: string[] = [];
  const unkeyed: any[] = [];

  for (const row of rows) {
    if (!row || isSyntheticDailyCampaign(row)) continue;
    const key = campaignKey(row);
    if (key === null) {
      unkeyed.push(row);
      continue;
    }
    if (!groups.has(key)) {
      groups.set(key, []);
      order.push(key);
    }
    groups.get(key)!.push(row);
  }

  const merged = order.map((key) => {
    const group = groups.get(key)!;
    if (group.length === 1) return group[0];

    // Latest slice wins for descriptive fields (name, status); stable for ties.
    const latest = group.reduce((best, row) => (rowRecency(row) >= rowRecency(best) ? row : best), group[0]);
    const out: any = { ...latest };

    for (const field of ADDITIVE_FIELDS) {
      if (group.some((row) => row[field] !== undefined)) {
        out[field] = group.reduce((sum, row) => sum + num(row[field]), 0);
      }
    }

    const starts = group.map((r) => r.date_start).filter(Boolean).sort();
    const stops = group.map((r) => r.date_stop).filter(Boolean).sort();
    if (starts.length) out.date_start = starts[0];
    if (stops.length) out.date_stop = stops[stops.length - 1];

    const spend = num(out.spend);
    const impressions = num(out.impressions);
    const clicks = num(out.clicks);
    if ('ctr' in out) out.ctr = impressions > 0 ? (clicks / impressions) * 100 : 0;
    if ('cpc' in out) out.cpc = clicks > 0 ? spend / clicks : 0;
    if ('cpa' in out) out.cpa = num(out.conversions) > 0 ? spend / num(out.conversions) : 0;
    if ('roas' in out) out.roas = spend > 0 ? num(out.reservation_value) / spend : 0;
    if ('cost_per_reservation' in out) {
      out.cost_per_reservation = num(out.reservations) > 0 ? spend / num(out.reservations) : 0;
    }
    // Reach and frequency do not add up across slices; keep none rather than a wrong sum.
    if (group.length > 1) {
      delete out.reach;
      delete out.frequency;
    }
    return out;
  });

  return [...merged, ...unkeyed] as T[];
}

/**
 * True when a period's campaign list must not be shown as complete: the source
 * said so (account totals only), or there is spend but not a single campaign
 * row. Used by the PDF and the reports page to show a notice instead.
 */
export function isCampaignListUnavailable(input: {
  campaignDataAvailable?: boolean;
  campaigns?: unknown[] | null;
  totalSpend?: number | string | null;
}): boolean {
  if (input.campaignDataAvailable === false) return true;
  const count = Array.isArray(input.campaigns) ? input.campaigns.length : 0;
  return count === 0 && num(input.totalSpend) > 0;
}
