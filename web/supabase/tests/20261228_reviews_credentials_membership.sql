-- Local proof for 20261228_000992_reviews_credentials_membership.sql.
-- Empty Postgres scratch database only. Never production.
-- Synthetic orgs 88621-88622. Does not use live customer orgs.
--
--   createdb reviews_credentials_proof
--   psql "postgresql:///reviews_credentials_proof" -v ON_ERROR_STOP=1 \
--     -f web/supabase/tests/20261228_reviews_credentials_membership.sql
--   dropdb reviews_credentials_proof
\set ON_ERROR_STOP on

DO $$ BEGIN
  IF to_regclass('public.service_org_reviews') IS NOT NULL
     OR to_regclass('public.provider_credentials') IS NOT NULL THEN
    RAISE EXCEPTION 'refusing to run: reviews or credentials already exist';
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_admin') THEN CREATE ROLE supabase_admin NOLOGIN BYPASSRLS; END IF;
END $$;

CREATE SCHEMA IF NOT EXISTS auth;
CREATE TABLE IF NOT EXISTS auth.users (id uuid PRIMARY KEY, email text);
CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
CREATE OR REPLACE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$
  SELECT coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), current_user) $$;
GRANT USAGE ON SCHEMA auth, public TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION auth.uid() TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION auth.role() TO anon, authenticated, service_role;

CREATE TABLE public.organizations (
  id bigint PRIMARY KEY, name text, type text, city text, state text,
  list_in_directory boolean DEFAULT false, is_active boolean DEFAULT true,
  notes text, phone text, email text, logo_url text, description text, website text
);
CREATE TABLE public.organization_memberships (
  id bigserial PRIMARY KEY, user_id uuid NOT NULL, organization_id bigint NOT NULL, role text
);
CREATE TABLE public.organization_customers (
  id bigserial PRIMARY KEY,
  service_organization_id bigint NOT NULL,
  customer_organization_id bigint NOT NULL
);
CREATE TABLE public.user_profiles (id uuid PRIMARY KEY, role text, organization_id bigint);
CREATE OR REPLACE FUNCTION public.is_active_org_member(p_org bigint) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT p_org IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.organization_memberships m
    WHERE m.user_id = auth.uid() AND m.organization_id = p_org
  );
$$;
CREATE OR REPLACE FUNCTION public.auth_member_of_org(org_id bigint) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT org_id IS NOT NULL AND auth.uid() IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.organization_memberships m
    WHERE m.user_id = auth.uid() AND m.organization_id = org_id
  );
$$;
GRANT EXECUTE ON FUNCTION public.is_active_org_member(bigint) TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.auth_member_of_org(bigint) TO anon, authenticated, service_role;

CREATE TABLE public.service_tickets (
  id bigint PRIMARY KEY, organization_id bigint, customer_organization_id bigint,
  status text, ticket_number text, service_date date, notes text, estimate_id bigint
);
CREATE TABLE public.service_reports (
  id uuid PRIMARY KEY, organization_id bigint, customer_organization_id bigint,
  status text, finalized_at timestamptz, ticket_id uuid, ticket_number text,
  report_number text, date_out date, comments text
);
CREATE TABLE public.service_invoices (
  id bigint PRIMARY KEY, organization_id bigint, customer_organization_id bigint,
  status text, estimate_id bigint, invoice_number text, total numeric(12,2),
  amount_paid numeric(12,2), notes text, paid_at timestamptz, invoice_date date
);

CREATE SCHEMA IF NOT EXISTS storage;
GRANT USAGE ON SCHEMA storage TO anon, authenticated, service_role;
CREATE TABLE storage.buckets (
  id text PRIMARY KEY, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]
);
CREATE TABLE storage.objects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bucket_id text, name text, owner uuid,
  created_at timestamptz NOT NULL DEFAULT now(), UNIQUE (bucket_id, name)
);
ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
CREATE OR REPLACE FUNCTION storage.foldername(name text) RETURNS text[] LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE parts text[];
BEGIN
  IF name IS NULL THEN RETURN NULL; END IF;
  parts := string_to_array(name, '/');
  RETURN parts[1:array_length(parts, 1) - 1];
