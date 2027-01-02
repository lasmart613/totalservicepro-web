SET LOCAL lock_timeout = '5s';

-- 001020: engineer_invitations SELECT uses the caller's membership role
-- for that org, or the platform-admin check (user_profiles.role = 'admin')
-- scoped to that same org, with an active membership.
--
-- Repo only. Do not apply this file to the live project from the pull request.
-- Rollback: 20270102_001020_invite_select_membership_rollback.sql

DO $$
BEGIN
  IF to_regclass('public.engineer_invitations') IS NULL THEN
    RAISE EXCEPTION '001020 drift: public.engineer_invitations is missing';
  END IF;
  IF to_regclass('public.organization_memberships') IS NULL THEN
    RAISE EXCEPTION '001020 drift: public.organization_memberships is missing';
  END IF;
  IF to_regclass('public.user_profiles') IS NULL THEN
    RAISE EXCEPTION '001020 drift: public.user_profiles is missing';
  END IF;
  IF to_regprocedure('public.is_active_org_member(bigint)') IS NULL THEN
    RAISE EXCEPTION '001020 drift: public.is_active_org_member(bigint) is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM pg_policy pol
    JOIN pg_class c ON c.oid = pol.polrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = 'engineer_invitations'
      AND pol.polname = 'engineer_invitations_select'
  ) THEN
    RAISE EXCEPTION '001020 drift: engineer_invitations_select is missing';
  END IF;
END $$;

DROP POLICY IF EXISTS engineer_invitations_select ON public.engineer_invitations;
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
        AND lower(m.role) = ANY (ARRAY['admin'::text, 'company_admin'::text, 'owner'::text, 'service_manager'::text])
    )
    OR (
      EXISTS (
        SELECT 1
        FROM public.user_profiles p
        WHERE p.id = auth.uid()
          AND p.organization_id = engineer_invitations.organization_id
          AND lower(btrim(COALESCE(p.role, ''::text))) = 'admin'::text
      )
      AND public.is_active_org_member(engineer_invitations.organization_id)
    )
  );

NOTIFY pgrst, 'reload schema';

SELECT '001020 ok' AS status;
