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
  cc_emails jsonb,
  invoice_data jsonb,
  description text
);

INSERT INTO public.service_invoices (id, status, amount_paid, paid_at, payment_method, sent_at, cc_emails, invoice_data, description)
VALUES
  (1, 'draft', 0, NULL, NULL, NULL, NULL, '{}'::jsonb, 'draft row'),
  (2, 'sent', 0, NULL, NULL, '2026-11-01 15:00:00+00', '["office@clinic.test"]'::jsonb, '{"sent_at":"2026-11-01T15:00:00.000Z","cc_emails":["office@clinic.test"],"deposit":0}'::jsonb, 'sent row'),
  (3, 'paid', 120, '2026-11-02 12:00:00+00', 'Stripe', '2026-11-01 15:00:00+00', '["office@clinic.test"]'::jsonb, '{"deposit":120}'::jsonb, 'paid row'),
  (4, 'partially_paid', 40, NULL, 'Check', '2026-11-01 15:00:00+00', NULL, '{"deposit":40}'::jsonb, 'partial row'),
  (5, 'sent', 0, NULL, NULL, '2026-11-01 15:00:00+00', NULL, '{"deposit":0}'::jsonb, 'voidable row');

\ir ../migrations/20261105_000952_service_invoice_keep_finalized_status.sql
\ir ../migrations/20261111_000955_invoice_cc_emails_delivery.sql
\ir ../migrations/20261228_000990_service_invoice_protect_recorded_payments.sql
\ir ../migrations/20261228_000990_service_invoice_protect_recorded_payments.sql

CREATE FUNCTION pg_temp.try_update(stmt text) RETURNS text
LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE stmt;
  RETURN 'ok';
EXCEPTION WHEN OTHERS THEN
  RETURN SQLSTATE || ' ' || SQLERRM;
END $$;

-- Legitimate recording: sent → paid, and a matching deposit
SELECT pg_temp.try_update($q$
  UPDATE public.service_invoices
  SET status = 'paid', amount_paid = 80, paid_at = '2026-11-03 09:00:00+00',
      payment_method = 'Check', invoice_data = '{"deposit":80}'::jsonb
  WHERE id = 2
$q$);
DO $$ BEGIN
  IF (SELECT status FROM public.service_invoices WHERE id = 2) IS DISTINCT FROM 'paid'
     OR (SELECT amount_paid FROM public.service_invoices WHERE id = 2) IS DISTINCT FROM 80
     OR (SELECT paid_at FROM public.service_invoices WHERE id = 2) IS NULL
     OR (SELECT invoice_data ->> 'deposit' FROM public.service_invoices WHERE id = 2) IS DISTINCT FROM '80' THEN
    RAISE EXCEPTION 'FAIL sent to paid';
  END IF;
  RAISE NOTICE 'PASS sent invoice can be marked paid';
END $$;

-- Legitimate recording: partial amount can rise, then become paid
SELECT pg_temp.try_update($q$
  UPDATE public.service_invoices
  SET status = 'partially_paid', amount_paid = 55, payment_method = 'Check',
      invoice_data = '{"deposit":55}'::jsonb
  WHERE id = 4
$q$);
SELECT pg_temp.try_update($q$
  UPDATE public.service_invoices
  SET status = 'paid', amount_paid = 90, paid_at = '2026-11-04 09:00:00+00',
      invoice_data = '{"deposit":90}'::jsonb
  WHERE id = 4
$q$);
DO $$ BEGIN
  IF (SELECT status FROM public.service_invoices WHERE id = 4) IS DISTINCT FROM 'paid'
     OR (SELECT amount_paid FROM public.service_invoices WHERE id = 4) IS DISTINCT FROM 90 THEN
    RAISE EXCEPTION 'FAIL partial to paid';
  END IF;
  RAISE NOTICE 'PASS partial payment can increase and then mark paid';
END $$;

-- A refused payment change raises and does not report a saved reduction
DO $$ DECLARE msg text; BEGIN
  msg := pg_temp.try_update($q$
    UPDATE public.service_invoices
    SET status = 'sent', amount_paid = 0, paid_at = NULL, description = 'kept edit'
    WHERE id = 3
  $q$);
  IF msg = 'ok' THEN
    RAISE EXCEPTION 'FAIL paid reduction reported success';
  END IF;
  IF (SELECT status FROM public.service_invoices WHERE id = 3) IS DISTINCT FROM 'paid'
     OR (SELECT amount_paid FROM public.service_invoices WHERE id = 3) IS DISTINCT FROM 120
     OR (SELECT paid_at FROM public.service_invoices WHERE id = 3) IS NULL
     OR (SELECT description FROM public.service_invoices WHERE id = 3) IS DISTINCT FROM 'paid row' THEN
    RAISE EXCEPTION 'FAIL paid row changed after refused write';
  END IF;
  RAISE NOTICE 'PASS refused payment change raises and leaves the paid row';
