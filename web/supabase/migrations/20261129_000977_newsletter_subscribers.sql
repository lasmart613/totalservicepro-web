-- 000977: Laser Service Insider newsletter subscribers.
--
-- Opt-in only. This migration does not read, copy, or backfill organizations
-- or users. A row exists only after someone submits the public form and the
-- edge function calls newsletter_subscribe.
--
-- Next free number after open PRs: 000976 is PR #415 (fax / address line 2).
-- No open PR uses 000977.
--
-- Browser never touches these tables. newsletter-subscribe / newsletter-confirm
-- / newsletter-unsubscribe call the functions below with the service role.
--
--   newsletter_subscribe(...)
--     Validates the normalized email, role, and site, then rate-limits
--     per IP hash (5 / 10 minutes, 30 / day) and per email (3 / hour,
--     8 / day). A missing IP uses one shared unknown bucket (64 zero hex
--     digits), the same key the edge function sends when neither
--     cf-connecting-ip nor a valid rightmost x-forwarded-for address is
--     present. Supabase Edge sets x-forwarded-for; the rightmost hop is the
--     one the gateway appended. Pending and unsubscribed
--     addresses are set back to pending with new token hashes so the
--     function can resend the confirm mail. An address that is already
--     confirmed is left unchanged (action 'noop') so the HTTP handler can
--     answer with the same generic body either way.
--   newsletter_confirm(confirm_hash, unsubscribe_hash)
--     Pending, unexpired, both hashes match -> confirmed. Same hashes on an
--     already confirmed row -> already=true (idempotent) and reports
--     welcome_sent_at / audience_synced so a failed welcome or audience
--     write can be retried. Expired, mismatched, or unsubscribed -> no
--     status change.
--   newsletter_unsubscribe(unsubscribe_hash)
--     Marks unsubscribed. A second call with the same hash is already=true.
--   newsletter_set_resend_contact(id, contact_id)
--     Stores the Resend contact id after a confirmed row is added to the
--     audience. Refuses unless the row is confirmed.
--
-- Tokens are SHA-256 hex hashes. The raw token exists only in the edge
-- function and in the email. confirm_token_expires_at is 48 hours, set by
-- the function.
--
-- RLS on, no policies. anon and authenticated have no table privileges, so
-- the Data API cannot read or write. service_role is granted the table
-- (it bypasses RLS on Supabase) and EXECUTE on these functions. The
-- functions are SECURITY DEFINER with an empty search_path so the rate
-- limit and the upsert commit together. FORCE RLS is off on purpose:
-- the definer is the table owner, and FORCE with no owner policy would
-- make the functions see zero rows.
--
-- coalesce() is SQL syntax and stays unqualified on purpose.
-- APPLY ON LIVE SUPABASE only after review. Idempotent for a re-run.
-- Do not apply from this pull request.
--
-- Apply as one transaction so a failure rolls the whole file back and
-- SET LOCAL lock_timeout actually applies:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -1 \
--     -f web/supabase/migrations/20261129_000977_newsletter_subscribers.sql

SET LOCAL lock_timeout = '5s';

DO $$
DECLARE
  v_rel oid := to_regclass('public.newsletter_subscribers');
