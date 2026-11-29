import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const web = join(dirname(fileURLToPath(import.meta.url)), '../..');
const mig = join(web, 'supabase/migrations/20261129_000977_newsletter_subscribers.sql');
const rb = join(web, 'supabase/migrations/20261129_000977_newsletter_subscribers_rollback.sql');
const sqlTest = join(web, 'supabase/tests/20261129_newsletter_subscribers.sql');
const sql = readFileSync(mig, 'utf8');
const code = sql.replace(/--.*$/gm, '');

test('000977 is the newsletter migration and locks the table to the service role', () => {
  assert.match(code, /^SET LOCAL lock_timeout = '5s';/m);
  assert.doesNotMatch(code, /pg_catalog\.(extract|coalesce)\s*\(/i);
  assert.equal((code.match(/CREATE OR REPLACE FUNCTION/g) ?? []).length, 5);
  assert.equal((code.match(/SECURITY DEFINER/g) ?? []).length, 5);
  assert.equal((code.match(/SET search_path = ''/g) ?? []).length, 5);
  assert.match(code, /REVOKE ALL ON TABLE public\.newsletter_subscribers FROM PUBLIC, anon, authenticated/);
  assert.match(code, /GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public\.newsletter_subscribers TO service_role/);
  assert.match(code, /ENABLE ROW LEVEL SECURITY/);
  assert.doesNotMatch(code, /CREATE POLICY/i);
  assert.doesNotMatch(code, /GRANT [^;]*TO (anon|authenticated)/);
  assert.match(code, /REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated/);
  assert.match(code, /GRANT EXECUTE ON FUNCTION %s TO service_role/);
  assert.match(code, /status IN \('pending', 'confirmed', 'unsubscribed'\)/);
  assert.match(code, /source_site IN \('repairplanet', 'medicalrepairnetwork'\)/);
  assert.match(code, /role IN \('clinic_owner', 'tech', 'biomed', 'other'\)/);
  assert.match(code, /email = lower\(email\)/);
  assert.match(code, /SHA-256/);
  assert.doesNotMatch(code, /INSERT INTO public\.organizations/i);
  assert.doesNotMatch(code, /INSERT INTO auth\.users/i);
  assert.doesNotMatch(code, /FROM public\.organizations/);
  assert.match(code, /interval '10 minutes'\) >= 5/);
  assert.match(code, /interval '1 hour'\) >= 3/);
});

test('000977 has a rollback and a sql test for confirm, expiry, and unsubscribe', () => {
  assert.ok(existsSync(rb));
  assert.ok(existsSync(sqlTest));
  const rollback = readFileSync(rb, 'utf8');
  for (const name of [
    'newsletter_subscribe',
    'newsletter_confirm',
    'newsletter_unsubscribe',
    'newsletter_set_resend_contact',
    'newsletter_mark_welcome_sent',
  ]) {
    assert.match(rollback, new RegExp(`DROP FUNCTION IF EXISTS public\\.${name}\\(`));
  }
  assert.match(rollback, /DROP TABLE IF EXISTS public\.newsletter_subscribers/);
  const testSql = readFileSync(sqlTest, 'utf8');
  assert.match(testSql, /expired/);
  assert.match(testSql, /idempotent|already/);
  assert.match(testSql, /rate_limited/);
  assert.match(testSql, /anon or authenticated still has newsletter table privileges/);
  assert.match(testSql, /ROLLBACK/);
  assert.match(sql, /psql "\$DATABASE_URL" -v ON_ERROR_STOP=1 -1/);
  assert.match(readFileSync(rb, 'utf8'), /psql "\$DATABASE_URL" -v ON_ERROR_STOP=1 -1/);
});

test('the medicalrepairnetwork embed posts to the same subscribe function', () => {
  const html = readFileSync(join(web, 'public/embed/newsletter-form.html'), 'utf8');
  const js = readFileSync(join(web, 'public/embed/newsletter-form.js'), 'utf8');
  const doc = readFileSync(join(web, '../docs/newsletter-medicalrepairnetwork.md'), 'utf8');
  assert.match(js, /newsletter-subscribe/);
  assert.match(js, /turnstileToken/);
  assert.match(js, /medicalrepairnetwork/);
  assert.match(html, /newsletter-form\.js/);
  assert.match(doc, /Netlify/);
  assert.match(doc, /content-security-policy/i);
  assert.match(doc, /do not deploy/i);
});
