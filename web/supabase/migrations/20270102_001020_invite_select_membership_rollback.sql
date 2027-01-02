SET LOCAL lock_timeout = '5s';

-- Rollback for 20270102_001020_invite_select_membership.sql.
-- Restores engineer_invitations_select to the 000906 expression.
--
-- Repo only. Do not run against production from the pull request.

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

NOTIFY pgrst, 'reload schema';

SELECT '001020 rollback ok' AS status;
