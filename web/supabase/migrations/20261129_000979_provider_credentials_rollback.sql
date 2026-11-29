-- Roll back 000979. Drops provider_credentials, its type, the public
-- functions, and the private provider-credentials bucket (including objects).
-- Does not touch other buckets. Safe to re-run.
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -1 \
--     -f web/supabase/migrations/20261129_000979_provider_credentials_rollback.sql

SET lock_timeout = '5s';

DROP TRIGGER IF EXISTS provider_credentials_purge_image ON public.provider_credentials;
DROP TRIGGER IF EXISTS provider_credentials_before_write ON public.provider_credentials;

DROP POLICY IF EXISTS provider_credentials_select ON public.provider_credentials;
DROP POLICY IF EXISTS provider_credentials_insert ON public.provider_credentials;
DROP POLICY IF EXISTS provider_credentials_update ON public.provider_credentials;
DROP POLICY IF EXISTS provider_credentials_delete ON public.provider_credentials;

DROP POLICY IF EXISTS provider_credentials_object_select ON storage.objects;
DROP POLICY IF EXISTS provider_credentials_object_insert ON storage.objects;
DROP POLICY IF EXISTS provider_credentials_object_update ON storage.objects;
DROP POLICY IF EXISTS provider_credentials_object_delete ON storage.objects;

DROP TABLE IF EXISTS public.provider_credentials;

DROP FUNCTION IF EXISTS public.provider_credentials_purge_image();
DROP FUNCTION IF EXISTS public.provider_credentials_before_write();
DROP FUNCTION IF EXISTS public.provider_credentials_public(bigint);
DROP FUNCTION IF EXISTS public.provider_credential_public_counts(bigint[]);
DROP FUNCTION IF EXISTS public.provider_credential_storage_readable(text);
DROP FUNCTION IF EXISTS public.provider_credential_storage_writable(text);
DROP FUNCTION IF EXISTS public.provider_credential_is_platform_admin();
DROP FUNCTION IF EXISTS public.provider_credential_is_org_admin(bigint);
DROP FUNCTION IF EXISTS public.provider_credential_image_path_ok(text, bigint, uuid);

DROP TYPE IF EXISTS public.provider_credential_type;

DELETE FROM storage.objects WHERE bucket_id = 'provider-credentials';
DELETE FROM storage.buckets WHERE id = 'provider-credentials';

SELECT '000979 rollback ok' AS status;
