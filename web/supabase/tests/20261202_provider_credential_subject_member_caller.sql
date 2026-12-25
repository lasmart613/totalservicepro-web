-- Local proof for 20261202_000980_provider_credential_subject_member_caller.sql
-- and its rollback. Empty Postgres scratch database only (never production,
-- never the live project).
-- Synthetic orgs 88041 and 88042. Does not use 4, 153, 154, 1005, 2616, 5509,
-- 5515, 5516, or 5517.
--
-- The six checks, all against provider_credential_subject_is_member:
--   1. subject user -> true when they are a member, false when they are not
--   2. org owner -> the real membership result
--   3. company_admin -> the real membership result
--   4. admin membership -> the real membership result
--   5. an unrelated authenticated user -> false even when the subject is a member
--   6. auth.uid() NULL -> the real membership result
--
--   sudo -u postgres createdb provider_credential_member_caller_proof
--   sudo -u postgres psql -d provider_credential_member_caller_proof -v ON_ERROR_STOP=1 \
--     -f web/supabase/tests/20261202_provider_credential_subject_member_caller.sql
--   sudo -u postgres dropdb provider_credential_member_caller_proof
\set ON_ERROR_STOP on

DO $$ BEGIN
  IF to_regclass('public.organizations') IS NOT NULL THEN
    RAISE EXCEPTION 'refusing to run: public.organizations already exists';
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF;
END $$;

CREATE SCHEMA IF NOT EXISTS auth;
GRANT USAGE ON SCHEMA auth, public TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
$$;
GRANT EXECUTE ON FUNCTION auth.uid() TO anon, authenticated, service_role;

CREATE TABLE public.organizations (
  id bigint PRIMARY KEY,
  name text,
  type text,
  list_in_directory boolean DEFAULT false,
  is_active boolean DEFAULT true
);

CREATE TABLE public.organization_memberships (
  id bigserial PRIMARY KEY,
  user_id uuid NOT NULL,
  organization_id bigint NOT NULL REFERENCES public.organizations (id),
  role text
);

CREATE TABLE public.organization_customers (
  id bigserial PRIMARY KEY,
  service_organization_id bigint NOT NULL REFERENCES public.organizations (id),
  customer_organization_id bigint NOT NULL REFERENCES public.organizations (id),
  UNIQUE (service_organization_id, customer_organization_id)
);

CREATE TABLE public.user_profiles (
  id uuid PRIMARY KEY,
  role text,
  organization_id bigint
);

CREATE OR REPLACE FUNCTION public.auth_member_of_org(org_id bigint)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT org_id IS NOT NULL
    AND auth.uid() IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM public.organization_memberships m
      WHERE m.user_id = auth.uid() AND m.organization_id = org_id
    );
$$;
GRANT EXECUTE ON FUNCTION public.auth_member_of_org(bigint) TO anon, authenticated, service_role;

CREATE SCHEMA IF NOT EXISTS storage;
GRANT USAGE ON SCHEMA storage TO anon, authenticated, service_role;

CREATE TABLE storage.buckets (
  id text PRIMARY KEY,
  name text,
  public boolean,
  file_size_limit bigint,
  allowed_mime_types text[]
);

CREATE TABLE storage.objects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bucket_id text,
  name text,
  owner uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (bucket_id, name)
);
ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION storage.foldername(name text)
RETURNS text[]
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  parts text[];
BEGIN
  IF name IS NULL THEN
    RETURN NULL;
  END IF;
  parts := string_to_array(name, '/');
  RETURN parts[1:array_length(parts, 1) - 1];
END;
$$;
GRANT EXECUTE ON FUNCTION storage.foldername(text) TO anon, authenticated, service_role;

INSERT INTO public.organizations (id, name, type, list_in_directory, is_active) VALUES
  (88041, 'North Laser', 'service_company', true, true),
  (88042, 'Other Shop', 'service_company', true, true);

