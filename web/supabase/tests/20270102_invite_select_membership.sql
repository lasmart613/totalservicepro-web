-- Local proof for 20270102_001020_invite_select_membership.sql.
-- Empty Postgres scratch database only. Never production.
-- Synthetic orgs 88801-88802. Does not use live customer orgs.
--
--   createdb invite_select_membership_proof
--   psql "postgresql:///invite_select_membership_proof" -v ON_ERROR_STOP=1 \
--     -f web/supabase/tests/20270102_invite_select_membership.sql
--   dropdb invite_select_membership_proof
\set ON_ERROR_STOP on

BEGIN;

DO $$ BEGIN
  IF to_regclass('public.engineer_invitations') IS NOT NULL
     OR to_regclass('public.organizations') IS NOT NULL THEN
    RAISE EXCEPTION 'refusing to run: invitations or organizations already exist';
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
  organization_id bigint NOT NULL,
  role text
);
CREATE TABLE public.user_profiles (
  id uuid PRIMARY KEY,
  organization_id bigint,
  role text
);
CREATE TABLE public.engineer_invitations (
  id bigint PRIMARY KEY,
  organization_id bigint NOT NULL,
  email text,
  role text,
  accepted boolean DEFAULT false
);

CREATE OR REPLACE FUNCTION public.is_active_org_member(p_org bigint) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT p_org IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.organization_memberships m
    WHERE m.user_id = auth.uid() AND m.organization_id = p_org
  );
$$;
GRANT EXECUTE ON FUNCTION public.is_active_org_member(bigint) TO anon, authenticated, service_role;

ALTER TABLE public.engineer_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.engineer_invitations FORCE ROW LEVEL SECURITY;
GRANT SELECT ON public.user_profiles TO authenticated;
GRANT SELECT ON public.organization_memberships TO authenticated;
GRANT SELECT ON public.engineer_invitations TO authenticated, service_role;

-- Current policy from 000906, before 001020.
CREATE POLICY engineer_invitations_select
  ON public.engineer_invitations
  FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.organization_memberships m
      WHERE m.user_id = auth.uid()
        AND m.organization_id = engineer_invitations.organization_id
        AND lower(m.role) = ANY (ARRAY['company_admin'::text, 'owner'::text, 'service_manager'::text])
    )
    OR (
      EXISTS (
        SELECT 1
        FROM public.user_profiles p
        WHERE p.id = auth.uid()
          AND p.organization_id = engineer_invitations.organization_id
          AND lower(COALESCE(p.role, ''::text)) = ANY (ARRAY['admin'::text, 'company_admin'::text, 'owner'::text, 'service_manager'::text])
      )
      AND public.is_active_org_member(engineer_invitations.organization_id)
    )
  );

INSERT INTO public.organizations (id, name, type) VALUES
  (88801, 'QA Shop', 'service_company'),
  (88802, 'QA Other', 'service_company');

INSERT INTO public.user_profiles (id, organization_id, role) VALUES
  ('bbbbbbbb-0000-4000-8000-000000000001', 88801, 'company_admin'),
  ('bbbbbbbb-0000-4000-8000-000000000002', 88801, 'owner'),
  ('bbbbbbbb-0000-4000-8000-000000000003', 88801, 'company_admin'),
  ('bbbbbbbb-0000-4000-8000-000000000004', 88801, 'admin'),
  ('bbbbbbbb-0000-4000-8000-000000000005', 88801, 'fse'),
  ('bbbbbbbb-0000-4000-8000-000000000006', 88802, 'owner'),
  ('bbbbbbbb-0000-4000-8000-000000000007', 88801, 'fse'),
  ('bbbbbbbb-0000-4000-8000-000000000008', 88802, 'admin');

INSERT INTO public.organization_memberships (user_id, organization_id, role) VALUES
  ('bbbbbbbb-0000-4000-8000-000000000001', 88801, 'fse'),
  ('bbbbbbbb-0000-4000-8000-000000000002', 88801, 'owner'),
  ('bbbbbbbb-0000-4000-8000-000000000003', 88801, 'company_admin'),
  ('bbbbbbbb-0000-4000-8000-000000000004', 88801, 'fse'),
  ('bbbbbbbb-0000-4000-8000-000000000005', 88801, 'fse'),
  ('bbbbbbbb-0000-4000-8000-000000000006', 88802, 'owner'),
  ('bbbbbbbb-0000-4000-8000-000000000007', 88801, 'admin'),
  ('bbbbbbbb-0000-4000-8000-000000000008', 88802, 'fse');

