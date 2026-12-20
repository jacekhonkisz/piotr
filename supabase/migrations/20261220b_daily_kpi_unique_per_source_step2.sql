-- daily_kpi_data unique key, STEP 2 of 2 — apply right AFTER the new code
-- (branch chore/qa-audit-cleanup) is live in production.
--
-- Drops the old unique key on (client_id, date). Until this runs, Meta and
-- Google cannot both have a row for the same client and day, which is why no
-- Google daily row has ever been stored (verified 2026-12-20: 306 rows, all
-- data_source = 'meta_api', although 20 clients have Google Ads enabled).
--
-- After this step only the new code works (old code's onConflict
-- 'client_id,date' would fail with 42P10), so do not apply it before deploying.
--
-- Note: the DB function public.upsert_daily_kpi_data (not called by the app)
-- may still use ON CONFLICT (client_id, date) and would fail after this change.

BEGIN;

-- Step 1 must already be applied.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.daily_kpi_data'::regclass
      AND conname = 'daily_kpi_data_client_date_source_key'
  ) THEN
    RAISE EXCEPTION 'Apply 20261220a_daily_kpi_unique_per_source_step1.sql first';
  END IF;
END $$;

-- Drop whatever unique constraint / unique index covers exactly
-- (client_id, date). Names differ between environments, so look them up.
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT con.conname
    FROM pg_constraint con
    WHERE con.conrelid = 'public.daily_kpi_data'::regclass
      AND con.contype = 'u'
      AND (
        SELECT array_agg(att.attname::text ORDER BY att.attname)
        FROM unnest(con.conkey) AS k(attnum)
        JOIN pg_attribute att
          ON att.attrelid = con.conrelid AND att.attnum = k.attnum
      ) = ARRAY['client_id', 'date']
  LOOP
    EXECUTE format('ALTER TABLE public.daily_kpi_data DROP CONSTRAINT %I', r.conname);
  END LOOP;

  FOR r IN
    SELECT idx.indexrelid::regclass::text AS idxname
    FROM pg_index idx
    WHERE idx.indrelid = 'public.daily_kpi_data'::regclass
      AND idx.indisunique
      AND NOT idx.indisprimary
      AND (
        SELECT array_agg(att.attname::text ORDER BY att.attname)
        FROM unnest(idx.indkey) AS k(attnum)
        JOIN pg_attribute att
          ON att.attrelid = idx.indrelid AND att.attnum = k.attnum
      ) = ARRAY['client_id', 'date']
  LOOP
    EXECUTE format('DROP INDEX IF EXISTS %s', r.idxname);
  END LOOP;
END $$;

COMMIT;
