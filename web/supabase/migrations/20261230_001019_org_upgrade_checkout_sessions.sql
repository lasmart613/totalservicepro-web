-- 001019: one row per applied org-upgrade Checkout session.
-- session_id is the primary key, so one payment cannot upgrade two orgs.
-- Confirm, webhook, and sync insert here before writing the paid plan.
-- A later retry for the same org still writes the plan; persist is idempotent.
--
-- RLS is on and there are no policies. anon and authenticated have no
-- grants. service_role is granted DML and bypasses RLS.
--
-- Repo only. Do not apply this file to the live project from the pull request.
-- Rollback: 20261230_001019_org_upgrade_checkout_sessions_rollback.sql

SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF to_regclass('public.organizations') IS NULL THEN
    RAISE EXCEPTION '001019 drift: public.organizations is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'organizations'
      AND column_name = 'id'
      AND data_type = 'bigint'
  ) THEN
    RAISE EXCEPTION '001019 drift: public.organizations.id is not bigint';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.org_upgrade_checkout_sessions (
  session_id text PRIMARY KEY,
  organization_id bigint NOT NULL REFERENCES public.organizations (id) ON DELETE CASCADE,
  user_id uuid,
  applied_at timestamptz NOT NULL DEFAULT pg_catalog.now()
);

COMMENT ON TABLE public.org_upgrade_checkout_sessions IS
  '001019: Checkout sessions claimed for an organization upgrade. session_id is unique. Service role only.';

COMMENT ON COLUMN public.org_upgrade_checkout_sessions.session_id IS
  'Stripe Checkout session id (cs_...). One session is recorded once.';

CREATE INDEX IF NOT EXISTS org_upgrade_checkout_sessions_organization_id_idx
  ON public.org_upgrade_checkout_sessions (organization_id);

ALTER TABLE public.org_upgrade_checkout_sessions ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.org_upgrade_checkout_sessions FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.org_upgrade_checkout_sessions TO service_role;

NOTIFY pgrst, 'reload schema';

SELECT '001019 ok' AS status;
