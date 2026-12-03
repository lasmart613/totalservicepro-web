-- Arm a payment acknowledgement when an invoice first becomes fully paid.
--
-- payment_ack_pending_at is set by this trigger on the transition into
-- status paid with amount_paid covering total. It is not set on a partial
-- payment, and it is not set on a row that was already paid (no backfill).
-- payment_ack_sent_at is written by the app only after the provider accepts
-- the message. A later save cannot clear it.
-- payment_ack_claim / payment_ack_claimed_at let one request send.
--
-- This trigger does not assign paid_at, amount_paid, or payment_method.
-- It does not UPDATE existing rows. It does not read or write any
-- organization. Do not apply it from the app. Safe to re-run.
-- Sequence number follows the check-number migration in this change.

SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF to_regclass('public.service_invoices') IS NULL THEN
    RAISE EXCEPTION '000982 drift: public.service_invoices is missing';
  END IF;
END $$;

ALTER TABLE public.service_invoices
  ADD COLUMN IF NOT EXISTS payment_ack_pending_at timestamptz,
  ADD COLUMN IF NOT EXISTS payment_ack_sent_at timestamptz,
  ADD COLUMN IF NOT EXISTS payment_ack_claim text,
  ADD COLUMN IF NOT EXISTS payment_ack_claimed_at timestamptz;

COMMENT ON COLUMN public.service_invoices.payment_ack_pending_at IS
  '000982: set when this row first becomes fully paid. Null on older paid rows.';
COMMENT ON COLUMN public.service_invoices.payment_ack_sent_at IS
  '000982: set only after the payment acknowledgement provider accepts the message.';
COMMENT ON COLUMN public.service_invoices.payment_ack_claim IS
  '000982: id of the request currently sending the acknowledgement. Null when idle.';
COMMENT ON COLUMN public.service_invoices.payment_ack_claimed_at IS
  '000982: when payment_ack_claim was taken.';

CREATE OR REPLACE FUNCTION public.service_invoices_arm_payment_ack()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  new_status text := lower(btrim(coalesce(NEW.status, '')));
  old_status text := CASE
    WHEN TG_OP = 'UPDATE' THEN lower(btrim(coalesce(OLD.status, '')))
    ELSE ''
  END;
  fully_paid boolean := new_status = 'paid'
    AND coalesce(NEW.amount_paid, 0) + 0.009 >= coalesce(NEW.total, 0);
  was_paid boolean := TG_OP = 'UPDATE' AND old_status = 'paid';
BEGIN
  IF NOT fully_paid THEN
    IF TG_OP = 'INSERT' OR OLD.payment_ack_pending_at IS NULL THEN
      NEW.payment_ack_pending_at := NULL;
    END IF;
    IF TG_OP = 'UPDATE' AND OLD.payment_ack_sent_at IS NOT NULL THEN
      NEW.payment_ack_sent_at := OLD.payment_ack_sent_at;
    END IF;
    RETURN NEW;
  END IF;

  IF was_paid THEN
    NEW.payment_ack_pending_at := OLD.payment_ack_pending_at;
    IF OLD.payment_ack_sent_at IS NOT NULL THEN
      NEW.payment_ack_sent_at := OLD.payment_ack_sent_at;
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.payment_ack_sent_at IS NULL THEN
    NEW.payment_ack_pending_at := now();
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.service_invoices_arm_payment_ack() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.service_invoices_arm_payment_ack() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS service_invoices_arm_payment_ack ON public.service_invoices;
CREATE TRIGGER service_invoices_arm_payment_ack
  BEFORE INSERT OR UPDATE ON public.service_invoices
  FOR EACH ROW
  EXECUTE FUNCTION public.service_invoices_arm_payment_ack();

NOTIFY pgrst, 'reload schema';
