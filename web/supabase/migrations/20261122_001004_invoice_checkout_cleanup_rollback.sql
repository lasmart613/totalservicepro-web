-- Rollback 001004. Drops the Checkout cleanup table only.
-- Does not change service_invoices, invoice_data, or payment rows.
-- Repo only. Do not run against production from the pull request.

BEGIN;

SET LOCAL lock_timeout = '5s';

DROP TRIGGER IF EXISTS service_invoice_checkout_cleanup_on_review ON public.service_invoice_stripe_payments;
DROP FUNCTION IF EXISTS public.service_invoice_checkout_cleanup_on_review();
DROP TABLE IF EXISTS public.service_invoice_checkout_cleanup;

NOTIFY pgrst, 'reload schema';

COMMIT;
