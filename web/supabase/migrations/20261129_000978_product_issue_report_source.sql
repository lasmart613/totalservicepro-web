-- 000978: where a product issue report was submitted.
--
-- source is repairplanet (this app, the default) or medicalrepairnetwork.
-- The API sets it from the allowed Origin. The client body cannot override it.
-- Existing rows become repairplanet.
--
-- 000977 is the Laser Service Insider newsletter migration. This file is
-- the next number.
--
-- Repo only. Do not apply this file from the pull request.
-- The API insert retries without the column until this is applied.
-- Rollback: 20261129_000978_product_issue_report_source_rollback.sql
--
-- Apply as one transaction so a failure rolls the whole file back and
-- SET LOCAL lock_timeout actually applies:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -1 \
--     -f web/supabase/migrations/20261129_000978_product_issue_report_source.sql

SET LOCAL lock_timeout = '5s';

ALTER TABLE public.product_issue_reports
  ADD COLUMN IF NOT EXISTS source text;

UPDATE public.product_issue_reports
   SET source = 'repairplanet'
 WHERE source IS NULL;

ALTER TABLE public.product_issue_reports
  ALTER COLUMN source SET DEFAULT 'repairplanet';

ALTER TABLE public.product_issue_reports
  ALTER COLUMN source SET NOT NULL;

ALTER TABLE public.product_issue_reports
  DROP CONSTRAINT IF EXISTS product_issue_reports_source_check;

ALTER TABLE public.product_issue_reports
  ADD CONSTRAINT product_issue_reports_source_check
  CHECK (source IN ('repairplanet', 'medicalrepairnetwork'));

COMMENT ON COLUMN public.product_issue_reports.source IS
  '000978: site that submitted the report. repairplanet (default) or medicalrepairnetwork. Set by the API from the allowed Origin.';

NOTIFY pgrst, 'reload schema';