INSERT INTO public.engineer_invitations (id, organization_id, email, role, accepted) VALUES
  (9201, 88801, 'hire@qa-shop.test', 'fse', false);

CREATE TEMP TABLE proof (n serial, label text, ok boolean);

CREATE FUNCTION pg_temp.seen(uid text) RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
  n integer;
BEGIN
  PERFORM set_config('request.jwt.claim.sub', uid, true);
  SET LOCAL ROLE authenticated;
  SELECT count(*) INTO n FROM public.engineer_invitations WHERE id = 9201;
  RESET ROLE;
  RETURN n;
END $$;

\ir ../migrations/20270102_001020_invite_select_membership.sql
\ir ../migrations/20270102_001020_invite_select_membership.sql

INSERT INTO proof (label, ok) VALUES
  ('elevated profile with fse membership cannot read',
    pg_temp.seen('bbbbbbbb-0000-4000-8000-000000000001') = 0),
  ('membership owner can read',
    pg_temp.seen('bbbbbbbb-0000-4000-8000-000000000002') = 1),
  ('membership company_admin can read',
    pg_temp.seen('bbbbbbbb-0000-4000-8000-000000000003') = 1),
  ('platform admin in that org can read',
    pg_temp.seen('bbbbbbbb-0000-4000-8000-000000000004') = 1),
  ('fse member cannot read',
    pg_temp.seen('bbbbbbbb-0000-4000-8000-000000000005') = 0),
  ('other org owner cannot read',
    pg_temp.seen('bbbbbbbb-0000-4000-8000-000000000006') = 0),
  ('membership admin can read',
    pg_temp.seen('bbbbbbbb-0000-4000-8000-000000000007') = 1),
  ('platform admin of another org cannot read',
    pg_temp.seen('bbbbbbbb-0000-4000-8000-000000000008') = 0);

DO $$
DECLARE
  qual text;
BEGIN
  SELECT pg_get_expr(pol.polqual, pol.polrelid) INTO qual
  FROM pg_policy pol
  JOIN pg_class c ON c.oid = pol.polrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname = 'engineer_invitations'
    AND pol.polname = 'engineer_invitations_select';
  INSERT INTO proof (label, ok) VALUES
    ('policy uses membership role', qual ILIKE '%organization_memberships%' AND qual ILIKE '%company_admin%'),
    ('policy includes membership admin', qual ILIKE '%organization_memberships%' AND qual ILIKE '%''admin''%'),
    ('policy uses platform admin check', qual ILIKE '%user_profiles%' AND qual ILIKE '%admin%'),
    ('policy scopes platform admin to profile org', qual ILIKE '%organization_id%');
END $$;

\ir ../migrations/20270102_001020_invite_select_membership_rollback.sql

INSERT INTO proof (label, ok) VALUES
  ('rollback restores membership owner read',
    pg_temp.seen('bbbbbbbb-0000-4000-8000-000000000002') = 1),
  ('rollback keeps fse hidden',
    pg_temp.seen('bbbbbbbb-0000-4000-8000-000000000005') = 0);

\ir ../migrations/20270102_001020_invite_select_membership.sql

INSERT INTO proof (label, ok) VALUES
  ('reapply hides invite from elevated profile',
    pg_temp.seen('bbbbbbbb-0000-4000-8000-000000000001') = 0),
  ('reapply keeps membership owner read',
    pg_temp.seen('bbbbbbbb-0000-4000-8000-000000000002') = 1),
  ('reapply keeps platform admin read',
    pg_temp.seen('bbbbbbbb-0000-4000-8000-000000000004') = 1),
  ('reapply keeps membership admin read',
    pg_temp.seen('bbbbbbbb-0000-4000-8000-000000000007') = 1),
  ('reapply keeps other-org platform admin hidden',
    pg_temp.seen('bbbbbbbb-0000-4000-8000-000000000008') = 0);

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

SELECT 'PASS invite_select_membership' AS status;

ROLLBACK;
