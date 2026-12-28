-- Rollback 001006. Drops the cleanup lease column only.
-- Does not change service_invoices, invoice_data, or payment rows.
-- Repo only. Do not run against production from the pull request.

BEGIN;

SET LOCAL lock_timeout = '5s';

ALTER TABLE public.service_invoice_checkout_cleanup
  DROP COLUMN IF EXISTS claimed_until;

NOTIFY pgrst, 'reload schema';

COMMIT;
