-- Rollback 000977. Drops product_issue_reports.source.
-- Reports stay. The site they came from is no longer stored on the row.
-- Repo only. Do not run against production from the pull request.

BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.product_issue_reports
  DROP CONSTRAINT IF EXISTS product_issue_reports_source_check;

ALTER TABLE public.product_issue_reports
  DROP COLUMN IF EXISTS source;

NOTIFY pgrst, 'reload schema';
COMMIT;
