/**
 * Report schedule model: a client can have a weekly schedule AND a monthly
 * schedule at the same time. Shared by the scheduler, the clients API and the
 * admin UI so all three agree on send days and report periods.
 *
 * All date math is UTC so the server (UTC), the cron and the browser preview
 * cannot drift by a day.
 */

export type ReportFrequency = 'weekly' | 'monthly';

export interface ScheduleEntry {
  frequency: ReportFrequency;
  /** weekly: 1=Monday .. 7=Sunday; monthly: 1..31 */
  sendDay: number;
}

export interface ClientScheduleFields {
  reporting_frequency?: string | null;
  send_day?: number | null;
  weekly_report_enabled?: boolean | null;
  weekly_send_day?: number | null;
  monthly_report_enabled?: boolean | null;
  monthly_send_day?: number | null;
}

export interface ReportPeriod {
  start: string;
  end: string;
}

const DEFAULT_WEEKLY_DAY = 3;
const DEFAULT_MONTHLY_DAY = 5;

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' ? value : parseInt(String(value), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

/** Normalised schedule (new columns, falling back to the legacy single frequency). */
export function getScheduleConfig(client: ClientScheduleFields): {
  weekly: { enabled: boolean; day: number };
  monthly: { enabled: boolean; day: number };
} {
  const hasNewColumns =
    client.weekly_report_enabled !== undefined || client.monthly_report_enabled !== undefined;

  if (hasNewColumns) {
    return {
      weekly: {
        enabled: !!client.weekly_report_enabled,
        day: clampInt(client.weekly_send_day, 1, 7, DEFAULT_WEEKLY_DAY)
      },
      monthly: {
        enabled: !!client.monthly_report_enabled,
        day: clampInt(client.monthly_send_day, 1, 31, DEFAULT_MONTHLY_DAY)
      }
    };
  }

  // Legacy rows (migration not applied yet): one frequency + one send day.
  const legacyDay = client.send_day;
  return {
    weekly: {
      enabled: client.reporting_frequency === 'weekly',
      day: clampInt(legacyDay, 1, 7, DEFAULT_WEEKLY_DAY)
    },
    monthly: {
      enabled: client.reporting_frequency === 'monthly',
      day: clampInt(legacyDay, 1, 31, DEFAULT_MONTHLY_DAY)
    }
  };
}

export function getScheduleEntries(client: ClientScheduleFields): ScheduleEntry[] {
  const cfg = getScheduleConfig(client);
  const entries: ScheduleEntry[] = [];
  if (cfg.weekly.enabled) entries.push({ frequency: 'weekly', sendDay: cfg.weekly.day });
  if (cfg.monthly.enabled) entries.push({ frequency: 'monthly', sendDay: cfg.monthly.day });
  return entries;
}

/**
 * Columns to persist for a schedule, including the legacy single-frequency
 * mirror (monthly wins when both are on) used by older admin views.
 */
export function buildScheduleUpdate(input: {
  weekly_report_enabled: boolean;
  weekly_send_day: number;
  monthly_report_enabled: boolean;
  monthly_send_day: number;
}) {
  const weeklyDay = clampInt(input.weekly_send_day, 1, 7, DEFAULT_WEEKLY_DAY);
  const monthlyDay = clampInt(input.monthly_send_day, 1, 31, DEFAULT_MONTHLY_DAY);
  const weekly = !!input.weekly_report_enabled;
  const monthly = !!input.monthly_report_enabled;

  const legacy = monthly
    ? { reporting_frequency: 'monthly', send_day: monthlyDay }
    : weekly
      ? { reporting_frequency: 'weekly', send_day: weeklyDay }
      : { reporting_frequency: 'on_demand', send_day: null };

  return {
    weekly_report_enabled: weekly,
    weekly_send_day: weeklyDay,
    monthly_report_enabled: monthly,
    monthly_send_day: monthlyDay,
    ...legacy
  };
}

/** Validate raw schedule input; returns an error message or null. */
export function validateScheduleInput(input: {
  weekly_send_day?: unknown;
  monthly_send_day?: unknown;
}): string | null {
  if (input.weekly_send_day !== undefined && input.weekly_send_day !== null) {
    const n = Number(input.weekly_send_day);
    if (!Number.isInteger(n) || n < 1 || n > 7) {
      return 'Send day for weekly reports must be between 1 (Monday) and 7 (Sunday)';
    }
  }
  if (input.monthly_send_day !== undefined && input.monthly_send_day !== null) {
    const n = Number(input.monthly_send_day);
    if (!Number.isInteger(n) || n < 1 || n > 31) {
      return 'Send day for monthly reports must be between 1 and 31';
    }
  }
  return null;
}

const toKey = (d: Date) => d.toISOString().slice(0, 10);

function daysInMonthUTC(year: number, monthIndex: number): number {
  return new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
}

