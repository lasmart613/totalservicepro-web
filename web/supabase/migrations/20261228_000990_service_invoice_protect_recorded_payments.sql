-- 000990: recorded invoice payments cannot be cleared or reduced, and a paid
-- invoice cannot move backward to sent, partial, or draft.
--
-- Replaces public.service_invoices_keep_finalized_status from 000952.
-- 000952 still blocks Save Draft from demoting a finalized invoice. This
-- replacement keeps that rule and adds payment protection on every UPDATE:
--   * amount_paid cannot fall once a payment is recorded
--   * paid_at cannot be cleared once it is set
--   * paid cannot become sent, partially_paid, partial, draft, or blank
--   * partially_paid cannot become sent, draft, or blank
-- Legitimate recording still writes: sent → partially_paid, sent → paid,
-- partially_paid → paid, and a higher amount_paid. Void stays allowed.
--
-- Leaves invoice_data checkout keys unchanged.
-- Does not UPDATE existing rows. Does not read or write any organization.
-- Repo only. Do not apply from the app or from this pull request.
-- Safe to re-run. Apply after 000952.
--
-- Rollback: 20261228_000990_service_invoice_protect_recorded_payments_rollback.sql

SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF to_regclass('public.service_invoices') IS NULL THEN
    RAISE EXCEPTION '000990 drift: public.service_invoices is missing';
  END IF;
  IF to_regprocedure('public.service_invoices_keep_finalized_status()') IS NULL THEN
    RAISE EXCEPTION '000990 drift: apply 000952 before 000990';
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
    'email_id'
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

  -- 000952: a draft (or a row with no status yet) may stay a draft or become sent.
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

  -- Paid invoices cannot move backward. Void remains a separate terminal write.
  IF old_status = 'paid'
     AND new_status IN ('', 'draft', 'sent', 'partially_paid', 'partial', 'unpaid', 'overdue', 'invoiced') THEN
    NEW.status := OLD.status;
    new_status := old_status;
  END IF;

  IF old_status IN ('partially_paid', 'partial')
     AND new_status IN ('', 'draft', 'sent', 'unpaid', 'overdue', 'invoiced') THEN
    NEW.status := OLD.status;
    new_status := old_status;
  END IF;

  IF old_paid > 0 AND (NOT (new_row ? 'amount_paid') OR new_paid < old_paid) THEN
    IF old_row ? 'amount_paid' THEN
      NEW := jsonb_populate_record(NEW, jsonb_build_object('amount_paid', old_row -> 'amount_paid'));
    END IF;
  END IF;

  IF old_row ? 'paid_at'
     AND old_row -> 'paid_at' IS NOT NULL
     AND old_row -> 'paid_at' <> 'null'::jsonb
     AND (
       NOT (to_jsonb(NEW) ? 'paid_at')
       OR to_jsonb(NEW) -> 'paid_at' IS NULL
       OR to_jsonb(NEW) -> 'paid_at' = 'null'::jsonb
     ) THEN
    NEW := jsonb_populate_record(NEW, jsonb_build_object('paid_at', old_row -> 'paid_at'));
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
