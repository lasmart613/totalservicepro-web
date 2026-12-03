-- Local proof for 20261203_000982_service_invoice_payment_ack.sql and its rollback.
-- Empty local Postgres only. Refuses to run when public.service_invoices
-- already exists. Fixture org is 88062. Does not use invoice 29 or orgs
-- 4, 153, 154, 2616, 5509, 5515, 5516, 5517, 5518.
--
--   createdb payment_ack_proof
--   psql "postgresql:///payment_ack_proof" -v ON_ERROR_STOP=1 \
--     -f web/supabase/tests/20261203_service_invoice_payment_ack.sql
--   dropdb payment_ack_proof
\set ON_ERROR_STOP on
\if :{?mig}
\else
\set mig ../migrations/20261203_000982_service_invoice_payment_ack.sql
\endif
\if :{?rb}
\else
\set rb ../migrations/20261203_000982_service_invoice_payment_ack_rollback.sql
\endif

DO $$ BEGIN
  IF to_regclass('public.service_invoices') IS NOT NULL THEN
    RAISE EXCEPTION 'refusing to run: public.service_invoices already exists';
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
END $$;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;

CREATE TABLE public.service_invoices (
  id bigint PRIMARY KEY,
  organization_id bigint,
  status text,
  total numeric(12,2),
  amount_paid numeric(12,2),
  paid_at timestamptz,
  payment_method text,
  description text
);

INSERT INTO public.service_invoices (id, organization_id, status, total, amount_paid, paid_at, payment_method, description)
VALUES
  (8806201, 88062, 'paid', 80.00, 80.00, '2026-08-01 12:00:00+00', 'Check', 'historical'),
  (8806202, 88062, 'sent', 40.00, 0, NULL, NULL, 'open');

GRANT SELECT, INSERT, UPDATE ON public.service_invoices TO authenticated, service_role;

\ir :mig

DO $$ BEGIN
  IF has_function_privilege('anon', 'public.service_invoices_arm_payment_ack()', 'execute') THEN
    RAISE EXCEPTION 'anon can execute the ack trigger function';
  END IF;
  IF has_function_privilege('authenticated', 'public.service_invoices_arm_payment_ack()', 'execute') THEN
    RAISE EXCEPTION 'authenticated can execute the ack trigger function';
  END IF;
  IF (SELECT payment_ack_pending_at FROM public.service_invoices WHERE id = 8806201) IS NOT NULL THEN
    RAISE EXCEPTION 'migration armed an existing paid invoice';
  END IF;
END $$;

UPDATE public.service_invoices
SET description = 'note', paid_at = '2026-08-01 12:00:00+00', payment_ack_pending_at = now()
WHERE id = 8806201;

DO $$ BEGIN
  IF (SELECT payment_ack_pending_at FROM public.service_invoices WHERE id = 8806201) IS NOT NULL THEN
    RAISE EXCEPTION 'historical paid row accepted a pending flag';
  END IF;
  IF (SELECT paid_at FROM public.service_invoices WHERE id = 8806201) <> '2026-08-01 12:00:00+00' THEN
    RAISE EXCEPTION 'ack trigger rewrote paid_at';
  END IF;
  IF (SELECT description FROM public.service_invoices WHERE id = 8806201) <> 'note' THEN
    RAISE EXCEPTION 'description update did not stick';
  END IF;
END $$;

UPDATE public.service_invoices
SET status = 'partially_paid', amount_paid = 10, payment_method = 'Cash', paid_at = NULL,
    payment_ack_pending_at = now()
WHERE id = 8806202;

DO $$ BEGIN
  IF (SELECT payment_ack_pending_at FROM public.service_invoices WHERE id = 8806202) IS NOT NULL THEN
    RAISE EXCEPTION 'partial payment armed an acknowledgement';
  END IF;
  IF (SELECT payment_method FROM public.service_invoices WHERE id = 8806202) <> 'Cash' THEN
    RAISE EXCEPTION 'partial method changed';
  END IF;
END $$;

UPDATE public.service_invoices
SET status = 'paid', amount_paid = 40, payment_method = 'Check', paid_at = '2026-09-28 15:04:05+00'
WHERE id = 8806202;

DO $$ BEGIN
  IF (SELECT payment_ack_pending_at FROM public.service_invoices WHERE id = 8806202) IS NULL THEN
    RAISE EXCEPTION 'transition to paid did not arm the acknowledgement';
  END IF;
  IF (SELECT payment_ack_sent_at FROM public.service_invoices WHERE id = 8806202) IS NOT NULL THEN
    RAISE EXCEPTION 'arming the acknowledgement marked it sent';
  END IF;
  IF (SELECT paid_at FROM public.service_invoices WHERE id = 8806202) <> '2026-09-28 15:04:05+00' THEN
    RAISE EXCEPTION 'paid transition rewrote paid_at';
  END IF;
  IF (SELECT amount_paid FROM public.service_invoices WHERE id = 8806202) <> 40 THEN
    RAISE EXCEPTION 'paid transition rewrote amount_paid';
  END IF;
  IF (SELECT payment_method FROM public.service_invoices WHERE id = 8806202) <> 'Check' THEN
    RAISE EXCEPTION 'paid transition rewrote payment_method';
  END IF;
END $$;

UPDATE public.service_invoices
SET payment_ack_sent_at = '2026-09-28 16:00:00+00', description = 'receipt'
WHERE id = 8806202;

UPDATE public.service_invoices
SET payment_ack_sent_at = NULL, payment_ack_pending_at = NULL, paid_at = '2026-10-01 00:00:00+00'
WHERE id = 8806202;

DO $$ BEGIN
  IF (SELECT payment_ack_sent_at FROM public.service_invoices WHERE id = 8806202) <> '2026-09-28 16:00:00+00' THEN
    RAISE EXCEPTION 'sent flag was cleared';
  END IF;
  IF (SELECT payment_ack_pending_at FROM public.service_invoices WHERE id = 8806202) IS NULL THEN
    RAISE EXCEPTION 'pending flag was cleared after the invoice was already paid';
  END IF;
  IF (SELECT paid_at FROM public.service_invoices WHERE id = 8806202) <> '2026-10-01 00:00:00+00' THEN
    RAISE EXCEPTION 'later save could not set paid_at';
  END IF;
END $$;

SET ROLE service_role;
UPDATE public.service_invoices
SET payment_ack_pending_at = now(), description = 'service role'
WHERE id = 8806201;
RESET ROLE;

DO $$ BEGIN
  IF (SELECT payment_ack_pending_at FROM public.service_invoices WHERE id = 8806201) IS NOT NULL THEN
    RAISE EXCEPTION 'service_role armed a historical paid invoice';
  END IF;
END $$;

\ir :rb

DO $$ BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'service_invoices' AND column_name = 'payment_ack_sent_at'
  ) THEN
    RAISE EXCEPTION 'rollback left payment_ack_sent_at in place';
  END IF;
END $$;

UPDATE public.service_invoices SET description = 'after rollback' WHERE id = 8806202;

\ir :mig

DO $$ BEGIN
  IF (SELECT payment_ack_pending_at FROM public.service_invoices WHERE id = 8806201) IS NOT NULL THEN
    RAISE EXCEPTION 're-apply armed the historical paid invoice';
  END IF;
END $$;

SELECT 'PASS service_invoice_payment_ack' AS result;
