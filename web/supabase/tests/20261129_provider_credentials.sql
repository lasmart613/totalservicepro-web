-- Local proof for 20261129_000979_provider_credentials.sql and its rollback.
-- Empty Postgres scratch database only (never production, never the live project).
-- Synthetic orgs 88031 and 88032. Does not use 4, 153, 154, 1005, 2616, 5509, 5515, 5516, or 5517.
--
--   createdb provider_credentials_proof
--   psql "postgresql:///provider_credentials_proof" -v ON_ERROR_STOP=1 \
--     -f web/supabase/tests/20261129_provider_credentials.sql
--   dropdb provider_credentials_proof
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
GRANT SELECT, INSERT, UPDATE, DELETE ON storage.objects TO authenticated, service_role;

-- Production storage is owned by supabase_storage_admin, not the migration
-- role. ALTER TABLE storage.* fails for migrator. CREATE POLICY still works
-- for the storage owner. Statement-level protect triggers refuse direct
-- deletes even for that owner.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_storage_admin') THEN
    CREATE ROLE supabase_storage_admin NOLOGIN NOSUPERUSER NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'migrator') THEN
    CREATE ROLE migrator NOLOGIN NOSUPERUSER NOBYPASSRLS;
  END IF;
END $$;

ALTER TABLE storage.objects
  ADD CONSTRAINT storage_objects_bucket_fkey
  FOREIGN KEY (bucket_id) REFERENCES storage.buckets (id);

ALTER TABLE storage.objects OWNER TO supabase_storage_admin;
ALTER TABLE storage.buckets OWNER TO supabase_storage_admin;

CREATE OR REPLACE FUNCTION storage.protect_buckets_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Direct deletion from storage tables is not allowed. Use the Storage API'
    USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS protect_buckets_delete ON storage.buckets;
CREATE TRIGGER protect_buckets_delete
  BEFORE DELETE ON storage.buckets
  FOR EACH STATEMENT
  EXECUTE FUNCTION storage.protect_buckets_delete();

CREATE OR REPLACE FUNCTION storage.protect_objects_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Direct deletion from storage tables is not allowed. Use the Storage API'
    USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS protect_objects_delete ON storage.objects;
CREATE TRIGGER protect_objects_delete
  BEFORE DELETE ON storage.objects
  FOR EACH STATEMENT
  EXECUTE FUNCTION storage.protect_objects_delete();

CREATE OR REPLACE FUNCTION storage.forbid_objects_alter()
RETURNS event_trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  obj record;
BEGIN
  FOR obj IN SELECT * FROM pg_event_trigger_ddl_commands()
  LOOP
    IF obj.command_tag = 'ALTER TABLE'
       AND obj.object_identity IN ('storage.objects', 'storage.buckets') THEN
      RAISE EXCEPTION 'ALTER TABLE storage.% is not allowed', obj.object_identity
        USING ERRCODE = '42501';
    END IF;
  END LOOP;
END;
$$;

DROP EVENT TRIGGER IF EXISTS forbid_storage_objects_alter;
CREATE EVENT TRIGGER forbid_storage_objects_alter
  ON ddl_command_end
  WHEN TAG IN ('ALTER TABLE')
  EXECUTE FUNCTION storage.forbid_objects_alter();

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

INSERT INTO storage.buckets (id, name, public) VALUES ('logos', 'logos', true);

INSERT INTO public.organizations (id, name, type, list_in_directory, is_active) VALUES
  (88031, 'North Laser', 'service_company', true, true),
  (88032, 'Other Shop', 'service_company', true, true),
  (88033, 'Hidden Shop', 'service_company', false, true),
  (88034, 'Clinic', 'customer', true, true),
  (88035, 'Legacy Service', 'service', true, true),
  (88036, 'Client Clinic', 'customer', true, true),
  (88037, 'Paused Shop', 'service_company', true, false);

-- owner of 88031, tech of 88031, other-org owner, platform admin, second tech
INSERT INTO public.user_profiles (id, role, organization_id) VALUES
  ('aaaaaaaa-0000-0000-0000-000000000031', 'owner', 88031),
  ('aaaaaaaa-0000-0000-0000-000000000032', 'fse', 88031),
  ('aaaaaaaa-0000-0000-0000-000000000033', 'fse', 88031),
  ('bbbbbbbb-0000-0000-0000-000000000031', 'owner', 88032),
  ('cccccccc-0000-0000-0000-000000000031', 'admin', NULL),
  ('eeeeeeee-0000-0000-0000-000000000031', 'owner', 88036);

INSERT INTO public.organization_memberships (user_id, organization_id, role) VALUES
  ('aaaaaaaa-0000-0000-0000-000000000031', 88031, 'owner'),
  ('aaaaaaaa-0000-0000-0000-000000000032', 88031, 'fse'),
  ('aaaaaaaa-0000-0000-0000-000000000033', 88031, 'fse'),
  ('bbbbbbbb-0000-0000-0000-000000000031', 88032, 'owner'),
  ('eeeeeeee-0000-0000-0000-000000000031', 88036, 'owner');

