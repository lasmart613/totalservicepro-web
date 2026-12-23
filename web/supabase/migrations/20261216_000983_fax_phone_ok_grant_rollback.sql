-- Roll 000983 back. Revokes EXECUTE on fax_phone_ok from authenticated,
-- which is the only grant 000983 makes. Signed-in INSERT and UPDATE on fax
-- columns then fail the CHECK again with 42501. anon was not granted.
-- service_role keeps the EXECUTE it already had from 000976. Safe to re-run.
-- No-op if 000976 has already dropped the function.
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -1 \
--     -f web/supabase/migrations/20261216_000983_fax_phone_ok_grant_rollback.sql

SET lock_timeout = '5s';

DO $$
BEGIN
  IF to_regprocedure('public.fax_phone_ok(text)') IS NULL THEN
    RETURN;
  END IF;
  EXECUTE 'REVOKE EXECUTE ON FUNCTION public.fax_phone_ok(text) FROM authenticated';
END $$;

NOTIFY pgrst, 'reload schema';