-- owner, subject tech, same-org tech, company_admin, admin, padded company_admin,
-- other-org owner, platform admin (profile role only).
INSERT INTO public.user_profiles (id, role, organization_id) VALUES
  ('aaaaaaaa-0000-0000-0000-000000000041', 'owner', 88041),
  ('aaaaaaaa-0000-0000-0000-000000000042', 'fse', 88041),
  ('aaaaaaaa-0000-0000-0000-000000000043', 'fse', 88041),
  ('aaaaaaaa-0000-0000-0000-000000000044', 'company_admin', 88041),
  ('aaaaaaaa-0000-0000-0000-000000000045', 'admin', 88041),
  ('aaaaaaaa-0000-0000-0000-000000000046', 'company_admin', 88041),
  ('bbbbbbbb-0000-0000-0000-000000000041', 'owner', 88042),
  ('cccccccc-0000-0000-0000-000000000041', 'admin', NULL);

INSERT INTO public.organization_memberships (user_id, organization_id, role) VALUES
  ('aaaaaaaa-0000-0000-0000-000000000041', 88041, 'owner'),
  ('aaaaaaaa-0000-0000-0000-000000000042', 88041, 'fse'),
  ('aaaaaaaa-0000-0000-0000-000000000043', 88041, 'fse'),
  ('aaaaaaaa-0000-0000-0000-000000000044', 88041, 'company_admin'),
  ('aaaaaaaa-0000-0000-0000-000000000045', 88041, 'admin'),
  ('aaaaaaaa-0000-0000-0000-000000000046', 88041, ' Company_Admin '),
  ('bbbbbbbb-0000-0000-0000-000000000041', 88042, 'owner');

\ir ../migrations/20261129_000979_provider_credentials.sql
\ir ../migrations/20261202_000980_provider_credential_subject_member_caller.sql
\ir ../migrations/20261202_000980_provider_credential_subject_member_caller.sql

CREATE TEMP TABLE proof (n serial, label text, ok boolean);

CREATE FUNCTION pg_temp.call_member(role_name text, uid text, p_org bigint, p_user uuid)
RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  result boolean;
BEGIN
  PERFORM set_config('request.jwt.claim.sub', coalesce(uid, ''), true);
  BEGIN
    EXECUTE format('SET LOCAL ROLE %I', role_name);
    SELECT public.provider_credential_subject_is_member(p_org, p_user) INTO result;
    EXECUTE 'RESET ROLE';
    RETURN result::text;
  EXCEPTION WHEN OTHERS THEN
    EXECUTE 'RESET ROLE';
    RETURN SQLSTATE || ' ' || SQLERRM;
  END;
END $$;

CREATE FUNCTION pg_temp.do_as(role_name text, uid text, stmt text) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  k int := 0;
BEGIN
  PERFORM set_config('request.jwt.claim.sub', coalesce(uid, ''), true);
  BEGIN
    EXECUTE format('SET LOCAL ROLE %I', role_name);
    EXECUTE stmt;
    GET DIAGNOSTICS k = ROW_COUNT;
    EXECUTE 'RESET ROLE';
    RETURN 'ok:' || k;
  EXCEPTION WHEN OTHERS THEN
    EXECUTE 'RESET ROLE';
    RETURN SQLSTATE || ' ' || SQLERRM;
  END;
END $$;

DO $$
DECLARE
  proc oid := to_regprocedure('public.provider_credential_subject_is_member(bigint, uuid)');
  cfg text[];
  helper_cfg text[];
  vol text;
  sec boolean;
  owner1 text;
  owner2 text;
  copies int;
BEGIN
  SELECT count(*) INTO copies
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public' AND p.proname = 'provider_credential_subject_is_member';
  SELECT p.proconfig, p.provolatile::text, p.prosecdef, r.rolname
    INTO cfg, vol, sec, owner1
  FROM pg_proc p
  JOIN pg_roles r ON r.oid = p.proowner
  WHERE p.oid = proc;
  SELECT p.proconfig, r.rolname INTO helper_cfg, owner2
  FROM pg_proc p
  JOIN pg_roles r ON r.oid = p.proowner
  WHERE p.oid = to_regprocedure('public.provider_credential_is_org_admin(bigint)');
  IF copies <> 1 OR proc IS NULL OR sec IS NOT TRUE OR vol IS DISTINCT FROM 's'
     OR cfg IS DISTINCT FROM helper_cfg
     OR owner1 IS DISTINCT FROM owner2
     OR has_function_privilege('anon', proc, 'EXECUTE')
     OR NOT has_function_privilege('authenticated', proc, 'EXECUTE')
     OR NOT has_function_privilege('service_role', proc, 'EXECUTE') THEN
    RAISE EXCEPTION 'attribute drift copies=% sec=% vol=% cfg=% helper_cfg=% owner=% helper_owner=%',
      copies, sec, vol, cfg, helper_cfg, owner1, owner2;
  END IF;