/** True when `now` (UTC) is a send day for the entry. Day 31 sends on the last day of shorter months. */
export function isSendDay(entry: ScheduleEntry, now: Date = new Date()): boolean {
  if (entry.frequency === 'weekly') {
    return (now.getUTCDay() || 7) === entry.sendDay;
  }
  const dim = daysInMonthUTC(now.getUTCFullYear(), now.getUTCMonth());
  return now.getUTCDate() === Math.min(entry.sendDay, dim);
}

/** Period reported by a send happening at `now`: previous full month / previous Mon–Sun week. */
export function getReportPeriod(frequency: ReportFrequency, now: Date = new Date()): ReportPeriod {
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth();

  if (frequency === 'monthly') {
    return {
      start: toKey(new Date(Date.UTC(y, m - 1, 1))),
      end: toKey(new Date(Date.UTC(y, m, 0)))
    };
  }

  const dow = now.getUTCDay();
  const daysBackToMonday = dow === 0 ? 6 : dow - 1;
  const monday = new Date(Date.UTC(y, m, now.getUTCDate() - daysBackToMonday - 7));
  const sunday = new Date(Date.UTC(monday.getUTCFullYear(), monday.getUTCMonth(), monday.getUTCDate() + 6));
  return { start: toKey(monday), end: toKey(sunday) };
}

/** Next `count` send dates (today included when it is a send day). */
export function getNextSendDates(entry: ScheduleEntry, count: number, from: Date = new Date()): Date[] {
  const out: Date[] = [];
  const cursor = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate()));
  for (let i = 0; i < 800 && out.length < count; i++) {
    if (isSendDay(entry, cursor)) out.push(new Date(cursor));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return out;
}

const pl2 = (n: number) => String(n).padStart(2, '0');

/** "23.11 – 29.11.2026" for a weekly period, used in subjects and headings. */
export function formatWeekLabel(period: ReportPeriod): string {
  const s = new Date(`${period.start}T00:00:00Z`);
  const e = new Date(`${period.end}T00:00:00Z`);
  return `${pl2(s.getUTCDate())}.${pl2(s.getUTCMonth() + 1)} – ${pl2(e.getUTCDate())}.${pl2(e.getUTCMonth() + 1)}.${e.getUTCFullYear()}`;
}

/**
 * Turn an API payload into the columns to write, merged with the client's
 * current schedule. Accepts the new weekly_* / monthly_* fields; falls back to
 * the legacy single reporting_frequency + send_day for old callers.
 * Returns null when the payload does not touch the schedule.
 */
export function resolveScheduleUpdate(
  existing: ClientScheduleFields | null,
  payload: Record<string, any>
): { update: ReturnType<typeof buildScheduleUpdate> } | { error: string } | null {
  const current = getScheduleConfig(existing ?? {});
  const touchesNew = ['weekly_report_enabled', 'weekly_send_day', 'monthly_report_enabled', 'monthly_send_day']
    .some((k) => payload[k] !== undefined);
  const touchesLegacy = payload.reporting_frequency !== undefined || payload.send_day !== undefined;
  if (!touchesNew && !touchesLegacy) return null;

  const invalid = validateScheduleInput({
    weekly_send_day: payload.weekly_send_day,
    monthly_send_day: payload.monthly_send_day
  });
  if (invalid) return { error: invalid };

  let weeklyEnabled = current.weekly.enabled;
  let weeklyDay = current.weekly.day;
  let monthlyEnabled = current.monthly.enabled;
  let monthlyDay = current.monthly.day;

  if (touchesNew) {
    if (payload.weekly_report_enabled !== undefined) weeklyEnabled = !!payload.weekly_report_enabled;
    if (payload.weekly_send_day != null) weeklyDay = Number(payload.weekly_send_day);
    if (payload.monthly_report_enabled !== undefined) monthlyEnabled = !!payload.monthly_report_enabled;
    if (payload.monthly_send_day != null) monthlyDay = Number(payload.monthly_send_day);
  } else {
    const freq = payload.reporting_frequency ?? existing?.reporting_frequency;
    const day = payload.send_day != null && payload.send_day !== '' ? Number(payload.send_day) : null;
    if (freq === 'weekly') {
      if (day !== null && (day < 1 || day > 7)) {
        return { error: 'Send day for weekly reports must be between 1 (Monday) and 7 (Sunday)' };
      }
      weeklyEnabled = true; monthlyEnabled = false;
      if (day !== null) weeklyDay = day;
    } else if (freq === 'monthly') {
      if (day !== null && (day < 1 || day > 31)) {
        return { error: 'Send day for monthly reports must be between 1 and 31' };
      }
      monthlyEnabled = true; weeklyEnabled = false;
      if (day !== null) monthlyDay = day;
    } else if (freq === 'on_demand') {
      weeklyEnabled = false; monthlyEnabled = false;
    }
  }

  return {
    update: buildScheduleUpdate({
      weekly_report_enabled: weeklyEnabled,
      weekly_send_day: weeklyDay,
      monthly_report_enabled: monthlyEnabled,
      monthly_send_day: monthlyDay
    })
  };
}