END $$;

DO $$ DECLARE msg text; BEGIN
  msg := pg_temp.try_update($q$
    UPDATE public.service_invoices
    SET invoice_data = '{"deposit":20}'::jsonb
    WHERE id = 3
  $q$);
  IF msg = 'ok' THEN
    RAISE EXCEPTION 'FAIL deposit reduction reported success';
  END IF;
  IF (SELECT invoice_data ->> 'deposit' FROM public.service_invoices WHERE id = 3) IS DISTINCT FROM '120' THEN
    RAISE EXCEPTION 'FAIL deposit diverged from amount_paid';
  END IF;
  RAISE NOTICE 'PASS deposit cannot fall below the recorded payment';
END $$;

-- Legacy paid rows can already store deposit 0. An unrelated update is allowed
-- and keeps that stored deposit. A different deposit still below amount_paid fails.
INSERT INTO public.service_invoices (id, status, amount_paid, paid_at, payment_method, invoice_data, description)
VALUES (8, 'paid', 120, '2026-11-02 12:00:00+00', 'Stripe', '{"deposit":0,"delivery_status":"sent"}'::jsonb, 'legacy paid');
UPDATE public.service_invoices
SET description = 'delivery metadata',
    invoice_data = '{"deposit":0,"delivery_status":"delivered"}'::jsonb
WHERE id = 8;
DO $$ BEGIN
  IF (SELECT description FROM public.service_invoices WHERE id = 8) IS DISTINCT FROM 'delivery metadata'
     OR (SELECT amount_paid FROM public.service_invoices WHERE id = 8) IS DISTINCT FROM 120
     OR (SELECT (invoice_data ->> 'deposit')::numeric FROM public.service_invoices WHERE id = 8) IS DISTINCT FROM 0
     OR (SELECT invoice_data ->> 'delivery_status' FROM public.service_invoices WHERE id = 8) IS DISTINCT FROM 'delivered' THEN
    RAISE EXCEPTION 'FAIL legacy paid row blocked an unrelated update';
  END IF;
  RAISE NOTICE 'PASS legacy paid invoice accepts an unrelated update and keeps the stored deposit';
END $$;

DO $$ DECLARE msg text; BEGIN
  msg := pg_temp.try_update($q$
    UPDATE public.service_invoices
    SET invoice_data = '{"deposit":10,"delivery_status":"delivered"}'::jsonb
    WHERE id = 8
  $q$);
  IF msg = 'ok' THEN
    RAISE EXCEPTION 'FAIL explicit legacy deposit change reported success';
  END IF;
  IF (SELECT (invoice_data ->> 'deposit')::numeric FROM public.service_invoices WHERE id = 8) IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'FAIL explicit legacy deposit change rewrote the stored deposit';
  END IF;
  RAISE NOTICE 'PASS an explicit deposit still below the recorded payment is refused';
END $$;

INSERT INTO public.service_invoices (id, status, amount_paid, paid_at, invoice_data, description)
VALUES (9, 'paid', 80, '2026-11-02 12:00:00+00', '{"deposit":0}'::jsonb, 'legacy void');
UPDATE public.service_invoices
SET status = 'void', invoice_data = '{"deposit":0,"voided":true}'::jsonb
WHERE id = 9;
DO $$ BEGIN
  IF (SELECT status FROM public.service_invoices WHERE id = 9) IS DISTINCT FROM 'void'
     OR (SELECT amount_paid FROM public.service_invoices WHERE id = 9) IS DISTINCT FROM 80
     OR (SELECT (invoice_data ->> 'deposit')::numeric FROM public.service_invoices WHERE id = 9) IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'FAIL legacy paid invoice could not be voided';
  END IF;
  RAISE NOTICE 'PASS legacy paid invoice can be voided without reducing the recorded payment';
END $$;

INSERT INTO public.service_invoices (id, status, amount_paid, paid_at, invoice_data, description)
VALUES (10, 'paid', 90, '2026-11-02 12:00:00+00', '{"deposit":10}'::jsonb, 'legacy partial deposit');
DO $$ DECLARE msg text; BEGIN
  msg := pg_temp.try_update($q$
    UPDATE public.service_invoices
    SET invoice_data = '{"deposit":0}'::jsonb
    WHERE id = 10
  $q$);
  IF msg = 'ok' THEN
    RAISE EXCEPTION 'FAIL legacy deposit was reduced further';
  END IF;
  IF (SELECT (invoice_data ->> 'deposit')::numeric FROM public.service_invoices WHERE id = 10) IS DISTINCT FROM 10 THEN
    RAISE EXCEPTION 'FAIL legacy deposit changed after a refused reduction';
  END IF;
  RAISE NOTICE 'PASS a legacy deposit cannot be reduced further';
