-- Local proof for 20261230_001017_estimate_customer_view_membership.sql.
-- Empty Postgres scratch database only. Never production.
-- Synthetic orgs 88701-88702. Does not use live customer orgs.
--
--   createdb estimate_customer_view_proof
--   psql "postgresql:///estimate_customer_view_proof" -v ON_ERROR_STOP=1 \
--     -f web/supabase/tests/20261230_estimate_customer_view_membership.sql
--   dropdb estimate_customer_view_proof
\set ON_ERROR_STOP on

BEGIN;

DO $$ BEGIN
  IF to_regclass('public.service_estimates') IS NOT NULL
     OR to_regclass('public.organizations') IS NOT NULL THEN
    RAISE EXCEPTION 'refusing to run: estimates or organizations already exist';
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF;
END $$;

CREATE SCHEMA IF NOT EXISTS auth;
CREATE TABLE IF NOT EXISTS auth.users (id uuid PRIMARY KEY, email text);
CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
GRANT USAGE ON SCHEMA auth, public TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION auth.uid() TO anon, authenticated, service_role;

CREATE TABLE public.organizations (
  id bigint PRIMARY KEY,
  name text,
  type text
);
CREATE TABLE public.organization_memberships (
  id bigserial PRIMARY KEY,
  user_id uuid NOT NULL,
  organization_id bigint NOT NULL
);
CREATE TABLE public.user_profiles (
  id uuid PRIMARY KEY,
  organization_id bigint
);
CREATE TABLE public.service_estimates (
  id bigint PRIMARY KEY,
  organization_id bigint,
  customer_organization_id bigint,
  customer_name text,
  customer_action_token text,
  status text
);

CREATE OR REPLACE FUNCTION public.is_active_org_member(p_org bigint) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT p_org IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.organization_memberships m
    WHERE m.user_id = auth.uid() AND m.organization_id = p_org
  );
$$;
GRANT EXECUTE ON FUNCTION public.is_active_org_member(bigint) TO anon, authenticated, service_role;

ALTER TABLE public.service_estimates ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.service_estimates FORCE ROW LEVEL SECURITY;
GRANT SELECT ON public.user_profiles TO authenticated;
GRANT SELECT ON public.service_estimates TO authenticated, service_role;

-- Prior policy from 20260823, before 001017.
CREATE POLICY "Customers can view their estimates"
  ON public.service_estimates
  FOR SELECT TO authenticated
  USING (
    customer_organization_id IN (
      SELECT organization_id FROM public.user_profiles WHERE id = auth.uid()
    )
  );

INSERT INTO public.organizations (id, name, type) VALUES
  (88701, 'QA Shop', 'service_company'),
  (88702, 'QA Clinic', 'laser_clinic');

INSERT INTO public.user_profiles (id, organization_id) VALUES
  ('aaaaaaaa-0000-4000-8000-000000000001', 88702),
  ('aaaaaaaa-0000-4000-8000-000000000002', 88702);

INSERT INTO public.organization_memberships (user_id, organization_id) VALUES
  ('aaaaaaaa-0000-4000-8000-000000000002', 88702);

INSERT INTO public.service_estimates (
  id, organization_id, customer_organization_id, customer_name, customer_action_token, status
) VALUES (
  9101, 88701, 88702, 'QA Clinic', 'estimate-proof-token', 'sent'
);

CREATE TEMP TABLE proof (n serial, label text, ok boolean);

CREATE FUNCTION pg_temp.seen(uid text) RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
  n integer;
BEGIN
  PERFORM set_config('request.jwt.claim.sub', uid, true);
  SET LOCAL ROLE authenticated;
  SELECT count(*) INTO n FROM public.service_estimates WHERE id = 9101;
  RESET ROLE;
  RETURN n;
END $$;

CREATE FUNCTION pg_temp.token_select(uid text) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  tok text;
BEGIN
  PERFORM set_config('request.jwt.claim.sub', uid, true);
  SET LOCAL ROLE authenticated;
  SELECT customer_action_token INTO tok FROM public.service_estimates WHERE id = 9101;
  RESET ROLE;
  RETURN tok;
EXCEPTION WHEN insufficient_privilege THEN
  RESET ROLE;
  RETURN 'denied';
END $$;

-- Before 001017 the stale profile can still read the estimate.
INSERT INTO proof (label, ok) VALUES
  ('prior stale profile can read', pg_temp.seen('aaaaaaaa-0000-4000-8000-000000000001') = 1),
  ('prior member can read', pg_temp.seen('aaaaaaaa-0000-4000-8000-000000000002') = 1);

\ir ../migrations/20261230_001017_estimate_customer_view_membership.sql
\ir ../migrations/20261230_001017_estimate_customer_view_membership.sql

INSERT INTO proof (label, ok) VALUES
  ('stale profile cannot read', pg_temp.seen('aaaaaaaa-0000-4000-8000-000000000001') = 0),
  ('active member can read', pg_temp.seen('aaaaaaaa-0000-4000-8000-000000000002') = 1),
  ('member can still select customer_action_token',
    pg_temp.token_select('aaaaaaaa-0000-4000-8000-000000000002') = 'estimate-proof-token');

DO $$
DECLARE
  qual text;
BEGIN
  SELECT pg_get_expr(pol.polqual, pol.polrelid) INTO qual
  FROM pg_policy pol
  JOIN pg_class c ON c.oid = pol.polrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname = 'service_estimates'
    AND pol.polname = 'Customers can view their estimates';
  INSERT INTO proof (label, ok) VALUES
    ('policy keeps profile org match', qual ILIKE '%user_profiles%' AND qual ILIKE '%organization_id%'),
    ('policy requires is_active_org_member', qual ILIKE '%is_active_org_member(customer_organization_id)%');
END $$;

\ir ../migrations/20261230_001017_estimate_customer_view_membership_rollback.sql

INSERT INTO proof (label, ok) VALUES
  ('rollback lets stale profile read again', pg_temp.seen('aaaaaaaa-0000-4000-8000-000000000001') = 1),
  ('rollback keeps member read', pg_temp.seen('aaaaaaaa-0000-4000-8000-000000000002') = 1);

\ir ../migrations/20261230_001017_estimate_customer_view_membership.sql

INSERT INTO proof (label, ok) VALUES
  ('reapply hides estimate from stale profile', pg_temp.seen('aaaaaaaa-0000-4000-8000-000000000001') = 0),
  ('reapply keeps member read', pg_temp.seen('aaaaaaaa-0000-4000-8000-000000000002') = 1);

SELECT n, ok, label FROM proof ORDER BY n;

DO $$
DECLARE
  bad text;
BEGIN
  SELECT string_agg(label, ', ' ORDER BY n) INTO bad FROM proof WHERE NOT ok;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL %', bad;
  END IF;
END $$;

SELECT 'PASS estimate_customer_view_membership' AS status;

ROLLBACK;
