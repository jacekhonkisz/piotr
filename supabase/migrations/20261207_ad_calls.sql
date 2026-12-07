-- Calls placed from the ad itself (Meta call ads / native click-to-call) are now
-- stored separately from website phone-number clicks (click_to_call = pixel event).
-- Additive, defaults to 0; existing rows are filled by the next recollection.
ALTER TABLE campaign_summaries ADD COLUMN IF NOT EXISTS ad_calls integer NOT NULL DEFAULT 0;
ALTER TABLE daily_kpi_data     ADD COLUMN IF NOT EXISTS ad_calls integer NOT NULL DEFAULT 0;
