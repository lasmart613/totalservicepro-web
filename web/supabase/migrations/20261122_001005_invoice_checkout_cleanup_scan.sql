-- 001005: remember how far Checkout cleanup has scanned.
--
-- scan_after is the last Checkout Session id already listed and handled.
-- A retry continues after that id instead of starting over and stopping at
-- the same page. The scan is complete only after a pass reaches the end.
--
-- Does not rewrite service_invoices or invoice_data. Does not backfill.
-- Repo only. Do not apply this file to production from the pull request.
-- Rollback: 20261122_001005_invoice_checkout_cleanup_scan_rollback.sql

BEGIN;

SET LOCAL lock_timeout = '5s';

ALTER TABLE public.service_invoice_checkout_cleanup
  ADD COLUMN IF NOT EXISTS scan_after text;

COMMENT ON COLUMN public.service_invoice_checkout_cleanup.scan_after IS
  'Last Checkout Session id handled by the open-session scan. Null means the next scan starts at the beginning.';

CREATE OR REPLACE FUNCTION public.service_invoice_checkout_cleanup_on_review()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_open bigint;
BEGIN
  IF TG_OP = 'INSERT' AND NEW.outcome = 'invoice_data_invalid' THEN
    INSERT INTO public.service_invoice_checkout_cleanup (invoice_id, pending, cutoff_at, scan_after, updated_at)
    VALUES (NEW.invoice_id, true, NULL, NULL, pg_catalog.now())
    ON CONFLICT (invoice_id) DO UPDATE
      SET pending = true,
          cutoff_at = NULL,
          scan_after = NULL,
          updated_at = pg_catalog.now();
  ELSIF TG_OP = 'UPDATE'
    AND OLD.outcome = 'invoice_data_invalid'
    AND NEW.outcome IS DISTINCT FROM 'invoice_data_invalid' THEN
    SELECT count(*) INTO v_open
    FROM public.service_invoice_stripe_payments
    WHERE invoice_id = NEW.invoice_id
      AND outcome = 'invoice_data_invalid';
    IF COALESCE(v_open, 0) = 0 THEN
      INSERT INTO public.service_invoice_checkout_cleanup (invoice_id, pending, cutoff_at, scan_after, updated_at)
      VALUES (NEW.invoice_id, true, pg_catalog.now(), NULL, pg_catalog.now())
      ON CONFLICT (invoice_id) DO UPDATE
        SET pending = true,
            cutoff_at = pg_catalog.now(),
            scan_after = NULL,
            updated_at = pg_catalog.now();
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

NOTIFY pgrst, 'reload schema';

COMMIT;
