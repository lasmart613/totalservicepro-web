import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

test('000986 locks payment fields and the rollback restores the 000803 guard', () => {
  const forward = readFileSync(
    join(here, '../../supabase/migrations/20261227_000986_service_invoice_payment_url_guard.sql'),
    'utf8'
  );
  const rollback = readFileSync(
    join(here, '../../supabase/migrations/20261227_000986_service_invoice_payment_url_guard_rollback.sql'),
    'utf8'
  );
  const original = readFileSync(
    join(here, '../../supabase/migrations/20261006_000803_service_invoice_stripe_session_claim.sql'),
    'utf8'
  );
  assert.match(forward, /CREATE OR REPLACE FUNCTION public\.service_invoices_guard_stripe_session\(\)/);
  assert.match(forward, /current_user NOT IN \('authenticated', 'anon'\) AND auth\.uid\(\) IS NULL/);
  assert.match(forward, /lower\(e\.key\) = 'payment_url'/);
  assert.match(forward, /checkout_session/);
  assert.match(forward, /stripe_credited_session_id/);
  assert.match(forward, /stripe_checkout_expired_at/);
  assert.match(forward, /TG_OP = 'INSERT'/);
  assert.match(forward, /invoice payment fields cannot be set by the client/);
  assert.match(forward, /invoice payment fields cannot be changed by the client/);
  assert.match(forward, /invoice_data must be a JSON object/);
  assert.match(forward, /#>> '\{\}'/);
  assert.match(forward, /does not rewrite existing invoice rows/);
  assert.doesNotMatch(forward, /UPDATE public\.service_invoices/);
  assert.match(forward, /Do not apply this file to production/);
  const updateGuard = forward.slice(forward.indexOf("IF TG_OP = 'INSERT' THEN"));
  const sessionCheck = updateGuard.indexOf('stripe_session_id cannot be changed by the client');
  const legacyReturn = updateGuard.indexOf('invoice_data cannot be changed by the client');
  const eachCall = updateGuard.indexOf('jsonb_each(new_data)');
  assert.equal(sessionCheck >= 0 && legacyReturn > sessionCheck && eachCall > legacyReturn, true);
  const sqlProof = readFileSync(
    join(here, '../../supabase/tests/20261227_service_invoice_payment_url_guard.sql'),
    'utf8'
  );
  assert.match(sqlProof, /legacy-string/);
  assert.match(sqlProof, /legacy-array/);
  assert.match(sqlProof, /'12'::jsonb/);
  assert.match(sqlProof, /to_jsonb\('/);
  assert.match(sqlProof, /not-json/);
  assert.match(sqlProof, /'true'::jsonb/);
  assert.match(sqlProof, /encoded-object invoice_data was not converted to an object/);
  assert.match(sqlProof, /Unrelated signed-in updates succeed/);
  assert.match(sqlProof, /stripe_session_id cannot be changed by the client/);
  assert.match(sqlProof, /invoice_data cannot be changed by the client/);

  const lockedKeys = [
    "lower\\(e\\.key\\) = 'stripe_credited_session_ids'",
    "lower\\(e\\.key\\) = 'stripe_checkout_sessions_needing_reconciliation'",
    "lower\\(e\\.key\\) = 'stripe_credited_session_id'",
    "lower\\(e\\.key\\) = 'stripe_checkout_expired_ids'",
    "lower\\(e\\.key\\) = 'stripe_checkout_expired_at'",
    "lower\\(e\\.key\\) = 'payment_url'",
  ];
  for (const key of lockedKeys) {
    const hits = forward.match(new RegExp(key, 'g')) || [];
    assert.equal(hits.length, 2, `${key} must be locked on insert and update`);
  }
  assert.equal((forward.match(/position\('checkout_session' IN lower\(e\.key\)\) > 0/g) || []).length, 2);

  assert.match(rollback, /SECURITY DEFINER/);
  assert.match(rollback, /IF auth\.uid\(\) IS NULL THEN/);
  assert.match(rollback, /stripe_session_id cannot be set by the client/);
  assert.match(rollback, /stripe_session_id cannot be changed by the client/);
  assert.doesNotMatch(rollback, /invoice payment fields cannot be changed by the client/);
  assert.doesNotMatch(rollback, /stripe_credited_session_ids/);
  assert.doesNotMatch(rollback, /stripe_checkout_sessions_needing_reconciliation/);
  assert.match(original, /SECURITY DEFINER/);
  assert.match(original, /IF auth\.uid\(\) IS NULL THEN/);
  assert.match(original, /stripe_session_id cannot be set by the client/);
  assert.match(original, /stripe_session_id cannot be changed by the client/);
  assert.doesNotMatch(original, /invoice payment fields/);
});
