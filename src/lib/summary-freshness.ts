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

/**
 * The campaign_summaries slot a date range may be stored in, or null.
 *
 * Only a whole, finished period qualifies: Monday–Sunday for weekly, first to
 * last day of the month for monthly. Anything else (a month-to-date range, a
 * year-ago comparison range cut to the same number of days, a custom range)
 * must never be written as a weekly/monthly summary, because readers treat
 * those rows as the full period. Example of what this prevents: PDF year-over-
 * year for 1–23.11.2026 fetched 1–23.11.2025 and stored it as all of November
 * 2025 (Lambert 18 100 zł instead of 22 424 zł).
 */
export function canonicalSummarySlot(
  start: string,
  end: string,
  now: Date = new Date()
): { summaryType: 'weekly' | 'monthly'; summaryDate: string } | null {
  const s = start.slice(0, 10);
  const e = end.slice(0, 10);
  const startDate = new Date(`${s}T00:00:00Z`);
  if (!Number.isFinite(startDate.getTime()) || !Number.isFinite(Date.parse(`${e}T00:00:00Z`))) {
    return null;
  }
  if (!isPeriodComplete(e, now)) return null;

  if (startDate.getUTCDay() === 1 && daysInPeriod(s, e) === 7) {
    return { summaryType: 'weekly', summaryDate: s };
  }
  if (startDate.getUTCDate() === 1 && summaryPeriodEnd('monthly', s) === e) {
    return { summaryType: 'monthly', summaryDate: s };
  }
  return null;
}

/**
 * True when [start, end] is exactly one Monday–Sunday week, or runs from the
 * first day of a month to the last day of a month (one or more whole months).
 * Stored weekly/monthly rows can only answer such ranges; for anything else
 * (e.g. 1–23.11 for a month-to-date year-over-year) a stored row would return
 * the whole period instead of the requested days.
 */
export function rangeIsWholePeriods(start: string, end: string): boolean {
  const s = start.slice(0, 10);
  const e = end.slice(0, 10);
  const startDate = new Date(`${s}T00:00:00Z`);
  const endDate = new Date(`${e}T00:00:00Z`);
  if (!Number.isFinite(startDate.getTime()) || !Number.isFinite(endDate.getTime()) || endDate < startDate) {
    return false;
  }
  if (startDate.getUTCDay() === 1 && daysInPeriod(s, e) === 7) return true;
  return startDate.getUTCDate() === 1 && summaryPeriodEnd('monthly', e) === e;
}