BEGIN
  -- to_regclass, not a ::regclass cast: a missing table must not fail at parse time.
  IF v_rel IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_attribute
    WHERE attrelid = v_rel
      AND attname = 'resend_contact_id' AND attnum > 0 AND NOT attisdropped
  ) THEN
    RAISE EXCEPTION '000977 drift: public.newsletter_subscribers exists without resend_contact_id';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.newsletter_subscribers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL,
  name text,
  role text,
  source_site text NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  confirm_token text NOT NULL,
  unsubscribe_token text NOT NULL,
  confirm_token_expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  confirmed_at timestamptz,
  unsubscribed_at timestamptz,
  welcome_sent_at timestamptz,
  audience_synced boolean NOT NULL DEFAULT false,
  consent_ip text,
  consent_user_agent text,
  resend_contact_id text,
  CONSTRAINT newsletter_subscribers_email_key UNIQUE (email),
  CONSTRAINT newsletter_subscribers_email_check CHECK (
    email = lower(email)
    AND char_length(email) BETWEEN 6 AND 254
    AND email ~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'
  ),
  CONSTRAINT newsletter_subscribers_name_check CHECK (name IS NULL OR char_length(name) BETWEEN 1 AND 120),
  CONSTRAINT newsletter_subscribers_role_check CHECK (
    role IS NULL OR role IN ('clinic_owner', 'tech', 'biomed', 'other')
  ),
  CONSTRAINT newsletter_subscribers_source_check CHECK (
    source_site IN ('repairplanet', 'medicalrepairnetwork')
  ),
  CONSTRAINT newsletter_subscribers_status_check CHECK (
    status IN ('pending', 'confirmed', 'unsubscribed')
  ),
  CONSTRAINT newsletter_subscribers_confirm_hash_check CHECK (confirm_token ~ '^[0-9a-f]{64}$'),
  CONSTRAINT newsletter_subscribers_unsub_hash_check CHECK (unsubscribe_token ~ '^[0-9a-f]{64}$'),
  CONSTRAINT newsletter_subscribers_confirm_token_key UNIQUE (confirm_token),
  CONSTRAINT newsletter_subscribers_unsubscribe_token_key UNIQUE (unsubscribe_token),
  CONSTRAINT newsletter_subscribers_ip_check CHECK (consent_ip IS NULL OR char_length(consent_ip) BETWEEN 3 AND 64),
  CONSTRAINT newsletter_subscribers_ua_check CHECK (
    consent_user_agent IS NULL OR char_length(consent_user_agent) BETWEEN 1 AND 400
  ),
  CONSTRAINT newsletter_subscribers_resend_id_check CHECK (
    resend_contact_id IS NULL OR char_length(resend_contact_id) BETWEEN 8 AND 80
  )
);

ALTER TABLE public.newsletter_subscribers
  ADD COLUMN IF NOT EXISTS welcome_sent_at timestamptz,
  ADD COLUMN IF NOT EXISTS audience_synced boolean NOT NULL DEFAULT false;

COMMENT ON TABLE public.newsletter_subscribers IS
  '000977: Laser Service Insider opt-in list. Service role and its RPCs only. No org or user backfill.';

COMMENT ON COLUMN public.newsletter_subscribers.email IS
  '000977: stored lowercase. Unique, so the lower(email) key is the column itself.';

COMMENT ON COLUMN public.newsletter_subscribers.confirm_token IS
  '000977: SHA-256 hex of the confirm token. Not the raw token.';

COMMENT ON COLUMN public.newsletter_subscribers.unsubscribe_token IS
  '000977: SHA-256 hex of the unsubscribe token. Not the raw token.';

COMMENT ON COLUMN public.newsletter_subscribers.welcome_sent_at IS
  '000977: set after the welcome email is accepted by Resend. Null means confirm should send it again.';

COMMENT ON COLUMN public.newsletter_subscribers.audience_synced IS
  '000977: true after the address is in the Resend segment. False means confirm should try again.';

CREATE INDEX IF NOT EXISTS newsletter_subscribers_status_idx
  ON public.newsletter_subscribers (status, created_at);

CREATE TABLE IF NOT EXISTS public.newsletter_subscribe_attempts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  key_kind text NOT NULL,
  key_value text NOT NULL,
  taken_at timestamptz NOT NULL,
  CONSTRAINT newsletter_subscribe_attempts_kind_check CHECK (key_kind IN ('ip', 'email')),
  CONSTRAINT newsletter_subscribe_attempts_len CHECK (char_length(key_value) BETWEEN 1 AND 320)
);

COMMENT ON TABLE public.newsletter_subscribe_attempts IS
  '000977: newsletter signup rate-limit slots. IP values are hashes, not raw addresses. Pruned inside newsletter_subscribe.';

CREATE INDEX IF NOT EXISTS newsletter_subscribe_attempts_key_idx
  ON public.newsletter_subscribe_attempts (key_kind, key_value, taken_at);

CREATE INDEX IF NOT EXISTS newsletter_subscribe_attempts_taken_idx
  ON public.newsletter_subscribe_attempts (taken_at);

