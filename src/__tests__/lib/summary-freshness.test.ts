import {
  isPeriodComplete,
  wasCollectedBeforePeriodEnded,
  coversEveryDay,
  daysInPeriod,
  summaryPeriodEnd,
  canonicalSummarySlot,
  rangeIsWholePeriods
} from '../../lib/summary-freshness';

describe('summary-freshness', () => {
  it('flags the Belmonte week stored mid-week as partial', () => {
    // week 23–29.11.2026 written on Wed 25.11 09:47 UTC
    expect(wasCollectedBeforePeriodEnded('2026-11-25T09:47:00Z', '2026-11-29')).toBe(true);
  });

  it('accepts rows written after the period ended', () => {
    expect(wasCollectedBeforePeriodEnded('2026-11-30T02:30:00Z', '2026-11-29')).toBe(false);
    expect(wasCollectedBeforePeriodEnded('2026-12-01T03:20:00Z', '2026-11-30')).toBe(false);
  });

  it('treats Sunday itself as unfinished', () => {
    expect(wasCollectedBeforePeriodEnded('2026-11-29T22:00:00Z', '2026-11-29')).toBe(true);
    expect(isPeriodComplete('2026-11-29', new Date('2026-11-29T21:00:00Z'))).toBe(false);
    expect(isPeriodComplete('2026-11-29', new Date('2026-11-30T00:00:00Z'))).toBe(true);
  });

  it('does not judge rows without a timestamp', () => {
    expect(wasCollectedBeforePeriodEnded(null, '2026-11-29')).toBe(false);
    expect(wasCollectedBeforePeriodEnded('garbage', '2026-11-29')).toBe(false);
  });

  it('requires every day for a daily sum (Belmonte had 25–29 only)', () => {
    const rows = ['2026-11-25', '2026-11-26', '2026-11-27', '2026-11-28', '2026-11-29'].map((date) => ({ date }));
    expect(daysInPeriod('2026-11-23', '2026-11-29')).toBe(7);
    expect(coversEveryDay(rows, '2026-11-23', '2026-11-29')).toBe(false);
    expect(coversEveryDay([{ date: '2026-11-23' }, { date: '2026-11-24' }, ...rows], '2026-11-23', '2026-11-29')).toBe(true);
  });

  it('derives the period end of weekly and monthly rows', () => {
    expect(summaryPeriodEnd('weekly', '2026-11-23')).toBe('2026-11-29');
    expect(summaryPeriodEnd('monthly', '2026-11-01')).toBe('2026-11-30');
    expect(summaryPeriodEnd('monthly', '2027-02-01')).toBe('2027-02-28');
  });

  describe('canonicalSummarySlot', () => {
    const now = new Date('2026-12-04T12:00:00Z');

    it('stores a finished Mon–Sun week as weekly', () => {
      expect(canonicalSummarySlot('2026-11-23', '2026-11-29', now)).toEqual({ summaryType: 'weekly', summaryDate: '2026-11-23' });
    });

    it('stores a finished calendar month as monthly', () => {
      expect(canonicalSummarySlot('2025-11-01', '2025-11-30', now)).toEqual({ summaryType: 'monthly', summaryDate: '2025-11-01' });
      expect(canonicalSummarySlot('2024-02-01', '2024-02-29', now)).toEqual({ summaryType: 'monthly', summaryDate: '2024-02-01' });
    });

    it('refuses the year-ago month-to-date range that was stored as all of November 2025', () => {
      expect(canonicalSummarySlot('2025-11-01', '2025-11-23', now)).toBeNull();
    });

    it('refuses a partial year-ago week (1–2.12.2025 stored as the whole week)', () => {
      expect(canonicalSummarySlot('2025-12-01', '2025-12-02', now)).toBeNull();
    });

    it('refuses the current, unfinished week and month', () => {
      expect(canonicalSummarySlot('2026-11-30', '2026-12-06', now)).toBeNull();
      expect(canonicalSummarySlot('2026-12-01', '2026-12-31', now)).toBeNull();
    });

    it('refuses 7 days that do not start on Monday and multi-month ranges', () => {
      expect(canonicalSummarySlot('2026-11-24', '2026-11-30', now)).toBeNull();
      expect(canonicalSummarySlot('2026-09-01', '2026-10-31', now)).toBeNull();
    });
  });

  describe('rangeIsWholePeriods', () => {
    it('accepts whole weeks, whole months and runs of whole months', () => {
      expect(rangeIsWholePeriods('2026-11-23', '2026-11-29')).toBe(true);
      expect(rangeIsWholePeriods('2026-11-01', '2026-11-30')).toBe(true);
      expect(rangeIsWholePeriods('2026-09-01', '2026-11-30')).toBe(true);
    });

    it('rejects partial ranges that a stored row would over-answer', () => {
      expect(rangeIsWholePeriods('2025-11-01', '2025-11-23')).toBe(false);
      expect(rangeIsWholePeriods('2025-12-01', '2025-12-02')).toBe(false);
      expect(rangeIsWholePeriods('2026-11-10', '2026-11-30')).toBe(false);
      expect(rangeIsWholePeriods('2026-11-30', '2026-11-01')).toBe(false);
    });
  });
});
