-- 000990: recorded invoice payments cannot be cleared or reduced, and a paid
-- invoice cannot move backward to sent, partial, or draft.
--
-- Replaces public.service_invoices_keep_finalized_status. The live body is
-- 000955: plpgsql, SECURITY INVOKER, search_path public, pg_temp. It returns
-- NEW for a draft or blank existing invoice, or when the new status is not
-- draft or blank. Otherwise it restores status, the delivery keys including
-- cc_emails, and paid_at. Paid, partial, and void rows also restore
-- amount_paid, payment_method, voided_at, and void_reason. Object
-- invoice_data keeps existing nonempty delivery values for those keys.
--
-- This replacement keeps that 000955 rule and adds payment protection on
-- every UPDATE:
--   * amount_paid cannot fall once a payment is recorded
--   * paid_at cannot be cleared on a paid invoice
--   * paid cannot become sent, partially_paid, partial, draft, or blank
--   * partially_paid cannot become sent, draft, or blank
--   * invoice_data.deposit cannot fall below the recorded amount_paid
-- A refused payment change raises, so the write does not report success.
-- Legitimate recording still writes: sent → partially_paid, sent → paid,
-- partially_paid → paid, and a higher amount_paid. Void stays allowed.
-- When amount_paid rises, a lower invoice_data.deposit is brought up to
-- that amount so the two stay consistent.
--
-- Leaves invoice_data checkout keys unchanged. Compatible with draft
-- migrations 000986 (#434) and 001000–001002 (#437): those replace a
-- different trigger or credit payments by raising amount_paid. Apply
-- 000990 after 000955. 000986 and 001000 may be applied before or after
-- 000990. If 000955 is reapplied later, reapply 000990 afterward.
--
-- Does not UPDATE existing rows. Does not read or write any organization.
-- Repo only. Do not apply from the app or from this pull request.
-- Safe to re-run.
--
-- Rollback: 20261228_000990_service_invoice_protect_recorded_payments_rollback.sql

SET LOCAL lock_timeout = '5s';

DO $$
DECLARE
  v_def text;
BEGIN
  IF to_regclass('public.service_invoices') IS NULL THEN
    RAISE EXCEPTION '000990 drift: public.service_invoices is missing';
  END IF;
  IF to_regprocedure('public.service_invoices_keep_finalized_status()') IS NULL THEN
    RAISE EXCEPTION '000990 drift: apply 000955 before 000990';
  END IF;
  v_def := pg_get_functiondef('public.service_invoices_keep_finalized_status()'::regprocedure);
  IF position('cc_emails' in v_def) = 0 THEN
    RAISE EXCEPTION '000990 drift: live keep_finalized_status is missing cc_emails; apply 000955 first';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.service_invoices_keep_finalized_status()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  old_status text := lower(btrim(coalesce(OLD.status, '')));
  new_status text := lower(btrim(coalesce(NEW.status, '')));
  old_row jsonb := to_jsonb(OLD);
  new_row jsonb := to_jsonb(NEW);
  restored jsonb := '{}'::jsonb;
  key text;
  data_changed boolean := false;
  delivery_keys text[] := ARRAY[
    'sent_at',
    'emailed_at',
    'email_sent',
    'email_sent_at',
    'delivered_at',
    'delivery_status',
    'delivery',
    'last_emailed_at',
    'resend_email_id',
    'email_id',
    'cc_emails'
  ];
  payment_keys text[] := ARRAY[
    'paid_at',
    'amount_paid',
    'payment_method',
    'voided_at',
    'void_reason'
  ];
  old_data jsonb;
  new_data jsonb;
  old_paid numeric := 0;
  new_paid numeric := 0;
  new_deposit numeric;
  old_deposit numeric;
  payment_raised boolean := false;
BEGIN
  IF TG_OP IS DISTINCT FROM 'UPDATE' THEN
    RETURN NEW;
  END IF;

  IF old_row ? 'amount_paid' AND old_row ->> 'amount_paid' IS NOT NULL THEN
    old_paid := coalesce((old_row ->> 'amount_paid')::numeric, 0);
  END IF;
  IF new_row ? 'amount_paid' AND new_row ->> 'amount_paid' IS NOT NULL THEN
    new_paid := coalesce((new_row ->> 'amount_paid')::numeric, 0);
  END IF;

  -- Refuse a payment reduction on the incoming write. A later draft restore
  -- must not turn that refusal into a successful save.
  IF old_status = 'paid'
     AND new_status IN ('', 'draft', 'sent', 'partially_paid', 'partial', 'unpaid', 'overdue', 'invoiced') THEN
    RAISE EXCEPTION 'recorded invoice payment cannot be changed'
      USING ERRCODE = '23514';
  END IF;

  IF old_status IN ('partially_paid', 'partial')
     AND new_status IN ('', 'draft', 'sent', 'unpaid', 'overdue', 'invoiced') THEN
    RAISE EXCEPTION 'recorded invoice payment cannot be changed'
      USING ERRCODE = '23514';
  END IF;

  IF old_paid > 0 AND new_paid + 0.004 < old_paid THEN
    RAISE EXCEPTION 'recorded invoice payment cannot be reduced'
      USING ERRCODE = '23514';
  END IF;

  IF old_status = 'paid'
     AND old_row ? 'paid_at'
     AND old_row -> 'paid_at' IS NOT NULL
     AND old_row -> 'paid_at' <> 'null'::jsonb
     AND new_status = 'paid'
     AND (
       NOT (new_row ? 'paid_at')
       OR new_row -> 'paid_at' IS NULL
       OR new_row -> 'paid_at' = 'null'::jsonb
     ) THEN
    RAISE EXCEPTION 'recorded invoice payment cannot be cleared'
      USING ERRCODE = '23514';
  END IF;

  IF new_row ? 'invoice_data'
     AND jsonb_typeof(new_row -> 'invoice_data') = 'object' THEN
    new_data := new_row -> 'invoice_data';
    IF jsonb_typeof(new_data -> 'deposit') = 'number' THEN
      new_deposit := (new_data ->> 'deposit')::numeric;
    ELSE
      new_deposit := NULL;
    END IF;
    payment_raised := new_paid > old_paid + 0.004;
    old_deposit := NULL;
    IF old_row ? 'invoice_data'
       AND jsonb_typeof(old_row -> 'invoice_data') = 'object'
       AND jsonb_typeof(old_row -> 'invoice_data' -> 'deposit') = 'number' THEN
      old_deposit := (old_row -> 'invoice_data' ->> 'deposit')::numeric;
    END IF;
    IF old_paid > 0
       AND new_deposit IS NOT NULL
       AND new_deposit + 0.004 < old_paid
       AND NOT payment_raised THEN
      -- A legacy row may already store deposit below amount_paid. An update
      -- that does not lower that deposit further is allowed, and this write
      -- brings deposit up to the recorded payment. A new reduction still fails.
      IF old_deposit IS NOT NULL
         AND old_deposit + 0.004 < old_paid
         AND new_deposit + 0.004 >= old_deposit THEN
        new_data := jsonb_set(new_data, '{deposit}', to_jsonb(old_paid), true);
        NEW := jsonb_populate_record(NEW, jsonb_build_object('invoice_data', new_data));
      ELSE
        RAISE EXCEPTION 'invoice deposit cannot fall below the recorded payment'
          USING ERRCODE = '23514';
      END IF;
    END IF;
  END IF;

  -- 000955: a draft (or a row with no status yet) may stay a draft or become sent.
  IF old_status = '' OR old_status = 'draft' THEN
    NULL;
  ELSIF new_status = '' OR new_status = 'draft' THEN
    NEW.status := OLD.status;
    new_status := old_status;

    FOREACH key IN ARRAY delivery_keys LOOP
      IF old_row ? key AND (old_row -> key) IS DISTINCT FROM (new_row -> key) THEN
        restored := restored || jsonb_build_object(key, old_row -> key);
      END IF;
    END LOOP;

    IF old_row ? 'paid_at' AND (old_row -> 'paid_at') IS DISTINCT FROM (new_row -> 'paid_at') THEN
      restored := restored || jsonb_build_object('paid_at', old_row -> 'paid_at');
    END IF;

    IF old_status IN (
      'paid',
      'partially_paid',
      'partial',
      'void',
      'voided',
      'cancelled',
      'canceled'
    ) THEN
      FOREACH key IN ARRAY payment_keys LOOP
        IF key = 'paid_at' THEN
          CONTINUE;
        END IF;
        IF old_row ? key AND (old_row -> key) IS DISTINCT FROM (new_row -> key) THEN
          restored := restored || jsonb_build_object(key, old_row -> key);
        END IF;
      END LOOP;
    END IF;

    IF restored <> '{}'::jsonb THEN
      NEW := jsonb_populate_record(NEW, restored);
    END IF;

    IF old_row ? 'invoice_data'
       AND new_row ? 'invoice_data'
       AND jsonb_typeof(old_row -> 'invoice_data') = 'object'
       AND jsonb_typeof(new_row -> 'invoice_data') = 'object' THEN
      old_data := old_row -> 'invoice_data';
      new_data := new_row -> 'invoice_data';
      FOREACH key IN ARRAY delivery_keys LOOP
        IF old_data ? key
           AND (old_data -> key) IS DISTINCT FROM (new_data -> key)
           AND old_data -> key IS NOT NULL
           AND old_data -> key <> 'null'::jsonb
           AND old_data -> key <> '""'::jsonb THEN
          new_data := jsonb_set(new_data, ARRAY[key], old_data -> key, true);
          data_changed := true;
        END IF;
      END LOOP;
      IF data_changed THEN
        NEW := jsonb_populate_record(NEW, jsonb_build_object('invoice_data', new_data));
      END IF;
    END IF;
  END IF;

  new_row := to_jsonb(NEW);
  IF new_row ? 'amount_paid' AND new_row ->> 'amount_paid' IS NOT NULL THEN
    new_paid := coalesce((new_row ->> 'amount_paid')::numeric, 0);
  END IF;
  payment_raised := new_paid > old_paid + 0.004;
  IF payment_raised
     AND new_row ? 'invoice_data'
     AND jsonb_typeof(new_row -> 'invoice_data') = 'object' THEN
    new_data := new_row -> 'invoice_data';
    IF jsonb_typeof(new_data -> 'deposit') = 'number' THEN
      new_deposit := (new_data ->> 'deposit')::numeric;
    ELSE
      new_deposit := NULL;
    END IF;
    IF new_deposit IS NULL OR new_deposit + 0.004 < new_paid THEN
      new_data := jsonb_set(new_data, '{deposit}', to_jsonb(new_paid), true);
      NEW := jsonb_populate_record(NEW, jsonb_build_object('invoice_data', new_data));
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.service_invoices_keep_finalized_status() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.service_invoices_keep_finalized_status() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS service_invoices_keep_finalized_status ON public.service_invoices;
CREATE TRIGGER service_invoices_keep_finalized_status
  BEFORE UPDATE ON public.service_invoices
  FOR EACH ROW
  EXECUTE FUNCTION public.service_invoices_keep_finalized_status();

NOTIFY pgrst, 'reload schema';
