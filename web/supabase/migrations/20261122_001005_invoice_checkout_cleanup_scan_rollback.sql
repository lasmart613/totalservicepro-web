-- Rollback 001005. Drops the scan cursor and restores the 001004 review trigger.
-- Does not change service_invoices, invoice_data, or payment rows.
-- Repo only. Do not run against production from the pull request.

BEGIN;

SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.service_invoice_checkout_cleanup_on_review()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_open bigint;
BEGIN
  IF TG_OP = 'INSERT' AND NEW.outcome = 'invoice_data_invalid' THEN
    INSERT INTO public.service_invoice_checkout_cleanup (invoice_id, pending, cutoff_at, updated_at)
    VALUES (NEW.invoice_id, true, NULL, pg_catalog.now())
    ON CONFLICT (invoice_id) DO UPDATE
      SET pending = true,
          cutoff_at = NULL,
          updated_at = pg_catalog.now();
  ELSIF TG_OP = 'UPDATE'
    AND OLD.outcome = 'invoice_data_invalid'
    AND NEW.outcome IS DISTINCT FROM 'invoice_data_invalid' THEN
    SELECT count(*) INTO v_open
    FROM public.service_invoice_stripe_payments
    WHERE invoice_id = NEW.invoice_id
      AND outcome = 'invoice_data_invalid';
    IF COALESCE(v_open, 0) = 0 THEN
      INSERT INTO public.service_invoice_checkout_cleanup (invoice_id, pending, cutoff_at, updated_at)
      VALUES (NEW.invoice_id, true, pg_catalog.now(), pg_catalog.now())
      ON CONFLICT (invoice_id) DO UPDATE
        SET pending = true,
            cutoff_at = pg_catalog.now(),
            updated_at = pg_catalog.now();
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

ALTER TABLE public.service_invoice_checkout_cleanup
  DROP COLUMN IF EXISTS scan_after;

NOTIFY pgrst, 'reload schema';

COMMIT;
