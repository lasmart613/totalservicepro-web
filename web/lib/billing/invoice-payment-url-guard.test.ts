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
  assert.match(forward, /invoice payment fields cannot be changed by the client/);
  assert.match(forward, /Do not apply this file to production/);
  assert.match(rollback, /stripe_session_id cannot be changed by the client/);
  assert.doesNotMatch(rollback, /invoice payment fields cannot be changed by the client/);
  assert.match(original, /stripe_session_id cannot be changed by the client/);
});
