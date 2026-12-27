import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildInvoicePaymentPatch } from './apply-invoice-payment.ts';
import { writeWithColumnRetry } from './save-helpers.ts';
import {
  CHECK_NUMBER_REQUIRED_MESSAGE,
  CHECK_PAYMENT_METHOD_LABELS,
  checkNumberFieldState,
  formCheckNumberColumn,
  isCheckPaymentMethod,
  manualPaymentCheckNumber,
  recordedCheckNumberText,
  withManualPaymentCheckNumber,
} from './invoice-check-number.ts';

const here = dirname(fileURLToPath(import.meta.url));

test('check number field is shown and required only for Check', () => {
  assert.deepEqual(checkNumberFieldState('Check'), { visible: true, required: true });
  assert.deepEqual(checkNumberFieldState(' check '), { visible: true, required: true });
  assert.deepEqual(checkNumberFieldState('CHECK'), { visible: true, required: true });
  for (const label of CHECK_PAYMENT_METHOD_LABELS) {
    assert.deepEqual(checkNumberFieldState(label), { visible: true, required: true }, label);
  }
  for (const method of ['', 'Cash', 'Credit Card', 'ACH / Wire', 'Stripe', 'Other', 'Efectivo']) {
    assert.deepEqual(checkNumberFieldState(method), { visible: false, required: false }, method);
    assert.equal(isCheckPaymentMethod(method), false, method);
  }
});

test('manual check payment requires a number; other methods do not send one', () => {
  const now = new Date('2026-09-28T15:04:05.000Z');
  const invoice = { id: 8806101, total: 100, invoice_data: {} };
  const paid = buildInvoicePaymentPatch({ invoice, addAmount: 100, method: 'Check', now });
  const partial = buildInvoicePaymentPatch({ invoice, addAmount: 40, method: 'Check', now });
  const cash = buildInvoicePaymentPatch({ invoice, addAmount: 100, method: 'Cash', now });
  const stripe = buildInvoicePaymentPatch({
    invoice,
    addAmount: 100,
    method: 'Stripe',
    sessionId: 'cs_test_check_field',
    now,
  });

  assert.equal(paid.paid_at, '2026-09-28T15:04:05.000Z');
  assert.equal(partial.paid_at, null);
  assert.equal(paid.amount_paid, 100);
  assert.equal(paid.payment_method, 'Check');
  assert.equal(partial.amount_paid, 40);
  assert.equal(partial.payment_method, 'Check');

  const missing = withManualPaymentCheckNumber(paid, '   ');
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.error, CHECK_NUMBER_REQUIRED_MESSAGE);
  assert.equal(manualPaymentCheckNumber('Cheque', '').ok, false);
  assert.equal(manualPaymentCheckNumber('Cash', '').ok, true);

  const saved = withManualPaymentCheckNumber(paid, ' 1042 ');
  assert.equal(saved.ok, true);
  if (!saved.ok) return;
  assert.equal(saved.payload.check_number, '1042');
  assert.equal(saved.payload.paid_at, paid.paid_at);
  assert.equal(saved.payload.amount_paid, paid.amount_paid);
  assert.equal(saved.payload.payment_method, paid.payment_method);

  const partialSaved = withManualPaymentCheckNumber(partial, '9');
  assert.equal(partialSaved.ok, true);
  if (!partialSaved.ok) return;
  assert.equal(partialSaved.payload.paid_at, null);
  assert.equal(partialSaved.payload.amount_paid, 40);

  const cashSaved = withManualPaymentCheckNumber(cash, '1042');
  assert.equal(cashSaved.ok, true);
  if (!cashSaved.ok) return;
  assert.equal('check_number' in cashSaved.payload, false);
  assert.equal(cashSaved.payload.paid_at, cash.paid_at);
  assert.equal(cashSaved.payload.amount_paid, cash.amount_paid);
  assert.equal(cashSaved.payload.payment_method, 'Cash');

  const stripeSaved = withManualPaymentCheckNumber(stripe, '');
  assert.equal(stripeSaved.ok, true);
  if (!stripeSaved.ok) return;
  assert.equal('check_number' in stripeSaved.payload, false);
  assert.equal(stripeSaved.payload.paid_at, stripe.paid_at);
  assert.equal(stripeSaved.payload.payment_method, 'Stripe');

  const tooLong = manualPaymentCheckNumber('Check', '1'.repeat(33));
  assert.equal(tooLong.ok, false);
});

test('recorded check number is shown only for a Check method', () => {
  assert.equal(recordedCheckNumberText('Check', ' 55 '), '55');
  assert.equal(recordedCheckNumberText('Cheque', '55'), '55');
  assert.equal(recordedCheckNumberText('Check', '   '), null);
  assert.equal(recordedCheckNumberText('Cash', '55'), null);
  assert.equal(recordedCheckNumberText('Stripe', '55'), null);
  assert.equal(recordedCheckNumberText('Other', null), null);
});

