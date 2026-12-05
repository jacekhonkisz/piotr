import {
  getScheduleEntries,
  getReportPeriod,
  isSendDay,
  getNextSendDates,
  formatWeekLabel,
  resolveScheduleUpdate,
  buildScheduleUpdate
} from '../../lib/report-schedule';

const utc = (s: string) => new Date(`${s}T09:00:00Z`);

describe('report-schedule', () => {
  it('supports weekly and monthly at the same time', () => {
    const entries = getScheduleEntries({
      weekly_report_enabled: true, weekly_send_day: 3,
      monthly_report_enabled: true, monthly_send_day: 5
    });
    expect(entries).toEqual([
      { frequency: 'weekly', sendDay: 3 },
      { frequency: 'monthly', sendDay: 5 }
    ]);
  });

  it('falls back to the legacy single frequency before the migration', () => {
    expect(getScheduleEntries({ reporting_frequency: 'weekly', send_day: 3 }))
      .toEqual([{ frequency: 'weekly', sendDay: 3 }]);
    expect(getScheduleEntries({ reporting_frequency: 'on_demand', send_day: null })).toEqual([]);
  });

  it('weekly period on Wed 2026-12-02 is the previous Mon–Sun week', () => {
    expect(getReportPeriod('weekly', utc('2026-12-02'))).toEqual({ start: '2026-11-23', end: '2026-11-29' });
    expect(formatWeekLabel({ start: '2026-11-23', end: '2026-11-29' })).toBe('23.11 – 29.11.2026');
  });

  it('weekly period on a Monday and a Sunday', () => {
    expect(getReportPeriod('weekly', utc('2026-11-30'))).toEqual({ start: '2026-11-23', end: '2026-11-29' });
    expect(getReportPeriod('weekly', utc('2026-11-29'))).toEqual({ start: '2026-11-16', end: '2026-11-22' });
  });

  it('monthly period is the previous calendar month, incl. year rollover', () => {
    expect(getReportPeriod('monthly', utc('2026-12-05'))).toEqual({ start: '2026-11-01', end: '2026-11-30' });
    expect(getReportPeriod('monthly', utc('2027-01-05'))).toEqual({ start: '2026-12-01', end: '2026-12-31' });
  });

  it('isSendDay: weekday and clamped month-end', () => {
    expect(isSendDay({ frequency: 'weekly', sendDay: 3 }, utc('2026-12-02'))).toBe(true);
    expect(isSendDay({ frequency: 'weekly', sendDay: 3 }, utc('2026-12-03'))).toBe(false);
    expect(isSendDay({ frequency: 'weekly', sendDay: 7 }, utc('2026-11-29'))).toBe(true); // Sunday
    expect(isSendDay({ frequency: 'monthly', sendDay: 31 }, utc('2026-11-30'))).toBe(true);
    expect(isSendDay({ frequency: 'monthly', sendDay: 31 }, utc('2026-11-29'))).toBe(false);
  });

  it('preview dates match what the scheduler will send', () => {
    const dates = getNextSendDates({ frequency: 'weekly', sendDay: 3 }, 3, utc('2026-12-02'));
    expect(dates.map((d) => d.toISOString().slice(0, 10))).toEqual(['2026-12-02', '2026-12-09', '2026-12-16']);
  });

  it('legacy payload maps onto the new schedule', () => {
    const res = resolveScheduleUpdate(
      { weekly_report_enabled: false, weekly_send_day: 3, monthly_report_enabled: true, monthly_send_day: 5 },
      { reporting_frequency: 'weekly', send_day: 2 }
    );
    expect(res).toMatchObject({ update: { weekly_report_enabled: true, weekly_send_day: 2, monthly_report_enabled: false } });
  });

  it('enabling weekly keeps the monthly schedule (no overwrite)', () => {
    const res = resolveScheduleUpdate(
      { weekly_report_enabled: false, weekly_send_day: 3, monthly_report_enabled: true, monthly_send_day: 5 },
      { weekly_report_enabled: true }
    );
    expect(res).toMatchObject({ update: { weekly_report_enabled: true, monthly_report_enabled: true, monthly_send_day: 5 } });
  });

  it('rejects out-of-range send days and ignores payloads without schedule', () => {
    expect(resolveScheduleUpdate({}, { weekly_send_day: 9 })).toEqual({ error: expect.stringContaining('weekly') });
    expect(resolveScheduleUpdate({}, { name: 'x' })).toBeNull();
  });

  it('legacy mirror: monthly wins, none => on_demand', () => {
    expect(buildScheduleUpdate({ weekly_report_enabled: true, weekly_send_day: 3, monthly_report_enabled: true, monthly_send_day: 5 }))
      .toMatchObject({ reporting_frequency: 'monthly', send_day: 5 });
    expect(buildScheduleUpdate({ weekly_report_enabled: false, weekly_send_day: 3, monthly_report_enabled: false, monthly_send_day: 5 }))
      .toMatchObject({ reporting_frequency: 'on_demand', send_day: null });
  });
});
