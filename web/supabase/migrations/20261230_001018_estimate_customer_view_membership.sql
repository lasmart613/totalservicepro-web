SET LOCAL lock_timeout = '5s';

-- 001018: customer estimate reads require a current membership.
-- NOT APPLIED by the PR that adds this file. Do not run it against
-- production from that change.
--
-- "Customers can view their estimates" still matches
-- user_profiles.organization_id. 000906 did not rewrite this policy, and
-- no later migration on main replaced it. This file keeps that match and
-- also requires public.is_active_org_member(customer_organization_id).
--
-- customer_action_token stays selectable by authenticated. Signed-in shop
-- pages and user-scoped billing routes still read that column.
--
-- Rollback: 20261230_001018_estimate_customer_view_membership_rollback.sql

DO $$
BEGIN
  IF to_regclass('public.service_estimates') IS NULL THEN
    RAISE EXCEPTION '001018 drift: public.service_estimates is missing';
  END IF;
  IF to_regprocedure('public.is_active_org_member(bigint)') IS NULL THEN
    RAISE EXCEPTION '001018 drift: public.is_active_org_member(bigint) is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_attribute
    WHERE attrelid = 'public.service_estimates'::regclass
      AND attname = 'customer_organization_id'
      AND attnum > 0
      AND NOT attisdropped
  ) THEN
    RAISE EXCEPTION '001018 drift: service_estimates.customer_organization_id is missing';
  END IF;
END $$;

DROP POLICY IF EXISTS "Customers can view their estimates" ON public.service_estimates;
CREATE POLICY "Customers can view their estimates"
  ON public.service_estimates
  FOR SELECT TO authenticated
  USING (
    customer_organization_id IN (
      SELECT organization_id FROM public.user_profiles WHERE id = auth.uid()
    )
    AND public.is_active_org_member(customer_organization_id)
  );

SELECT '001018 ok' AS status;
