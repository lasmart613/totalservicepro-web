-- 000993: lock one invoice and add a Checkout reconciliation flag.
--
-- The function reads the current invoice_data under FOR UPDATE, supports a
-- JSON object and a legacy JSON string, and writes back only invoice_data.
-- amount_paid and status are left unchanged. A session already on
-- stripe_checkout_sessions_needing_reconciliation is left as-is and added=false,
-- so the caller notifies the shop only when added=true.
--
-- EXECUTE is granted to service_role only. This file does not add a trigger
-- and does not change updated_at behavior.
--
-- Repo only. Do not apply this file to production from the pull request.
-- Apply it before deploying the application that calls the function.
-- Rollback: 20261228_000993_flag_service_invoice_checkout_reconciliation_rollback.sql
-- Safe to re-run.

SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF to_regclass('public.service_invoices') IS NULL THEN
    RAISE EXCEPTION '000993 drift: public.service_invoices is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_attribute
    WHERE attrelid = 'public.service_invoices'::regclass
      AND attname = 'invoice_data' AND NOT attisdropped
  ) THEN
    RAISE EXCEPTION '000993 drift: service_invoices.invoice_data is missing';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.flag_service_invoice_checkout_reconciliation(
  p_invoice_id bigint,
  p_session_id text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  raw text;
  parsed jsonb;
  data jsonb;
  flagged jsonb;
  session_id text := btrim(coalesce(p_session_id, ''));
  was_string boolean := false;
BEGIN
  IF session_id = '' OR session_id !~ '^[A-Za-z0-9_]+$' THEN
    RAISE EXCEPTION 'bad_session_id';
  END IF;

  SELECT invoice_data::text
    INTO raw
  FROM public.service_invoices
  WHERE id = p_invoice_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'invoice_not_found';
  END IF;

  IF raw IS NULL OR btrim(raw) = '' THEN
    data := '{}'::jsonb;
  ELSE
    parsed := raw::jsonb;
    IF jsonb_typeof(parsed) = 'string' THEN
      was_string := true;
      data := (parsed #>> '{}')::jsonb;
    ELSE
      data := parsed;
    END IF;
    IF jsonb_typeof(data) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'invoice_data_not_object';
    END IF;
  END IF;

  flagged := CASE
    WHEN jsonb_typeof(data -> 'stripe_checkout_sessions_needing_reconciliation') = 'array'
      THEN data -> 'stripe_checkout_sessions_needing_reconciliation'
    ELSE '[]'::jsonb
  END;

  IF flagged @> jsonb_build_array(session_id) THEN
    RETURN jsonb_build_object('added', false, 'invoice_id', p_invoice_id);
  END IF;

  data := jsonb_set(
    data,
    '{stripe_checkout_sessions_needing_reconciliation}',
    flagged || jsonb_build_array(session_id),
    true
  );

  UPDATE public.service_invoices
  SET invoice_data = CASE
    WHEN was_string THEN to_jsonb(data::text)
    ELSE data
  END
  WHERE id = p_invoice_id;

  RETURN jsonb_build_object('added', true, 'invoice_id', p_invoice_id);
END;
$$;

COMMENT ON FUNCTION public.flag_service_invoice_checkout_reconciliation(bigint, text) IS
  'Locks one service_invoices row and adds a Checkout session to stripe_checkout_sessions_needing_reconciliation. Does not change amount_paid or status.';

REVOKE ALL ON FUNCTION public.flag_service_invoice_checkout_reconciliation(bigint, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.flag_service_invoice_checkout_reconciliation(bigint, text) TO service_role;

NOTIFY pgrst, 'reload schema';
