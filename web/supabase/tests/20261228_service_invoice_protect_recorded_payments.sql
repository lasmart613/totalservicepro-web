-- Local proof for 20261228_000990_service_invoice_protect_recorded_payments.sql
-- and its rollback. Empty Postgres scratch database only. Never production.
-- Synthetic invoice ids. Does not use live customer orgs.
--
--   createdb invoice_payment_protect_proof
--   psql "postgresql:///invoice_payment_protect_proof" -v ON_ERROR_STOP=1 \
--     -f web/supabase/tests/20261228_service_invoice_protect_recorded_payments.sql
--   dropdb invoice_payment_protect_proof
\set ON_ERROR_STOP on

DO $$ BEGIN
  IF to_regclass('public.service_invoices') IS NOT NULL THEN
    RAISE EXCEPTION 'refusing to run: public.service_invoices already exists';
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
END $$;

CREATE TABLE public.service_invoices (
  id bigint PRIMARY KEY,
  status text,
  amount_paid numeric(12,2),
  paid_at timestamptz,
  payment_method text,
  sent_at timestamptz,
  invoice_data jsonb,
  description text
);

INSERT INTO public.service_invoices (id, status, amount_paid, paid_at, payment_method, sent_at, invoice_data, description)
VALUES
  (1, 'draft', 0, NULL, NULL, NULL, '{}'::jsonb, 'draft row'),
  (2, 'sent', 0, NULL, NULL, '2026-11-01 15:00:00+00', '{"sent_at":"2026-11-01T15:00:00.000Z"}'::jsonb, 'sent row'),
  (3, 'paid', 120, '2026-11-02 12:00:00+00', 'Stripe', '2026-11-01 15:00:00+00', '{}'::jsonb, 'paid row'),
  (4, 'partially_paid', 40, NULL, 'Check', '2026-11-01 15:00:00+00', '{}'::jsonb, 'partial row');

\ir ../migrations/20261105_000952_service_invoice_keep_finalized_status.sql
\ir ../migrations/20261228_000990_service_invoice_protect_recorded_payments.sql
\ir ../migrations/20261228_000990_service_invoice_protect_recorded_payments.sql

-- Legitimate recording: sent → paid
UPDATE public.service_invoices
SET status = 'paid', amount_paid = 80, paid_at = '2026-11-03 09:00:00+00', payment_method = 'Check'
WHERE id = 2;
DO $$ BEGIN
  IF (SELECT status FROM public.service_invoices WHERE id = 2) IS DISTINCT FROM 'paid'
     OR (SELECT amount_paid FROM public.service_invoices WHERE id = 2) IS DISTINCT FROM 80
     OR (SELECT paid_at FROM public.service_invoices WHERE id = 2) IS NULL THEN
    RAISE EXCEPTION 'FAIL sent to paid';
  END IF;
  RAISE NOTICE 'PASS sent invoice can be marked paid';
END $$;

-- Legitimate recording: partial amount can rise, then become paid
UPDATE public.service_invoices
SET status = 'partially_paid', amount_paid = 55, payment_method = 'Check'
WHERE id = 4;
UPDATE public.service_invoices
SET status = 'paid', amount_paid = 90, paid_at = '2026-11-04 09:00:00+00'
WHERE id = 4;
DO $$ BEGIN
  IF (SELECT status FROM public.service_invoices WHERE id = 4) IS DISTINCT FROM 'paid'
     OR (SELECT amount_paid FROM public.service_invoices WHERE id = 4) IS DISTINCT FROM 90 THEN
    RAISE EXCEPTION 'FAIL partial to paid';
  END IF;
  RAISE NOTICE 'PASS partial payment can increase and then mark paid';
END $$;

-- Paid invoice cannot move backward or lose the recorded payment
UPDATE public.service_invoices
SET status = 'sent', amount_paid = 0, paid_at = NULL, description = 'kept edit'
WHERE id = 3;
DO $$ BEGIN
  IF (SELECT status FROM public.service_invoices WHERE id = 3) IS DISTINCT FROM 'paid'
     OR (SELECT amount_paid FROM public.service_invoices WHERE id = 3) IS DISTINCT FROM 120
     OR (SELECT paid_at FROM public.service_invoices WHERE id = 3) IS NULL
     OR (SELECT description FROM public.service_invoices WHERE id = 3) IS DISTINCT FROM 'kept edit' THEN
    RAISE EXCEPTION 'FAIL paid moved backward or payment cleared';
  END IF;
  RAISE NOTICE 'PASS paid invoice stays paid and keeps amount_paid and paid_at';
END $$;

UPDATE public.service_invoices
SET status = 'partially_paid', amount_paid = 20
WHERE id = 3;
DO $$ BEGIN
  IF (SELECT status FROM public.service_invoices WHERE id = 3) IS DISTINCT FROM 'paid'
     OR (SELECT amount_paid FROM public.service_invoices WHERE id = 3) IS DISTINCT FROM 120 THEN
    RAISE EXCEPTION 'FAIL paid reduced to partial';
  END IF;
  RAISE NOTICE 'PASS paid invoice cannot become partial or reduce amount_paid';
END $$;

-- 000952 draft demotion still holds
UPDATE public.service_invoices
SET status = 'draft', sent_at = NULL
WHERE id = 2;
DO $$ BEGIN
  IF (SELECT status FROM public.service_invoices WHERE id = 2) IS DISTINCT FROM 'paid' THEN
    RAISE EXCEPTION 'FAIL draft demotion';
  END IF;
  RAISE NOTICE 'PASS Save Draft still cannot demote a finalized invoice';
END $$;

-- Draft can still become sent
UPDATE public.service_invoices
SET status = 'sent', sent_at = '2026-11-05 09:00:00+00'
WHERE id = 1;
DO $$ BEGIN
  IF (SELECT status FROM public.service_invoices WHERE id = 1) IS DISTINCT FROM 'sent' THEN
    RAISE EXCEPTION 'FAIL draft to sent';
  END IF;
  RAISE NOTICE 'PASS draft can still be marked sent';
END $$;

\ir ../migrations/20261228_000990_service_invoice_protect_recorded_payments_rollback.sql

UPDATE public.service_invoices
SET status = 'sent', amount_paid = 0, paid_at = NULL
WHERE id = 3;
DO $$ BEGIN
  IF (SELECT status FROM public.service_invoices WHERE id = 3) IS DISTINCT FROM 'sent' THEN
    RAISE EXCEPTION 'FAIL rollback did not restore 000952 behavior';
  END IF;
  RAISE NOTICE 'PASS rollback restores the 000952 function';
END $$;

\ir ../migrations/20261228_000990_service_invoice_protect_recorded_payments.sql

SELECT '000990 proof ok' AS status;