END;
$$;
GRANT EXECUTE ON FUNCTION storage.foldername(text) TO anon, authenticated, service_role;

INSERT INTO public.organizations (id, name, type, list_in_directory, is_active) VALUES
  (88621, 'QA Clinic', 'laser_clinic', true, true),
  (88622, 'QA Repair Co', 'service_company', true, true);
INSERT INTO public.organization_memberships (user_id, organization_id, role) VALUES
  ('11111111-1111-4111-8111-111111111111', 88621, 'owner'),
  ('22222222-2222-4222-8222-222222222222', 88622, 'owner'),
  ('33333333-3333-4333-8333-333333333333', 88622, 'fse');
INSERT INTO public.user_profiles (id, role, organization_id) VALUES
  ('11111111-1111-4111-8111-111111111111', 'owner', 88621),
  ('22222222-2222-4222-8222-222222222222', 'owner', 88622),
  ('33333333-3333-4333-8333-333333333333', 'fse', 88622);
INSERT INTO public.service_tickets (id, organization_id, customer_organization_id, status, ticket_number, service_date, estimate_id) VALUES
  (501, 88622, 88621, 'completed', 'T-501', '2026-11-01', 9001),
  (502, 88622, 88621, 'completed', 'T-502', '2026-11-02', 9002);
INSERT INTO public.service_reports (id, organization_id, customer_organization_id, status, finalized_at, ticket_id, ticket_number, report_number, date_out) VALUES
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', 88622, 88621, 'complete', now(), 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1', 'T-501', 'R-501', '2026-11-01'),
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2', 88622, 88621, 'draft', NULL, NULL, 'T-502', 'R-DRAFT', '2026-11-02');
INSERT INTO public.service_invoices (id, organization_id, customer_organization_id, status, estimate_id, invoice_number, total, amount_paid, paid_at) VALUES
  (601, 88622, 88621, 'paid', 9001, 'INV-601', 100, 100, now()),
  (602, 88622, 88621, 'paid', 9002, 'INV-602', 80, 80, now()),
  (603, 88622, 88621, 'sent', NULL, 'INV-603', 50, 0, NULL);

\ir ../migrations/20261116_000957_service_org_reviews.sql
\ir ../migrations/20261116_000958_service_org_review_job_link.sql
\ir ../migrations/20261129_000979_provider_credentials.sql
\ir ../migrations/20261228_000992_reviews_credentials_membership.sql
\ir ../migrations/20261228_000992_reviews_credentials_membership.sql

SELECT set_config('request.jwt.claim.sub', '11111111-1111-4111-8111-111111111111', false);
SELECT set_config('request.jwt.claim.role', 'authenticated', false);
SET ROLE authenticated;

