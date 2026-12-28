-- 000986: stop a signed-in client from planting a pay link or a Checkout
-- session id on service_invoices.
--
-- Extends public.service_invoices_guard_stripe_session from
-- 20261006_000803_service_invoice_stripe_session_claim.sql. CREATE OR REPLACE
-- keeps that function's stripe_session_id rules:
--   * a signed-in INSERT cannot set stripe_session_id
--   * a signed-in UPDATE cannot change stripe_session_id
--
-- The same gate now covers invoice_data keys a client could use to redirect
-- the public pay page or to satisfy its session check:
--   * payment_url
--   * any top-level key whose name contains checkout_session
--     (including stripe_open_checkout_session_id and
--     stripe_checkout_sessions_needing_reconciliation)
--   * stripe_credited_session_id
--   * stripe_credited_session_ids
--   * stripe_checkout_sessions_needing_reconciliation
--   * stripe_checkout_expired_ids
--   * stripe_checkout_expired_at
-- Other invoice_data keys still save. A signed-in write that keeps these
-- values is allowed.
--
-- A signed-in INSERT cannot store invoice_data that is not a JSON object.
-- Legacy invoice_data stored as a JSON string that encodes an object may be
-- converted to an object on UPDATE. The decoded object is the source of the
-- locked payment fields, so a client cannot add, drop, or change those keys
-- during the conversion. Invalid JSON and other non-object values are left
-- unchanged: an UPDATE that leaves that legacy value as-is may still change
-- other columns. Changing that non-object value is rejected. This migration
-- does not rewrite existing invoice rows.
--
-- The guard runs when current_user is authenticated or anon, and also when
-- auth.uid() is set. The bypass is a non-client role with no JWT subject,
-- which is how the service-role connection writes pay links.
--
-- Who writes them today:
--   * send-invoice persists payment_url and stripe_checkout_session_id with
--     getSupabaseAdmin() when SUPABASE_SERVICE_ROLE_KEY is set
--   * invoices/void clears payment_url with the same admin client
--   * the Stripe webhook and invoices/confirm use getSupabaseAdmin()
--
-- Repo only. Do not apply this file to production from the pull request.
-- Safe to re-run.
-- Rollback: 20261227_000986_service_invoice_payment_url_guard_rollback.sql

SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF to_regclass('public.service_invoices') IS NULL THEN
    RAISE EXCEPTION '000986 drift: public.service_invoices is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_attribute
    WHERE attrelid = 'public.service_invoices'::regclass
      AND attname = 'invoice_data' AND NOT attisdropped
  ) THEN
    RAISE EXCEPTION '000986 drift: service_invoices.invoice_data is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_attribute
    WHERE attrelid = 'public.service_invoices'::regclass
      AND attname = 'stripe_session_id' AND NOT attisdropped
  ) THEN
    RAISE EXCEPTION '000986 drift: service_invoices.stripe_session_id is missing (apply 000803 first)';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.service_invoices_guard_stripe_session()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  old_data jsonb;
  new_data jsonb;
  old_locked jsonb;
  new_locked jsonb;
  old_kind text;
  parsed_old jsonb;
  old_is_legacy_non_object boolean := false;
