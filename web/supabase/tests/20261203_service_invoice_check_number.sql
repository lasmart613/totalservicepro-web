-- Local proof for 20261203_000981_service_invoice_check_number.sql and its rollback.
-- Empty local Postgres only. Refuses to run when public.service_invoices
-- already exists. Fixture org is 88061. Does not use invoice 29 or orgs
-- 4, 153, 154, 2616, 5509, 5515, 5516, 5517, 5518.
--
--   createdb check_number_proof
--   psql "postgresql:///check_number_proof" -v ON_ERROR_STOP=1 \
--     -f web/supabase/tests/20261203_service_invoice_check_number.sql
--   dropdb check_number_proof
\set ON_ERROR_STOP on
\if :{?mig}
\else
\set mig ../migrations/20261203_000981_service_invoice_check_number.sql
\endif
\if :{?rb}
\else
\set rb ../migrations/20261203_000981_service_invoice_check_number_rollback.sql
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

-- Older Check payment, recorded before the column existed.
INSERT INTO public.service_invoices (id, organization_id, status, total, amount_paid, paid_at, payment_method, description)
VALUES
  (8806101, 88061, 'paid', 80.00, 80.00, '2026-08-01 12:00:00+00', 'Check', 'historical'),
  (8806102, 88061, 'sent', 40.00, 0, NULL, 'Cash', 'cash'),
  (8806103, 88061, 'partially_paid', 90.00, 10.00, NULL, 'Stripe', 'stripe');

GRANT SELECT, INSERT, UPDATE ON public.service_invoices TO authenticated, service_role;

\ir :mig
\ir :mig

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'service_invoices' AND column_name = 'check_number'
  ) THEN
    RAISE EXCEPTION 'check_number column missing after apply';
  END IF;
  IF has_function_privilege('anon', 'public.service_invoices_require_check_number()', 'execute') THEN
    RAISE EXCEPTION 'anon can execute the check-number trigger function';
  END IF;
  IF has_function_privilege('authenticated', 'public.service_invoices_require_check_number()', 'execute') THEN
    RAISE EXCEPTION 'authenticated can execute the check-number trigger function';
  END IF;
  IF (
    SELECT check_number FROM public.service_invoices WHERE id = 8806101
  ) IS NOT NULL THEN
    RAISE EXCEPTION 'migration wrote a check number onto an existing row';
  END IF;
END $$;

-- Unrelated edit of an older Check row, including paid_at, stays allowed.
UPDATE public.service_invoices
SET description = 'note only', paid_at = '2026-08-02 15:04:05+00'
WHERE id = 8806101;

DO $$ BEGIN
  IF (SELECT description FROM public.service_invoices WHERE id = 8806101) <> 'note only' THEN
    RAISE EXCEPTION 'description update did not stick';
  END IF;
  IF (SELECT paid_at FROM public.service_invoices WHERE id = 8806101) <> '2026-08-02 15:04:05+00' THEN
    RAISE EXCEPTION 'paid_at was changed by the check-number trigger';
  END IF;
  IF (SELECT check_number FROM public.service_invoices WHERE id = 8806101) IS NOT NULL THEN
    RAISE EXCEPTION 'paid_at update required a check number';
  END IF;
END $$;

DO $$ BEGIN
  UPDATE public.service_invoices SET amount_paid = 90 WHERE id = 8806101;
  RAISE EXCEPTION 'Check amount change without a number was accepted';
EXCEPTION
  WHEN check_violation THEN
    NULL;
END $$;

DO $$ BEGIN
  UPDATE public.service_invoices
  SET payment_method = 'Check', amount_paid = 40
  WHERE id = 8806102;
  RAISE EXCEPTION 'switch to Check with money and no number was accepted';
EXCEPTION
  WHEN check_violation THEN
    NULL;
END $$;

DO $$ BEGIN
  INSERT INTO public.service_invoices (id, organization_id, status, total, amount_paid, payment_method)
  VALUES (8806104, 88061, 'paid', 15, 15, 'Check');
  RAISE EXCEPTION 'Check insert without a number was accepted';
EXCEPTION
  WHEN check_violation THEN
    NULL;
END $$;

-- Draft Check with no money is not a recorded payment.
INSERT INTO public.service_invoices (id, organization_id, status, total, amount_paid, payment_method)
VALUES (8806105, 88061, 'draft', 15, 0, 'Check');

UPDATE public.service_invoices
SET check_number = ' 1042 ', amount_paid = 80, paid_at = '2026-08-02 15:04:05+00'
WHERE id = 8806101;

