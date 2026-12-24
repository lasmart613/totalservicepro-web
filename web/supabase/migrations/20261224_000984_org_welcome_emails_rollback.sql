-- Roll 000984 back. Drops org_feature_interests first (FK to org_welcome_emails),
-- then org_welcome_emails. Safe to re-run.
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -1 \
--     -f web/supabase/migrations/20261224_000984_org_welcome_emails_rollback.sql

SET lock_timeout = '5s';

DROP TABLE IF EXISTS public.org_feature_interests;
DROP TABLE IF EXISTS public.org_welcome_emails;

NOTIFY pgrst, 'reload schema';
