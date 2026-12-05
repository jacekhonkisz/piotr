import { buildBulkMetricsConfigRows } from '../../lib/metrics-config-bulk';

describe('buildBulkMetricsConfigRows', () => {
  const layout = [{ key: 'spend', visible: true, order: 1 }] as any;

  it('copies the metric layout to every client', () => {
    const rows = buildBulkMetricsConfigRows(['a', 'b'], { metaMetrics: layout, googleMetrics: layout }, 'T');
    expect(rows).toEqual([
      { client_id: 'a', updated_at: 'T', meta_metrics_config: layout, metrics_config: layout, google_metrics_config: layout },
      { client_id: 'b', updated_at: 'T', meta_metrics_config: layout, metrics_config: layout, google_metrics_config: layout }
    ]);
  });

  it('never writes platform visibility, even if the editor sends it', () => {
    // The open client (Belmonte) has no Google; applying its layout must not
    // switch Google off for the other hotels.
    const payload = { metaMetrics: layout, googleMetrics: layout, metaEnabled: true, googleEnabled: false } as any;
    for (const row of buildBulkMetricsConfigRows(['a', 'b'], payload)) {
      expect(row).not.toHaveProperty('google_enabled');
      expect(row).not.toHaveProperty('meta_enabled');
    }
  });

  it('leaves a platform layout untouched when it is not sent', () => {
    const [row] = buildBulkMetricsConfigRows(['a'], { metaMetrics: layout }, 'T');
    expect(row).not.toHaveProperty('google_metrics_config');
  });
});
