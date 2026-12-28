-- Rollback 000993. Drops the reconciliation flag function only.
-- Does not rewrite invoice rows, amounts, or status.
-- Repo only. Do not run against production from the pull request.
-- Roll back the application that calls this function before dropping it.

SET LOCAL lock_timeout = '5s';

DROP FUNCTION IF EXISTS public.flag_service_invoice_checkout_reconciliation(bigint, text);

NOTIFY pgrst, 'reload schema';
