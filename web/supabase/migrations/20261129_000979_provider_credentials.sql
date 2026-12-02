-- 000979: certificates, licenses, and credentials for a service company or a tech.
--
-- One row is either the organization's (user_id is null) or one tech's
-- (user_id set). name is required. expires_on must be on or after issued_on
-- when both are set. Each row has three independent visibility flags, all
-- defaulting to true: visible_to_team, visible_to_customers, visible_to_public.
-- Customers are organizations linked in public.organization_customers
-- (service_organization_id = this shop, customer_organization_id = the clinic).
-- A person is a customer when they have a membership on that customer org.
-- Owners, company_admin, and admin of the provider org always see the row.
-- The tech named by user_id always sees their own row. Platform admin reads.
--
-- Writes: an owner / company_admin / admin membership of that org, or the
-- tech named by user_id when they are a member. user_id, when set, must be
-- an active member of that org (a row in organization_memberships). created_by
-- is the signed-in user and does not change. Platform admin (user_profiles.role
-- = admin, the same check as is_admin()) may read and may not write. God routes
-- that use the service role bypass RLS, the same as other tables. The God email
-- allowlist is not copied into SQL.
--
-- Anon has no table privilege. Public reads go through
-- provider_credentials_public (empty search_path), which returns only rows
-- with visible_to_public for a listed, active service company
-- (organizations.type service_company or service). The public function
-- returns id (list key only), name, issuer, type, expires_on, and expired.
-- The number and the file are not in that function. Team members and
-- customers use provider_credentials_entries, which returns the same entry
-- fields and not the number or the file. Direct table SELECT and storage
-- reads are only an org admin or the named tech. The listed count omits
-- expired rows. Expired rows still appear in the public list as expired.
--
-- Images live in the private bucket provider-credentials. Signed URLs only.
-- Path is {orgId}/org/{uuid}.{ext} or {orgId}/{userUuid}/{uuid}.{ext}.
-- PNG, JPEG, WebP, and PDF. 5 MB.
-- A row delete, an image_path clear, or a file replace does not delete the
-- object in SQL. The app removes that file with the Storage API after the
-- row write succeeds. An organization delete cascades these rows and leaves
-- the files. Remove those leftovers with
-- web/scripts/purge-orphaned-provider-credentials.mjs (dry-run unless --apply).
-- Do not delete rows in storage.objects or storage.buckets from SQL.
-- Production raises 42501. Authenticated users may read and delete objects
-- in this bucket. They may not insert or update them. Uploads go through
-- the server route, which writes with the service role.
--
-- Not applied by this pull request. Apply as one transaction:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -1 \
--     -f web/supabase/migrations/20261129_000979_provider_credentials.sql
-- Rollback: 20261129_000979_provider_credentials_rollback.sql
--
-- Safe to re-run. Does not update organization rows.

SET lock_timeout = '5s';

DO $$
BEGIN
  IF to_regprocedure('auth.uid()') IS NULL THEN
    RAISE EXCEPTION '000979 drift: auth.uid() is missing';
  END IF;
  IF to_regprocedure('public.auth_member_of_org(bigint)') IS NULL THEN
    RAISE EXCEPTION '000979 drift: public.auth_member_of_org(bigint) is missing';
  END IF;
  IF to_regprocedure('storage.foldername(text)') IS NULL THEN
    RAISE EXCEPTION '000979 drift: storage.foldername(text) is missing';
  END IF;
  IF to_regclass('public.organizations') IS NULL
     OR to_regclass('public.organization_memberships') IS NULL
     OR to_regclass('public.organization_customers') IS NULL
     OR to_regclass('public.user_profiles') IS NULL
     OR to_regclass('storage.buckets') IS NULL
     OR to_regclass('storage.objects') IS NULL THEN
    RAISE EXCEPTION '000979 drift: organizations, memberships, customers, user_profiles, or storage is missing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon')
     OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated')
     OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    RAISE EXCEPTION '000979 drift: anon, authenticated, or service_role is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_attribute
    WHERE attrelid = 'public.organizations'::regclass AND attname = 'type' AND NOT attisdropped
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_attribute
    WHERE attrelid = 'public.organizations'::regclass AND attname = 'list_in_directory' AND NOT attisdropped
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_attribute
    WHERE attrelid = 'public.organizations'::regclass AND attname = 'is_active' AND NOT attisdropped
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_attribute
    WHERE attrelid = 'public.user_profiles'::regclass AND attname = 'role' AND NOT attisdropped
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_attribute
    WHERE attrelid = 'public.organization_memberships'::regclass AND attname = 'role' AND NOT attisdropped
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_attribute
    WHERE attrelid = 'public.organization_customers'::regclass AND attname = 'service_organization_id' AND NOT attisdropped
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_attribute
    WHERE attrelid = 'public.organization_customers'::regclass AND attname = 'customer_organization_id' AND NOT attisdropped
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_attribute
    WHERE attrelid = 'storage.objects'::regclass AND attname = 'owner' AND NOT attisdropped
  ) THEN
    RAISE EXCEPTION '000979 drift: a required column is missing';
  END IF;
  IF to_regclass('public.provider_credentials') IS NOT NULL
     AND coalesce(pg_catalog.obj_description(to_regclass('public.provider_credentials'), 'pg_class'), '') NOT LIKE '000979:%' THEN
    RAISE EXCEPTION '000979 drift: public.provider_credentials exists and was not created by 000979';
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
                 WHERE t.typname = 'provider_credential_type' AND n.nspname = 'public') THEN
    CREATE TYPE public.provider_credential_type AS ENUM ('certificate', 'license', 'credential');
  END IF;
