#!/usr/bin/env bash
# Throwaway local proof for 000993. Creates and drops its own database.
set -euo pipefail

root="$(cd "$(dirname "$0")/../../.." && pwd)"
mig="$root/web/supabase/migrations/20261228_000993_flag_service_invoice_checkout_reconciliation.sql"
rollback="$root/web/supabase/migrations/20261228_000993_flag_service_invoice_checkout_reconciliation_rollback.sql"
db="invoice_reconcile_flag_993"
psql_admin=(sudo -u postgres psql -v ON_ERROR_STOP=1)

cleanup() {
  "${psql_admin[@]}" -d postgres -c "DROP DATABASE IF EXISTS ${db};" >/dev/null
}
trap cleanup EXIT

"${psql_admin[@]}" -d postgres -c "DROP DATABASE IF EXISTS ${db};" >/dev/null
"${psql_admin[@]}" -d postgres -c "CREATE DATABASE ${db};" >/dev/null

psql_db=(sudo -u postgres psql -v ON_ERROR_STOP=1 -d "$db")

"${psql_db[@]}" <<'SQL'
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    CREATE ROLE anon NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    CREATE ROLE authenticated NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    CREATE ROLE service_role NOLOGIN;
  END IF;
END $$;

CREATE TABLE public.service_invoices (
  id bigint PRIMARY KEY,
  status text,
  amount_paid numeric(12,2),
  invoice_data jsonb
);

INSERT INTO public.service_invoices (id, status, amount_paid, invoice_data) VALUES
  (1, 'paid', 100, '{"deposit":100,"custEmail":"keep@example.test","stripe_checkout_session_ids":["cs_obj"]}'::jsonb),
  (2, 'paid', 80, to_jsonb('{"deposit":80,"custEmail":"keep-string@example.test","stripe_checkout_session_ids":["cs_str"]}'::text));
SQL

"${psql_db[@]}" -f "$mig" >/dev/null

"${psql_db[@]}" <<'SQL'
SELECT public.flag_service_invoice_checkout_reconciliation(1, 'cs_obj') AS first_object;
SELECT public.flag_service_invoice_checkout_reconciliation(1, 'cs_obj') AS second_object;
SELECT public.flag_service_invoice_checkout_reconciliation(2, 'cs_str') AS first_string;
SELECT public.flag_service_invoice_checkout_reconciliation(2, 'cs_str') AS second_string;

DO $$
DECLARE
  obj jsonb;
  str jsonb;
  added boolean;
BEGIN
  SELECT invoice_data INTO obj FROM public.service_invoices WHERE id = 1;
  SELECT invoice_data INTO str FROM public.service_invoices WHERE id = 2;
  IF obj ->> 'custEmail' IS DISTINCT FROM 'keep@example.test' THEN
    RAISE EXCEPTION 'object invoice lost custEmail';
  END IF;
  IF obj -> 'stripe_checkout_sessions_needing_reconciliation' IS DISTINCT FROM '["cs_obj"]'::jsonb THEN
    RAISE EXCEPTION 'object flag missing: %', obj;
  END IF;
  IF jsonb_typeof(str) IS DISTINCT FROM 'string' THEN
    RAISE EXCEPTION 'legacy string invoice_data was rewritten as %', jsonb_typeof(str);
  END IF;
  IF (str #>> '{}')::jsonb ->> 'custEmail' IS DISTINCT FROM 'keep-string@example.test' THEN
    RAISE EXCEPTION 'string invoice lost custEmail';
  END IF;
  IF (str #>> '{}')::jsonb -> 'stripe_checkout_sessions_needing_reconciliation' IS DISTINCT FROM '["cs_str"]'::jsonb THEN
    RAISE EXCEPTION 'string flag missing: %', str;
  END IF;
  IF (SELECT amount_paid FROM public.service_invoices WHERE id = 1) IS DISTINCT FROM 100
     OR (SELECT status FROM public.service_invoices WHERE id = 1) IS DISTINCT FROM 'paid'
     OR (SELECT amount_paid FROM public.service_invoices WHERE id = 2) IS DISTINCT FROM 80
     OR (SELECT status FROM public.service_invoices WHERE id = 2) IS DISTINCT FROM 'paid' THEN
    RAISE EXCEPTION 'amount or status changed';
  END IF;

  SELECT (public.flag_service_invoice_checkout_reconciliation(1, 'cs_obj') ->> 'added')::boolean INTO added;
  IF added THEN
    RAISE EXCEPTION 'repeat call was not idempotent';
  END IF;

  IF has_function_privilege('anon', 'public.flag_service_invoice_checkout_reconciliation(bigint, text)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.flag_service_invoice_checkout_reconciliation(bigint, text)', 'EXECUTE')
     OR has_function_privilege('public', 'public.flag_service_invoice_checkout_reconciliation(bigint, text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'function is executable by a client role';
  END IF;
  IF NOT has_function_privilege('service_role', 'public.flag_service_invoice_checkout_reconciliation(bigint, text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'service_role cannot execute the function';
  END IF;
END $$;
SQL

"${psql_db[@]}" -f "$rollback" >/dev/null

"${psql_db[@]}" <<'SQL'
DO $$
BEGIN
  IF to_regprocedure('public.flag_service_invoice_checkout_reconciliation(bigint, text)') IS NOT NULL THEN
    RAISE EXCEPTION 'rollback left the function in place';
  END IF;
  IF (SELECT amount_paid FROM public.service_invoices WHERE id = 1) IS DISTINCT FROM 100 THEN
    RAISE EXCEPTION 'rollback changed invoice amounts';
  END IF;
END $$;
SQL

echo "000993 migration and rollback checks passed"
