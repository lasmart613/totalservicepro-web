import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  applyInvoiceStatusGuard,
  invoiceDraftLockedHint,
  invoicePaymentBlocksStatusChange,
  invoicePaymentWriteRejected,
  invoiceStatusBlocksDraftDowngrade,
  preserveInvoiceDeliveryFields,
  preserveUnchangedLegacyDeposit,
  protectRecordedInvoicePayment,
} from './invoice-status-guard.ts';

const here = dirname(fileURLToPath(import.meta.url));

const sentAt = '2026-11-01T15:04:05.000Z';

function draftPayload(extra: Record<string, unknown> = {}) {
  return {
    customer_name: 'Larry Clinic',
    description: 'handpiece notes',
    total: 120,
    status: 'draft',
    amount_paid: 25,
    paid_at: null,
    payment_method: 'Check',
    sent_at: null,
    email_sent: false,
    delivery_status: null,
    invoice_data: {
      line_items: [{ description: 'service', qty: 1 }],
      sent_at: null,
      email_sent: false,
      delivery_status: '',
      custEmail: 'clinic@example.com',
    },
    ...extra,
  };
}

test('a draft save keeps cc_emails from the last send and does not reopen the invoice', () => {
  const guarded = applyInvoiceStatusGuard(
    draftPayload({
      invoice_data: {
        line_items: [{ description: 'service', qty: 1 }],
        custEmail: 'clinic@example.com',
        cc_emails: [],
      },
    }),
    'sent',
    'draft',
    { cc_emails: ['office@clinic.test'], sent_at: sentAt, email_sent: true }
  );
  assert.equal(guarded.downgradeBlocked, true);
  assert.equal(guarded.status, 'sent');
  assert.equal(Object.prototype.hasOwnProperty.call(guarded.payload, 'status'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(guarded.payload, 'total'), true);
  const data = guarded.payload.invoice_data as Record<string, unknown>;
  assert.deepEqual(data.cc_emails, ['office@clinic.test']);
  assert.equal(data.sent_at, sentAt);
});

test('sent → draft is blocked and sent_at / delivery / email-sent stay', () => {
  const previous = {
    sent_at: sentAt,
    email_sent: true,
    delivery_status: 'delivered',
    email_id: 're_123',
    line_items: [{ description: 'old' }],
  };
  const guarded = applyInvoiceStatusGuard(draftPayload(), 'sent', 'draft', previous);

  assert.equal(guarded.downgradeBlocked, true);
  assert.equal(guarded.status, 'sent');
  assert.equal(Object.prototype.hasOwnProperty.call(guarded.payload, 'status'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(guarded.payload, 'sent_at'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(guarded.payload, 'email_sent'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(guarded.payload, 'delivery_status'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(guarded.payload, 'paid_at'), false);
  assert.equal(guarded.payload.amount_paid, 25);
  assert.equal(guarded.payload.description, 'handpiece notes');
  assert.equal(guarded.payload.customer_name, 'Larry Clinic');

  const data = guarded.payload.invoice_data as Record<string, unknown>;
  assert.equal(data.sent_at, sentAt);
  assert.equal(data.email_sent, true);
  assert.equal(data.delivery_status, 'delivered');
  assert.equal(data.email_id, 're_123');
  assert.deepEqual(data.line_items, [{ description: 'service', qty: 1 }]);
  assert.equal(data.custEmail, 'clinic@example.com');
  assert.equal(invoiceDraftLockedHint('sent'), 'Already sent. Edits are saved without changing status');
  assert.equal(invoiceDraftLockedHint('SENT'), 'Already sent. Edits are saved without changing status');
  assert.equal(invoiceStatusBlocksDraftDowngrade('sent'), true);

  for (const existing of ['SENT', 'overdue', 'unpaid', 'invoiced']) {
    const kept = applyInvoiceStatusGuard(draftPayload(), existing, 'draft', previous);
    assert.equal(kept.downgradeBlocked, true, existing);
    assert.equal(kept.status, existing.trim().toLowerCase());
    assert.equal(Object.prototype.hasOwnProperty.call(kept.payload, 'status'), false, existing);
    assert.equal(kept.payload.amount_paid, 25, existing);
    const data = kept.payload.invoice_data as Record<string, unknown>;
    assert.equal(data.sent_at, sentAt, existing);
  }
});

test('draft → draft is allowed', () => {
  const guarded = applyInvoiceStatusGuard(draftPayload(), 'draft', 'draft');
  assert.equal(guarded.downgradeBlocked, false);
  assert.equal(guarded.status, 'draft');
  assert.equal(guarded.payload.status, 'draft');
  assert.equal(guarded.payload.description, 'handpiece notes');
  assert.equal(guarded.payload.sent_at, null);
  assert.equal(invoiceStatusBlocksDraftDowngrade('draft'), false);
  assert.equal(invoiceStatusBlocksDraftDowngrade(''), false);
  assert.equal(invoiceStatusBlocksDraftDowngrade(null), false);

  const blank = applyInvoiceStatusGuard(draftPayload(), null, 'draft');
  assert.equal(blank.downgradeBlocked, false);
  assert.equal(blank.payload.status, 'draft');
});

test('draft → sent is allowed', () => {
  const guarded = applyInvoiceStatusGuard(
    {
      ...draftPayload(),
      status: 'sent',
      paid_at: null,
    },
    'draft',
    'sent'
  );
  assert.equal(guarded.downgradeBlocked, false);
  assert.equal(guarded.status, 'sent');
  assert.equal(guarded.payload.status, 'sent');
  assert.equal(guarded.payload.description, 'handpiece notes');
  assert.equal(guarded.payload.paid_at, null);
});

test('paid, partial, and void are not downgraded to draft', () => {
  for (const existing of ['paid', 'partially_paid', 'partial', 'void', 'voided', 'cancelled', 'canceled'] as const) {
    const guarded = applyInvoiceStatusGuard(
      draftPayload({
        voided_at: '2026-11-02T00:00:00.000Z',
        void_reason: 'duplicate',
      }),
      existing,
      'draft',
      { sent_at: sentAt, email_sent: true }
    );
    assert.equal(guarded.downgradeBlocked, true, existing);
    assert.equal(guarded.status, existing);
    assert.equal(Object.prototype.hasOwnProperty.call(guarded.payload, 'status'), false, existing);
    assert.equal(Object.prototype.hasOwnProperty.call(guarded.payload, 'paid_at'), false, existing);
    assert.equal(Object.prototype.hasOwnProperty.call(guarded.payload, 'amount_paid'), false, existing);
    assert.equal(Object.prototype.hasOwnProperty.call(guarded.payload, 'payment_method'), false, existing);
    assert.equal(Object.prototype.hasOwnProperty.call(guarded.payload, 'voided_at'), false, existing);
    assert.equal(Object.prototype.hasOwnProperty.call(guarded.payload, 'void_reason'), false, existing);
    assert.equal(guarded.payload.description, 'handpiece notes');
    const data = guarded.payload.invoice_data as Record<string, unknown>;
    assert.equal(data.sent_at, sentAt, existing);
    assert.equal(data.email_sent, true, existing);
  }
  assert.equal(invoiceDraftLockedHint('paid'), 'Already paid. Edits are saved without changing status');
  assert.equal(
    invoiceDraftLockedHint('partially_paid'),
    'Already partially paid. Edits are saved without changing status'
  );
  assert.equal(invoiceDraftLockedHint('partial'), 'Already partially paid. Edits are saved without changing status');
  assert.equal(invoiceDraftLockedHint('void'), 'Already void. Edits are saved without changing status');
  assert.equal(invoiceDraftLockedHint('voided'), 'Already void. Edits are saved without changing status');
});

test('paid invoices cannot move backward and recorded payments cannot shrink', () => {
  assert.equal(invoicePaymentBlocksStatusChange('paid', 'sent'), true);
  assert.equal(invoicePaymentBlocksStatusChange('paid', 'partially_paid'), true);
  assert.equal(invoicePaymentBlocksStatusChange('paid', 'paid'), false);
  assert.equal(invoicePaymentBlocksStatusChange('paid', 'void'), false);
  assert.equal(invoicePaymentBlocksStatusChange('partially_paid', 'sent'), true);
  assert.equal(invoicePaymentBlocksStatusChange('sent', 'paid'), false);
  assert.equal(invoicePaymentBlocksStatusChange('partially_paid', 'paid'), false);

  const paidAt = '2026-11-02T12:00:00.000Z';
  const refused = {
    status: 'sent',
    amount_paid: 0,
    paid_at: null,
    description: 'notes stay',
    invoice_data: { deposit: 0 },
  };
  const stored = { status: 'paid', amount_paid: 120, paid_at: paidAt, payment_method: 'Stripe' };
  assert.equal(invoicePaymentWriteRejected(refused, stored), true);
  const kept = applyInvoiceStatusGuard(refused, 'paid', 'sent', undefined, stored);
  assert.equal(kept.downgradeBlocked, true);
  assert.equal(invoicePaymentWriteRejected(kept.payload, stored), true);
  assert.equal(kept.payload.amount_paid, 0);

  assert.equal(
    invoicePaymentWriteRejected(
      { status: 'partially_paid', amount_paid: 10, invoice_data: { deposit: 10 } },
      { status: 'partially_paid', amount_paid: 40, paid_at: null }
    ),
    true
  );
  assert.equal(
    invoicePaymentWriteRejected(
      { amount_paid: 40, invoice_data: { deposit: 10 } },
      { status: 'partially_paid', amount_paid: 40, paid_at: null }
    ),
    true
  );
  assert.equal(
    invoicePaymentWriteRejected(
      { status: 'paid', amount_paid: 120, paid_at: paidAt, invoice_data: { deposit: 120 } },
      { status: 'partially_paid', amount_paid: 40, paid_at: null }
    ),
    false
  );
  const raised = protectRecordedInvoicePayment(
    { status: 'paid', amount_paid: 120, paid_at: paidAt, invoice_data: { deposit: 40 } },
    { status: 'partially_paid', amount_paid: 40, paid_at: null, payment_method: 'Check' }
  );
  assert.equal((raised.invoice_data as { deposit: number }).deposit, 120);
  assert.equal(
    invoicePaymentWriteRejected(
      { status: 'void', void_reason: 'duplicate' },
      { status: 'sent', amount_paid: 0, paid_at: null }
    ),
    false
  );
  assert.equal(
    invoicePaymentWriteRejected(
      { description: 'delivery note', invoice_data: { deposit: 0 } },
      { status: 'paid', amount_paid: 120, paid_at: paidAt, invoice_data: { deposit: 0 } }
    ),
    false
  );
  assert.equal(
    invoicePaymentWriteRejected(
      { invoice_data: { deposit: 0 } },
      { status: 'paid', amount_paid: 120, paid_at: paidAt, invoice_data: { deposit: 40 } }
    ),
    true
  );
  assert.equal(
    invoicePaymentWriteRejected(
      { amount_paid: 120, invoice_data: { deposit: 10 } },
      { status: 'paid', amount_paid: 120, paid_at: paidAt, invoice_data: { deposit: 0 } }
    ),
    true
  );
  const legacy = protectRecordedInvoicePayment(
    { description: 'delivery note', amount_paid: 120, invoice_data: { deposit: 0 } },
    { status: 'paid', amount_paid: 120, paid_at: paidAt, invoice_data: { deposit: 0 } }
  );
  assert.equal((legacy.invoice_data as { deposit: number }).deposit, 0);
  const notesOnly = preserveUnchangedLegacyDeposit(
    { description: 'notes only', amount_paid: 120, invoice_data: { deposit: 120, note: 'keep' } },
    { status: 'paid', amount_paid: 120, paid_at: paidAt, invoice_data: { deposit: 0 } },
    true
  );
  assert.equal((notesOnly.invoice_data as { deposit: number }).deposit, 0);
  const explicit = preserveUnchangedLegacyDeposit(
    { amount_paid: 120, invoice_data: { deposit: 10 } },
    { status: 'paid', amount_paid: 120, paid_at: paidAt, invoice_data: { deposit: 0 } },
    false
  );
  assert.equal((explicit.invoice_data as { deposit: number }).deposit, 10);
  assert.equal(
    invoicePaymentWriteRejected(explicit, {
      status: 'paid',
      amount_paid: 120,
      paid_at: paidAt,
      invoice_data: { deposit: 0 },
    }),
    true
  );
  const paidAgain = protectRecordedInvoicePayment(
    { status: 'paid', amount_paid: 150, invoice_data: { deposit: 150 } },
    { status: 'paid', amount_paid: 120, paid_at: paidAt, invoice_data: { deposit: 0 } }
  );
  assert.equal((paidAgain.invoice_data as { deposit: number }).deposit, 150);
});

test('sent → paid and paid → void are not treated as a draft downgrade', () => {
  const paid = applyInvoiceStatusGuard(
    { status: 'paid', amount_paid: 120, paid_at: sentAt, description: 'paid in full' },
    'sent',
    'paid'
  );
  assert.equal(paid.downgradeBlocked, false);
  assert.equal(paid.payload.status, 'paid');
  assert.equal(paid.payload.amount_paid, 120);
  assert.equal(paid.payload.paid_at, sentAt);

  const voided = applyInvoiceStatusGuard(
    { status: 'void', void_reason: 'duplicate', description: 'void me' },
    'paid',
    'void'
  );
  assert.equal(voided.downgradeBlocked, false);
  assert.equal(voided.payload.status, 'void');
  assert.equal(voided.payload.void_reason, 'duplicate');
});

test('preserveInvoiceDeliveryFields puts back cleared send keys and keeps line edits', () => {
  const next = preserveInvoiceDeliveryFields(
    { line_items: [{ description: 'edited' }], sent_at: null, email_sent: false },
    { sent_at: sentAt, email_sent: true, delivery: { state: 'delivered' }, note: 'keep out' }
  );
  assert.equal(next.sent_at, sentAt);
  assert.equal(next.email_sent, true);
  assert.deepEqual(next.delivery, { state: 'delivered' });
  assert.deepEqual(next.line_items, [{ description: 'edited' }]);
  assert.equal(Object.prototype.hasOwnProperty.call(next, 'note'), false);
});

test('invoice form disables Save Draft after send and saves edits without drafting', () => {
  const src = readFileSync(join(here, '../../app/invoices/new/InvoiceFormClient.tsx'), 'utf8');
  const saveStart = src.indexOf('async function saveInvoice');
  const saveEnd = src.indexOf('function buildInvoiceEmailHtml');
  const saveFn = src.slice(saveStart, saveEnd);
  const guardAt = saveFn.indexOf('applyInvoiceStatusGuard');
  const writeAt = saveFn.indexOf('writeWithColumnRetry');
  assert.ok(guardAt > 0 && writeAt > guardAt, 'guard runs before the service_invoices write');
  assert.match(saveFn, /preserveStatus/);
  assert.match(saveFn, /guarded\.payload/);
  assert.match(saveFn, /setStatus\(guarded\.status\)/);
  assert.match(saveFn, /guarded\.downgradeBlocked/);
  assert.doesNotMatch(saveFn, /setStatus\(nextStatus\)/);
  assert.match(src, /draftLocked \? invoiceDraftLockedHint\(status\)/);
  assert.match(src, /\{t\('Save Draft'\)\}/);
  assert.match(src, /aria-disabled="true"/);
  assert.match(src, /title=\{t\(draftLockedHint\)\}/);
  assert.match(src, /aria-label=\{t\(draftLockedHint\)\}/);
  assert.match(src, /t\('Save changes'\)/);
  assert.match(src, /saveInvoice\(status, \{ preserveStatus: true \}\)/);
  assert.match(src, /invoicePaymentBlocksStatusChange/);
  assert.match(src, /loadStoredInvoicePayment/);
  assert.match(src, /Recorded payments stay on this invoice/);
  assert.match(src, /invoicePaymentWriteRejected/);
  assert.match(src, /INVOICE_PAYMENT_NOT_SAVED/);
  assert.match(src, /preserveUnchangedLegacyDeposit/);
  assert.match(src, /setDeposit\(loadedReceivedRef\.current\)/);
  const blockedReturn = saveFn.slice(saveFn.indexOf('invoicePaymentBlocksStatusChange'));
  assert.match(blockedReturn, /return null;/);
  assert.doesNotMatch(
    saveFn.slice(saveFn.indexOf('invoicePaymentBlocksStatusChange'), saveFn.indexOf('resolveInvoiceSaveStatus')),
    /return existingId/
  );
  const rejectedReturn = saveFn.slice(saveFn.indexOf('invoicePaymentWriteRejected'));
  assert.match(rejectedReturn, /return null;/);
  assert.doesNotMatch(
    saveFn.slice(saveFn.indexOf('invoicePaymentWriteRejected'), saveFn.indexOf('payloadSignatureRef')),
    /return existingId/
  );
  const collect = src.slice(src.indexOf('async function collectRemainingBalance'), src.indexOf('function noteCardPayout'));
  assert.match(collect, /if \(id\)/);
  assert.match(collect, /setDeferredReleased\(wasReleased\)/);
  assert.match(collect, /setChargeDepositOnly\(wasChargeOnly\)/);
  const finalize = src.slice(src.indexOf('async function finalizeAndEmail'), src.indexOf('async function resendEmail'));
  assert.match(finalize, /if \(!id\) return;/);
  assert.doesNotMatch(src, /invoiceDraftSaveLabel/);
  const lockedButton = src.slice(src.indexOf('{draftLocked && ('), src.indexOf("{draftLocked && !voided && ("));
  assert.match(lockedButton, /disabled/);
  assert.doesNotMatch(lockedButton, /saveInvoice\('draft'\)/);
});

test('a rejected payment save returns null so callers do not treat it as saved', () => {
  const src = readFileSync(join(here, '../../app/invoices/new/InvoiceFormClient.tsx'), 'utf8');
  const saveStart = src.indexOf('async function saveInvoice');
  const saveEnd = src.indexOf('function buildInvoiceEmailHtml');
  const saveFn = src.slice(saveStart, saveEnd);
  const blocked = saveFn.slice(
    saveFn.indexOf('invoicePaymentBlocksStatusChange'),
    saveFn.indexOf('resolveInvoiceSaveStatus')
  );
  assert.match(blocked, /toast\.error/);
  assert.match(blocked, /return null;/);
  assert.doesNotMatch(blocked, /return existingId/);
  const rejected = saveFn.slice(
    saveFn.indexOf('invoicePaymentWriteRejected'),
    saveFn.indexOf('payloadSignatureRef')
  );
  assert.match(rejected, /toast\.error/);
  assert.match(rejected, /setDeposit\(loadedReceivedRef\.current\)/);
  assert.match(rejected, /return null;/);
  assert.doesNotMatch(rejected, /return existingId/);
  const collect = src.slice(
    src.indexOf('async function collectRemainingBalance'),
    src.indexOf('function noteCardPayout')
  );
  assert.match(collect, /if \(id\)/);
  assert.match(collect, /setDeferredReleased\(wasReleased\)/);
  const finalize = src.slice(src.indexOf('async function finalizeAndEmail'), src.indexOf('async function resendEmail'));
  assert.match(finalize, /if \(!id\) return;/);
});

test('000990 migration protects recorded payments and rolls back to 000955', () => {
  const migrationsDir = join(here, '../../supabase/migrations');
  const sql = readFileSync(
    join(migrationsDir, '20261228_000990_service_invoice_protect_recorded_payments.sql'),
    'utf8'
  );
  const rollback = readFileSync(
    join(migrationsDir, '20261228_000990_service_invoice_protect_recorded_payments_rollback.sql'),
    'utf8'
  );
  assert.match(sql, /000990 drift: apply 000955 before 000990/);
  assert.match(sql, /cc_emails/);
  assert.match(sql, /recorded invoice payment cannot be reduced/);
  assert.match(sql, /invoice deposit cannot fall below the recorded payment/);
  assert.match(sql, /partially_paid/);
  const body = sql.slice(sql.indexOf('CREATE OR REPLACE FUNCTION'));
  assert.doesNotMatch(body, /payment_url/);
  assert.doesNotMatch(body, /stripe_checkout_session_id/);
  assert.doesNotMatch(sql, /UPDATE\s+public\.service_invoices/i);
  assert.match(rollback, /'cc_emails'/);
  assert.match(rollback, /IF new_status <> '' AND new_status <> 'draft' THEN/);
  const live = readFileSync(join(migrationsDir, '20261111_000955_invoice_cc_emails_delivery.sql'), 'utf8');
  assert.match(live, /'cc_emails'/);
  assert.match(live, /SECURITY INVOKER/);
  assert.match(live, /SET search_path = public, pg_temp/);
  const proof = readFileSync(
    join(here, '../../supabase/tests/20261228_service_invoice_protect_recorded_payments.sql'),
    'utf8'
  );
  assert.match(proof, /PASS refused payment change raises and leaves the paid row/);
  assert.match(proof, /PASS rollback restores the 000955 function/);
  assert.match(proof, /Never production/);
});

test('finalized-status migration keeps status and does not rewrite invoice rows', () => {
  const migrationsDir = join(here, '../../supabase/migrations');
  const names = readdirSync(migrationsDir).filter((name) => name.endsWith('.sql'));
  const matches = names
    .filter((name) => name.includes('service_invoice_keep_finalized_status'))
    .sort();
  assert.deepEqual(matches, [
    '20261105_000952_service_invoice_keep_finalized_status.sql',
    '20261105_000952_service_invoice_keep_finalized_status_rollback.sql',
  ]);
  const sql = readFileSync(
    join(migrationsDir, '20261105_000952_service_invoice_keep_finalized_status.sql'),
    'utf8'
  );
  const firstSql = sql
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .trim()
    .split(';')[0]
    .trim();
  assert.equal(firstSql, "SET LOCAL lock_timeout = '5s'");
  assert.doesNotMatch(sql, /\bCOMMIT\b/i);
  assert.doesNotMatch(sql, /\bCONCURRENTLY\b/i);
  assert.doesNotMatch(sql, /UPDATE\s+public\.service_invoices/i);
  assert.doesNotMatch(sql, /organization_id\s*=\s*4\b/);
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.service_invoices_keep_finalized_status\(\)/);
  assert.match(sql, /SECURITY INVOKER/);
  assert.match(sql, /SET search_path = public, pg_temp/);
  assert.match(sql, /IF TG_OP IS DISTINCT FROM 'UPDATE' THEN/);
  assert.match(sql, /IF old_status = '' OR old_status = 'draft' THEN/);
  assert.match(sql, /IF new_status <> '' AND new_status <> 'draft' THEN/);
  assert.match(sql, /NEW\.status := OLD\.status/);
  assert.doesNotMatch(sql, /RAISE EXCEPTION/);
  for (const status of ['paid', 'partially_paid', 'partial', 'void', 'voided', 'cancelled', 'canceled']) {
    assert.match(sql, new RegExp(`'${status}'`));
  }
  assert.match(sql, /sent_at/);
  assert.match(sql, /email_sent/);
  assert.match(sql, /delivery_status/);
  assert.match(sql, /invoice_data/);
  assert.match(
    sql,
    /REVOKE EXECUTE ON FUNCTION public\.service_invoices_keep_finalized_status\(\) FROM PUBLIC, anon, authenticated/
  );
  assert.match(
    sql,
    /CREATE TRIGGER service_invoices_keep_finalized_status\s+BEFORE UPDATE ON public\.service_invoices\s+FOR EACH ROW\s+EXECUTE FUNCTION public\.service_invoices_keep_finalized_status\(\)/
  );

  const rollback = readFileSync(
    join(migrationsDir, '20261105_000952_service_invoice_keep_finalized_status_rollback.sql'),
    'utf8'
  );
  assert.match(rollback, /DROP TRIGGER IF EXISTS service_invoices_keep_finalized_status ON public\.service_invoices/);
  assert.match(rollback, /DROP FUNCTION IF EXISTS public\.service_invoices_keep_finalized_status\(\)/);
  assert.doesNotMatch(rollback, /UPDATE\s+public\.service_invoices/i);
});
