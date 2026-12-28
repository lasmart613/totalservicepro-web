-- Local proof for 20261227_000986_service_invoice_payment_url_guard.sql and its rollback.
-- Empty local Postgres only. Never point this at a live database.
-- Synthetic ids only. Does not use orgs 4, 153, 154, 1005, 2616, 5509, 5515-5520, or 2605.
--
--   createdb invoice_payment_url_guard_proof
--   psql "postgresql:///invoice_payment_url_guard_proof" -v ON_ERROR_STOP=1 \
--     -f web/supabase/tests/20261227_service_invoice_payment_url_guard.sql
--   dropdb invoice_payment_url_guard_proof
\set ON_ERROR_STOP on

DO $$ BEGIN
  IF to_regclass('public.service_invoices') IS NOT NULL THEN
    RAISE EXCEPTION 'refusing to run: public.service_invoices already exists';
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF;
END $$;

CREATE SCHEMA IF NOT EXISTS auth;
CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
$$;
GRANT USAGE ON SCHEMA auth, public TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION auth.uid() TO anon, authenticated, service_role;

CREATE TABLE public.service_invoices (
  id bigint PRIMARY KEY,
  status text,
  invoice_data jsonb,
  stripe_session_id text
);
GRANT SELECT, INSERT, UPDATE, DELETE ON public.service_invoices TO authenticated, service_role;

\ir ../migrations/20261006_000803_service_invoice_stripe_session_claim.sql
\ir ../migrations/20261227_000986_service_invoice_payment_url_guard.sql

INSERT INTO public.service_invoices (id, status, invoice_data, stripe_session_id) VALUES
  (1, 'sent', '"legacy-string"'::jsonb, 'cs_keep'),
  (2, 'sent', '["legacy-array"]'::jsonb, 'cs_keep'),
  (3, 'sent', '12'::jsonb, 'cs_keep'),
  (4, 'sent', '{"note":"object"}'::jsonb, 'cs_keep');

CREATE OR REPLACE FUNCTION pg_temp.expect_fail(sql text, needle text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    EXECUTE sql;
    RAISE EXCEPTION 'expected failure containing %, but the statement succeeded', needle;
  EXCEPTION
    WHEN OTHERS THEN
      IF SQLERRM LIKE 'expected failure containing %' THEN
        RAISE;
      END IF;
      IF position(needle IN SQLERRM) = 0 THEN
        RAISE EXCEPTION 'expected %, got %', needle, SQLERRM;
      END IF;
  END;
END;
$$;

SET ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', 'aaaaaaaa-0000-0000-0000-000000000001', false);

-- Unrelated signed-in updates succeed when legacy invoice_data stays unchanged.
UPDATE public.service_invoices SET status = 'viewed' WHERE id = 1;
UPDATE public.service_invoices SET status = 'viewed' WHERE id = 2;
UPDATE public.service_invoices SET status = 'viewed' WHERE id = 3;

DO $$ BEGIN
  IF (SELECT count(*) FROM public.service_invoices WHERE id IN (1, 2, 3) AND status = 'viewed') <> 3 THEN
    RAISE EXCEPTION 'legacy unrelated updates did not save';
  END IF;
  IF (SELECT invoice_data FROM public.service_invoices WHERE id = 1) IS DISTINCT FROM '"legacy-string"'::jsonb
     OR (SELECT invoice_data FROM public.service_invoices WHERE id = 2) IS DISTINCT FROM '["legacy-array"]'::jsonb
     OR (SELECT invoice_data FROM public.service_invoices WHERE id = 3) IS DISTINCT FROM '12'::jsonb THEN
    RAISE EXCEPTION 'legacy invoice_data changed during an unrelated update';
  END IF;
END $$;

-- stripe_session_id stays locked on those same legacy rows.
SELECT pg_temp.expect_fail(
  $q$UPDATE public.service_invoices SET stripe_session_id = 'cs_other' WHERE id = 1$q$,
  'stripe_session_id cannot be changed by the client'
);
SELECT pg_temp.expect_fail(
  $q$UPDATE public.service_invoices SET stripe_session_id = 'cs_other' WHERE id = 2$q$,
  'stripe_session_id cannot be changed by the client'
);
SELECT pg_temp.expect_fail(
  $q$UPDATE public.service_invoices SET stripe_session_id = 'cs_other' WHERE id = 3$q$,
  'stripe_session_id cannot be changed by the client'
);

-- Changing the legacy non-object invoice_data is still rejected.
SELECT pg_temp.expect_fail(
  $q$UPDATE public.service_invoices SET invoice_data = '"changed"'::jsonb WHERE id = 1$q$,
  'invoice_data cannot be changed by the client'
);
SELECT pg_temp.expect_fail(
  $q$UPDATE public.service_invoices SET invoice_data = '["changed"]'::jsonb WHERE id = 2$q$,
  'invoice_data cannot be changed by the client'
);
SELECT pg_temp.expect_fail(
  $q$UPDATE public.service_invoices SET invoice_data = '13'::jsonb WHERE id = 3$q$,
  'invoice_data cannot be changed by the client'
);

-- Object rows still lock the credited and reconciliation keys.
SELECT pg_temp.expect_fail(
  $q$UPDATE public.service_invoices SET invoice_data = '{"stripe_credited_session_ids":["cs_x"]}'::jsonb WHERE id = 4$q$,
  'invoice payment fields cannot be changed by the client'
);
SELECT pg_temp.expect_fail(
  $q$UPDATE public.service_invoices SET invoice_data = '{"stripe_checkout_sessions_needing_reconciliation":["cs_y"]}'::jsonb WHERE id = 4$q$,
  'invoice payment fields cannot be changed by the client'
);
UPDATE public.service_invoices SET invoice_data = '{"note":"edited"}'::jsonb WHERE id = 4;

RESET ROLE;
SELECT set_config('request.jwt.claim.sub', '', false);

-- Service role can still write a legacy row.
UPDATE public.service_invoices SET invoice_data = '{"note":"service"}'::jsonb WHERE id = 1;

\ir ../migrations/20261227_000986_service_invoice_payment_url_guard_rollback.sql

-- Rollback restores the 000803 guard: stripe_session_id stays locked, and a
-- signed-in client can change invoice_data payment fields again.
SET ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', 'aaaaaaaa-0000-0000-0000-000000000001', false);
SELECT pg_temp.expect_fail(
  $q$UPDATE public.service_invoices SET stripe_session_id = 'cs_after' WHERE id = 4$q$,
  'stripe_session_id cannot be changed by the client'
);
UPDATE public.service_invoices
   SET invoice_data = '{"payment_url":"https://example.test/pay"}'::jsonb
 WHERE id = 4;
RESET ROLE;
SELECT set_config('request.jwt.claim.sub', '', false);

DO $$ BEGIN
  IF (SELECT invoice_data->>'payment_url' FROM public.service_invoices WHERE id = 4)
     IS DISTINCT FROM 'https://example.test/pay' THEN
    RAISE EXCEPTION 'rollback did not restore client invoice_data writes';
  END IF;
END $$;