ALTER TABLE public.newsletter_subscribers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.newsletter_subscribe_attempts ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.newsletter_subscribers FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.newsletter_subscribe_attempts FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.newsletter_subscribers TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.newsletter_subscribe_attempts TO service_role;

REVOKE ALL ON SEQUENCE public.newsletter_subscribe_attempts_id_seq FROM PUBLIC, anon, authenticated;
GRANT USAGE, SELECT ON SEQUENCE public.newsletter_subscribe_attempts_id_seq TO service_role;

CREATE OR REPLACE FUNCTION public.newsletter_subscribe(
  p_email text,
  p_name text,
  p_role text,
  p_source_site text,
  p_confirm_hash text,
  p_unsubscribe_hash text,
  p_confirm_expires_at timestamptz,
  p_ip_hash text,
  p_consent_ip text,
  p_consent_user_agent text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_email text := pg_catalog.lower(pg_catalog.btrim(coalesce(p_email, '')));
  v_name text := nullif(pg_catalog.btrim(coalesce(p_name, '')), '');
  v_role text := nullif(pg_catalog.lower(pg_catalog.btrim(coalesce(p_role, ''))), '');
  v_site text := pg_catalog.lower(pg_catalog.btrim(coalesce(p_source_site, '')));
  v_confirm text := pg_catalog.lower(pg_catalog.btrim(coalesce(p_confirm_hash, '')));
  v_unsub text := pg_catalog.lower(pg_catalog.btrim(coalesce(p_unsubscribe_hash, '')));
  v_ip text := nullif(pg_catalog.lower(pg_catalog.btrim(coalesce(p_ip_hash, ''))), '');
  v_consent_ip text := nullif(pg_catalog.btrim(coalesce(p_consent_ip, '')), '');
  v_ua text := nullif(pg_catalog.btrim(coalesce(p_consent_user_agent, '')), '');
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_row public.newsletter_subscribers%ROWTYPE;
  v_action text;
BEGIN
  PERFORM pg_catalog.set_config('lock_timeout', '5s', true);

  IF v_email !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'
     OR char_length(v_email) NOT BETWEEN 6 AND 254
     OR v_email <> pg_catalog.lower(v_email)
     OR (v_name IS NOT NULL AND char_length(v_name) > 120)
     OR (v_role IS NOT NULL AND v_role NOT IN ('clinic_owner', 'tech', 'biomed', 'other'))
     OR v_site NOT IN ('repairplanet', 'medicalrepairnetwork')
     OR v_confirm !~ '^[0-9a-f]{64}$'
     OR v_unsub !~ '^[0-9a-f]{64}$'
     OR v_confirm = v_unsub
     OR p_confirm_expires_at IS NULL
     OR p_confirm_expires_at <= v_now
     OR p_confirm_expires_at > v_now + interval '7 days'
     OR (v_ip IS NOT NULL AND v_ip !~ '^[0-9a-f]{64}$')
     OR (v_consent_ip IS NOT NULL AND char_length(v_consent_ip) > 64)
     OR (v_ua IS NOT NULL AND char_length(v_ua) > 400) THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'reason', 'invalid');
  END IF;

  DELETE FROM public.newsletter_subscribe_attempts a
  WHERE a.id IN (
    SELECT x.id FROM public.newsletter_subscribe_attempts x
    WHERE x.taken_at <= v_now - interval '2 days'
    ORDER BY x.id
    FOR UPDATE SKIP LOCKED
    LIMIT 500
  );

  -- 64 zeros: the shared bucket for requests with no client IP.
  IF v_ip IS NULL THEN
    v_ip := repeat('0', 64);
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('tsp.news.ip:' || v_ip, 0));
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('tsp.news.email:' || v_email, 0));

  IF (SELECT count(*) FROM public.newsletter_subscribe_attempts
      WHERE key_kind = 'ip' AND key_value = v_ip AND taken_at > v_now - interval '10 minutes') >= 5
     OR (SELECT count(*) FROM public.newsletter_subscribe_attempts
      WHERE key_kind = 'ip' AND key_value = v_ip AND taken_at > v_now - interval '1 day') >= 30 THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'reason', 'rate_limited');
  END IF;

  IF (SELECT count(*) FROM public.newsletter_subscribe_attempts
      WHERE key_kind = 'email' AND key_value = v_email AND taken_at > v_now - interval '1 hour') >= 3
     OR (SELECT count(*) FROM public.newsletter_subscribe_attempts
      WHERE key_kind = 'email' AND key_value = v_email AND taken_at > v_now - interval '1 day') >= 8 THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'reason', 'rate_limited');
  END IF;

  INSERT INTO public.newsletter_subscribe_attempts (key_kind, key_value, taken_at) VALUES ('ip', v_ip, v_now);
  INSERT INTO public.newsletter_subscribe_attempts (key_kind, key_value, taken_at) VALUES ('email', v_email, v_now);

  SELECT * INTO v_row FROM public.newsletter_subscribers WHERE email = v_email FOR UPDATE;

  IF FOUND AND v_row.status = 'confirmed' THEN
    RETURN pg_catalog.jsonb_build_object('ok', true, 'action', 'noop');
  END IF;

  v_action := 'confirm';
  IF NOT FOUND THEN
    INSERT INTO public.newsletter_subscribers (
      email, name, role, source_site, status, confirm_token, unsubscribe_token,
      confirm_token_expires_at, created_at, consent_ip, consent_user_agent
    ) VALUES (
      v_email, v_name, v_role, v_site, 'pending', v_confirm, v_unsub,
      p_confirm_expires_at, v_now, v_consent_ip, v_ua
    );
  ELSE
    UPDATE public.newsletter_subscribers SET
      name = coalesce(v_name, name),
      role = coalesce(v_role, role),
      source_site = v_site,
      status = 'pending',
      confirm_token = v_confirm,
      unsubscribe_token = v_unsub,
      confirm_token_expires_at = p_confirm_expires_at,
      confirmed_at = NULL,
      unsubscribed_at = NULL,
      welcome_sent_at = NULL,
      audience_synced = false,
      consent_ip = v_consent_ip,
      consent_user_agent = v_ua,
      resend_contact_id = NULL
    WHERE id = v_row.id;
  END IF;

  RETURN pg_catalog.jsonb_build_object('ok', true, 'action', v_action);
