-- Roll back 000980. Restores provider_credential_subject_is_member to the
-- 000979 body. Does not drop the function: policies and
-- provider_credentials_before_write still call it. Does not change tables,
-- policies, grants, owner, or other functions.
-- Safe to re-run. Roll this back before 000979.
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -1 \
--     -f web/supabase/migrations/20261202_000980_provider_credential_subject_member_caller_rollback.sql

SET lock_timeout = '5s';

DO $$
BEGIN
  IF to_regprocedure('auth.uid()') IS NULL THEN
    RAISE EXCEPTION '000980 rollback: auth.uid() is missing';
  END IF;
  IF to_regprocedure('public.provider_credential_subject_is_member(bigint, uuid)') IS NULL THEN
    RAISE EXCEPTION '000980 rollback: public.provider_credential_subject_is_member(bigint, uuid) is missing';
  END IF;
  IF to_regclass('public.organization_memberships') IS NULL THEN
    RAISE EXCEPTION '000980 rollback: public.organization_memberships is missing';
  END IF;
END $$;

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

SELECT '000980 rollback ok' AS status;
