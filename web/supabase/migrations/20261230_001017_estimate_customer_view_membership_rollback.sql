SET LOCAL lock_timeout = '5s';

-- Rollback for 20261230_001017_estimate_customer_view_membership.sql.
-- Restores "Customers can view their estimates" to the 20260823 expression:
-- user_profiles.organization_id only. Does not change grants or other policies.

DROP POLICY IF EXISTS "Customers can view their estimates" ON public.service_estimates;
CREATE POLICY "Customers can view their estimates"
  ON public.service_estimates
  FOR SELECT TO authenticated
  USING (
    customer_organization_id IN (
      SELECT organization_id FROM public.user_profiles WHERE id = auth.uid()
    )
  );

SELECT '001017 rollback ok' AS status;
