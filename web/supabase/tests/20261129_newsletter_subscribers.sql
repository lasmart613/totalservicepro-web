-- Behavioral and privilege checks for 000977.
-- Apply 20261129_000977_newsletter_subscribers.sql first.
-- Not a migration. Do not run this against production.
--
-- The writes sit in a transaction that ends in ROLLBACK. An assertion
-- failure aborts with a different exception. A clean run prints PASS and
-- leaves the subscriber tables empty of these fixture rows.
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f web/supabase/tests/20261129_newsletter_subscribers.sql

BEGIN;

DO $$
DECLARE
  v jsonb;
  v_hash text := repeat('ab', 32);
  v_hash2 text := repeat('cd', 32);
  v_unsub text := repeat('ef', 32);
  v_unsub2 text := repeat('12', 32);
  v_ip text := repeat('99', 32);
  v_exp timestamptz := pg_catalog.clock_timestamp() + interval '2 days';
  i integer;
BEGIN
  IF NOT (SELECT c.relrowsecurity FROM pg_catalog.pg_class c
          WHERE c.oid = 'public.newsletter_subscribers'::regclass) THEN
    RAISE EXCEPTION 'FAIL rls is off on newsletter_subscribers';
  END IF;
  IF NOT (SELECT c.relrowsecurity FROM pg_catalog.pg_class c
          WHERE c.oid = 'public.newsletter_subscribe_attempts'::regclass) THEN
    RAISE EXCEPTION 'FAIL rls is off on newsletter_subscribe_attempts';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_policy pol
    JOIN pg_catalog.pg_class c ON c.oid = pol.polrelid
    WHERE c.relname IN ('newsletter_subscribers', 'newsletter_subscribe_attempts')
  ) THEN
    RAISE EXCEPTION 'FAIL a newsletter policy exists';
  END IF;

  IF has_table_privilege('anon', 'public.newsletter_subscribers', 'SELECT')
     OR has_table_privilege('anon', 'public.newsletter_subscribers', 'INSERT')
     OR has_table_privilege('anon', 'public.newsletter_subscribers', 'UPDATE')
     OR has_table_privilege('anon', 'public.newsletter_subscribers', 'DELETE')
     OR has_table_privilege('authenticated', 'public.newsletter_subscribers', 'SELECT')
     OR has_table_privilege('authenticated', 'public.newsletter_subscribers', 'INSERT')
     OR has_table_privilege('authenticated', 'public.newsletter_subscribe_attempts', 'SELECT')
     OR has_table_privilege('anon', 'public.newsletter_subscribe_attempts', 'INSERT') THEN
    RAISE EXCEPTION 'FAIL anon or authenticated still has newsletter table privileges';
  END IF;
  IF NOT has_table_privilege('service_role', 'public.newsletter_subscribers', 'SELECT')
     OR NOT has_table_privilege('service_role', 'public.newsletter_subscribers', 'INSERT')
     OR NOT has_table_privilege('service_role', 'public.newsletter_subscribe_attempts', 'DELETE') THEN
    RAISE EXCEPTION 'FAIL service_role is missing newsletter table privileges';
  END IF;
  IF has_function_privilege('anon', 'public.newsletter_subscribe(text, text, text, text, text, text, timestamp with time zone, text, text, text)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.newsletter_confirm(text, text)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.newsletter_unsubscribe(text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL anon or authenticated can execute a newsletter function';
  END IF;
  IF NOT has_function_privilege('service_role', 'public.newsletter_confirm(text, text)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.newsletter_unsubscribe(text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL service_role cannot execute newsletter functions';
  END IF;

  v := public.newsletter_subscribe('not-an-email', NULL, NULL, 'repairplanet', v_hash, v_unsub, v_exp, NULL, NULL, NULL);
  IF v->>'reason' IS DISTINCT FROM 'invalid' THEN
    RAISE EXCEPTION 'FAIL bad email should be invalid, got %', v;
  END IF;

  v := public.newsletter_subscribe('Ada@Example.com', 'Ada', 'tech', 'repairplanet', v_hash, v_unsub, v_exp, v_ip, '203.0.113.9', 'TestAgent');
  IF v->>'ok' IS DISTINCT FROM 'true' OR v->>'action' IS DISTINCT FROM 'confirm' THEN
    RAISE EXCEPTION 'FAIL first subscribe, got %', v;
  END IF;
  IF (SELECT email FROM public.newsletter_subscribers WHERE email = 'ada@example.com') IS DISTINCT FROM 'ada@example.com' THEN
    RAISE EXCEPTION 'FAIL email was not stored lowercase';
  END IF;
  IF (SELECT status FROM public.newsletter_subscribers WHERE email = 'ada@example.com') IS DISTINCT FROM 'pending' THEN
    RAISE EXCEPTION 'FAIL new row should be pending';
  END IF;

  v := public.newsletter_confirm(v_hash, v_unsub);
  IF v->>'ok' IS DISTINCT FROM 'true' OR v->>'already' IS DISTINCT FROM 'false' OR v->>'email' IS DISTINCT FROM 'ada@example.com' THEN
    RAISE EXCEPTION 'FAIL confirm, got %', v;
  END IF;
  IF (SELECT status FROM public.newsletter_subscribers WHERE email = 'ada@example.com') IS DISTINCT FROM 'confirmed' THEN
    RAISE EXCEPTION 'FAIL status should be confirmed';
  END IF;
  IF v->>'audience_synced' IS DISTINCT FROM 'false' OR v->>'welcome_sent_at' IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL fresh confirm should still need welcome and audience, got %', v;
  END IF;
  IF (public.newsletter_mark_welcome_sent((v->>'id')::uuid)->>'ok') IS DISTINCT FROM 'true' THEN
    RAISE EXCEPTION 'FAIL mark welcome';
  END IF;
  IF (public.newsletter_set_resend_contact((v->>'id')::uuid, 'contact_test_1')->>'ok') IS DISTINCT FROM 'true' THEN
    RAISE EXCEPTION 'FAIL mark audience';
  END IF;

  v := public.newsletter_confirm(v_hash, v_unsub);
  IF v->>'ok' IS DISTINCT FROM 'true' OR v->>'already' IS DISTINCT FROM 'true'
     OR v->>'audience_synced' IS DISTINCT FROM 'true' OR v->>'welcome_sent_at' IS NULL THEN
    RAISE EXCEPTION 'FAIL second confirm should be idempotent and keep the markers, got %', v;
  END IF;
  IF (SELECT count(*) FROM public.newsletter_subscribers WHERE email = 'ada@example.com' AND status = 'confirmed') <> 1 THEN
    RAISE EXCEPTION 'FAIL confirm wrote a second row or left the status';
  END IF;

  v := public.newsletter_subscribe('ada@example.com', NULL, NULL, 'repairplanet', v_hash2, v_unsub2, v_exp, repeat('77', 32), NULL, NULL);
  IF v->>'action' IS DISTINCT FROM 'noop' THEN
    RAISE EXCEPTION 'FAIL confirmed re-subscribe should be noop, got %', v;
  END IF;
  IF (SELECT confirm_token FROM public.newsletter_subscribers WHERE email = 'ada@example.com') IS DISTINCT FROM v_hash THEN
    RAISE EXCEPTION 'FAIL noop rewrote the confirm hash';
  END IF;

  v := public.newsletter_unsubscribe(v_unsub);
  IF v->>'ok' IS DISTINCT FROM 'true' OR v->>'already' IS DISTINCT FROM 'false' THEN
    RAISE EXCEPTION 'FAIL unsubscribe, got %', v;
  END IF;
  v := public.newsletter_unsubscribe(v_unsub);
  IF v->>'already' IS DISTINCT FROM 'true' THEN
    RAISE EXCEPTION 'FAIL second unsubscribe should be idempotent, got %', v;
  END IF;
  IF (SELECT status FROM public.newsletter_subscribers WHERE email = 'ada@example.com') IS DISTINCT FROM 'unsubscribed' THEN
    RAISE EXCEPTION 'FAIL status should be unsubscribed';
  END IF;

  v := public.newsletter_confirm(v_hash, v_unsub);
  IF v->>'reason' IS DISTINCT FROM 'unsubscribed' THEN
    RAISE EXCEPTION 'FAIL confirm after unsubscribe, got %', v;
  END IF;

  v := public.newsletter_subscribe('ada@example.com', 'Ada Lovelace', 'biomed', 'medicalrepairnetwork', v_hash2, v_unsub2, v_exp, repeat('77', 32), NULL, NULL);
  IF v->>'action' IS DISTINCT FROM 'confirm' THEN
    RAISE EXCEPTION 'FAIL unsubscribed re-subscribe should resend, got %', v;
  END IF;
  IF (SELECT status FROM public.newsletter_subscribers WHERE email = 'ada@example.com') IS DISTINCT FROM 'pending' THEN
    RAISE EXCEPTION 'FAIL resubscribe should be pending';
  END IF;
  IF (SELECT welcome_sent_at IS NULL AND audience_synced = false FROM public.newsletter_subscribers WHERE email = 'ada@example.com') IS NOT TRUE THEN
    RAISE EXCEPTION 'FAIL resubscribe should clear welcome and audience markers';
  END IF;

  UPDATE public.newsletter_subscribers
  SET confirm_token_expires_at = pg_catalog.clock_timestamp() - interval '1 minute'
  WHERE email = 'ada@example.com';
  v := public.newsletter_confirm(v_hash2, v_unsub2);
  IF v->>'reason' IS DISTINCT FROM 'expired' THEN
    RAISE EXCEPTION 'FAIL expired confirm, got %', v;
  END IF;
  IF (SELECT status FROM public.newsletter_subscribers WHERE email = 'ada@example.com') IS DISTINCT FROM 'pending' THEN
    RAISE EXCEPTION 'FAIL expired confirm changed the row';
  END IF;

  v := public.newsletter_confirm(repeat('ab', 32), repeat('11', 32));
  IF v->>'reason' IS DISTINCT FROM 'invalid' THEN
    RAISE EXCEPTION 'FAIL unknown confirm token, got %', v;
  END IF;
  v := public.newsletter_unsubscribe(repeat('22', 32));
  IF v->>'reason' IS DISTINCT FROM 'invalid' THEN
    RAISE EXCEPTION 'FAIL unknown unsubscribe token, got %', v;
  END IF;

  -- Email cap is 3 per hour. The address above already used 3 (create, noop, resubscribe).
  v := public.newsletter_subscribe(
    'ada@example.com', NULL, NULL, 'repairplanet', repeat('33', 32), repeat('44', 32),
    pg_catalog.clock_timestamp() + interval '1 day', NULL, NULL, NULL
  );
  IF v->>'reason' IS DISTINCT FROM 'rate_limited' THEN
    RAISE EXCEPTION 'FAIL 4th email attempt in an hour, got %', v;
  END IF;

  -- A fresh IP hash: 5 signups are allowed in 10 minutes, the 6th is not.
  -- Confirm hashes are one repeated digit so they stay 64 hex chars and distinct.
  FOR i IN 1..6 LOOP
    v := public.newsletter_subscribe(
      'ip' || i || '@example.com', NULL, NULL, 'repairplanet',
      repeat(i::text, 64), repeat(chr(96 + i), 64),
      pg_catalog.clock_timestamp() + interval '1 day', repeat('88', 32), NULL, NULL
    );
    IF i < 6 AND v->>'ok' IS DISTINCT FROM 'true' THEN
      RAISE EXCEPTION 'FAIL ip signup % got %', i, v;
    END IF;
    IF i = 6 AND v->>'reason' IS DISTINCT FROM 'rate_limited' THEN
      RAISE EXCEPTION 'FAIL 6th ip signup in 10 minutes should be limited, got %', v;
    END IF;
  END LOOP;

  -- No client IP: every call shares the 64-zero bucket, so the 6th is limited.
  FOR i IN 1..6 LOOP
    v := public.newsletter_subscribe(
      'unk' || i || '@example.com', NULL, NULL, 'repairplanet',
      rpad(i::text, 64, 'a'), rpad(i::text, 64, 'b'),
      pg_catalog.clock_timestamp() + interval '1 day', NULL, NULL, NULL
    );
    IF i < 6 AND v->>'ok' IS DISTINCT FROM 'true' THEN
      RAISE EXCEPTION 'FAIL unknown-ip signup % got %', i, v;
    END IF;
    IF i = 6 AND v->>'reason' IS DISTINCT FROM 'rate_limited' THEN
      RAISE EXCEPTION 'FAIL 6th unknown-ip signup should be limited, got %', v;
    END IF;
  END LOOP;

  v := public.newsletter_set_resend_contact(
    (SELECT id FROM public.newsletter_subscribers WHERE email = 'ada@example.com'),
    'contact_test_1'
  );
  IF v->>'reason' IS DISTINCT FROM 'invalid' THEN
    RAISE EXCEPTION 'FAIL contact id on a pending row, got %', v;
  END IF;

  RAISE NOTICE 'PASS newsletter_subscribers';
END $$;

ROLLBACK;