END;
$$;

CREATE OR REPLACE FUNCTION public.newsletter_confirm(
  p_confirm_hash text,
  p_unsubscribe_hash text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_confirm text := pg_catalog.lower(pg_catalog.btrim(coalesce(p_confirm_hash, '')));
  v_unsub text := pg_catalog.lower(pg_catalog.btrim(coalesce(p_unsubscribe_hash, '')));
  v_row public.newsletter_subscribers%ROWTYPE;
  v_now timestamptz := pg_catalog.clock_timestamp();
BEGIN
  PERFORM pg_catalog.set_config('lock_timeout', '5s', true);
  IF v_confirm !~ '^[0-9a-f]{64}$' OR v_unsub !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'reason', 'invalid');
  END IF;

  SELECT * INTO v_row FROM public.newsletter_subscribers
  WHERE confirm_token = v_confirm FOR UPDATE;

  IF NOT FOUND OR v_row.unsubscribe_token <> v_unsub THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'reason', 'invalid');
  END IF;

  IF v_row.status = 'confirmed' THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', true, 'already', true, 'id', v_row.id, 'email', v_row.email,
      'name', v_row.name, 'resend_contact_id', v_row.resend_contact_id,
      'welcome_sent_at', v_row.welcome_sent_at, 'audience_synced', v_row.audience_synced
    );
  END IF;

  IF v_row.status = 'unsubscribed' THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'reason', 'unsubscribed');
  END IF;

  IF v_row.confirm_token_expires_at <= v_now THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'reason', 'expired');
  END IF;

  UPDATE public.newsletter_subscribers
  SET status = 'confirmed', confirmed_at = v_now
  WHERE id = v_row.id;

  RETURN pg_catalog.jsonb_build_object(
    'ok', true, 'already', false, 'id', v_row.id, 'email', v_row.email,
    'name', v_row.name, 'resend_contact_id', NULL,
    'welcome_sent_at', NULL, 'audience_synced', false
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.newsletter_unsubscribe(p_unsubscribe_hash text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_unsub text := pg_catalog.lower(pg_catalog.btrim(coalesce(p_unsubscribe_hash, '')));
  v_row public.newsletter_subscribers%ROWTYPE;
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_already boolean;
BEGIN
  PERFORM pg_catalog.set_config('lock_timeout', '5s', true);
  IF v_unsub !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'reason', 'invalid');
  END IF;

  SELECT * INTO v_row FROM public.newsletter_subscribers
  WHERE unsubscribe_token = v_unsub FOR UPDATE;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'reason', 'invalid');
  END IF;

  v_already := v_row.status = 'unsubscribed';
  IF NOT v_already THEN
    UPDATE public.newsletter_subscribers
    SET status = 'unsubscribed', unsubscribed_at = v_now
    WHERE id = v_row.id;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'ok', true, 'already', v_already, 'id', v_row.id, 'email', v_row.email,
    'resend_contact_id', v_row.resend_contact_id
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.newsletter_set_resend_contact(
  p_id uuid,
  p_contact_id text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_contact text := nullif(pg_catalog.btrim(coalesce(p_contact_id, '')), '');
  v_n integer;
BEGIN
  PERFORM pg_catalog.set_config('lock_timeout', '5s', true);
  IF p_id IS NULL OR (v_contact IS NOT NULL AND char_length(v_contact) NOT BETWEEN 8 AND 80) THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'reason', 'invalid');
  END IF;
  UPDATE public.newsletter_subscribers
  SET audience_synced = true,
      resend_contact_id = coalesce(v_contact, resend_contact_id)
  WHERE id = p_id AND status = 'confirmed';
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n = 0 THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'reason', 'invalid');
  END IF;
  RETURN pg_catalog.jsonb_build_object('ok', true);
