-- 001004: remember Checkout cleanup that is still pending for an invoice.
--
-- A review payment can be credited or released before a failed expiration is
-- retried. This table keeps that cleanup pending until the open sessions are
-- closed. cutoff_at is the latest session creation time the sweep may expire,
-- so a pay link created after resolution is left alone.
--
-- Does not rewrite service_invoices or invoice_data. Does not backfill.
-- Repo only. Do not apply this file to production from the pull request.
-- Rollback: 20261122_001004_invoice_checkout_cleanup_rollback.sql

BEGIN;

SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS public.service_invoice_checkout_cleanup (
  invoice_id bigint PRIMARY KEY REFERENCES public.service_invoices (id) ON DELETE CASCADE,
  pending boolean NOT NULL DEFAULT true,
  cutoff_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now()
);

COMMENT ON TABLE public.service_invoice_checkout_cleanup IS
  'Pending Checkout expiration for an invoice whose payment needed review. Service role only.';

ALTER TABLE public.service_invoice_checkout_cleanup ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.service_invoice_checkout_cleanup FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON TABLE public.service_invoice_checkout_cleanup FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON TABLE public.service_invoice_checkout_cleanup FROM authenticated';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.service_invoice_checkout_cleanup TO service_role';
  END IF;
END $$;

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

DROP TRIGGER IF EXISTS service_invoice_checkout_cleanup_on_review ON public.service_invoice_stripe_payments;
CREATE TRIGGER service_invoice_checkout_cleanup_on_review
AFTER INSERT OR UPDATE OF outcome ON public.service_invoice_stripe_payments
FOR EACH ROW
EXECUTE FUNCTION public.service_invoice_checkout_cleanup_on_review();

REVOKE ALL ON FUNCTION public.service_invoice_checkout_cleanup_on_review() FROM PUBLIC;

NOTIFY pgrst, 'reload schema';

COMMIT;