END $$;

-- 1. Subject user: true or false from the real membership.
INSERT INTO proof (label, ok) VALUES
  ('1 subject member is true',
    pg_temp.call_member(
      'authenticated',
      'aaaaaaaa-0000-0000-0000-000000000042',
      88041,
      'aaaaaaaa-0000-0000-0000-000000000042'
    ) = 'true'),
  ('1 subject non-member is false',
    pg_temp.call_member(
      'authenticated',
      'dddddddd-0000-0000-0000-000000000098',
      88041,
      'dddddddd-0000-0000-0000-000000000098'
    ) = 'false');

-- 2. Owner gets the real result, including an organization row.
INSERT INTO proof (label, ok) VALUES
  ('2 owner member is true',
    pg_temp.call_member(
      'authenticated',
      'aaaaaaaa-0000-0000-0000-000000000041',
      88041,
      'aaaaaaaa-0000-0000-0000-000000000042'
    ) = 'true'),
  ('2 owner non-member is false',
    pg_temp.call_member(
      'authenticated',
      'aaaaaaaa-0000-0000-0000-000000000041',
      88041,
      'dddddddd-0000-0000-0000-000000000098'
    ) = 'false'),
  ('2 owner null user is true',
    pg_temp.call_member(
      'authenticated',
      'aaaaaaaa-0000-0000-0000-000000000041',
      88041,
      NULL
    ) = 'true');

-- 3. company_admin gets the real result. The padded role uses the 000979 helper.
INSERT INTO proof (label, ok) VALUES
  ('3 company_admin member is true',
    pg_temp.call_member(
      'authenticated',
      'aaaaaaaa-0000-0000-0000-000000000044',
      88041,
      'aaaaaaaa-0000-0000-0000-000000000042'
    ) = 'true'),
  ('3 company_admin non-member is false',
    pg_temp.call_member(
      'authenticated',
      'aaaaaaaa-0000-0000-0000-000000000044',
      88041,
      'dddddddd-0000-0000-0000-000000000098'
    ) = 'false'),
  ('3 company_admin null user is true',
    pg_temp.call_member(
      'authenticated',
      'aaaaaaaa-0000-0000-0000-000000000044',
      88041,
      NULL
    ) = 'true'),
  ('3 padded company_admin member is true',
    pg_temp.call_member(
      'authenticated',
      'aaaaaaaa-0000-0000-0000-000000000046',
      88041,
      'aaaaaaaa-0000-0000-0000-000000000042'
    ) = 'true');

-- 4. Membership admin gets the real result. Profile role admin does not.
INSERT INTO proof (label, ok) VALUES
  ('4 admin member is true',
    pg_temp.call_member(
      'authenticated',
      'aaaaaaaa-0000-0000-0000-000000000045',
      88041,
      'aaaaaaaa-0000-0000-0000-000000000042'
    ) = 'true'),
  ('4 admin non-member is false',
    pg_temp.call_member(
      'authenticated',
      'aaaaaaaa-0000-0000-0000-000000000045',
      88041,
      'dddddddd-0000-0000-0000-000000000098'
    ) = 'false'),
  ('4 admin null user is true',
    pg_temp.call_member(
      'authenticated',
      'aaaaaaaa-0000-0000-0000-000000000045',
      88041,
      NULL
    ) = 'true');

-- 5. Unrelated signed-in users learn nothing, even when the subject is a member.
INSERT INTO proof (label, ok) VALUES
  ('5 other-org owner is false for a member',
    pg_temp.call_member(
      'authenticated',
      'bbbbbbbb-0000-0000-0000-000000000041',
      88041,
      'aaaaaaaa-0000-0000-0000-000000000042'
    ) = 'false'),
  ('5 stranger is false for a member',
    pg_temp.call_member(
      'authenticated',
      'dddddddd-0000-0000-0000-000000000099',
      88041,
      'aaaaaaaa-0000-0000-0000-000000000042'
    ) = 'false'),
  ('5 same-org tech is false for another member',
    pg_temp.call_member(
      'authenticated',
      'aaaaaaaa-0000-0000-0000-000000000043',
      88041,
      'aaaaaaaa-0000-0000-0000-000000000042'
    ) = 'false'),
  ('5 platform admin is false for a member',
    pg_temp.call_member(
      'authenticated',
      'cccccccc-0000-0000-0000-000000000041',
      88041,
      'aaaaaaaa-0000-0000-0000-000000000042'
    ) = 'false'),
  ('5 same-org tech null user is false',
    pg_temp.call_member(
      'authenticated',
      'aaaaaaaa-0000-0000-0000-000000000043',
      88041,
      NULL
    ) = 'false'),
  ('5 anon cannot execute', NOT has_function_privilege(
    'anon',
    'public.provider_credential_subject_is_member(bigint, uuid)',
    'EXECUTE'
  ));

