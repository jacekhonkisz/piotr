-- Independent weekly + monthly report schedules per client.
--
-- Before: a client had ONE reporting_frequency + ONE send_day, so weekly and
-- monthly reports could not be combined (the last schedule written won).
-- After: weekly and monthly are separate switches, each with its own send day.
-- The legacy reporting_frequency / send_day columns stay and are kept in sync by
-- the API (monthly wins when both are enabled) so older admin views keep working.

ALTER TABLE clients
  ADD COLUMN IF NOT EXISTS weekly_report_enabled  BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS weekly_send_day        SMALLINT NOT NULL DEFAULT 3,   -- 1=Monday .. 7=Sunday
  ADD COLUMN IF NOT EXISTS monthly_report_enabled BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS monthly_send_day       SMALLINT NOT NULL DEFAULT 5;   -- 1..31

-- Backfill from the legacy single-frequency columns.
UPDATE clients
SET monthly_report_enabled = true,
    monthly_send_day = LEAST(GREATEST(COALESCE(send_day, 5), 1), 31)
WHERE reporting_frequency = 'monthly';

UPDATE clients
SET weekly_report_enabled = true,
    weekly_send_day = LEAST(GREATEST(COALESCE(send_day, 3), 1), 7)
WHERE reporting_frequency = 'weekly';

ALTER TABLE clients
  DROP CONSTRAINT IF EXISTS clients_weekly_send_day_range,
  DROP CONSTRAINT IF EXISTS clients_monthly_send_day_range;
ALTER TABLE clients
  ADD CONSTRAINT clients_weekly_send_day_range  CHECK (weekly_send_day BETWEEN 1 AND 7),
  ADD CONSTRAINT clients_monthly_send_day_range CHECK (monthly_send_day BETWEEN 1 AND 31);

-- email_scheduler_logs: the unique index only guarded (client, period) so it
-- already allows one weekly and one monthly send; nothing to change there.
