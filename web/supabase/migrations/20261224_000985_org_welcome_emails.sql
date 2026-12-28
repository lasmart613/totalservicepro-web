-- 000985: Org-type welcome email log and feature-interest clicks.
--
-- org_welcome_emails records one welcome row per organization
-- (UNIQUE organization_id). A dry_run/skipped/failed row may later be
-- upgraded to sent when ORG_WELCOME_EMAIL_ENABLED is turned on. A sent
-- row is never sent again. org_feature_interests records confirmed
-- button clicks from the scanner-safe /welcome/interest POST.
--
-- Both tables are service-role only: RLS enabled, zero anon/authenticated
-- policies, all privileges revoked from anon and authenticated (same
-- pattern as god_email_sends).
--
-- Repo only. Do not apply this file to the live project from the pull request.
-- No customer rows are inserted.
--
-- Rollback: 20261224_000985_org_welcome_emails_rollback.sql

BEGIN;
SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF to_regclass('public.organizations') IS NULL THEN
    RAISE EXCEPTION '000985 drift: public.organizations is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'organizations'
      AND column_name = 'id'
      AND data_type = 'bigint'
  ) THEN
    RAISE EXCEPTION '000985 drift: public.organizations.id is not bigint';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.org_welcome_emails (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id bigint NOT NULL REFERENCES public.organizations(id),
  org_type text NOT NULL,
  recipient_email text NOT NULL,
  trigger text NOT NULL,
  status text NOT NULL,
  skip_reason text,
  resend_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  CONSTRAINT org_welcome_emails_organization_id_key UNIQUE (organization_id)
);

COMMENT ON TABLE public.org_welcome_emails IS
  '000985: one org-type welcome email attempt per organization. Service role only.';

CREATE INDEX IF NOT EXISTS org_welcome_emails_created_idx
  ON public.org_welcome_emails (created_at DESC);

CREATE TABLE IF NOT EXISTS public.org_feature_interests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  welcome_id uuid REFERENCES public.org_welcome_emails(id) ON DELETE CASCADE,
  organization_id bigint NOT NULL REFERENCES public.organizations(id),
  org_type text NOT NULL,
  feature_key text NOT NULL,
  confirmed_at timestamptz NOT NULL DEFAULT now(),
  signed_in_user_id uuid,
  ua_hash text
);

COMMENT ON TABLE public.org_feature_interests IS
  '000985: confirmed welcome-email feature clicks. Service role only.';

CREATE INDEX IF NOT EXISTS org_feature_interests_welcome_confirmed_idx
  ON public.org_feature_interests (welcome_id, confirmed_at ASC);

CREATE INDEX IF NOT EXISTS org_feature_interests_org_idx
  ON public.org_feature_interests (organization_id, confirmed_at DESC);

ALTER TABLE public.org_welcome_emails ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.org_feature_interests ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.org_welcome_emails FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.org_feature_interests FROM PUBLIC, anon, authenticated;

GRANT ALL ON TABLE public.org_welcome_emails TO service_role;
GRANT ALL ON TABLE public.org_feature_interests TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
