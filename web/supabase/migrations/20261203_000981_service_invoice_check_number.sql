-- Check number for a manual invoice payment whose method is Check.
--
-- service_invoices has payment_method, amount_paid, and paid_at
-- (20260927_000000_service_invoice_payment_columns.sql). It has no
-- check-number column. This adds check_number and rejects a Check payment
-- that records money without one.
--
-- The rule matches the invoices list Record payment dialog:
--   * method Check (and the translated Check labels the dialog stores)
--     needs a non-blank number when the write records money
--   * every other method is unchanged
--   * paid_at is not read or written by this trigger
--
-- "Records money" means:
--   * INSERT with amount_paid > 0
--   * UPDATE that changes amount_paid
--   * UPDATE that changes payment_method to Check while amount_paid > 0
-- A draft with method Check and no money, and an older Check row whose
-- amount and method are left alone (including a paid_at-only update), are
-- not rejected. Existing rows are not updated. check_number stays null
-- on them.
--
-- No new table privileges, policies, or grants. The trigger is the check.
-- EXECUTE on the function is revoked from PUBLIC, anon, and authenticated.
-- Trigger invocation does not follow that grant. service_role is not exempt.
--
-- This file does not UPDATE invoice rows and does not read or write any
-- organization. Do not apply it from the app. Safe to re-run.
-- Sequence number is the next free id after 000979 on main.

SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF to_regclass('public.service_invoices') IS NULL THEN
    RAISE EXCEPTION '000981 drift: public.service_invoices is missing';
  END IF;
END $$;

ALTER TABLE public.service_invoices
  ADD COLUMN IF NOT EXISTS check_number text;

ALTER TABLE public.service_invoices
  DROP CONSTRAINT IF EXISTS service_invoices_check_number_len;

ALTER TABLE public.service_invoices
  ADD CONSTRAINT service_invoices_check_number_len
  CHECK (check_number IS NULL OR char_length(check_number) <= 32);

COMMENT ON COLUMN public.service_invoices.check_number IS
  '000981: number on a check payment. Required when a Check method records money. Null for every other method and for older Check rows.';

CREATE OR REPLACE FUNCTION public.service_invoices_require_check_number()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  method text := btrim(coalesce(NEW.payment_method, ''));
  num text := btrim(coalesce(NEW.check_number, ''));
  is_check boolean := method <> '' AND (
    lower(method) = 'check'
    OR method IN ('چک', 'Cheque', 'Chèque', 'המחאה', 'Assegno', 'Scheck', 'شيك')
  );
  recording boolean := false;
BEGIN
  IF NOT is_check THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    recording := coalesce(NEW.amount_paid, 0) > 0;
  ELSIF TG_OP = 'UPDATE' THEN
    recording := NEW.amount_paid IS DISTINCT FROM OLD.amount_paid
      OR (
        NEW.payment_method IS DISTINCT FROM OLD.payment_method
        AND coalesce(NEW.amount_paid, 0) > 0
      );
  END IF;

  IF num = '' THEN
    NEW.check_number := NULL;
    IF recording THEN
      RAISE EXCEPTION 'check number is required when payment method is Check'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF char_length(num) > 32 THEN
    RAISE EXCEPTION 'check number is too long'
      USING ERRCODE = '22001';
  END IF;

  NEW.check_number := num;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.service_invoices_require_check_number() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.service_invoices_require_check_number() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS service_invoices_require_check_number ON public.service_invoices;
CREATE TRIGGER service_invoices_require_check_number
  BEFORE INSERT OR UPDATE ON public.service_invoices
  FOR EACH ROW
  EXECUTE FUNCTION public.service_invoices_require_check_number();

NOTIFY pgrst, 'reload schema';
