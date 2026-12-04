import type { MetricConfigItem } from './default-metrics-config';

export interface BulkMetricsConfigPayload {
  metaMetrics?: MetricConfigItem[];
  googleMetrics?: MetricConfigItem[];
}

/**
 * Rows for "apply to all clients". Only the metric layout is copied.
 *
 * Platform visibility (meta_enabled / google_enabled) is deliberately never
 * written here: it describes each client's own channels. Copying it from the
 * client open in the editor once switched Google off for every hotel because
 * the open client (Belmonte) had no Google Ads account (25.11.2026).
 */
export function buildBulkMetricsConfigRows(
  clientIds: string[],
  payload: BulkMetricsConfigPayload,
  now: string = new Date().toISOString()
): Array<Record<string, unknown>> {
  return clientIds.map((clientId) => {
    const row: Record<string, unknown> = { client_id: clientId, updated_at: now };
    if (Array.isArray(payload.metaMetrics)) {
      row.meta_metrics_config = payload.metaMetrics;
      row.metrics_config = payload.metaMetrics; // backwards compat
    }
    if (Array.isArray(payload.googleMetrics)) {
      row.google_metrics_config = payload.googleMetrics;
    }
    return row;
  });
}
