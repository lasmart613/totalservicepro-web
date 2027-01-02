-- Local proof for 20261218_000984_directory_step2_blank_fax.sql and its rollback.
-- Empty Postgres scratch database only (never production, never the live project).
-- Synthetic ids 98401 and up. Does not use orgs 4, 153, 154, 1005, 2616, 5509,
-- 5515, 5516, 5517.
--
-- There is no base schema in this repo (web/schema.sql is empty). This proof
-- builds the tables and helpers directory_registration_step2 calls, installs
-- the 000976 body from the rollback file, then applies 000984. Every org and
-- registration row is created inside a transaction that rolls back.
--
-- directory_find_duplicate is a stub that returns NULL. The fax write happens
-- before that call. directory_clean_text and fax_phone_ok are the real
-- functions, so the stored fax is the production value. fax_phone_ok stays
-- revoked from anon and authenticated (000983 is not part of this proof).
-- Step 2 is SECURITY DEFINER, so the fax check runs as the function owner.
--
--   createdb directory_step2_blank_fax_proof
--   psql "postgresql:///directory_step2_blank_fax_proof" -v ON_ERROR_STOP=1 \
--     -f web/supabase/tests/20261218_directory_step2_blank_fax.sql
--   dropdb directory_step2_blank_fax_proof
\set ON_ERROR_STOP on

DO $$ BEGIN
  IF current_database() <> 'directory_step2_blank_fax_proof' THEN
    RAISE EXCEPTION 'refusing to run on database %', current_database();
  END IF;
  IF to_regclass('public.organizations') IS NOT NULL THEN
    RAISE EXCEPTION 'refusing to run: public.organizations already exists';
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
END $$;

GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;

CREATE TABLE public.organizations (
  id bigint PRIMARY KEY,
  name text,
  email text,
  contact_name text,
  phone text,
  alt_phone text,
  fax text,
  website text,
  address text,
  address_line2 text,
  city text,
  state text,
  zip text,
  description text,
  services_offered text,
  years_in_business integer,
  num_techs integer,
  num_locations integer,
  supported_brands text[],
  service_territories text[],
  specialties text[],
  is_active boolean,
  list_in_directory boolean,
  is_premium boolean,
  updated_at timestamptz
);

CREATE TABLE public.directory_registrations (
  id uuid PRIMARY KEY,
  organization_id bigint,
  step integer NOT NULL,
  status text NOT NULL,
  created_at timestamptz NOT NULL,
  completed_at timestamptz,
  matched_organization_id bigint,
  name_norm text,
  details jsonb
);

CREATE TABLE public.directory_form_tickets (
  nonce uuid PRIMARY KEY,
  used_at timestamptz NOT NULL
);