END $$;

DO $$
DECLARE
  labels text;
BEGIN
  SELECT string_agg(e.enumlabel, ',' ORDER BY e.enumsortorder) INTO labels
  FROM pg_enum e
  JOIN pg_type t ON t.oid = e.enumtypid
  JOIN pg_namespace n ON n.oid = t.typnamespace
  WHERE t.typname = 'provider_credential_type' AND n.nspname = 'public';
  IF labels IS DISTINCT FROM 'certificate,license,credential' THEN
    RAISE EXCEPTION '000979 drift: provider_credential_type labels are %', labels;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.provider_credential_image_path_ok(
  p_path text,
  p_org bigint,
  p_user uuid
) RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE
    WHEN p_path IS NULL THEN true
    WHEN p_org IS NULL OR p_org <= 0 THEN false
    WHEN position('..' in p_path) > 0 THEN false
    WHEN p_path ~ '\\' THEN false
    WHEN substring(p_path from 1 for 1) = '/' THEN false
    WHEN p_path !~ '^[1-9][0-9]{0,17}/(org|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpg|webp|pdf)$' THEN false
    WHEN pg_catalog.split_part(p_path, '/', 1) <> p_org::text THEN false
    WHEN pg_catalog.split_part(p_path, '/', 2) <> CASE
      WHEN p_user IS NULL THEN 'org'
      ELSE pg_catalog.lower(p_user::text)
    END THEN false
    ELSE true
  END;
$$;

COMMENT ON FUNCTION public.provider_credential_image_path_ok(text, bigint, uuid) IS
  '000979: image_path is null, or {orgId}/org/{uuid}.ext, or {orgId}/{userUuid}/{uuid}.ext. No dot-dot.';

REVOKE ALL ON FUNCTION public.provider_credential_image_path_ok(text, bigint, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.provider_credential_image_path_ok(text, bigint, uuid) TO authenticated, service_role;

CREATE TABLE IF NOT EXISTS public.provider_credentials (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id bigint NOT NULL REFERENCES public.organizations (id) ON DELETE CASCADE,
  user_id uuid,
  type public.provider_credential_type NOT NULL,
  name text NOT NULL,
  issuer text,
  credential_number text,
  issued_on date,
  expires_on date,
  image_path text,
  visible_to_team boolean NOT NULL DEFAULT true,
  visible_to_customers boolean NOT NULL DEFAULT true,
  visible_to_public boolean NOT NULL DEFAULT true,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT provider_credentials_name_len CHECK (char_length(btrim(name)) BETWEEN 1 AND 200),
  CONSTRAINT provider_credentials_issuer_len CHECK (issuer IS NULL OR char_length(issuer) <= 200),
  CONSTRAINT provider_credentials_number_len CHECK (credential_number IS NULL OR char_length(credential_number) <= 80),
  CONSTRAINT provider_credentials_expires_on CHECK (
    expires_on IS NULL OR issued_on IS NULL OR expires_on >= issued_on
  ),
  CONSTRAINT provider_credentials_image_path_ok CHECK (
    public.provider_credential_image_path_ok(image_path, organization_id, user_id)
  )
);

COMMENT ON TABLE public.provider_credentials IS
  '000979: certificate, license, or credential for an organization (user_id null) or one tech (user_id set). The number and image_path are not public.';

CREATE INDEX IF NOT EXISTS provider_credentials_org_idx
  ON public.provider_credentials (organization_id);
CREATE INDEX IF NOT EXISTS provider_credentials_user_idx
  ON public.provider_credentials (organization_id, user_id);
CREATE INDEX IF NOT EXISTS provider_credentials_public_idx
  ON public.provider_credentials (organization_id)
  WHERE visible_to_public;

CREATE OR REPLACE FUNCTION public.provider_credential_is_org_admin(p_org bigint)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT auth.uid() IS NOT NULL
    AND p_org IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM public.organization_memberships m
      WHERE m.user_id = auth.uid()
        AND m.organization_id = p_org
        AND pg_catalog.lower(pg_catalog.btrim(CASE WHEN m.role IS NULL THEN '' ELSE m.role END))
            IN ('owner', 'company_admin', 'admin')
    );
