/**
 * Guards against treating a partially-collected period as final.
 *
 * A stored summary (campaign_summaries) or a set of daily rows is only a valid
 * source for a period when it was collected AFTER the period ended and covers
 * every day of it. Example of what this prevents: Belmonte's week 23–29.11.2026
 * was written on Wednesday 25.11 (Mon–Tue data only) and later served as the
 * full week in the weekly report (1 920 zł instead of 6 654 zł).
 *
 * Cutoff: 00:00 UTC on the day after the period end (01:00/02:00 Warsaw).
 */

const DAY_MS = 86_400_000;

function periodEndCutoffMs(periodEnd: string): number {
  return Date.parse(`${periodEnd.slice(0, 10)}T00:00:00Z`) + DAY_MS;
}

/** True once the whole period is in the past (UTC). */
export function isPeriodComplete(periodEnd: string, now: Date = new Date()): boolean {
  return now.getTime() >= periodEndCutoffMs(periodEnd);
}

/**
 * True when a stored row was written before its period ended, i.e. it can only
 * hold part of the period. Rows without a timestamp are not judged here.
 */
export function wasCollectedBeforePeriodEnded(
  lastUpdated: string | null | undefined,
  periodEnd: string
): boolean {
  if (!lastUpdated) return false;
  const written = Date.parse(lastUpdated);
  if (!Number.isFinite(written)) return false;
  return written < periodEndCutoffMs(periodEnd);
}

/** Number of calendar days in [start, end] inclusive. */
export function daysInPeriod(start: string, end: string): number {
  const s = Date.parse(`${start.slice(0, 10)}T00:00:00Z`);
  const e = Date.parse(`${end.slice(0, 10)}T00:00:00Z`);
  return Math.round((e - s) / DAY_MS) + 1;
}

/** True when the rows contain every day of the period (by their `date` field). */
export function coversEveryDay(
  rows: Array<{ date?: string | null }>,
  start: string,
  end: string
): boolean {
  const dates = new Set(rows.map((r) => String(r.date ?? '').slice(0, 10)).filter(Boolean));
  return dates.size >= daysInPeriod(start, end);
}

/** Last day (YYYY-MM-DD) of the week or month a summary row represents. */
export function summaryPeriodEnd(summaryType: string, summaryDate: string): string {
  const d = new Date(`${summaryDate.slice(0, 10)}T00:00:00Z`);
  if (summaryType === 'weekly') {
    d.setUTCDate(d.getUTCDate() + 6);
  } else {
    d.setUTCMonth(d.getUTCMonth() + 1, 0);
  }
  return d.toISOString().slice(0, 10);
}
