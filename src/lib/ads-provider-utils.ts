export type AdsProvider = 'meta' | 'google';

/**
 * Columns of `clients` that are safe to load in the browser.
 *
 * Never use `select('*')` on `clients` from browser code: the row also holds
 * ad platform tokens (meta_access_token, system_user_token, google_ads_*_token)
 * and generated_password. Tokens are a server concern only.
 */
export const CLIENT_PUBLIC_COLUMNS =
  'id, name, email, company, logo_url, admin_id, ad_account_id, google_ads_customer_id, google_ads_enabled, api_status, reporting_frequency, contact_emails, created_at, updated_at' as const;

export interface ClientAdsConfig {
  ad_account_id?: string | null;
  google_ads_enabled?: boolean | null;
  google_ads_customer_id?: string | null;
}

/** Display flags from client_dashboard_config. Missing/true = show if connected. */
export interface ReportPlatformFlags {
  metaEnabled?: boolean | null;
  googleEnabled?: boolean | null;
}

export const DEFAULT_REPORT_PLATFORM_FLAGS: Required<Pick<ReportPlatformFlags, 'metaEnabled' | 'googleEnabled'>> = {
  metaEnabled: true,
  googleEnabled: true,
};

export function hasMetaAds(
  client: ClientAdsConfig | null | undefined,
  flags?: ReportPlatformFlags | null
): boolean {
  // Connected = has an ad account. Every client with an ad account has a Meta
  // token server-side; tokens are never loaded in the browser.
  if (!client?.ad_account_id) return false;
  if (flags?.metaEnabled === false) return false;
  return true;
}

export function hasGoogleAds(
  client: ClientAdsConfig | null | undefined,
  flags?: ReportPlatformFlags | null
): boolean {
  if (!(client?.google_ads_enabled && client?.google_ads_customer_id)) return false;
  if (flags?.googleEnabled === false) return false;
  return true;
}

/** Prefer Google when it is both connected and visible in reports; otherwise Meta. */
export function getDefaultAdsProvider(
  client: ClientAdsConfig | null | undefined,
  flags?: ReportPlatformFlags | null
): AdsProvider {
  if (hasGoogleAds(client, flags)) return 'google';
  if (hasMetaAds(client, flags)) return 'meta';
  return 'meta';
}

export async function getClientReportPlatformFlags(
  supabase: { from: (table: string) => any },
  clientId: string
): Promise<Required<Pick<ReportPlatformFlags, 'metaEnabled' | 'googleEnabled'>>> {
  const { data } = await supabase
    .from('client_dashboard_config')
    .select('meta_enabled, google_enabled')
    .eq('client_id', clientId)
    .maybeSingle();

  return {
    metaEnabled: data?.meta_enabled ?? true,
    googleEnabled: data?.google_enabled ?? true,
  };
}