INSERT INTO public.organization_customers (service_organization_id, customer_organization_id)
VALUES (88031, 88036);

GRANT USAGE ON SCHEMA public, auth, storage TO supabase_storage_admin;
GRANT CREATE ON SCHEMA public TO supabase_storage_admin;
GRANT SELECT, REFERENCES ON public.organizations TO supabase_storage_admin;
GRANT SELECT ON public.organization_memberships, public.organization_customers, public.user_profiles TO supabase_storage_admin;
GRANT EXECUTE ON FUNCTION auth.uid() TO supabase_storage_admin;
GRANT EXECUTE ON FUNCTION storage.foldername(text) TO supabase_storage_admin;

SET ROLE supabase_storage_admin;
\ir ../migrations/20261129_000979_provider_credentials.sql
\ir ../migrations/20261129_000979_provider_credentials.sql
RESET ROLE;

CREATE TEMP TABLE proof (n serial, label text, ok boolean);

CREATE FUNCTION pg_temp.do_as(uid text, stmt text) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  k int := 0;
BEGIN
  PERFORM set_config('request.jwt.claim.sub', uid, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  BEGIN
    EXECUTE 'SET LOCAL ROLE authenticated';
    EXECUTE stmt;
    GET DIAGNOSTICS k = ROW_COUNT;
    EXECUTE 'RESET ROLE';
    RETURN 'ok:' || k;
  EXCEPTION WHEN OTHERS THEN
    EXECUTE 'RESET ROLE';
    RETURN SQLSTATE || ' ' || SQLERRM;
  END;
END $$;

CREATE FUNCTION pg_temp.count_as(uid text) RETURNS int
LANGUAGE plpgsql AS $$
DECLARE
  n int := -1;
BEGIN
  PERFORM set_config('request.jwt.claim.sub', uid, true);
  BEGIN
    EXECUTE 'SET LOCAL ROLE authenticated';
    SELECT count(*) INTO n FROM public.provider_credentials;
    EXECUTE 'RESET ROLE';
    RETURN n;
  EXCEPTION WHEN OTHERS THEN
    EXECUTE 'RESET ROLE';
    RETURN -1;
  END;
END $$;

CREATE FUNCTION pg_temp.public_blob(p_org bigint) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  blob text;
BEGIN
  EXECUTE 'SET LOCAL ROLE anon';
  SELECT string_agg(name || '|' || coalesce(issuer, '') || '|' || type || '|' || coalesce(expires_on::text, '') || '|' || expired::text, ',')
    INTO blob
  FROM public.provider_credentials_public(p_org);
  EXECUTE 'RESET ROLE';
  RETURN coalesce(blob, '');
END $$;

INSERT INTO proof (label, ok) VALUES
  ('bucket is private', (SELECT public = false FROM storage.buckets WHERE id = 'provider-credentials')),
  ('bucket is 5 MB', (SELECT file_size_limit = 5242880 FROM storage.buckets WHERE id = 'provider-credentials')),
  ('bucket mime is png jpeg webp pdf', (
    SELECT allowed_mime_types = ARRAY['image/png','image/jpeg','image/webp','application/pdf']::text[]
    FROM storage.buckets WHERE id = 'provider-credentials'
  )),
  ('logos bucket untouched', (SELECT public = true AND file_size_limit IS NULL FROM storage.buckets WHERE id = 'logos')),
  ('anon has no table grant', NOT has_table_privilege('anon', 'public.provider_credentials', 'SELECT')),
  ('public function columns', (
    SELECT array_agg(p.proargnames[i] ORDER BY i) = ARRAY['id','name','issuer','type','expires_on','expired']::text[]
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    CROSS JOIN generate_subscripts(p.proargmodes, 1) AS i
    WHERE n.nspname = 'public'
      AND p.proname = 'provider_credentials_public'
      AND p.proargmodes[i] = 't'
  )),
  ('public function hides the number', position('credential_number' in pg_get_functiondef('public.provider_credentials_public(bigint)'::regprocedure)) = 0),
  ('public function hides the image', position('image_path' in pg_get_functiondef('public.provider_credentials_public(bigint)'::regprocedure)) = 0),
  ('entry function hides the number', position('credential_number' in pg_get_functiondef('public.provider_credentials_entries(bigint)'::regprocedure)) = 0),
  ('entry function hides the image', position('image_path' in pg_get_functiondef('public.provider_credentials_entries(bigint)'::regprocedure)) = 0),
  ('counts function hides the number', position('credential_number' in pg_get_functiondef('public.provider_credential_public_counts(bigint[])'::regprocedure)) = 0);

-- Writes.
INSERT INTO proof (label, ok)
SELECT 'owner inserts org credential',
  pg_temp.do_as(
    'aaaaaaaa-0000-0000-0000-000000000031',
    $q$INSERT INTO public.provider_credentials
      (id, organization_id, user_id, type, name, issuer, credential_number, issued_on, expires_on, image_path, visible_to_public, created_by)
      VALUES (
        '11111111-1111-1111-1111-111111111111', 88031, NULL, 'certificate', 'Laser safety', 'Board', 'SECRET-77',
        DATE '2020-01-01', DATE '2999-06-01',
        '88031/org/11111111-1111-1111-1111-111111111111.png', true,
        'aaaaaaaa-0000-0000-0000-000000000031'
      )$q$
  ) = 'ok:1';

INSERT INTO proof (label, ok)
SELECT 'tech inserts own license',
  pg_temp.do_as(
    'aaaaaaaa-0000-0000-0000-000000000032',
    $q$INSERT INTO public.provider_credentials
      (id, organization_id, user_id, type, name, issuer, credential_number, issued_on, expires_on, visible_to_public, created_by)
      VALUES (
        '22222222-2222-2222-2222-222222222222', 88031, 'aaaaaaaa-0000-0000-0000-000000000032', 'license', 'State license', 'State', 'SECRET-TECH',
        DATE '2024-01-01', CURRENT_DATE - 1, true,
        'aaaaaaaa-0000-0000-0000-000000000032'
      )$q$
  ) = 'ok:1';

INSERT INTO proof (label, ok)
SELECT 'tech cannot insert an org row',
  pg_temp.do_as(
    'aaaaaaaa-0000-0000-0000-000000000032',
    $q$INSERT INTO public.provider_credentials
      (organization_id, user_id, type, name, created_by)
      VALUES (88031, NULL, 'credential', 'Nope', 'aaaaaaaa-0000-0000-0000-000000000032')$q$
  ) LIKE '42501%';

INSERT INTO proof (label, ok)
SELECT 'tech cannot insert for another user',
  pg_temp.do_as(
    'aaaaaaaa-0000-0000-0000-000000000032',
    $q$INSERT INTO public.provider_credentials
      (organization_id, user_id, type, name, created_by)
      VALUES (88031, 'aaaaaaaa-0000-0000-0000-000000000033', 'credential', 'Nope', 'aaaaaaaa-0000-0000-0000-000000000032')$q$
  ) LIKE '42501%';

INSERT INTO proof (label, ok)
SELECT 'owner cannot attach a user who is not a member',
  pg_temp.do_as(
    'aaaaaaaa-0000-0000-0000-000000000031',
    $q$INSERT INTO public.provider_credentials
      (organization_id, user_id, type, name, created_by)
      VALUES (
        88031,
        'dddddddd-0000-0000-0000-000000000099',
        'credential',
        'Stranger',
        'aaaaaaaa-0000-0000-0000-000000000031'
      )$q$
  ) LIKE '42501%';

INSERT INTO proof (label, ok)
SELECT 'tech cannot insert into another org',
  pg_temp.do_as(
    'aaaaaaaa-0000-0000-0000-000000000032',
    $q$INSERT INTO public.provider_credentials
      (organization_id, user_id, type, name, created_by)
      VALUES (88032, 'aaaaaaaa-0000-0000-0000-000000000032', 'credential', 'Nope', 'aaaaaaaa-0000-0000-0000-000000000032')$q$
  ) LIKE '42501%';

INSERT INTO proof (label, ok)
SELECT 'created_by must equal the signer',
  pg_temp.do_as(
    'aaaaaaaa-0000-0000-0000-000000000031',
    $q$INSERT INTO public.provider_credentials
      (organization_id, type, name, created_by)
      VALUES (88031, 'credential', 'Spoof', 'bbbbbbbb-0000-0000-0000-000000000031')$q$
  ) LIKE '42501%';

INSERT INTO proof (label, ok)
SELECT 'expires before issued is rejected',
  pg_temp.do_as(
    'aaaaaaaa-0000-0000-0000-000000000031',
    $q$INSERT INTO public.provider_credentials
      (organization_id, type, name, issued_on, expires_on, created_by)
      VALUES (88031, 'credential', 'Bad dates', DATE '2026-05-02', DATE '2026-05-01', 'aaaaaaaa-0000-0000-0000-000000000031')$q$
  ) LIKE '23514%';

INSERT INTO proof (label, ok)
SELECT 'other org cannot update this row',
  pg_temp.do_as(
    'bbbbbbbb-0000-0000-0000-000000000031',
    $q$UPDATE public.provider_credentials SET name = 'Stolen' WHERE id = '11111111-1111-1111-1111-111111111111'$q$
  ) = 'ok:0';

INSERT INTO proof (label, ok)
SELECT 'platform admin cannot insert',
  pg_temp.do_as(
    'cccccccc-0000-0000-0000-000000000031',
    $q$INSERT INTO public.provider_credentials
      (organization_id, type, name, created_by)
      VALUES (88031, 'credential', 'God write', 'cccccccc-0000-0000-0000-000000000031')$q$
  ) LIKE '42501%';

INSERT INTO proof (label, ok)
SELECT 'second tech cannot edit the first tech row',
  pg_temp.do_as(
    'aaaaaaaa-0000-0000-0000-000000000033',
    $q$UPDATE public.provider_credentials SET name = 'Hijack' WHERE id = '22222222-2222-2222-2222-222222222222'$q$
  ) = 'ok:0';

-- A hidden row and an unlisted-org row, inserted as the owner / superuser.
INSERT INTO proof (label, ok)
SELECT 'owner inserts a hidden credential',
  pg_temp.do_as(
    'aaaaaaaa-0000-0000-0000-000000000031',
    $q$INSERT INTO public.provider_credentials
      (id, organization_id, type, name, credential_number, visible_to_team, visible_to_customers, visible_to_public, created_by)
      VALUES (
        '33333333-3333-3333-3333-333333333333', 88031, 'credential', 'Private note', 'SECRET-HIDE', false, false, false,
        'aaaaaaaa-0000-0000-0000-000000000031'
      )$q$
  ) = 'ok:1';

INSERT INTO public.provider_credentials
  (id, organization_id, type, name, credential_number, visible_to_public, created_by)
VALUES
  ('44444444-4444-4444-4444-444444444444', 88033, 'certificate', 'Unlisted cert', 'SECRET-UNLISTED', true,
   'aaaaaaaa-0000-0000-0000-000000000031'),
  ('55555555-5555-5555-5555-555555555555', 88034, 'certificate', 'Clinic cert', 'SECRET-CLINIC', true,
   'aaaaaaaa-0000-0000-0000-000000000031'),
  ('66666666-6666-6666-6666-666666666666', 88035, 'certificate', 'Legacy service cert', 'SECRET-LEGACY', true,
   'aaaaaaaa-0000-0000-0000-000000000031'),
  ('77770000-0000-4000-8000-000000000037', 88037, 'certificate', 'Inactive cert', 'SECRET-INACTIVE', true,
   'aaaaaaaa-0000-0000-0000-000000000031');

INSERT INTO proof (label, ok) VALUES
  ('owning tech sees only their own table row', pg_temp.count_as('aaaaaaaa-0000-0000-0000-000000000032') = 1),
  ('other org sees no credential rows', pg_temp.count_as('bbbbbbbb-0000-0000-0000-000000000031') = 0),
  ('platform admin does not read the private table', pg_temp.count_as('cccccccc-0000-0000-0000-000000000031') = 0),
  ('stranger sees no credential rows', pg_temp.count_as('dddddddd-0000-0000-0000-000000000099') = 0);

INSERT INTO proof (label, ok)
SELECT 'anon cannot select the table',
  pg_temp.do_as('aaaaaaaa-0000-0000-0000-000000000031', 'SELECT 1') IS NOT NULL
  AND NOT has_table_privilege('anon', 'public.provider_credentials', 'SELECT');

DO $$
DECLARE
  msg text;
BEGIN
  EXECUTE 'SET ROLE anon';
  BEGIN
    PERFORM 1 FROM public.provider_credentials;
    RAISE EXCEPTION 'anon select should have failed';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
  EXECUTE 'RESET ROLE';
  SELECT pg_temp.public_blob(88031) INTO msg;
  IF position('SECRET' in msg) > 0 THEN
    RAISE EXCEPTION 'public projection leaked a number: %', msg;
  END IF;
  IF position('Laser safety' in msg) = 0 OR position('State license' in msg) = 0 THEN
    RAISE EXCEPTION 'public rows missing: %', msg;
  END IF;
  IF position('Private note' in msg) > 0 THEN
    RAISE EXCEPTION 'hidden row was public: %', msg;
  END IF;
  IF position('true' in msg) = 0 THEN
    RAISE EXCEPTION 'expected an expired flag: %', msg;
  END IF;
  IF pg_temp.public_blob(88033) <> '' THEN
    RAISE EXCEPTION 'unlisted org leaked: %', pg_temp.public_blob(88033);
  END IF;
  IF pg_temp.public_blob(88034) <> '' THEN
    RAISE EXCEPTION 'clinic leaked: %', pg_temp.public_blob(88034);
  END IF;
  IF pg_temp.public_blob(88037) <> '' THEN
    RAISE EXCEPTION 'inactive org leaked: %', pg_temp.public_blob(88037);
  END IF;
  IF position('Legacy service cert' in pg_temp.public_blob(88035)) = 0
     OR position('SECRET' in pg_temp.public_blob(88035)) > 0 THEN
    RAISE EXCEPTION 'legacy service org projection: %', pg_temp.public_blob(88035);
  END IF;
END $$;

INSERT INTO proof (label, ok) VALUES
  ('public verified count omits the expired license', (
    SELECT public_count = 1 FROM public.provider_credential_public_counts(ARRAY[88031]::bigint[])
  )),
  ('unlisted org has no public count', (
    SELECT count(*) = 0 FROM public.provider_credential_public_counts(ARRAY[88033]::bigint[])
  )),
  ('clinic has no public count', (
    SELECT count(*) = 0 FROM public.provider_credential_public_counts(ARRAY[88034]::bigint[])
  )),
  ('legacy service org is counted', (
    SELECT public_count = 1 FROM public.provider_credential_public_counts(ARRAY[88035]::bigint[])
  )),
  ('more than 200 ids returns nothing', (
    SELECT count(*) = 0 FROM public.provider_credential_public_counts(
      (SELECT array_agg(g) FROM generate_series(1, 201) g)
    )
  ));

INSERT INTO proof (label, ok)
SELECT 'owner can attach a member tech',
  pg_temp.do_as(
    'aaaaaaaa-0000-0000-0000-000000000031',
    $q$INSERT INTO public.provider_credentials
      (id, organization_id, user_id, type, name, visible_to_public, created_by)
      VALUES (
        '77777777-7777-7777-7777-777777777777',
        88031,
        'aaaaaaaa-0000-0000-0000-000000000032',
        'credential',
        'Member tech',
        false,
        'aaaaaaaa-0000-0000-0000-000000000031'
      )$q$
  ) = 'ok:1';

-- Visibility matrix. organization_customers links 88031 to client clinic 88036.
INSERT INTO proof (label, ok)
SELECT 'owner inserts the four visibility rows',
  pg_temp.do_as(
    'aaaaaaaa-0000-0000-0000-000000000031',
    $q$INSERT INTO public.provider_credentials
      (id, organization_id, type, name, credential_number, visible_to_team, visible_to_customers, visible_to_public, created_by)
      VALUES
      ('88880000-0000-4000-8000-000000000001', 88031, 'credential', 'Team only', 'SECRET-TEAM', true, false, false, 'aaaaaaaa-0000-0000-0000-000000000031'),
      ('88880000-0000-4000-8000-000000000002', 88031, 'credential', 'Customer only', 'SECRET-CUST', false, true, false, 'aaaaaaaa-0000-0000-0000-000000000031'),
      ('88880000-0000-4000-8000-000000000003', 88031, 'credential', 'Public only', 'SECRET-PUB', false, false, true, 'aaaaaaaa-0000-0000-0000-000000000031'),
      ('88880000-0000-4000-8000-000000000004', 88031, 'credential', 'Nobody else', 'SECRET-NONE', false, false, false, 'aaaaaaaa-0000-0000-0000-000000000031')$q$
  ) = 'ok:4';

CREATE FUNCTION pg_temp.sees(uid text, cred uuid) RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE
  n int := 0;
BEGIN
  PERFORM set_config('request.jwt.claim.sub', uid, true);
  BEGIN
    EXECUTE 'SET LOCAL ROLE authenticated';
    SELECT count(*) INTO n FROM public.provider_credentials WHERE id = cred;
    EXECUTE 'RESET ROLE';
    RETURN n = 1;
  EXCEPTION WHEN OTHERS THEN
    EXECUTE 'RESET ROLE';
    RETURN false;
  END;
END $$;

INSERT INTO proof (label, ok) VALUES
  ('team member does not read the team-only row from the table', NOT pg_temp.sees('aaaaaaaa-0000-0000-0000-000000000032', '88880000-0000-4000-8000-000000000001')),
  ('team member does not see customer-only', NOT pg_temp.sees('aaaaaaaa-0000-0000-0000-000000000032', '88880000-0000-4000-8000-000000000002')),
  ('team member does not see public-only through the table', NOT pg_temp.sees('aaaaaaaa-0000-0000-0000-000000000032', '88880000-0000-4000-8000-000000000003')),
  ('team member does not see a hidden row', NOT pg_temp.sees('aaaaaaaa-0000-0000-0000-000000000032', '88880000-0000-4000-8000-000000000004')),
  ('customer does not read the customer-only row from the table', NOT pg_temp.sees('eeeeeeee-0000-0000-0000-000000000031', '88880000-0000-4000-8000-000000000002')),
  ('customer does not see team-only', NOT pg_temp.sees('eeeeeeee-0000-0000-0000-000000000031', '88880000-0000-4000-8000-000000000001')),
  ('customer does not see public-only through the table', NOT pg_temp.sees('eeeeeeee-0000-0000-0000-000000000031', '88880000-0000-4000-8000-000000000003')),
  ('customer does not see a hidden row', NOT pg_temp.sees('eeeeeeee-0000-0000-0000-000000000031', '88880000-0000-4000-8000-000000000004')),
  ('unrelated user does not see public-only through the table', NOT pg_temp.sees('dddddddd-0000-0000-0000-000000000099', '88880000-0000-4000-8000-000000000003')),
  ('unrelated user does not see team-only', NOT pg_temp.sees('dddddddd-0000-0000-0000-000000000099', '88880000-0000-4000-8000-000000000001')),
  ('unrelated user does not see customer-only', NOT pg_temp.sees('dddddddd-0000-0000-0000-000000000099', '88880000-0000-4000-8000-000000000002')),
  ('unrelated user does not see a hidden row', NOT pg_temp.sees('dddddddd-0000-0000-0000-000000000099', '88880000-0000-4000-8000-000000000004')),
  ('owner sees the hidden row', pg_temp.sees('aaaaaaaa-0000-0000-0000-000000000031', '88880000-0000-4000-8000-000000000004'));

DO $$
DECLARE
  blob text;
BEGIN
  EXECUTE 'SET LOCAL ROLE anon';
  SELECT string_agg(name, ',') INTO blob
  FROM public.provider_credentials_public(88031);
  EXECUTE 'RESET ROLE';
  IF position('Public only' in coalesce(blob, '')) = 0 THEN
    RAISE EXCEPTION 'anon missed the public-only row: %', blob;
  END IF;
  IF position('Team only' in coalesce(blob, '')) > 0
     OR position('Customer only' in coalesce(blob, '')) > 0
     OR position('Nobody else' in coalesce(blob, '')) > 0
     OR position('SECRET' in coalesce(blob, '')) > 0 THEN
    RAISE EXCEPTION 'anon saw a non-public credential or a number: %', blob;
  END IF;
END $$;

CREATE FUNCTION pg_temp.entry_names(uid text, p_org bigint) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  blob text;
BEGIN
  PERFORM set_config('request.jwt.claim.sub', uid, true);
  BEGIN
    EXECUTE 'SET LOCAL ROLE authenticated';
    SELECT string_agg(name, ',') INTO blob FROM public.provider_credentials_entries(p_org);
    EXECUTE 'RESET ROLE';
    RETURN coalesce(blob, '');
  EXCEPTION WHEN OTHERS THEN
    EXECUTE 'RESET ROLE';
    RETURN 'ERR ' || SQLERRM;
  END;
END $$;

INSERT INTO proof (label, ok) VALUES
  ('team entry includes team-only and not the number column',
    position('Team only' in pg_temp.entry_names('aaaaaaaa-0000-0000-0000-000000000032', 88031)) > 0
    AND position('Customer only' in pg_temp.entry_names('aaaaaaaa-0000-0000-0000-000000000032', 88031)) = 0
    AND position('Nobody else' in pg_temp.entry_names('aaaaaaaa-0000-0000-0000-000000000032', 88031)) = 0),
  ('customer entry includes customer-only only',
    position('Customer only' in pg_temp.entry_names('eeeeeeee-0000-0000-0000-000000000031', 88031)) > 0
    AND position('Team only' in pg_temp.entry_names('eeeeeeee-0000-0000-0000-000000000031', 88031)) = 0
    AND position('Nobody else' in pg_temp.entry_names('eeeeeeee-0000-0000-0000-000000000031', 88031)) = 0),
  ('stranger entry is empty', pg_temp.entry_names('dddddddd-0000-0000-0000-000000000099', 88031) = ''),
  ('anon cannot execute the entry function', NOT has_function_privilege('anon', 'public.provider_credentials_entries(bigint)', 'EXECUTE')),
  ('owner table row still has the number', (
    SELECT credential_number = 'SECRET-TEAM'
    FROM public.provider_credentials
    WHERE id = '88880000-0000-4000-8000-000000000001'
  ));

CREATE FUNCTION pg_temp.number_as(uid text, cred uuid) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  n text;
BEGIN
  PERFORM set_config('request.jwt.claim.sub', uid, true);
  BEGIN
    EXECUTE 'SET LOCAL ROLE authenticated';
    SELECT credential_number INTO n FROM public.provider_credentials WHERE id = cred;
    EXECUTE 'RESET ROLE';
    RETURN coalesce(n, '');
  EXCEPTION WHEN OTHERS THEN
    EXECUTE 'RESET ROLE';
    RETURN 'ERR';
  END;
END $$;

INSERT INTO proof (label, ok) VALUES
  ('owner reads the team-only number', pg_temp.number_as('aaaaaaaa-0000-0000-0000-000000000031', '88880000-0000-4000-8000-000000000001') = 'SECRET-TEAM'),
  ('owning tech reads their license number', pg_temp.number_as('aaaaaaaa-0000-0000-0000-000000000032', '22222222-2222-2222-2222-222222222222') = 'SECRET-TECH'),
  ('team member does not receive the team-only number', pg_temp.number_as('aaaaaaaa-0000-0000-0000-000000000032', '88880000-0000-4000-8000-000000000001') = ''),
  ('customer does not receive the customer-only number', pg_temp.number_as('eeeeeeee-0000-0000-0000-000000000031', '88880000-0000-4000-8000-000000000002') = ''),
  ('platform admin reads the entry and not the number',
    position('Private note' in pg_temp.entry_names('cccccccc-0000-0000-0000-000000000031', 88031)) > 0
    AND pg_temp.number_as('cccccccc-0000-0000-0000-000000000031', '33333333-3333-3333-3333-333333333333') = '');

UPDATE public.provider_credentials
SET image_path = '88031/org/88880000-0000-4000-8000-000000000003.png'
WHERE id = '88880000-0000-4000-8000-000000000003';

INSERT INTO storage.objects (bucket_id, name, owner) VALUES (
  'provider-credentials',
  '88031/org/88880000-0000-4000-8000-000000000003.png',
  NULL
);

INSERT INTO proof (label, ok) VALUES
  ('stranger still sees no rows after public credentials exist', pg_temp.count_as('dddddddd-0000-0000-0000-000000000099') = 0);

INSERT INTO proof (label, ok)
SELECT 'owner can read the credential file from storage',
  pg_temp.do_as(
    'aaaaaaaa-0000-0000-0000-000000000031',
    $q$SELECT id FROM storage.objects
      WHERE bucket_id = 'provider-credentials'
        AND name = '88031/org/88880000-0000-4000-8000-000000000003.png'$q$
  ) = 'ok:1';

INSERT INTO proof (label, ok)
SELECT 'team member cannot read a credential file from storage',
  pg_temp.do_as(
    'aaaaaaaa-0000-0000-0000-000000000032',
    $q$SELECT id FROM storage.objects
      WHERE bucket_id = 'provider-credentials'
        AND name = '88031/org/88880000-0000-4000-8000-000000000003.png'$q$
  ) = 'ok:0';

INSERT INTO proof (label, ok)
SELECT 'customer cannot read a credential file from storage',
  pg_temp.do_as(
    'eeeeeeee-0000-0000-0000-000000000031',
    $q$SELECT id FROM storage.objects
      WHERE bucket_id = 'provider-credentials'
        AND name = '88031/org/88880000-0000-4000-8000-000000000003.png'$q$
  ) = 'ok:0';

INSERT INTO proof (label, ok)
SELECT 'stranger cannot read a public credential file from storage',
  pg_temp.do_as(
    'dddddddd-0000-0000-0000-000000000099',
    $q$SELECT id FROM storage.objects
      WHERE bucket_id = 'provider-credentials'
        AND name = '88031/org/88880000-0000-4000-8000-000000000003.png'$q$
  ) = 'ok:0';

-- Storage. Objects are seeded as the superuser. Authenticated members have
-- no INSERT or UPDATE policy, so a direct write is refused.
INSERT INTO storage.objects (bucket_id, name, owner) VALUES
  (
    'provider-credentials',
    '88031/aaaaaaaa-0000-0000-0000-000000000032/22222222-2222-2222-2222-222222222222.pdf',
    'aaaaaaaa-0000-0000-0000-000000000032'
  ),
  (
    'provider-credentials',
    '88031/org/11111111-1111-1111-1111-111111111111.png',
    'aaaaaaaa-0000-0000-0000-000000000031'
  ),
  ('logos', '88031/logo.png', NULL);

INSERT INTO proof (label, ok)
SELECT 'member cannot insert a credential object',
  pg_temp.do_as(
    'aaaaaaaa-0000-0000-0000-000000000031',
    $q$INSERT INTO storage.objects (bucket_id, name, owner) VALUES (
      'provider-credentials',
      '88031/org/99999999-9999-9999-9999-999999999999.png',
      'aaaaaaaa-0000-0000-0000-000000000031'
    )$q$
  ) LIKE '42501%';

INSERT INTO proof (label, ok)
SELECT 'tech cannot insert a credential object',
  pg_temp.do_as(
    'aaaaaaaa-0000-0000-0000-000000000032',
    $q$INSERT INTO storage.objects (bucket_id, name, owner) VALUES (
      'provider-credentials',
      '88031/aaaaaaaa-0000-0000-0000-000000000032/99999999-9999-9999-9999-999999999999.pdf',
      'aaaaaaaa-0000-0000-0000-000000000032'
    )$q$
  ) LIKE '42501%';

INSERT INTO proof (label, ok)
SELECT 'member cannot update a credential object',
  pg_temp.do_as(
    'aaaaaaaa-0000-0000-0000-000000000031',
    $q$UPDATE storage.objects SET owner = auth.uid()
      WHERE bucket_id = 'provider-credentials'
        AND name = '88031/org/11111111-1111-1111-1111-111111111111.png'$q$
  ) = 'ok:0'
  AND EXISTS (
    SELECT 1 FROM storage.objects
    WHERE bucket_id = 'provider-credentials'
      AND name = '88031/org/11111111-1111-1111-1111-111111111111.png'
      AND owner = 'aaaaaaaa-0000-0000-0000-000000000031'
  );

INSERT INTO proof (label, ok) VALUES
  ('no credential object insert policy', NOT EXISTS (
    SELECT 1 FROM pg_policy WHERE polname = 'provider_credentials_object_insert'
  )),
  ('no credential object update policy', NOT EXISTS (
    SELECT 1 FROM pg_policy WHERE polname = 'provider_credentials_object_update'
  )),
  ('credential object select policy remains', EXISTS (
    SELECT 1 FROM pg_policy WHERE polname = 'provider_credentials_object_select'
  )),
  ('credential object delete policy remains', EXISTS (
    SELECT 1 FROM pg_policy WHERE polname = 'provider_credentials_object_delete'
  ));

UPDATE public.provider_credentials
SET image_path = '88031/aaaaaaaa-0000-0000-0000-000000000032/22222222-2222-2222-2222-222222222222.pdf'
WHERE id = '22222222-2222-2222-2222-222222222222';

INSERT INTO proof (label, ok)
SELECT 'tech deletes their credential',
  pg_temp.do_as(
    'aaaaaaaa-0000-0000-0000-000000000032',
    $q$DELETE FROM public.provider_credentials WHERE id = '22222222-2222-2222-2222-222222222222'$q$
  ) = 'ok:1';

-- SQL does not delete the file. The Storage API does that after the row
-- delete succeeds. A direct delete from storage.objects raises 42501.
INSERT INTO proof (label, ok) VALUES
  ('delete leaves the file for the Storage API',
    EXISTS (
      SELECT 1 FROM storage.objects
      WHERE bucket_id = 'provider-credentials'
        AND name = '88031/aaaaaaaa-0000-0000-0000-000000000032/22222222-2222-2222-2222-222222222222.pdf'
    )
    AND EXISTS (SELECT 1 FROM storage.objects WHERE bucket_id = 'logos' AND name = '88031/logo.png')
    AND EXISTS (
      SELECT 1 FROM storage.objects
      WHERE name = '88031/org/11111111-1111-1111-1111-111111111111.png'
    )),
  ('storage.objects is owned by supabase_storage_admin', (
    SELECT r.rolname = 'supabase_storage_admin' AND r.rolsuper IS FALSE
    FROM pg_class c
    JOIN pg_roles r ON r.oid = c.relowner
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'storage' AND c.relname = 'objects'
  )),
  ('storage.buckets is owned by supabase_storage_admin', (
    SELECT r.rolname = 'supabase_storage_admin' AND r.rolsuper IS FALSE
    FROM pg_class c
    JOIN pg_roles r ON r.oid = c.relowner
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'storage' AND c.relname = 'buckets'
  ));

DO $$
BEGIN
  DELETE FROM storage.objects
  WHERE bucket_id = 'provider-credentials'
    AND name = '88031/org/11111111-1111-1111-1111-111111111111.png';
  RAISE EXCEPTION 'direct storage delete should have failed';
EXCEPTION
  WHEN insufficient_privilege THEN
    NULL;
END $$;

DO $$
BEGIN
  ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
  RAISE EXCEPTION 'ALTER TABLE storage.objects should have failed';
EXCEPTION
  WHEN insufficient_privilege THEN
    NULL;
END $$;

DO $$
BEGIN
  DELETE FROM storage.buckets WHERE id = 'provider-credentials';
  RAISE EXCEPTION 'direct bucket delete should have failed';
EXCEPTION
  WHEN insufficient_privilege THEN
    NULL;
END $$;

-- migrator does not own storage, so ALTER TABLE storage.* is refused.
DO $$
BEGIN
  EXECUTE 'SET ROLE migrator';
  BEGIN
    ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
    RAISE EXCEPTION 'migrator altered storage.objects';
  EXCEPTION
    WHEN insufficient_privilege THEN
      NULL;
  END;
  BEGIN
    ALTER TABLE storage.buckets ADD COLUMN qa_probe text;
    RAISE EXCEPTION 'migrator altered storage.buckets';
  EXCEPTION
    WHEN insufficient_privilege THEN
      NULL;
  END;
  EXECUTE 'RESET ROLE';
END $$;

DO $$
DECLARE
  bad text;
BEGIN
  SELECT string_agg(label, ', ') INTO bad FROM proof WHERE NOT ok;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL %', bad;
  END IF;
END $$;

SET ROLE supabase_storage_admin;
\ir ../migrations/20261129_000979_provider_credentials_rollback.sql
\ir ../migrations/20261129_000979_provider_credentials_rollback.sql
RESET ROLE;

DO $$ BEGIN
  IF to_regclass('public.provider_credentials') IS NOT NULL THEN
    RAISE EXCEPTION 'rollback left provider_credentials';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
             WHERE t.typname = 'provider_credential_type' AND n.nspname = 'public') THEN
    RAISE EXCEPTION 'rollback left the enum';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM storage.buckets WHERE id = 'provider-credentials' AND public = false) THEN
    RAISE EXCEPTION 'rollback removed the provider-credentials bucket';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM storage.buckets WHERE id = 'logos' AND public = true) THEN
    RAISE EXCEPTION 'rollback touched the logos bucket';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policy WHERE polname LIKE 'provider_credentials%') THEN
    RAISE EXCEPTION 'rollback left a policy';
  END IF;
END $$;

SELECT 'PASS provider_credentials' AS status;
