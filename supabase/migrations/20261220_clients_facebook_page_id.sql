-- Per-client Facebook Page for the social-media section of reports.
--
-- Before: src/lib/social-insights-api.ts hard-coded one page (Moon SPA,
-- 662055110314035) for every client, so all clients saw that page's metrics.
-- After: each client has its own optional page id; when it is NULL the report
-- shows that social data is not configured instead of another client's data.

ALTER TABLE clients ADD COLUMN IF NOT EXISTS facebook_page_id text;

COMMENT ON COLUMN clients.facebook_page_id IS
  'Facebook Page ID used for social insights (FB + linked Instagram). NULL = not configured.';
