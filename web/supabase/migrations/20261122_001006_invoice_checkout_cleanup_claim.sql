-- 001006: let the cleanup sweep claim one pending invoice at a time.
--
-- claimed_until is a short lease so two scheduled runs do not expire the same
-- invoice together. It does not change service_invoices or invoice_data.
--
-- Repo only. Do not apply this file to production from the pull request.
-- Rollback: 20261122_001006_invoice_checkout_cleanup_claim_rollback.sql

BEGIN;

SET LOCAL lock_timeout = '5s';

ALTER TABLE public.service_invoice_checkout_cleanup
  ADD COLUMN IF NOT EXISTS claimed_until timestamptz;

COMMENT ON COLUMN public.service_invoice_checkout_cleanup.claimed_until IS
  'Lease held by the Checkout cleanup sweep. Null or a past time means the row can be claimed.';

NOTIFY pgrst, 'reload schema';

COMMIT;