-- 6. No auth.uid(): the 000979 result, for authenticated-with-empty-sub and service_role.
INSERT INTO proof (label, ok) VALUES
  ('6 null uid member is true',
    pg_temp.call_member('authenticated', NULL, 88041, 'aaaaaaaa-0000-0000-0000-000000000042') = 'true'),
  ('6 null uid non-member is false',
    pg_temp.call_member('authenticated', NULL, 88041, 'dddddddd-0000-0000-0000-000000000098') = 'false'),
  ('6 null uid null user is true',
    pg_temp.call_member('authenticated', NULL, 88041, NULL) = 'true'),
  ('6 service_role null uid member is true',
    pg_temp.call_member('service_role', NULL, 88041, 'aaaaaaaa-0000-0000-0000-000000000042') = 'true'),
  ('6 service_role null uid non-member is false',
    pg_temp.call_member('service_role', NULL, 88041, 'dddddddd-0000-0000-0000-000000000098') = 'false'),
  ('6 service_role null uid null user is true',
    pg_temp.call_member('service_role', NULL, 88041, NULL) = 'true');

-- Writes that already call this function: RLS and provider_credentials_before_write.
INSERT INTO proof (label, ok)
SELECT 'owner still inserts an org credential',
  pg_temp.do_as(
    'authenticated',
    'aaaaaaaa-0000-0000-0000-000000000041',
    $q$INSERT INTO public.provider_credentials
      (id, organization_id, user_id, type, name, created_by)
      VALUES (
        '11111111-1111-1111-1111-111111111141',
        88041, NULL, 'certificate', 'Org cert',
        'aaaaaaaa-0000-0000-0000-000000000041'
      )$q$
  ) = 'ok:1';

INSERT INTO proof (label, ok)
SELECT 'tech still inserts their own credential',
  pg_temp.do_as(
    'authenticated',
    'aaaaaaaa-0000-0000-0000-000000000042',
    $q$INSERT INTO public.provider_credentials
      (id, organization_id, user_id, type, name, created_by)
      VALUES (
        '22222222-2222-2222-2222-222222222242',
        88041,
        'aaaaaaaa-0000-0000-0000-000000000042',
        'license',
        'Tech license',
        'aaaaaaaa-0000-0000-0000-000000000042'
      )$q$
  ) = 'ok:1';

INSERT INTO proof (label, ok)
SELECT 'company_admin still inserts for a member',
  pg_temp.do_as(
    'authenticated',
    'aaaaaaaa-0000-0000-0000-000000000044',
    $q$INSERT INTO public.provider_credentials
      (id, organization_id, user_id, type, name, created_by)
      VALUES (
        '33333333-3333-3333-3333-333333333343',
        88041,
        'aaaaaaaa-0000-0000-0000-000000000042',
        'credential',
        'Admin added',
        'aaaaaaaa-0000-0000-0000-000000000044'
      )$q$
  ) = 'ok:1';

INSERT INTO proof (label, ok)
SELECT 'admin still inserts for a member',
  pg_temp.do_as(
    'authenticated',
    'aaaaaaaa-0000-0000-0000-000000000045',
    $q$INSERT INTO public.provider_credentials
      (id, organization_id, user_id, type, name, created_by)
      VALUES (
        '44444444-4444-4444-4444-444444444445',
        88041,
        'aaaaaaaa-0000-0000-0000-000000000043',
        'credential',
        'Membership admin added',
        'aaaaaaaa-0000-0000-0000-000000000045'
      )$q$
  ) = 'ok:1';