DO $$ BEGIN
  IF (SELECT check_number FROM public.service_invoices WHERE id = 8806101) <> '1042' THEN
    RAISE EXCEPTION 'check number was not trimmed to 1042';
  END IF;
  IF (SELECT paid_at FROM public.service_invoices WHERE id = 8806101) <> '2026-08-02 15:04:05+00' THEN
    RAISE EXCEPTION 'saving a check number rewrote paid_at';
  END IF;
  IF (SELECT amount_paid FROM public.service_invoices WHERE id = 8806101) <> 80 THEN
    RAISE EXCEPTION 'saving a check number rewrote amount_paid';
  END IF;
END $$;

-- Other methods, and a translated Check label.
UPDATE public.service_invoices
SET amount_paid = 40, payment_method = 'Cash', paid_at = '2026-09-01 00:00:00+00'
WHERE id = 8806102;

UPDATE public.service_invoices
SET amount_paid = 90, payment_method = 'Stripe', paid_at = '2026-09-02 00:00:00+00'
WHERE id = 8806103;

INSERT INTO public.service_invoices (id, organization_id, status, total, amount_paid, payment_method, paid_at)
VALUES (8806106, 88061, 'paid', 5, 5, 'Other', '2026-09-03 00:00:00+00');

DO $$ BEGIN
  UPDATE public.service_invoices SET amount_paid = 20, payment_method = 'Cheque' WHERE id = 8806105;
  RAISE EXCEPTION 'translated Cheque without a number was accepted';
EXCEPTION
  WHEN check_violation THEN
    NULL;
END $$;

DO $$ BEGIN
  UPDATE public.service_invoices SET check_number = '   ' , amount_paid = 20, payment_method = 'Check' WHERE id = 8806105;
  RAISE EXCEPTION 'blank check number was accepted';
EXCEPTION
  WHEN check_violation THEN
    NULL;
END $$;

DO $$ BEGIN
  UPDATE public.service_invoices
  SET check_number = '123456789012345678901234567890123', amount_paid = 20, payment_method = 'Check'
  WHERE id = 8806105;
  RAISE EXCEPTION 'over-long check number was accepted';
EXCEPTION
  WHEN string_data_right_truncation THEN
    NULL;
END $$;

-- service_role is not exempt. 8806105 is Check with no number.
SET ROLE service_role;
DO $$ BEGIN
  UPDATE public.service_invoices SET amount_paid = 12 WHERE id = 8806105;
  RAISE EXCEPTION 'service_role Check update without a number was accepted';
EXCEPTION
  WHEN check_violation THEN
    NULL;
END $$;
RESET ROLE;

DO $$ BEGIN
  IF (SELECT amount_paid FROM public.service_invoices WHERE id = 8806102) <> 40 THEN
    RAISE EXCEPTION 'cash payment did not keep its amount';
  END IF;
  IF (SELECT payment_method FROM public.service_invoices WHERE id = 8806102) <> 'Cash' THEN
    RAISE EXCEPTION 'cash method changed';
  END IF;
  IF (SELECT check_number FROM public.service_invoices WHERE id = 8806102) IS NOT NULL THEN
    RAISE EXCEPTION 'cash payment stored a check number';
  END IF;
  IF (SELECT paid_at FROM public.service_invoices WHERE id = 8806103) <> '2026-09-02 00:00:00+00' THEN
    RAISE EXCEPTION 'stripe paid_at changed';
  END IF;
  IF (SELECT payment_method FROM public.service_invoices WHERE id = 8806106) <> 'Other' THEN
    RAISE EXCEPTION 'Other method was rejected';
  END IF;
END $$;

\ir :rb

DO $$ BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'service_invoices' AND column_name = 'check_number'
  ) THEN
    RAISE EXCEPTION 'rollback left check_number in place';
  END IF;
  IF to_regprocedure('public.service_invoices_require_check_number()') IS NOT NULL THEN
    RAISE EXCEPTION 'rollback left the trigger function in place';
  END IF;
END $$;

-- After rollback a Check amount can be written again, then re-apply rejects a new one.
UPDATE public.service_invoices SET amount_paid = 85, payment_method = 'Check' WHERE id = 8806101;

\ir :mig

DO $$ BEGIN
  UPDATE public.service_invoices SET amount_paid = 86 WHERE id = 8806101;
  RAISE EXCEPTION 're-applied migration accepted a Check amount without a number';
EXCEPTION
  WHEN check_violation THEN
    NULL;
END $$;

SELECT 'PASS service_invoice_check_number' AS result;