DO $$ BEGIN
  IF public.service_org_review_resolve(88621, 88622, 501, NULL, NULL) IS DISTINCT FROM 'ticket:501' THEN
    RAISE EXCEPTION 'FAIL member ticket resolve';
  END IF;
  IF public.service_org_review_resolve(88621, 88622, NULL, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', NULL)
       IS DISTINCT FROM 'ticket:501' THEN
    RAISE EXCEPTION 'FAIL report folds to ticket';
  END IF;
  IF public.service_org_review_resolve(88621, 88622, NULL, NULL, 601) IS DISTINCT FROM 'ticket:501' THEN
    RAISE EXCEPTION 'FAIL invoice folds to ticket';
  END IF;
  IF public.service_org_review_resolve(88621, 88622, 501, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', 601)
       IS DISTINCT FROM 'ticket:501' THEN
    RAISE EXCEPTION 'FAIL linked ids resolve to one visit';
  END IF;
  IF public.service_org_review_resolve(88621, 88622, 501, NULL, 602) IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL mixed visit ids accepted';
  END IF;
  IF public.service_org_review_resolve(88621, 88622, 501, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2', NULL) IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL ineligible report accepted';
  END IF;
  IF public.service_org_review_resolve(88621, 88622, NULL, NULL, 603) IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL unpaid invoice accepted';
  END IF;
  RAISE NOTICE 'PASS customer member resolves one eligible visit and rejects mixed or ineligible ids';
END $$;
RESET ROLE;

SELECT set_config('request.jwt.claim.sub', '22222222-2222-4222-8222-222222222222', false);
SET ROLE authenticated;
DO $$ BEGIN
  IF public.service_org_review_resolve(88621, 88622, 501, NULL, NULL) IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL service member resolved a review job';
  END IF;
  RAISE NOTICE 'PASS service-org member cannot resolve a customer rating job';
END $$;
RESET ROLE;

SELECT set_config('request.jwt.claim.sub', '', false);
DO $$ BEGIN
  IF public.service_org_review_resolve(88621, 88622, 501, NULL, NULL) IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL signed-out resolve';
  END IF;
  RAISE NOTICE 'PASS signed-out resolve returns no job';
END $$;

-- Credentials: org row stays public; current tech stays public; departed tech is hidden.
SELECT set_config('request.jwt.claim.sub', '22222222-2222-4222-8222-222222222222', false);
SET ROLE authenticated;
INSERT INTO public.provider_credentials (id, organization_id, user_id, type, name, issuer, created_by, visible_to_public)
VALUES
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1', 88622, NULL, 'certificate', 'Shop cert', 'Board', '22222222-2222-4222-8222-222222222222', true),
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2', 88622, '33333333-3333-4333-8333-333333333333', 'license', 'Tech license', 'State', '22222222-2222-4222-8222-222222222222', true);
RESET ROLE;

DO $$ DECLARE blob text; n int; BEGIN
  SELECT string_agg(name, ',') INTO blob FROM public.provider_credentials_public(88622);
  IF position('Shop cert' in coalesce(blob, '')) = 0 OR position('Tech license' in coalesce(blob, '')) = 0 THEN
    RAISE EXCEPTION 'FAIL current public credentials: %', blob;
  END IF;
  SELECT public_count INTO n FROM public.provider_credential_public_counts(ARRAY[88622]::bigint[]);
  IF n IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'FAIL current public count %', n;
  END IF;
  RAISE NOTICE 'PASS current member and organization credentials stay public';
END $$;

DELETE FROM public.organization_memberships
WHERE user_id = '33333333-3333-4333-8333-333333333333' AND organization_id = 88622;

DO $$ DECLARE blob text; n int; BEGIN
  SELECT string_agg(name, ',') INTO blob FROM public.provider_credentials_public(88622);
  IF position('Shop cert' in coalesce(blob, '')) = 0 THEN
    RAISE EXCEPTION 'FAIL organization credential disappeared: %', blob;
  END IF;
  IF position('Tech license' in coalesce(blob, '')) > 0 THEN
    RAISE EXCEPTION 'FAIL departed tech credential stayed public: %', blob;
  END IF;
  SELECT public_count INTO n FROM public.provider_credential_public_counts(ARRAY[88622]::bigint[]);
  IF n IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'FAIL departed public count %', n;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.provider_credentials WHERE id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2') THEN
    RAISE EXCEPTION 'FAIL departed credential was deleted';
  END IF;
  RAISE NOTICE 'PASS departed tech credentials hide publicly and stay stored';
END $$;

SELECT set_config('request.jwt.claim.sub', '22222222-2222-4222-8222-222222222222', false);
SET ROLE authenticated;
UPDATE public.provider_credentials
SET visible_to_public = false
WHERE id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
DO $$ BEGIN
  IF (SELECT visible_to_public FROM public.provider_credentials WHERE id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2') IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'FAIL admin could not hide departed credential';
  END IF;
  RAISE NOTICE 'PASS org admin can hide a departed tech credential';
END $$;
RESET ROLE;

SELECT '000992 proof ok' AS status;