END $$;

-- A payment increase brings a stale deposit up to amount_paid
UPDATE public.service_invoices
SET status = 'partially_paid', amount_paid = 25, invoice_data = '{"deposit":10}'::jsonb
WHERE id = 5;
DO $$ BEGIN
  IF (SELECT amount_paid FROM public.service_invoices WHERE id = 5) IS DISTINCT FROM 25
     OR (SELECT (invoice_data ->> 'deposit')::numeric FROM public.service_invoices WHERE id = 5) IS DISTINCT FROM 25 THEN
    RAISE EXCEPTION 'FAIL payment increase left deposit behind';
  END IF;
  RAISE NOTICE 'PASS a recorded payment keeps invoice_data.deposit aligned';
END $$;

-- Void remains allowed on a sent invoice with no payment
SELECT pg_temp.try_update($q$
  UPDATE public.service_invoices
  SET status = 'void', description = 'void me'
  WHERE id = 5
$q$);
-- id 5 is now partially paid, so void of a paid-down row is a status change
-- the payment guard refuses. Use a fresh sent row instead.
INSERT INTO public.service_invoices (id, status, amount_paid, invoice_data, description)
VALUES (6, 'sent', 0, '{"deposit":0}'::jsonb, 'void me');
SELECT pg_temp.try_update($q$
  UPDATE public.service_invoices SET status = 'void' WHERE id = 6
$q$);
DO $$ BEGIN
  IF (SELECT status FROM public.service_invoices WHERE id = 6) IS DISTINCT FROM 'void' THEN
    RAISE EXCEPTION 'FAIL void';
  END IF;
  RAISE NOTICE 'PASS a sent invoice with no payment can still be voided';
END $$;

-- A paid invoice cannot be drafted. A sent invoice still keeps cc_emails.
DO $$ DECLARE msg text; BEGIN
  msg := pg_temp.try_update($q$
    UPDATE public.service_invoices
    SET status = 'draft', cc_emails = '[]'::jsonb
    WHERE id = 2
  $q$);
  IF msg = 'ok' THEN
    RAISE EXCEPTION 'FAIL paid invoice accepted draft';
  END IF;
  RAISE NOTICE 'PASS a paid invoice cannot be moved back to draft';
END $$;

INSERT INTO public.service_invoices (id, status, amount_paid, sent_at, cc_emails, invoice_data, description)
VALUES (7, 'sent', 0, '2026-11-01 15:00:00+00', '["office@clinic.test"]'::jsonb, '{"cc_emails":["office@clinic.test"]}'::jsonb, 'sent cc');
UPDATE public.service_invoices
SET status = 'draft', cc_emails = '[]'::jsonb, invoice_data = '{"cc_emails":[]}'::jsonb
WHERE id = 7;
DO $$ BEGIN
  IF (SELECT status FROM public.service_invoices WHERE id = 7) IS DISTINCT FROM 'sent'
     OR (SELECT cc_emails FROM public.service_invoices WHERE id = 7) IS DISTINCT FROM '["office@clinic.test"]'::jsonb
     OR (SELECT invoice_data -> 'cc_emails' FROM public.service_invoices WHERE id = 7) IS DISTINCT FROM '["office@clinic.test"]'::jsonb THEN
    RAISE EXCEPTION 'FAIL draft demotion dropped cc_emails';
  END IF;
  RAISE NOTICE 'PASS Save Draft still keeps status and cc_emails';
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

DO $$ BEGIN
  IF position('cc_emails' in pg_get_functiondef('public.service_invoices_keep_finalized_status()'::regprocedure)) = 0 THEN
    RAISE EXCEPTION 'FAIL rollback dropped cc_emails';
  END IF;
  IF position('recorded invoice payment cannot be reduced' in pg_get_functiondef('public.service_invoices_keep_finalized_status()'::regprocedure)) > 0 THEN
    RAISE EXCEPTION 'FAIL rollback left the 000990 payment check';
  END IF;
  RAISE NOTICE 'PASS rollback restores the 000955 function';
END $$;

UPDATE public.service_invoices
SET status = 'draft', cc_emails = '[]'::jsonb
WHERE id = 7;
DO $$ BEGIN
  IF (SELECT status FROM public.service_invoices WHERE id = 7) IS DISTINCT FROM 'sent'
     OR (SELECT cc_emails FROM public.service_invoices WHERE id = 7) IS DISTINCT FROM '["office@clinic.test"]'::jsonb THEN
    RAISE EXCEPTION 'FAIL 000955 rollback behavior';
  END IF;
END $$;

\ir ../migrations/20261228_000990_service_invoice_protect_recorded_payments.sql

SELECT '000990 proof ok' AS status;