test('edit form requires a check number only when a Check payment is being recorded', () => {
  assert.equal(
    formCheckNumberColumn({
      method: 'Check',
      raw: '',
      received: 80,
      loadedMethod: 'Check',
      loadedReceived: 80,
      isNew: false,
    }).error,
    null
  );
  assert.equal(
    formCheckNumberColumn({
      method: 'Check',
      raw: '',
      received: 90,
      loadedMethod: 'Check',
      loadedReceived: 80,
      isNew: false,
    }).error,
    CHECK_NUMBER_REQUIRED_MESSAGE
  );
  const recorded = formCheckNumberColumn({
    method: 'Check',
    raw: '1042',
    received: 90,
    loadedMethod: 'Cash',
    loadedReceived: 90,
    isNew: false,
  });
  assert.equal(recorded.error, null);
  assert.equal(recorded.checkNumber, '1042');
  assert.equal(
    formCheckNumberColumn({
      method: 'Cash',
      raw: '',
      received: 90,
      loadedMethod: 'Cash',
      loadedReceived: 0,
      isNew: false,
    }).error,
    null
  );
  assert.equal(
    formCheckNumberColumn({
      method: 'Check',
      raw: '',
      received: 0,
      loadedMethod: '',
      loadedReceived: 0,
      isNew: true,
    }).error,
    null
  );
  assert.equal(
    formCheckNumberColumn({
      method: 'Check',
      raw: '',
      received: 10,
      loadedMethod: '',
      loadedReceived: 0,
      isNew: true,
    }).error,
    CHECK_NUMBER_REQUIRED_MESSAGE
  );
});

test('a missing check_number column is not stripped off a check payment', async () => {
  const payloads: Array<Record<string, unknown>> = [];
  const client = {
    from() {
      const api = {
        update(body: Record<string, unknown>) {
          payloads.push({ ...body });
          return api;
        },
        eq() {
          return api;
        },
        select() {
          return Promise.resolve({
            data: null,
            error: {
              message: "Could not find the 'check_number' column of 'service_invoices' in the schema cache",
            },
          });
        },
      };
      return api;
    },
  };
  const result = await writeWithColumnRetry(
    client,
    'service_invoices',
    { amount_paid: 10, payment_method: 'Check', check_number: '1042', paid_at: '2026-09-28T15:04:05.000Z' },
    8806101
  );
  assert.equal(result.persisted, false);
  assert.match(String(result.error?.message || ''), /check_number/);
  assert.equal(payloads.length, 1);
  assert.equal(payloads[0].check_number, '1042');
  assert.equal(payloads[0].paid_at, '2026-09-28T15:04:05.000Z');
});

test('migration 000981 is the check-number column and does not touch 000980', () => {
  const migration = readFileSync(
    join(here, '../../supabase/migrations/20261203_000981_service_invoice_check_number.sql'),
    'utf8'
  );
  const rollback = readFileSync(
    join(here, '../../supabase/migrations/20261203_000981_service_invoice_check_number_rollback.sql'),
    'utf8'
  );
  assert.match(migration, /ADD COLUMN IF NOT EXISTS check_number text/);
  assert.match(migration, /check number is required when payment method is Check/);
  assert.doesNotMatch(migration, /pg_catalog\.(extract|coalesce|lower|btrim|char_length)/);
  assert.doesNotMatch(migration, /UPDATE public\.service_invoices/);
  assert.doesNotMatch(migration, /CREATE POLICY/);
  assert.doesNotMatch(migration, /\bGRANT\b/);
  assert.match(migration, /REVOKE EXECUTE ON FUNCTION public\.service_invoices_require_check_number\(\)/);
  assert.match(rollback, /DROP COLUMN IF EXISTS check_number/);
  assert.doesNotMatch(migration + rollback, /000980/);
  const page = readFileSync(join(here, '../../app/invoices/page.tsx'), 'utf8');
  assert.match(page, /RecordPaymentCheckNumberField/);
  assert.match(page, /withManualPaymentCheckNumber\(patch, checkNumber\)/);
  assert.match(page, /type="number"/);
  assert.match(page, /<option>\{t\('Check'\)\}<\/option>/);
  assert.doesNotMatch(page, /paid_at/);
  const form = readFileSync(join(here, '../../app/invoices/new/InvoiceFormClient.tsx'), 'utf8');
  assert.match(form, /paid_at: nextStatus === 'paid' \? new Date\(\)\.toISOString\(\) : null/);
  assert.match(form, /payment_method: depositMethod \|\| null/);
  assert.match(form, /formCheckNumberColumn/);
});
