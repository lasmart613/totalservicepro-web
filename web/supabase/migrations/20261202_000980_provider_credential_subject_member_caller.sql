-- 000980: caller gate on provider_credential_subject_is_member.
--
-- 000979 left this SECURITY DEFINER function granted to authenticated with
-- no caller check, so any signed-in user could learn whether any user has a
-- row in organization_memberships for any org. This replaces only that
-- function. 000979 is not edited.
--
-- auth.uid() set: the 000979 membership check runs only when the caller is
-- the subject (auth.uid() = user_id) or an owner, company_admin, or admin of
-- that org. That org-admin check is public.provider_credential_is_org_admin,
-- the same helper 000979 uses for writes. Any other signed-in caller gets
-- false, including when user_id is null.
-- auth.uid() null: the 000979 check is unchanged, so service-role writes and
-- provider_credentials_before_write still accept a real member and an
-- organization row (user_id null).
--
-- Same signature, SECURITY DEFINER, STABLE, empty search_path, owner, and
-- grants (authenticated and service_role; not anon or PUBLIC).
--
-- Not applied by this pull request. Do not apply or merge until Larry has
-- typed okay. Apply as one transaction after 000979:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -1 \
--     -f web/supabase/migrations/20261202_000980_provider_credential_subject_member_caller.sql
-- Rollback: 20261202_000980_provider_credential_subject_member_caller_rollback.sql
--
-- Safe to re-run. Does not change tables, policies, or other functions.

SET lock_timeout = '5s';

DO $$
BEGIN
  IF to_regprocedure('auth.uid()') IS NULL THEN
    RAISE EXCEPTION '000980 drift: auth.uid() is missing';
  END IF;
  IF to_regprocedure('public.provider_credential_is_org_admin(bigint)') IS NULL THEN
    RAISE EXCEPTION '000980 drift: public.provider_credential_is_org_admin(bigint) is missing';
  END IF;
  IF to_regprocedure('public.provider_credential_subject_is_member(bigint, uuid)') IS NULL THEN
    RAISE EXCEPTION '000980 drift: public.provider_credential_subject_is_member(bigint, uuid) is missing';
  END IF;
  IF to_regclass('public.organization_memberships') IS NULL THEN
    RAISE EXCEPTION '000980 drift: public.organization_memberships is missing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon')
     OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated')
     OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    RAISE EXCEPTION '000980 drift: anon, authenticated, or service_role is missing';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.provider_credential_subject_is_member(p_org bigint, p_user uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT CASE
    WHEN auth.uid() IS NULL THEN
      p_user IS NULL
      OR (
        p_org IS NOT NULL
        AND EXISTS (
          SELECT 1
          FROM public.organization_memberships m
          WHERE m.user_id = p_user
            AND m.organization_id = p_org
        )
      )
    WHEN auth.uid() = p_user
      OR public.provider_credential_is_org_admin(p_org) THEN
      p_user IS NULL
      OR (
        p_org IS NOT NULL
        AND EXISTS (
          SELECT 1
          FROM public.organization_memberships m
          WHERE m.user_id = p_user
            AND m.organization_id = p_org
        )
      )
    ELSE false
  END;
$$;

COMMENT ON FUNCTION public.provider_credential_subject_is_member(bigint, uuid) IS
  '000980: null user_id is the organization row. A set user_id must have an organization_memberships row. A signed-in caller gets that answer only for themselves or as owner, company_admin, or admin of that org (provider_credential_is_org_admin). A null auth.uid() keeps the 000979 check for service-role writes.';

REVOKE ALL ON FUNCTION public.provider_credential_subject_is_member(bigint, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.provider_credential_subject_is_member(bigint, uuid) TO authenticated, service_role;

DO $$
DECLARE
  proc oid := to_regprocedure('public.provider_credential_subject_is_member(bigint, uuid)');
  helper oid := to_regprocedure('public.provider_credential_is_org_admin(bigint)');
  cfg text[];
  helper_cfg text[];
BEGIN
  IF proc IS NULL OR helper IS NULL THEN
    RAISE EXCEPTION '000980 drift: function missing after replace';
  END IF;
  SELECT p.proconfig INTO cfg FROM pg_catalog.pg_proc p WHERE p.oid = proc;
  SELECT p.proconfig INTO helper_cfg FROM pg_catalog.pg_proc p WHERE p.oid = helper;
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc p
    WHERE p.oid = proc
      AND p.prosecdef
      AND p.provolatile = 's'
  ) OR cfg IS DISTINCT FROM helper_cfg THEN
    RAISE EXCEPTION '000980 drift: function must stay SECURITY DEFINER, STABLE, and the same empty search_path as provider_credential_is_org_admin (proconfig % vs %)', cfg, helper_cfg;
  END IF;
  IF has_function_privilege('anon', proc, 'EXECUTE')
     OR NOT has_function_privilege('authenticated', proc, 'EXECUTE')
     OR NOT has_function_privilege('service_role', proc, 'EXECUTE') THEN
    RAISE EXCEPTION '000980 drift: grants must stay revoked from anon and granted to authenticated and service_role';
  END IF;
END $$;

SELECT '000980 ok' AS status;
