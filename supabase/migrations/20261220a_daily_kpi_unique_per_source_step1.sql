-- daily_kpi_data unique key, STEP 1 of 2 — apply BEFORE deploying the new code.
--
-- Adds the new unique key (client_id, date, data_source) NEXT TO the old
-- (client_id, date) key. With both in place:
--   * old code  (onConflict 'client_id,date')             keeps working,
--   * new code  (onConflict 'client_id,date,data_source') works too.
-- So there is no failure window between migration and deploy.
--
-- Google daily rows still cannot be stored until STEP 2 drops the old key
-- (same as today). Apply step 2 right AFTER the new code is live.
--
-- Safe on current data: every row has data_source = 'meta_api' (verified
-- 2026-12-20, 306 rows), so (client_id, date, data_source) is already unique.

BEGIN;

UPDATE daily_kpi_data SET data_source = 'meta_api' WHERE data_source IS NULL;
ALTER TABLE daily_kpi_data ALTER COLUMN data_source SET NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.daily_kpi_data'::regclass
      AND conname = 'daily_kpi_data_client_date_source_key'
  ) THEN
    ALTER TABLE public.daily_kpi_data
      ADD CONSTRAINT daily_kpi_data_client_date_source_key
      UNIQUE (client_id, date, data_source);
  END IF;
END $$;

COMMIT;
