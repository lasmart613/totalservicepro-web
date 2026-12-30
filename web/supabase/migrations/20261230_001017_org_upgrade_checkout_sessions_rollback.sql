-- Rollback 001017. Drops the applied org-upgrade Checkout session table.
-- Does not change organizations, subscriptions, or stripe_customers.
--
-- Repo only. Do not run against production from the pull request.

SET LOCAL lock_timeout = '5s';

DROP TABLE IF EXISTS public.org_upgrade_checkout_sessions;

NOTIFY pgrst, 'reload schema';

SELECT '001017 rollback ok' AS status;
