import {
  isPeriodComplete,
  wasCollectedBeforePeriodEnded,
  coversEveryDay,
  daysInPeriod,
  summaryPeriodEnd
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
});