$$;

COMMENT ON FUNCTION public.provider_credential_is_org_admin(bigint) IS
  '000979: owner, company_admin, or admin membership on this org. Not user_profiles.role and not a platform admin.';

REVOKE ALL ON FUNCTION public.provider_credential_is_org_admin(bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.provider_credential_is_org_admin(bigint) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.provider_credential_is_platform_admin()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT auth.uid() IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM public.user_profiles p
      WHERE p.id = auth.uid()
        AND pg_catalog.lower(pg_catalog.btrim(CASE WHEN p.role IS NULL THEN '' ELSE p.role END)) = 'admin'
    );
$$;

COMMENT ON FUNCTION public.provider_credential_is_platform_admin() IS
  '000979: user_profiles.role = admin, the same check as is_admin(). Read only. Not a membership role.';

REVOKE ALL ON FUNCTION public.provider_credential_is_platform_admin() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.provider_credential_is_platform_admin() TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.provider_credential_subject_is_member(p_org bigint, p_user uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT p_user IS NULL
    OR (
      p_org IS NOT NULL
      AND EXISTS (
        SELECT 1
        FROM public.organization_memberships m
        WHERE m.user_id = p_user
          AND m.organization_id = p_org
      )
    );
$$;

COMMENT ON FUNCTION public.provider_credential_subject_is_member(bigint, uuid) IS
  '000979: a null user_id is the organization row. A set user_id must have an organization_memberships row for that org.';

REVOKE ALL ON FUNCTION public.provider_credential_subject_is_member(bigint, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.provider_credential_subject_is_member(bigint, uuid) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.provider_credential_is_customer(p_org bigint)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT auth.uid() IS NOT NULL
    AND p_org IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM public.organization_customers oc
      WHERE oc.service_organization_id = p_org
        AND public.auth_member_of_org(oc.customer_organization_id)
    );
$$;

COMMENT ON FUNCTION public.provider_credential_is_customer(bigint) IS
  '000979: auth.uid() belongs to a customer org linked in organization_customers for this service company.';

REVOKE ALL ON FUNCTION public.provider_credential_is_customer(bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.provider_credential_is_customer(bigint) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.provider_credential_visible(
  p_org bigint,
  p_user uuid,
  p_team boolean,
  p_customers boolean
) RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT public.provider_credential_is_platform_admin()
    OR public.provider_credential_is_org_admin(p_org)
    OR (
      p_user IS NOT NULL
      AND p_user = auth.uid()
      AND public.auth_member_of_org(p_org) IS TRUE
    )
    OR (p_team IS TRUE AND public.auth_member_of_org(p_org) IS TRUE)
    OR (p_customers IS TRUE AND public.provider_credential_is_customer(p_org));
$$;

COMMENT ON FUNCTION public.provider_credential_visible(bigint, uuid, boolean, boolean) IS
  '000979: who may see the entry through provider_credentials_entries. The table SELECT and the file are only an org admin or the named tech.';

REVOKE ALL ON FUNCTION public.provider_credential_visible(bigint, uuid, boolean, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.provider_credential_visible(bigint, uuid, boolean, boolean) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.provider_credentials_before_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  NEW.name := pg_catalog.btrim(NEW.name);
  IF NEW.issuer IS NOT NULL THEN
    NEW.issuer := pg_catalog.btrim(NEW.issuer);
    IF NEW.issuer = '' THEN
      NEW.issuer := NULL;
    END IF;
  END IF;
  IF NEW.credential_number IS NOT NULL THEN
    NEW.credential_number := pg_catalog.btrim(NEW.credential_number);
    IF NEW.credential_number = '' THEN
      NEW.credential_number := NULL;
    END IF;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF auth.uid() IS NOT NULL AND NEW.created_by IS DISTINCT FROM auth.uid() THEN
      RAISE EXCEPTION 'created_by must equal the signed-in user' USING ERRCODE = '42501';
    END IF;
    IF NEW.created_at IS NULL THEN
      NEW.created_at := CURRENT_TIMESTAMP;
    END IF;
  ELSE
    IF NEW.created_by IS DISTINCT FROM OLD.created_by THEN
      RAISE EXCEPTION 'created_by cannot change' USING ERRCODE = '42501';
    END IF;
    IF NEW.organization_id IS DISTINCT FROM OLD.organization_id
       OR NEW.user_id IS DISTINCT FROM OLD.user_id THEN
      RAISE EXCEPTION 'organization_id and user_id cannot change' USING ERRCODE = '42501';
    END IF;
  END IF;
  IF NOT public.provider_credential_subject_is_member(NEW.organization_id, NEW.user_id) THEN
    RAISE EXCEPTION 'user_id must be an active member of the organization' USING ERRCODE = '42501';
  END IF;
  NEW.updated_at := CURRENT_TIMESTAMP;
  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.provider_credentials_before_write() IS
  '000979: trim text, keep created_by equal to the signer on insert, freeze created_by, organization_id, and user_id, and reject a user_id that is not an active member.';

REVOKE ALL ON FUNCTION public.provider_credentials_before_write() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS provider_credentials_before_write ON public.provider_credentials;
CREATE TRIGGER provider_credentials_before_write
  BEFORE INSERT OR UPDATE ON public.provider_credentials
  FOR EACH ROW
  EXECUTE FUNCTION public.provider_credentials_before_write();

-- Files are not deleted from SQL. Production rejects DELETE on storage.objects
-- (42501). The app and web/scripts/purge-orphaned-provider-credentials.mjs
-- remove objects through the Storage API.

ALTER TABLE public.provider_credentials ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS provider_credentials_select ON public.provider_credentials;
CREATE POLICY provider_credentials_select ON public.provider_credentials
  FOR SELECT TO authenticated
  USING (
    public.provider_credential_is_org_admin(organization_id)
    OR (
      user_id IS NOT NULL
      AND user_id = auth.uid()
      AND public.auth_member_of_org(organization_id)
    )
  );

DROP POLICY IF EXISTS provider_credentials_insert ON public.provider_credentials;
CREATE POLICY provider_credentials_insert ON public.provider_credentials
  FOR INSERT TO authenticated
  WITH CHECK (
    created_by = auth.uid()
    AND public.provider_credential_subject_is_member(organization_id, user_id)
    AND (
      public.provider_credential_is_org_admin(organization_id)
      OR (
        user_id IS NOT NULL
        AND user_id = auth.uid()
        AND public.auth_member_of_org(organization_id)
      )
    )
  );

DROP POLICY IF EXISTS provider_credentials_update ON public.provider_credentials;
CREATE POLICY provider_credentials_update ON public.provider_credentials
  FOR UPDATE TO authenticated
  USING (
    public.provider_credential_is_org_admin(organization_id)
    OR (
      user_id IS NOT NULL
      AND user_id = auth.uid()
      AND public.auth_member_of_org(organization_id)
    )
  )
  WITH CHECK (
    public.provider_credential_subject_is_member(organization_id, user_id)
    AND (
      public.provider_credential_is_org_admin(organization_id)
      OR (
        user_id IS NOT NULL
        AND user_id = auth.uid()
        AND public.auth_member_of_org(organization_id)
      )
    )
  );

DROP POLICY IF EXISTS provider_credentials_delete ON public.provider_credentials;
CREATE POLICY provider_credentials_delete ON public.provider_credentials
  FOR DELETE TO authenticated
  USING (
    public.provider_credential_is_org_admin(organization_id)
    OR (
      user_id IS NOT NULL
      AND user_id = auth.uid()
      AND public.auth_member_of_org(organization_id)
    )
  );

REVOKE ALL ON TABLE public.provider_credentials FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.provider_credentials TO authenticated;
GRANT ALL ON TABLE public.provider_credentials TO service_role;

CREATE OR REPLACE FUNCTION public.provider_credentials_public(p_org bigint)
RETURNS TABLE (
  id uuid,
  name text,
  issuer text,
  type text,
  expires_on date,
  expired boolean
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT
    c.id,
    c.name,
    c.issuer,
    c.type::text,
    c.expires_on,
    (c.expires_on IS NOT NULL AND c.expires_on < CURRENT_DATE)
  FROM public.provider_credentials c
  WHERE c.organization_id = p_org
    AND c.visible_to_public IS TRUE
    AND EXISTS (
      SELECT 1
      FROM public.organizations o
      WHERE o.id = p_org
        AND o.list_in_directory IS TRUE
        AND o.is_active IS DISTINCT FROM false
        AND pg_catalog.lower(pg_catalog.btrim(CASE WHEN o.type IS NULL THEN '' ELSE o.type END))
            IN ('service_company', 'service')
    )
  ORDER BY c.type::text, c.name, c.expires_on;
$$;

COMMENT ON FUNCTION public.provider_credentials_public(bigint) IS
  '000979: public directory fields for one listed service company. id is the list key. Name, issuer, type, expires_on, and whether it is past. The number and the file are not returned.';

REVOKE ALL ON FUNCTION public.provider_credentials_public(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.provider_credentials_public(bigint) TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.provider_credentials_entries(p_org bigint)
RETURNS TABLE (
  id uuid,
  name text,
  issuer text,
  type text,
  expires_on date,
  expired boolean
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT
    c.id,
    c.name,
    c.issuer,
    c.type::text,
    c.expires_on,
    (c.expires_on IS NOT NULL AND c.expires_on < CURRENT_DATE)
  FROM public.provider_credentials c
  WHERE c.organization_id = p_org
    AND public.provider_credential_visible(
      c.organization_id,
      c.user_id,
      c.visible_to_team,
      c.visible_to_customers
    )
  ORDER BY c.type::text, c.name, c.expires_on;
$$;

COMMENT ON FUNCTION public.provider_credentials_entries(bigint) IS
  '000979: entry fields for a team member, a customer, or a platform admin. No number and no file.';

REVOKE ALL ON FUNCTION public.provider_credentials_entries(bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.provider_credentials_entries(bigint) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.provider_credential_public_counts(p_org_ids bigint[])
RETURNS TABLE (
  organization_id bigint,
  public_count integer
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT c.organization_id, count(*)::integer
  FROM public.provider_credentials c
  WHERE c.visible_to_public IS TRUE
    AND (c.expires_on IS NULL OR c.expires_on >= CURRENT_DATE)
    AND p_org_ids IS NOT NULL
    AND pg_catalog.cardinality(p_org_ids) BETWEEN 1 AND 200
    AND c.organization_id = ANY (p_org_ids)
    AND EXISTS (
      SELECT 1
      FROM public.organizations o
      WHERE o.id = c.organization_id
        AND o.list_in_directory IS TRUE
        AND o.is_active IS DISTINCT FROM false
        AND pg_catalog.lower(pg_catalog.btrim(CASE WHEN o.type IS NULL THEN '' ELSE o.type END))
            IN ('service_company', 'service')
    )
  GROUP BY c.organization_id;
$$;

COMMENT ON FUNCTION public.provider_credential_public_counts(bigint[]) IS
  '000979: how many unexpired public credentials a listed service company has. At most 200 ids. No names and no numbers.';

REVOKE ALL ON FUNCTION public.provider_credential_public_counts(bigint[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.provider_credential_public_counts(bigint[]) TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.provider_credential_storage_readable(object_name text)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  parts text[];
  head text;
  org_id bigint;
BEGIN
  IF auth.uid() IS NULL OR object_name IS NULL OR pg_catalog.btrim(object_name) = '' THEN
    RETURN false;
  END IF;
  IF position('..' in object_name) > 0
     OR substring(object_name from 1 for 1) = '/'
     OR object_name ~ '\\' THEN
    RETURN false;
  END IF;
  parts := storage.foldername(object_name);
  IF parts IS NULL OR pg_catalog.cardinality(parts) < 1 THEN
    RETURN false;
  END IF;
  head := parts[1];
  IF head !~ '^[1-9][0-9]{0,17}$' THEN
    RETURN false;
  END IF;
  org_id := head::bigint;
  RETURN EXISTS (
    SELECT 1
    FROM public.provider_credentials c
    WHERE c.image_path = object_name
      AND c.organization_id = org_id
      AND (
        public.provider_credential_is_org_admin(org_id)
        OR (
          c.user_id IS NOT NULL
          AND c.user_id = auth.uid()
          AND public.auth_member_of_org(org_id) IS TRUE
        )
      )
  );
END;
$$;

COMMENT ON FUNCTION public.provider_credential_storage_readable(text) IS
  '000979: only an org admin or the named tech may read the private object. Anon, team, customers, and platform admin may not.';

REVOKE ALL ON FUNCTION public.provider_credential_storage_readable(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.provider_credential_storage_readable(text) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.provider_credential_storage_writable(object_name text)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  uid uuid := auth.uid();
  parts text[];
  head text;
  scope text;
  org_id bigint;
BEGIN
  IF uid IS NULL OR object_name IS NULL OR pg_catalog.btrim(object_name) = '' THEN
    RETURN false;
  END IF;
  IF position('..' in object_name) > 0
     OR substring(object_name from 1 for 1) = '/'
     OR object_name ~ '\\' THEN
    RETURN false;
  END IF;
  IF object_name !~ '^[1-9][0-9]{0,17}/(org|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpg|webp|pdf)$' THEN
    RETURN false;
  END IF;
  parts := storage.foldername(object_name);
  IF parts IS NULL OR pg_catalog.cardinality(parts) <> 2 THEN
    RETURN false;
  END IF;
  head := parts[1];
  scope := parts[2];
  IF head !~ '^[1-9][0-9]{0,17}$' THEN
    RETURN false;
  END IF;
  org_id := head::bigint;
  IF scope = 'org' THEN
    RETURN public.provider_credential_is_org_admin(org_id);
  END IF;
  IF pg_catalog.lower(scope) = pg_catalog.lower(uid::text)
     AND public.auth_member_of_org(org_id) IS TRUE THEN
    RETURN true;
  END IF;
  RETURN public.provider_credential_is_org_admin(org_id);
END;
$$;

COMMENT ON FUNCTION public.provider_credential_storage_writable(text) IS
  '000979: org admins write {orgId}/org/. A tech writes {orgId}/{their user id}/. The first folder is storage.foldername index 1.';

REVOKE ALL ON FUNCTION public.provider_credential_storage_writable(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.provider_credential_storage_writable(text) TO authenticated, service_role;

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'provider-credentials',
  'provider-credentials',
  false,
  5242880,
  ARRAY['image/png', 'image/jpeg', 'image/webp', 'application/pdf']::text[]
)
ON CONFLICT (id) DO UPDATE
SET public = false,
    file_size_limit = 5242880,
    allowed_mime_types = ARRAY['image/png', 'image/jpeg', 'image/webp', 'application/pdf']::text[],
    name = EXCLUDED.name
WHERE storage.buckets.id = 'provider-credentials';

-- storage.objects already has row level security. Do not ALTER TABLE
-- storage.objects: on production the owner is supabase_storage_admin, and
-- postgres is not allowed to.

DROP POLICY IF EXISTS provider_credentials_object_select ON storage.objects;
CREATE POLICY provider_credentials_object_select ON storage.objects
  FOR SELECT TO authenticated
  USING (
    bucket_id = 'provider-credentials'
    AND public.provider_credential_storage_readable(name)
  );

-- No INSERT or UPDATE policy. A member must not upload or replace an object
-- directly; that bypasses the server magic-byte check. DROP removes a policy
-- left by an earlier copy of this migration. DELETE stays, for Storage API
-- remove() after a row change.
DROP POLICY IF EXISTS provider_credentials_object_insert ON storage.objects;
DROP POLICY IF EXISTS provider_credentials_object_update ON storage.objects;

DROP POLICY IF EXISTS provider_credentials_object_delete ON storage.objects;
CREATE POLICY provider_credentials_object_delete ON storage.objects
  FOR DELETE TO authenticated
  USING (
    bucket_id = 'provider-credentials'
    AND public.provider_credential_storage_writable(name)
  );

SELECT '000979 ok' AS status;