END;
$$;

CREATE OR REPLACE FUNCTION public.newsletter_mark_welcome_sent(p_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_n integer;
BEGIN
  PERFORM pg_catalog.set_config('lock_timeout', '5s', true);
  IF p_id IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'reason', 'invalid');
  END IF;
  UPDATE public.newsletter_subscribers
  SET welcome_sent_at = coalesce(welcome_sent_at, pg_catalog.clock_timestamp())
  WHERE id = p_id AND status = 'confirmed';
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n = 0 THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'reason', 'invalid');
  END IF;
  RETURN pg_catalog.jsonb_build_object('ok', true);
END;
$$;

DO $$
DECLARE fn text;
BEGIN
  FOREACH fn IN ARRAY ARRAY[
    'public.newsletter_subscribe(text, text, text, text, text, text, timestamp with time zone, text, text, text)',
    'public.newsletter_confirm(text, text)',
    'public.newsletter_unsubscribe(text)',
    'public.newsletter_set_resend_contact(uuid, text)',
    'public.newsletter_mark_welcome_sent(uuid)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', fn);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', fn);
  END LOOP;
END $$;

COMMENT ON FUNCTION public.newsletter_subscribe(text, text, text, text, text, text, timestamp with time zone, text, text, text) IS
  '000977: rate-limit and upsert a pending newsletter row. Confirmed rows return action noop and are not rewritten. service_role only.';

COMMENT ON FUNCTION public.newsletter_confirm(text, text) IS
  '000977: confirm a pending subscription when both token hashes match and the confirm hash is unexpired. Idempotent when already confirmed. service_role only.';

COMMENT ON FUNCTION public.newsletter_unsubscribe(text) IS
  '000977: mark a subscriber unsubscribed. Idempotent. service_role only.';

COMMENT ON FUNCTION public.newsletter_set_resend_contact(uuid, text) IS
  '000977: mark audience_synced and store the Resend contact id when one was returned. service_role only.';

COMMENT ON FUNCTION public.newsletter_mark_welcome_sent(uuid) IS
  '000977: stamp welcome_sent_at after Resend accepts the welcome email. service_role only.';

NOTIFY pgrst, 'reload schema';