INSERT INTO proof (label, ok)
SELECT 'owner still cannot attach a non-member',
  pg_temp.do_as(
    'authenticated',
    'aaaaaaaa-0000-0000-0000-000000000041',
    $q$INSERT INTO public.provider_credentials
      (organization_id, user_id, type, name, created_by)
      VALUES (
        88041,
        'dddddddd-0000-0000-0000-000000000098',
        'credential',
        'Stranger',
        'aaaaaaaa-0000-0000-0000-000000000041'
      )$q$
  ) LIKE '42501%';

INSERT INTO proof (label, ok)
SELECT 'same-org tech still cannot insert an org row',
  pg_temp.do_as(
    'authenticated',
    'aaaaaaaa-0000-0000-0000-000000000043',
    $q$INSERT INTO public.provider_credentials
      (organization_id, user_id, type, name, created_by)
      VALUES (
        88041, NULL, 'credential', 'Nope',
        'aaaaaaaa-0000-0000-0000-000000000043'
      )$q$
  ) LIKE '42501%';

INSERT INTO proof (label, ok)
SELECT 'service_role with null uid still inserts a member',
  pg_temp.do_as(
    'service_role',
    NULL,
    $q$INSERT INTO public.provider_credentials
      (id, organization_id, user_id, type, name, created_by)
      VALUES (
        '55555555-5555-5555-5555-555555555545',
        88041,
        'aaaaaaaa-0000-0000-0000-000000000042',
        'certificate',
        'Service role member',
        'aaaaaaaa-0000-0000-0000-000000000041'
      )$q$
  ) = 'ok:1';

INSERT INTO proof (label, ok)
SELECT 'service_role with null uid still rejects a non-member',
  pg_temp.do_as(
    'service_role',
    NULL,
    $q$INSERT INTO public.provider_credentials
      (organization_id, user_id, type, name, created_by)
      VALUES (
        88041,
        'dddddddd-0000-0000-0000-000000000098',
        'credential',
        'Service role stranger',
        'aaaaaaaa-0000-0000-0000-000000000041'
      )$q$
  ) LIKE '42501%';

INSERT INTO proof (label, ok)
SELECT 'service_role with null uid still inserts an org row',
  pg_temp.do_as(
    'service_role',
    NULL,
    $q$INSERT INTO public.provider_credentials
      (id, organization_id, user_id, type, name, created_by)
      VALUES (
        '66666666-6666-6666-6666-666666666646',
        88041, NULL, 'certificate', 'Service role org',
        'aaaaaaaa-0000-0000-0000-000000000041'
      )$q$
  ) = 'ok:1';

INSERT INTO proof (label, ok)
SELECT 'owner still updates an org credential',
  pg_temp.do_as(
    'authenticated',
    'aaaaaaaa-0000-0000-0000-000000000041',
    $q$UPDATE public.provider_credentials
      SET name = 'Org cert renamed'
      WHERE id = '11111111-1111-1111-1111-111111111141'$q$
  ) = 'ok:1';

\ir ../migrations/20261202_000980_provider_credential_subject_member_caller_rollback.sql
\ir ../migrations/20261202_000980_provider_credential_subject_member_caller_rollback.sql

INSERT INTO proof (label, ok) VALUES
  ('rollback lets an unrelated user see a real member',
    pg_temp.call_member(
      'authenticated',
      'dddddddd-0000-0000-0000-000000000099',
      88041,
      'aaaaaaaa-0000-0000-0000-000000000042'
    ) = 'true'),
  ('rollback keeps a real non-member false',
    pg_temp.call_member(
      'authenticated',
      'dddddddd-0000-0000-0000-000000000099',
      88041,
      'dddddddd-0000-0000-0000-000000000098'
    ) = 'false');

\ir ../migrations/20261202_000980_provider_credential_subject_member_caller.sql

INSERT INTO proof (label, ok) VALUES
  ('reapply hides the member from an unrelated user',
    pg_temp.call_member(
      'authenticated',
      'dddddddd-0000-0000-0000-000000000099',
      88041,
      'aaaaaaaa-0000-0000-0000-000000000042'
    ) = 'false');

\ir ../migrations/20261129_000979_provider_credentials_rollback.sql

INSERT INTO proof (label, ok) VALUES
  ('000979 rollback drops the gated function',
    to_regprocedure('public.provider_credential_subject_is_member(bigint, uuid)') IS NULL),
  ('000979 rollback drops the table',
    to_regclass('public.provider_credentials') IS NULL);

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

SELECT 'PASS provider_credential_subject_member_caller' AS status;