BEGIN
  -- Client roles always run the guard. A signed-in JWT also runs it when
  -- current_user is the owner of a SECURITY DEFINER caller.
  IF current_user NOT IN ('authenticated', 'anon') AND auth.uid() IS NULL THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.stripe_session_id IS NOT NULL THEN
      RAISE EXCEPTION 'stripe_session_id cannot be set by the client';
    END IF;
    IF NEW.invoice_data IS NOT NULL
       AND jsonb_typeof(NEW.invoice_data::jsonb) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'invoice_data must be a JSON object';
    END IF;
  ELSE
    IF NEW.stripe_session_id IS DISTINCT FROM OLD.stripe_session_id THEN
      RAISE EXCEPTION 'stripe_session_id cannot be changed by the client';
    END IF;

    IF OLD.invoice_data IS NULL THEN
      old_data := '{}'::jsonb;
    ELSE
      old_kind := jsonb_typeof(OLD.invoice_data::jsonb);
      IF old_kind = 'object' THEN
        old_data := OLD.invoice_data::jsonb;
      ELSIF old_kind = 'string' THEN
        parsed_old := NULL;
        BEGIN
          parsed_old := ((OLD.invoice_data::jsonb) #>> '{}')::jsonb;
        EXCEPTION
          WHEN OTHERS THEN
            parsed_old := NULL;
        END;
        IF parsed_old IS NOT NULL AND jsonb_typeof(parsed_old) = 'object' THEN
          -- Unchanged JSON-string invoice_data may stay while other columns change.
          IF NEW.invoice_data IS NOT DISTINCT FROM OLD.invoice_data THEN
            RETURN NEW;
          END IF;
          old_data := parsed_old;
        ELSE
          old_is_legacy_non_object := true;
        END IF;
      ELSE
        old_is_legacy_non_object := true;
      END IF;
    END IF;

    -- Legacy string, array, number, or boolean invoice_data that is not an
    -- encoded object. jsonb_each cannot run on those values.
    IF old_is_legacy_non_object THEN
      IF NEW.invoice_data IS NULL
         OR NEW.invoice_data::jsonb IS DISTINCT FROM OLD.invoice_data::jsonb THEN
        RAISE EXCEPTION 'invoice_data cannot be changed by the client';
      END IF;
      RETURN NEW;
    END IF;
    IF NEW.invoice_data IS NOT NULL
       AND jsonb_typeof(NEW.invoice_data::jsonb) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'invoice_data must be a JSON object';
    END IF;
  END IF;

  new_data := CASE
    WHEN NEW.invoice_data IS NULL THEN '{}'::jsonb
    ELSE NEW.invoice_data::jsonb
  END;

  SELECT COALESCE(jsonb_object_agg(e.key, e.value), '{}'::jsonb)
    INTO new_locked
  FROM jsonb_each(new_data) AS e(key, value)
  WHERE (
    lower(e.key) = 'payment_url'
    OR position('checkout_session' IN lower(e.key)) > 0
    OR lower(e.key) = 'stripe_credited_session_id'
    OR lower(e.key) = 'stripe_credited_session_ids'
    OR lower(e.key) = 'stripe_checkout_sessions_needing_reconciliation'
    OR lower(e.key) = 'stripe_checkout_expired_ids'
    OR lower(e.key) = 'stripe_checkout_expired_at'
  )
  AND jsonb_typeof(e.value) IS DISTINCT FROM 'null';

  IF TG_OP = 'INSERT' THEN
    IF new_locked <> '{}'::jsonb THEN
      RAISE EXCEPTION 'invoice payment fields cannot be set by the client';
    END IF;
    RETURN NEW;
  END IF;

  IF old_data IS NULL THEN
    old_data := CASE
      WHEN OLD.invoice_data IS NULL THEN '{}'::jsonb
      ELSE OLD.invoice_data::jsonb
    END;
  END IF;

  SELECT COALESCE(jsonb_object_agg(e.key, e.value), '{}'::jsonb)
    INTO old_locked
  FROM jsonb_each(old_data) AS e(key, value)
  WHERE (
    lower(e.key) = 'payment_url'
    OR position('checkout_session' IN lower(e.key)) > 0
    OR lower(e.key) = 'stripe_credited_session_id'
    OR lower(e.key) = 'stripe_credited_session_ids'
    OR lower(e.key) = 'stripe_checkout_sessions_needing_reconciliation'
    OR lower(e.key) = 'stripe_checkout_expired_ids'
    OR lower(e.key) = 'stripe_checkout_expired_at'
  )
  AND jsonb_typeof(e.value) IS DISTINCT FROM 'null';

  IF new_locked IS DISTINCT FROM old_locked THEN
    RAISE EXCEPTION 'invoice payment fields cannot be changed by the client';
  END IF;
  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.service_invoices_guard_stripe_session() IS
  'Blocks signed-in writes of stripe_session_id and of invoice_data payment_url / checkout session id keys. Service role with no JWT subject still writes them.';

REVOKE ALL ON FUNCTION public.service_invoices_guard_stripe_session() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.service_invoices_guard_stripe_session() TO service_role;

DROP TRIGGER IF EXISTS service_invoices_guard_stripe_session ON public.service_invoices;
CREATE TRIGGER service_invoices_guard_stripe_session
  BEFORE INSERT OR UPDATE ON public.service_invoices
  FOR EACH ROW
  EXECUTE FUNCTION public.service_invoices_guard_stripe_session();

NOTIFY pgrst, 'reload schema';