CREATE OR REPLACE FUNCTION public.directory_clean_text(p text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT pg_catalog.btrim(pg_catalog.regexp_replace(
    normalize(coalesce(p, ''), NFKC),
    '[\u0001-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]', '', 'g'))
$$;

CREATE OR REPLACE FUNCTION public.fax_phone_ok(p text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT p IS NULL
    OR (
      p = btrim(p)
      AND p <> ''
      AND char_length(p) <= 50
      AND char_length(pg_catalog.regexp_replace(p, '[^0-9]', '', 'g')) BETWEEN 7 AND 20
      AND p ~* '^[0-9+().[:space:]-]+([[:space:]]*(x|ext\.?)[[:space:]]*[0-9]{1,6})?$'
    );
$$;

REVOKE ALL ON FUNCTION public.fax_phone_ok(text) FROM PUBLIC, anon, authenticated;

ALTER TABLE public.organizations
  ADD CONSTRAINT organizations_fax_phone_ok CHECK (public.fax_phone_ok(fax));

CREATE OR REPLACE FUNCTION public.directory_norm_host(p text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT nullif(pg_catalog.regexp_replace(
    pg_catalog.regexp_replace(
      pg_catalog.lower(pg_catalog.btrim(coalesce(p, ''))),
      '^([a-z][a-z0-9+.-]*://)?([^@/]*@)?(www\.)?', ''),
    '[:/?#].*$', ''), '')
$$;

CREATE OR REPLACE FUNCTION public.directory_norm_phone(p text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT CASE WHEN char_length(d) >= 10 THEN pg_catalog.right(d, 10) END
  FROM (SELECT pg_catalog.regexp_replace(coalesce(p, ''), '[^0-9]', '', 'g') AS d) x
$$;

-- Stub. Step 2 writes the org fax before it asks about duplicates.
CREATE OR REPLACE FUNCTION public.directory_find_duplicate(
  p_name_norm text, p_host text, p_phone text, p_exclude bigint)
RETURNS bigint
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT NULL::bigint
$$;

-- 000976 body (the bug) plus the service_role grant.
BEGIN;
\ir ../migrations/20261218_000984_directory_step2_blank_fax_rollback.sql
COMMIT;

CREATE FUNCTION public._step2_run(p_org bigint, p_initial_fax text, p_fields jsonb)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_reg uuid := gen_random_uuid();
  v jsonb;
BEGIN
  INSERT INTO public.organizations (
    id, name, is_active, list_in_directory, is_premium, fax
  ) VALUES (
    p_org, 'QA directory step2 ' || p_org::text, false, false, false, p_initial_fax
  );
  INSERT INTO public.directory_registrations (
    id, organization_id, step, status, created_at, name_norm
  ) VALUES (
    v_reg, p_org, 1, 'pending', pg_catalog.clock_timestamp(), 'qa directory step2 ' || p_org::text
  );
  EXECUTE 'SET ROLE service_role';
  v := public.directory_registration_step2(v_reg, coalesce(p_fields, '{}'::jsonb));
  EXECUTE 'RESET ROLE';
  RETURN v;
EXCEPTION
  WHEN OTHERS THEN
    EXECUTE 'RESET ROLE';
    RAISE;
END;
$$;

CREATE PROCEDURE public._step2_expect_23514(p_org bigint, p_initial_fax text, p_fields jsonb)
LANGUAGE plpgsql
AS $$
DECLARE
  v_reg uuid := gen_random_uuid();
BEGIN
  INSERT INTO public.organizations (
    id, name, is_active, list_in_directory, is_premium, fax
  ) VALUES (
    p_org, 'QA directory step2 ' || p_org::text, false, false, false, p_initial_fax
  );
  INSERT INTO public.directory_registrations (
    id, organization_id, step, status, created_at, name_norm
  ) VALUES (
    v_reg, p_org, 1, 'pending', pg_catalog.clock_timestamp(), 'qa directory step2 ' || p_org::text
  );
  EXECUTE 'SET ROLE service_role';
  BEGIN
    PERFORM public.directory_registration_step2(v_reg, coalesce(p_fields, '{}'::jsonb));
    RAISE EXCEPTION 'FAIL expected 23514 organizations_fax_phone_ok for %', p_fields;
  EXCEPTION
    WHEN check_violation THEN
      IF SQLSTATE <> '23514' OR SQLERRM NOT LIKE '%organizations_fax_phone_ok%' THEN
        RAISE EXCEPTION 'FAIL check was % / %', SQLSTATE, SQLERRM;
      END IF;
  END;
  EXECUTE 'RESET ROLE';
  IF (SELECT o.fax FROM public.organizations o WHERE o.id = p_org) IS DISTINCT FROM p_initial_fax THEN
    RAISE EXCEPTION 'FAIL 23514 changed fax for org %', p_org;
  END IF;
EXCEPTION
  WHEN OTHERS THEN
    EXECUTE 'RESET ROLE';
    RAISE;
END;
$$;

-- The 000976 body rejects a missing or blank fax. Invalid fax does not.
BEGIN;
CALL public._step2_expect_23514(98401, NULL, '{"contact_name":"Pat","phone":"555-0100","city":"Phoenix"}'::jsonb);
CALL public._step2_expect_23514(98402, '(555) 999-0100', '{}'::jsonb);
CALL public._step2_expect_23514(98403, NULL, '{"fax":""}'::jsonb);
CALL public._step2_expect_23514(98404, '(555) 999-0100', '{"fax":"   "}'::jsonb);
DO $$
DECLARE
  v jsonb;
  v_fax text;
BEGIN
  v := public._step2_run(98405, NULL, '{"fax":"not-a-fax","phone":"555-0104"}'::jsonb);
  v_fax := (SELECT o.fax FROM public.organizations o WHERE o.id = 98405);
  IF v->>'status' IS DISTINCT FROM 'received'
     OR v_fax IS NOT NULL
     OR (SELECT o.phone FROM public.organizations o WHERE o.id = 98405) IS DISTINCT FROM '555-0104' THEN
    RAISE EXCEPTION 'FAIL pre-fix invalid fax result % fax %', v, v_fax;
  END IF;
  v := public._step2_run(98406, NULL, '{"fax":"(555) 123-4567"}'::jsonb);
  v_fax := (SELECT o.fax FROM public.organizations o WHERE o.id = 98406);
  IF v->>'status' IS DISTINCT FROM 'received' OR v_fax IS DISTINCT FROM '(555) 123-4567' THEN
    RAISE EXCEPTION 'FAIL pre-fix valid fax result % fax %', v, v_fax;
  END IF;
END $$;
ROLLBACK;

DO $$ BEGIN
  RAISE NOTICE 'PASS 000976 body: missing and blank fax are 23514, invalid is dropped, valid is stored';
END $$;

BEGIN;
\ir ../migrations/20261218_000984_directory_step2_blank_fax.sql
COMMIT;

DO $$
DECLARE
  def text := pg_catalog.pg_get_functiondef('public.directory_registration_step2(uuid, jsonb)'::regprocedure);
  secdef boolean;
  cfg text;
  lang text;
BEGIN
  SELECT p.prosecdef, p.proconfig::text, l.lanname
    INTO secdef, cfg, lang
  FROM pg_catalog.pg_proc p
  JOIN pg_catalog.pg_language l ON l.oid = p.prolang
  WHERE p.oid = 'public.directory_registration_step2(uuid, jsonb)'::regprocedure;

  IF pg_catalog.pg_get_function_identity_arguments('public.directory_registration_step2(uuid, jsonb)'::regprocedure)
       IS DISTINCT FROM 'p_registration_id uuid, p_fields jsonb'
     OR NOT secdef
     OR lang IS DISTINCT FROM 'plpgsql'
     OR cfg NOT LIKE '%search_path=%' THEN
    RAISE EXCEPTION 'FAIL signature/security def=% lang=% config=%', secdef, lang, cfg;
  END IF;
  IF position('THEN nullif(pg_catalog.left(public.directory_clean_text(f->>''fax''), 50), '''')' IN def) = 0
     OR position('coalesce(nullif(v_clean->>''fax'', ''''), fax)' IN def) = 0 THEN
    RAISE EXCEPTION 'FAIL fax arm was not rewritten';
  END IF;
  IF position('THEN pg_catalog.left' IN def) > 0
     OR position('coalesce(v_clean->>''fax'', fax)' IN def) > 0
     OR def ~ 'THEN[[:space:]]*''''' THEN
    RAISE EXCEPTION 'FAIL a CASE THEN still yields an empty fax or bare left()';
  END IF;
  IF has_function_privilege('anon', 'public.directory_registration_step2(uuid, jsonb)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.directory_registration_step2(uuid, jsonb)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.directory_registration_step2(uuid, jsonb)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.fax_phone_ok(text)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.fax_phone_ok(text)', 'EXECUTE')
     OR has_function_privilege('service_role', 'public.fax_phone_ok(text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL grants: step2 must be service_role only and fax_phone_ok stays revoked';
  END IF;
  RAISE NOTICE 'PASS 000984 signature, security definer, empty search_path, fax arm, and grants';
END $$;

-- Four cases, plus the NULL / existing-fax split. Rolled back at the end.
BEGIN;
DO $$
DECLARE
  v jsonb;
  v_fax text;
  v_long text := '(555) 123-4567' || repeat('-', 36) || '99999';
  v_reg uuid;
  v_details jsonb;
BEGIN
  IF char_length('(555) 123-4567' || repeat('-', 36)) <> 50 THEN
    RAISE EXCEPTION 'FAIL left-50 fixture is not 50 characters';
  END IF;

  -- 1. Missing fax key. NULL stays NULL. An existing fax stays.
  v := public._step2_run(
    98411, NULL,
    '{"contact_name":"Pat","phone":"555-0100","city":"Phoenix"}'::jsonb);
  v_fax := (SELECT o.fax FROM public.organizations o WHERE o.id = 98411);
  IF v->>'ok' IS DISTINCT FROM 'true' OR v->>'status' IS DISTINCT FROM 'received'
     OR v_fax IS NOT NULL
     OR (SELECT o.phone FROM public.organizations o WHERE o.id = 98411) IS DISTINCT FROM '555-0100'
     OR (SELECT o.city FROM public.organizations o WHERE o.id = 98411) IS DISTINCT FROM 'Phoenix'
     OR (SELECT o.contact_name FROM public.organizations o WHERE o.id = 98411) IS DISTINCT FROM 'Pat'
     OR (SELECT r.step FROM public.directory_registrations r WHERE r.organization_id = 98411) IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'FAIL missing fax on NULL org: % fax %', v, v_fax;
  END IF;

  v := public._step2_run(98412, '(555) 999-0100', '{"phone":"555-0100"}'::jsonb);
  v_fax := (SELECT o.fax FROM public.organizations o WHERE o.id = 98412);
  IF v->>'status' IS DISTINCT FROM 'received' OR v_fax IS DISTINCT FROM '(555) 999-0100' THEN
    RAISE EXCEPTION 'FAIL missing fax cleared an existing fax: %', v_fax;
  END IF;
  RAISE NOTICE 'PASS missing fax key leaves NULL and an existing fax';

  -- 2. Blank and whitespace. Must succeed and must not write ''.
  v := public._step2_run(98413, NULL, '{"fax":"","phone":"555-0101"}'::jsonb);
  v_fax := (SELECT o.fax FROM public.organizations o WHERE o.id = 98413);
  IF v->>'status' IS DISTINCT FROM 'received' OR v_fax IS NOT NULL OR v_fax = ''
     OR (SELECT o.phone FROM public.organizations o WHERE o.id = 98413) IS DISTINCT FROM '555-0101' THEN
    RAISE EXCEPTION 'FAIL blank fax on NULL org: % fax %', v, v_fax;
  END IF;

  v := public._step2_run(98414, '(555) 999-0100', '{"fax":""}'::jsonb);
  v_fax := (SELECT o.fax FROM public.organizations o WHERE o.id = 98414);
  IF v->>'status' IS DISTINCT FROM 'received' OR v_fax IS DISTINCT FROM '(555) 999-0100' OR v_fax = '' THEN
    RAISE EXCEPTION 'FAIL blank fax overwrote an existing fax: %', v_fax;
  END IF;

  v := public._step2_run(98415, NULL, '{"fax":"   "}'::jsonb);
  v_fax := (SELECT o.fax FROM public.organizations o WHERE o.id = 98415);
  IF v->>'status' IS DISTINCT FROM 'received' OR v_fax IS NOT NULL OR v_fax = '' THEN
    RAISE EXCEPTION 'FAIL whitespace fax on NULL org: % fax %', v, v_fax;
  END IF;

  v := public._step2_run(98416, '(555) 999-0100', '{"fax":"   "}'::jsonb);
  v_fax := (SELECT o.fax FROM public.organizations o WHERE o.id = 98416);
  IF v->>'status' IS DISTINCT FROM 'received' OR v_fax IS DISTINCT FROM '(555) 999-0100' OR v_fax = '' THEN
    RAISE EXCEPTION 'FAIL whitespace fax overwrote an existing fax: %', v_fax;
  END IF;
  RAISE NOTICE 'PASS blank and whitespace fax do not write ''''';

  -- 3. Valid fax is stored trimmed, and longer input keeps the left 50.
  v := public._step2_run(98417, NULL, '{"fax":"(555) 123-4567","phone":"555-0103"}'::jsonb);
  v_fax := (SELECT o.fax FROM public.organizations o WHERE o.id = 98417);
  IF v->>'status' IS DISTINCT FROM 'received'
     OR v_fax IS DISTINCT FROM '(555) 123-4567'
     OR NOT public.fax_phone_ok(v_fax) THEN
    RAISE EXCEPTION 'FAIL valid fax was not stored: %', v_fax;
  END IF;

  v := public._step2_run(98418, '(555) 999-0100', '{"fax":"  (555) 123-4567  "}'::jsonb);
  v_fax := (SELECT o.fax FROM public.organizations o WHERE o.id = 98418);
  IF v->>'status' IS DISTINCT FROM 'received' OR v_fax IS DISTINCT FROM '(555) 123-4567' THEN
    RAISE EXCEPTION 'FAIL valid fax was not trimmed: %', v_fax;
  END IF;

  v := public._step2_run(98419, NULL, jsonb_build_object('fax', v_long));
  v_fax := (SELECT o.fax FROM public.organizations o WHERE o.id = 98419);
  IF v->>'status' IS DISTINCT FROM 'received'
     OR v_fax IS DISTINCT FROM pg_catalog.left(public.directory_clean_text(v_long), 50)
     OR char_length(v_fax) IS DISTINCT FROM 50
     OR NOT public.fax_phone_ok(v_fax)
     OR position('99999' IN v_fax) > 0 THEN
    RAISE EXCEPTION 'FAIL left-50 fax: %', v_fax;
  END IF;
  RAISE NOTICE 'PASS valid fax is stored trimmed and left-50';

  -- 4. Invalid fax does not violate the check and is not stored.
  v := public._step2_run(98420, NULL, '{"fax":"not-a-fax","phone":"555-0104"}'::jsonb);
  v_fax := (SELECT o.fax FROM public.organizations o WHERE o.id = 98420);
  IF v->>'status' IS DISTINCT FROM 'received'
     OR v_fax IS NOT NULL
     OR v_fax = 'not-a-fax'
     OR (SELECT o.phone FROM public.organizations o WHERE o.id = 98420) IS DISTINCT FROM '555-0104' THEN
    RAISE EXCEPTION 'FAIL invalid fax on NULL org: % fax %', v, v_fax;
  END IF;

  v := public._step2_run(98421, '(555) 999-0100', '{"fax":"not-a-fax","phone":"555-0105"}'::jsonb);
  v_fax := (SELECT o.fax FROM public.organizations o WHERE o.id = 98421);
  IF v->>'status' IS DISTINCT FROM 'received'
     OR v_fax IS DISTINCT FROM '(555) 999-0100'
     OR v_fax = 'not-a-fax' THEN
    RAISE EXCEPTION 'FAIL invalid fax replaced an existing fax: %', v_fax;
  END IF;
  RAISE NOTICE 'PASS invalid fax is ignored and does not violate organizations_fax_phone_ok';

  -- v_clean itself drops a blank fax (the no-org details path never touches organizations).
  v_reg := gen_random_uuid();
  INSERT INTO public.directory_registrations (id, organization_id, step, status, created_at, name_norm, details)
  VALUES (v_reg, NULL, 1, 'possible_duplicate', pg_catalog.clock_timestamp(), 'qa details blank', '{}'::jsonb);
  EXECUTE 'SET ROLE service_role';
  v := public.directory_registration_step2(v_reg, '{"fax":"","city":"Ojai"}'::jsonb);
  EXECUTE 'RESET ROLE';
  SELECT r.details INTO v_details FROM public.directory_registrations r WHERE r.id = v_reg;
  IF v->>'status' IS DISTINCT FROM 'received'
     OR v_details->>'city' IS DISTINCT FROM 'Ojai'
     OR v_details ? 'fax'
     OR v_details->>'fax' = '' THEN
    RAISE EXCEPTION 'FAIL blank fax landed in details: %', v_details;
  END IF;

  v_reg := gen_random_uuid();
  INSERT INTO public.directory_registrations (id, organization_id, step, status, created_at, name_norm)
  VALUES (v_reg, NULL, 1, 'possible_duplicate', pg_catalog.clock_timestamp(), 'qa details missing');
  EXECUTE 'SET ROLE service_role';
  v := public.directory_registration_step2(v_reg, '{"city":"Tucson"}'::jsonb);
  EXECUTE 'RESET ROLE';
  SELECT r.details INTO v_details FROM public.directory_registrations r WHERE r.id = v_reg;
  IF v->>'status' IS DISTINCT FROM 'received'
     OR v_details->>'city' IS DISTINCT FROM 'Tucson'
     OR v_details ? 'fax' THEN
    RAISE EXCEPTION 'FAIL missing fax landed in details: %', v_details;
  END IF;
  RAISE NOTICE 'PASS blank and missing fax are absent from registration details';

  IF EXISTS (SELECT 1 FROM public.organizations WHERE fax = '') THEN
    RAISE EXCEPTION 'FAIL an organization fax is empty';
  END IF;
END $$;
ROLLBACK;

DO $$ BEGIN
  IF (SELECT count(*) FROM public.organizations) <> 0
     OR (SELECT count(*) FROM public.directory_registrations) <> 0 THEN
    RAISE EXCEPTION 'FAIL test org or registration survived the rollback';
  END IF;
  RAISE NOTICE 'PASS test org and registration were rolled back';
END $$;

-- Rollback restores the 000976 body and the 23514 failure.
BEGIN;
\ir ../migrations/20261218_000984_directory_step2_blank_fax_rollback.sql
COMMIT;

DO $$
DECLARE
  def text := pg_catalog.pg_get_functiondef('public.directory_registration_step2(uuid, jsonb)'::regprocedure);
BEGIN
  IF position('THEN pg_catalog.left(public.directory_clean_text(f->>''fax''), 50) END' IN def) = 0
     OR position('fax               = coalesce(v_clean->>''fax'', fax)' IN def) = 0
     OR position('coalesce(nullif(v_clean->>''fax'', ''''), fax)' IN def) > 0 THEN
    RAISE EXCEPTION 'FAIL rollback did not restore the 000976 fax body';
  END IF;
  IF NOT has_function_privilege('service_role', 'public.directory_registration_step2(uuid, jsonb)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.directory_registration_step2(uuid, jsonb)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.directory_registration_step2(uuid, jsonb)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL rollback grants';
  END IF;
END $$;

BEGIN;
CALL public._step2_expect_23514(98431, NULL, '{"fax":""}'::jsonb);
CALL public._step2_expect_23514(98432, NULL, '{"contact_name":"Pat"}'::jsonb);
ROLLBACK;

DO $$ BEGIN
  RAISE NOTICE 'PASS rollback restores the 000976 body and the 23514 failure';
END $$;

-- Re-apply is idempotent.
BEGIN;
\ir ../migrations/20261218_000984_directory_step2_blank_fax.sql
\ir ../migrations/20261218_000984_directory_step2_blank_fax.sql
COMMIT;

BEGIN;
DO $$
DECLARE
  v jsonb;
  v_fax text;
BEGIN
  v := public._step2_run(98441, NULL, '{"fax":"","phone":"555-0101"}'::jsonb);
  v_fax := (SELECT o.fax FROM public.organizations o WHERE o.id = 98441);
  IF v->>'status' IS DISTINCT FROM 'received' OR v_fax IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL re-apply blank fax: % fax %', v, v_fax;
  END IF;
  v := public._step2_run(98442, NULL, '{"fax":"(555) 123-4567"}'::jsonb);
  v_fax := (SELECT o.fax FROM public.organizations o WHERE o.id = 98442);
  IF v->>'status' IS DISTINCT FROM 'received' OR v_fax IS DISTINCT FROM '(555) 123-4567' THEN
    RAISE EXCEPTION 'FAIL re-apply valid fax: %', v_fax;
  END IF;
  v := public._step2_run(98443, '(555) 999-0100', '{"fax":"not-a-fax"}'::jsonb);
  v_fax := (SELECT o.fax FROM public.organizations o WHERE o.id = 98443);
  IF v->>'status' IS DISTINCT FROM 'received' OR v_fax IS DISTINCT FROM '(555) 999-0100' THEN
    RAISE EXCEPTION 'FAIL re-apply invalid fax: %', v_fax;
  END IF;
END $$;
ROLLBACK;

DO $$ BEGIN
  IF (SELECT count(*) FROM public.organizations) <> 0
     OR (SELECT count(*) FROM public.directory_registrations) <> 0 THEN
    RAISE EXCEPTION 'FAIL rows remain after the re-apply proof';
  END IF;
  IF NOT has_function_privilege('service_role', 'public.directory_registration_step2(uuid, jsonb)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.directory_registration_step2(uuid, jsonb)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.directory_registration_step2(uuid, jsonb)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL re-apply grants';
  END IF;
  RAISE NOTICE 'PASS re-apply is idempotent and the test rows were rolled back';
END $$;

SELECT '000984 proof ok' AS status;
