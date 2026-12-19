/**
 * Offline reservation estimate (20% rule) — single place for business logic.
 *
 * Micro total = Google + Meta **phone + e-mail contacts** (form submits / booking_step_1 excluded):
 * - Google phone = `click_to_call` (already includes calls from call assets).
 * - Meta phone = `click_to_call` (website phone-number clicks, PBM pixel event)
 *   **+ `ad_calls`** (calls from Meta call ads / call buttons). Both are phone contacts the
 *   client asked to measure; they are different interactions, so adding them does not double count.
 * Potential offline value = round(20% × micro) × average online reservation value
 * (zero contacts give zero offline value).
 *
 * `sumBelmonteOfflineMicroFromMetaCampaigns` is a legacy helper kept for audits; the
 * report paths no longer use custom conversions (client decision, Dec 2026).
 */
export function isBelmonteClient(clientName: string): boolean {
  return /belmonte/i.test((clientName || '').trim());
}

/** Meta `action_type` strings for Belmonte PBM micro columns (I + K) — see module docstring. */
export function getBelmonteOfflineMicroActionTypes(): string[] {
  const rawEnv = typeof process !== 'undefined' ? process.env?.BELMONTE_OFFLINE_MICRO_ACTION_TYPES : undefined;
  const raw = rawEnv?.trim();
  if (raw) {
    return raw
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
  }
  return [
    'offsite_conversion.custom.627242345844289',
    'offsite_conversion.custom.543726880630162'
  ];
}

/**
 * Sum PBM offline micro conversions from Meta campaign insights rows (must include `actions[]`).
 * Matches Ads Manager export columns I + K when action_type IDs are configured correctly.
 */
export function sumBelmonteOfflineMicroFromMetaCampaigns(campaigns: any[]): number {
  if (!Array.isArray(campaigns) || campaigns.length === 0) return 0;
  const want = new Set(getBelmonteOfflineMicroActionTypes());
  let total = 0;
  for (const c of campaigns) {
    const actions = c.actions;
    if (!Array.isArray(actions)) continue;
    for (const a of actions) {
      const t = String(a.action_type || '').toLowerCase();
      if (want.has(t)) {
        const v = parseInt(String(a.value || '0'), 10);
        if (!isNaN(v) && v >= 0) total += v;
      }
    }
  }
  return total;
}

/**
 * Potential offline **value** for Belmonte: offline reservations (20% of Meta phone + e-mail
 * contacts) × average online Meta reservation value. Zero contacts give zero offline value.
 * (Replaced the old flat "10 × average" rule, which added value even with no calls.)
 */
export function getBelmontePotentialOfflineValue(
  averageReservationValue: number,
  offlineReservations: number
): number {
  const avg = Number(averageReservationValue) || 0;
  const n = Number(offlineReservations) || 0;
  return avg * n;
}

export type OfflineMicroParts = {
  /** Ignored in offline totals (forms excluded). */
  googleFormSubmits: number;
  googleEmail: number;
  googlePhone: number;
  /** Ignored in offline totals (forms excluded). */
  metaFormSubmits: number;
  metaEmail: number;
  metaPhone: number;
};

export type PlatformConversionMetrics = {
  booking_step_1?: number;
  email_contacts?: number;
  click_to_call?: number;
  /** Meta only: calls placed from the ad itself. Ignored for Google. */
  ad_calls?: number;
};

/** Meta phone contacts for the offline model: website phone clicks + calls from ads. */
export function metaPhoneContactsForOffline(clickToCall?: number | null, adCalls?: number | null): number {
  return (Number(clickToCall) || 0) + (Number(adCalls) || 0);
}

/**
 * Build micro parts from per-platform conversion metrics (same shape as StandardizedDataFetcher).
 * Form submits are not used in the offline micro total (always 0 here).
 */
export function offlineMicroPartsFromPlatformMetrics(
  google: PlatformConversionMetrics | null | undefined,
  meta: PlatformConversionMetrics | null | undefined
): OfflineMicroParts {
  const g = google || {};
  const m = meta || {};
  return {
    googleFormSubmits: 0,
    googleEmail: Number(g.email_contacts) || 0,
    googlePhone: Number(g.click_to_call) || 0,
    metaFormSubmits: 0,
    metaEmail: Number(m.email_contacts) || 0,
    metaPhone: metaPhoneContactsForOffline(m.click_to_call, m.ad_calls)
  };
}

/**
 * Sum micro fields from campaign rows when `platform` is present (`google` | `meta`).
 * Rows without `platform` are treated as Meta (common for legacy Meta-only feeds).
 */
export function offlineMicroPartsFromCampaigns(campaigns: any[]): OfflineMicroParts {
  const google = campaigns.filter((c) => String(c.platform || '').toLowerCase() === 'google');
  const meta = campaigns.filter((c) => String(c.platform || '').toLowerCase() === 'meta');
  const other = campaigns.filter((c) => {
    const p = String(c.platform || '').toLowerCase();
    return p !== 'google' && p !== 'meta';
  });

  const sumRows = (rows: any[], withAdCalls: boolean) =>
    rows.reduce(
      (acc, c) => ({
        email: acc.email + (Number(c.email_contacts) || 0),
        phone:
          acc.phone +
          (withAdCalls ? metaPhoneContactsForOffline(c.click_to_call, c.ad_calls) : Number(c.click_to_call) || 0)
      }),
      { email: 0, phone: 0 }
    );

  const g = sumRows(google, false);
  const m = sumRows(meta, true);
  const o = sumRows(other, true);

  return {
    googleFormSubmits: 0,
    googleEmail: g.email,
    googlePhone: g.phone,
    metaFormSubmits: 0,
    metaEmail: m.email + o.email,
    metaPhone: m.phone + o.phone
  };
}

export type OfflineModelOptions = {
  /** Meta campaign rows with raw `actions[]` (Insights). Required for Belmonte PBM I+K totals. */
  metaCampaigns?: any[] | null;
};

/**
 * Total micro conversions used for Math.round(x * 0.2) offline reservation estimate.
 * Belmonte: prefer sum of configured PBM custom `action_type`s on `metaCampaigns`; fallback email+phone.
 */
export function getMicroConversionsForOfflineModel(
  clientName: string,
  parts: OfflineMicroParts,
  options?: OfflineModelOptions
): number {
  const gEmail = Number(parts.googleEmail) || 0;
  const gPhone = Number(parts.googlePhone) || 0;
  const mEmail = Number(parts.metaEmail) || 0;
  const mPhone = Number(parts.metaPhone) || 0;

  return gEmail + gPhone + mEmail + mPhone;
}
