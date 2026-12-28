import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  INVOICE_PAYMENT_LINK_UNAVAILABLE,
  INVOICE_PAYMENT_URL_HOSTS,
  allowedInvoicePaymentUrl,
  invoicePayPageAction,
} from './invoice-payment-url.ts';
import { mergeFormInvoiceData } from './invoice-form-data.ts';
import { sealClientInvoicePaymentKeys } from './invoice-payment-fields.ts';

const here = dirname(fileURLToPath(import.meta.url));
const CHECKOUT = 'https://checkout.stripe.com/c/pay/cs_test_abc#fidkdWxOYHwn';

test('allowlist is the Checkout host this app stores on payment_url', () => {
  assert.deepEqual(INVOICE_PAYMENT_URL_HOSTS, ['checkout.stripe.com']);
});

test('accepts a Stripe Checkout URL and returns the canonical href', () => {
  assert.equal(allowedInvoicePaymentUrl(CHECKOUT), CHECKOUT);
  assert.equal(
    allowedInvoicePaymentUrl('  https://CHECKOUT.STRIPE.COM/c/pay/cs_live_2  '),
    'https://checkout.stripe.com/c/pay/cs_live_2'
  );
  assert.equal(
    allowedInvoicePaymentUrl('https://checkout.stripe.com:443/c/pay/cs_live_4'),
    'https://checkout.stripe.com/c/pay/cs_live_4'
  );
});

test('rejects lookalikes, other schemes, userinfo, ports, and other Stripe hosts', () => {
  const rejected = [
    '',
    'http://checkout.stripe.com/c/pay/cs',
    'javascript:alert(1)',
    'https://user:pass@checkout.stripe.com/c/pay/cs',
    'https://checkout.stripe.com:444/c/pay/cs',
    'https://checkout.stripe.com.evil.example/c/pay/cs',
    'https://evil.checkout.stripe.com/c/pay/cs',
    'https://invoice.stripe.com/i/acct_real',
    'https://buy.stripe.com/test_abc',
    'https://pay.stripe.com/receipts/in_1',
    'https://evil.example/phish',
    null,
    { href: CHECKOUT },
  ];
  for (const value of rejected) {
    assert.equal(allowedInvoicePaymentUrl(value), null, `accepted ${String(value)}`);
  }
});

test('pay page redirects only to an allowed URL and otherwise shows the unavailable state', () => {
  assert.deepEqual(invoicePayPageAction({ payable: true, paymentUrl: CHECKOUT }), {
    type: 'redirect',
    url: CHECKOUT,
  });
  assert.deepEqual(invoicePayPageAction({ payable: true, paymentUrl: 'https://evil.example/phish' }), {
    type: 'unavailable',
    message: INVOICE_PAYMENT_LINK_UNAVAILABLE,
  });
  assert.equal(invoicePayPageAction({ payable: true, paymentUrl: 'javascript:alert(1)' }).type, 'unavailable');
});

test('a client form cannot replace payment_url or the Checkout session id', () => {
  const stored = {
    line_items: [{ description: 'old' }],
    payment_url: 'https://checkout.stripe.com/c/pay/cs_test_abc',
    stripe_checkout_session_id: 'cs_test_abc',
    deposit: 10,
  };
  const merged = mergeFormInvoiceData(stored, {
    line_items: [{ description: 'Flashlamp' }],
    payment_url: 'https://evil.example/phish',
    stripe_checkout_session_id: 'cs_evil',
    deposit: 0,
  });
  assert.equal(merged.payment_url, stored.payment_url);
  assert.equal(merged.stripe_checkout_session_id, 'cs_test_abc');
  assert.equal(merged.deposit, 0);
  const created = sealClientInvoicePaymentKeys(undefined, {
    note: 'new',
    payment_url: 'https://evil.example/phish',
    stripe_checkout_session_id: 'cs_evil',
  });
  assert.equal(created.note, 'new');
  assert.equal('payment_url' in created, false);
  assert.equal('stripe_checkout_session_id' in created, false);
});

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
  assert.match(forward, /invoice payment fields cannot be changed by the client/);
  assert.match(forward, /Do not apply this file to production/);
  assert.match(rollback, /stripe_session_id cannot be changed by the client/);
  assert.doesNotMatch(rollback, /invoice payment fields cannot be changed by the client/);
  assert.match(original, /stripe_session_id cannot be changed by the client/);
  const page = readFileSync(join(here, '../../app/pay/invoice/[id]/page.tsx'), 'utf8');
  assert.match(page, /invoicePayPageAction\(json\)/);
  assert.match(page, /window\.location\.assign\(action\.url\)/);
  assert.doesNotMatch(page, /assign\(\s*json\.paymentUrl\s*\)/);
});
