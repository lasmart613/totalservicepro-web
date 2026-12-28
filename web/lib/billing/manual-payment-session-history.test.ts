/**
 * Browser cash and check saves must keep credited-session history and the
 * reconciliation list exactly as stored. Only the server Stripe apply path
 * writes that history. A later replay must not credit the invoice again.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  alreadyAppliedSession,
  buildInvoicePaymentPatch,
  checkoutSessionNeedsReconciliation,
} from './apply-invoice-payment.ts';
import { mergeFormInvoiceData } from './invoice-form-data.ts';
import { sealClientInvoicePaymentKeys } from './invoice-payment-fields.ts';
import { mergePayeeIntoInvoiceData } from './invoice-payee.ts';
import { applyInvoiceCheckoutSession } from './persist-invoice-payment.ts';

type Row = Record<string, unknown>;

function browserManualPayment(invoice: Row, addAmount: number, method: string): Row {
  const patch = buildInvoicePaymentPatch({
    invoice,
    addAmount,
    method,
  });
  return {
    ...invoice,
    ...patch,
    invoice_data: sealClientInvoicePaymentKeys(invoice.invoice_data, patch.invoice_data),
  };
}

function paidSession(sessionId: string, invoiceId: string, amountCents: number) {
  return {
    id: sessionId,
    mode: 'payment',
    status: 'complete',
    payment_status: 'paid',
    amount_total: amountCents,
    metadata: { kind: 'invoice_pay', invoice_id: invoiceId },
  };
}

function memoryWriter(initial: Row) {
  let stored = { ...initial, invoice_data: initial.invoice_data };
  let writes = 0;
  const writer = {
    writes: () => writes,
    invoice: () => stored,
    async rpc(name: string, args: { p_session_id?: unknown }) {
      if (name !== 'flag_service_invoice_checkout_reconciliation') {
        return { data: null, error: { code: 'PGRST202', message: `Could not find the function public.${name}` } };
      }
      const raw = stored.invoice_data;
      const data =
        typeof raw === 'string'
          ? (JSON.parse(raw) as Row)
          : { ...((raw && typeof raw === 'object' ? raw : {}) as Row) };
      const sessionId = String(args.p_session_id || '');
      const flagged = Array.isArray(data.stripe_checkout_sessions_needing_reconciliation)
        ? [...(data.stripe_checkout_sessions_needing_reconciliation as unknown[])].map(String)
        : [];
      const added = Boolean(sessionId) && !flagged.includes(sessionId);
      if (added) flagged.push(sessionId);
      data.stripe_checkout_sessions_needing_reconciliation = flagged;
      stored = {
        ...stored,
        invoice_data: typeof raw === 'string' ? JSON.stringify(data) : data,
      };
      return { data: { added }, error: null };
    },
    from(table: string) {
      let op: 'select' | 'update' | 'insert' = 'select';
      let payload: Row | null = null;
      const api = {
        select() {
          return api;
        },
        update(next: Row) {
          op = 'update';
          payload = next;
          return api;
        },
        insert() {
          return Promise.resolve({ error: null });
        },
        eq() {
          return api;
        },
        is() {
          return api;
        },
        or() {
          return api;
        },
        limit() {
          return api;
        },
        maybeSingle: async () => {
          if (table !== 'service_invoices') return { data: null, error: null };
          if (op === 'select') return { data: { ...stored }, error: null };
          if (op === 'update' && payload) {
            writes += 1;
            stored = { ...stored, ...payload };
            return { data: { id: stored.id }, error: null };
          }
          return { data: null, error: null };
        },
      };
      return api;
    },
  };
  return writer;
}

test('a browser cash payment after a Stripe credit keeps credited-session history unchanged', () => {
  const invoice = {
    id: 44,
    total: 150,
    amount_paid: 50,
    status: 'partially_paid',
    payment_method: 'Stripe',
    stripe_session_id: 'cs_live_credit',
    invoice_data: {
      deposit: 50,
      custEmail: 'clinic@example.test',
      stripe_checkout_session_id: 'cs_live_credit',
      stripe_checkout_session_ids: ['cs_live_credit'],
      stripe_credited_session_id: 'cs_live_credit',
      stripe_credited_session_ids: ['cs_live_credit'],
      stripe_checkout_sessions_needing_reconciliation: ['cs_live_old_flag'],
      last_payment_method: 'Stripe',
    },
  };
  const saved = browserManualPayment(invoice, 40, 'Check');
  const data = saved.invoice_data as Row;
  assert.equal(saved.amount_paid, 90);
  assert.equal(saved.status, 'partially_paid');
  assert.equal(saved.payment_method, 'Check');
  assert.equal(data.deposit, 90);
  assert.equal(data.last_payment_method, 'Check');
  assert.deepEqual(data.stripe_credited_session_ids, ['cs_live_credit']);
  assert.equal(data.stripe_credited_session_id, 'cs_live_credit');
  assert.deepEqual(data.stripe_checkout_sessions_needing_reconciliation, ['cs_live_old_flag']);
  assert.equal(data.custEmail, 'clinic@example.test');
  assert.equal(saved.stripe_session_id, 'cs_live_credit');
});

test('a browser cash payment leaves absent credited-session fields absent', () => {
  const invoice = {
    id: 45,
    total: 80,
    amount_paid: 0,
    status: 'sent',
    invoice_data: {
      stripe_checkout_session_id: 'cs_live_unpaid',
      stripe_open_checkout_session_id: 'cs_live_unpaid',
    },
  };
  const saved = browserManualPayment(invoice, 80, 'Check');
  const data = saved.invoice_data as Row;
  assert.equal(saved.amount_paid, 80);
  assert.equal(saved.status, 'paid');
  assert.equal('stripe_credited_session_ids' in data, false);
  assert.equal('stripe_credited_session_id' in data, false);
  assert.equal('stripe_checkout_sessions_needing_reconciliation' in data, false);
  assert.equal(data.stripe_checkout_session_id, 'cs_live_unpaid');
});

test('client form and payee saves preserve credited-session fields exactly, including absence', () => {
  const stored = {
    note: 'keep',
    stripe_credited_session_ids: ['cs_live_credit'],
    stripe_checkout_sessions_needing_reconciliation: ['cs_live_flag'],
  };
  const form = mergeFormInvoiceData(stored, {
    note: 'edited',
    stripe_credited_session_ids: ['cs_evil'],
    stripe_checkout_sessions_needing_reconciliation: ['cs_evil'],
  });
  assert.equal(form.note, 'edited');
  assert.deepEqual(form.stripe_credited_session_ids, ['cs_live_credit']);
  assert.deepEqual(form.stripe_checkout_sessions_needing_reconciliation, ['cs_live_flag']);

  const absent = mergePayeeIntoInvoiceData(
    { note: 'keep' },
    { payee_kind: 'organization', payee_name: '' }
  );
  assert.equal('stripe_credited_session_ids' in absent, false);
  assert.equal('stripe_checkout_sessions_needing_reconciliation' in absent, false);

  const planted = sealClientInvoicePaymentKeys(undefined, {
    note: 'new',
    stripe_credited_session_ids: ['cs_evil'],
    stripe_checkout_sessions_needing_reconciliation: ['cs_evil'],
  });
  assert.equal(planted.note, 'new');
  assert.equal('stripe_credited_session_ids' in planted, false);
  assert.equal('stripe_checkout_sessions_needing_reconciliation' in planted, false);
});

test('replaying a Stripe credit after a browser cash payment does not credit again', async () => {
  const credited = buildInvoicePaymentPatch({
    invoice: {
      id: 46,
      total: 100,
      amount_paid: 0,
      status: 'sent',
      invoice_data: { stripe_open_checkout_session_id: 'cs_live_paid' },
    },
    addAmount: 60,
    method: 'Stripe',
    sessionId: 'cs_live_paid',
  });
  const afterStripe = {
    id: 46,
    total: 100,
    amount_paid: credited.amount_paid,
    status: credited.status,
    payment_method: 'Stripe',
    stripe_session_id: 'cs_live_paid',
    created_by: 'user-1',
    organization_id: 7,
    invoice_data: credited.invoice_data,
  };
  assert.deepEqual(credited.invoice_data.stripe_credited_session_ids, ['cs_live_paid']);

  const afterCash = browserManualPayment(afterStripe, 40, 'Check');
  assert.equal(afterCash.amount_paid, 100);
  assert.equal(alreadyAppliedSession(afterCash, 'cs_live_paid'), true);
  assert.equal(checkoutSessionNeedsReconciliation(afterCash, 'cs_live_paid'), false);

  const db = memoryWriter(afterCash);
  const replay = await applyInvoiceCheckoutSession({
    writer: db as never,
    session: paidSession('cs_live_paid', '46', 6000),
  });
  assert.equal(replay.ok, true);
  if (replay.ok) {
    assert.equal(replay.applied.alreadyApplied, true);
    assert.equal(replay.applied.needsReconciliation, undefined);
    assert.equal(replay.applied.amountPaid, 100);
  }
  assert.equal(Number(db.invoice().amount_paid), 100);
  assert.equal(db.writes(), 0);
});

test('a claimed legacy Stripe credit stays a duplicate after a browser cash payment', async () => {
  const invoice = {
    id: 47,
    total: 120,
    amount_paid: 120,
    status: 'paid',
    payment_method: 'Stripe',
    stripe_session_id: 'cs_live_legacy_paid',
    created_by: 'user-1',
    organization_id: 7,
    invoice_data: {
      deposit: 120,
      stripe_checkout_session_id: 'cs_live_legacy_paid',
      stripe_checkout_session_ids: ['cs_live_legacy_paid'],
      last_payment_method: 'Stripe',
    },
  };
  const afterCash = browserManualPayment(invoice, 0, 'Check');
  const data = afterCash.invoice_data as Row;
  assert.equal('stripe_credited_session_ids' in data, false);
  assert.equal(afterCash.stripe_session_id, 'cs_live_legacy_paid');
  assert.equal(alreadyAppliedSession(afterCash, 'cs_live_legacy_paid'), true);

  const db = memoryWriter(afterCash);
  const replay = await applyInvoiceCheckoutSession({
    writer: db as never,
    session: paidSession('cs_live_legacy_paid', '47', 12000),
  });
  assert.equal(replay.ok, true);
  if (replay.ok) {
    assert.equal(replay.applied.alreadyApplied, true);
    assert.equal(replay.applied.needsReconciliation, undefined);
  }
  assert.equal(Number(db.invoice().amount_paid), 120);
  assert.equal(db.writes(), 0);
});

test('an ambiguous legacy session after a browser cash payment is flagged and not credited again', async () => {
  const invoice = {
    id: 48,
    total: 100,
    amount_paid: 100,
    status: 'paid',
    payment_method: 'Stripe',
    created_by: 'user-1',
    organization_id: 7,
    invoice_data: {
      deposit: 100,
      stripe_checkout_session_id: 'cs_live_ambiguous',
      stripe_checkout_session_ids: ['cs_live_ambiguous'],
      last_payment_method: 'Stripe',
    },
  };
  const afterCash = browserManualPayment(invoice, 0, 'Check');
  assert.equal(alreadyAppliedSession(afterCash, 'cs_live_ambiguous'), false);
  assert.equal(checkoutSessionNeedsReconciliation(afterCash, 'cs_live_ambiguous'), true);

  const db = memoryWriter(afterCash);
  const replay = await applyInvoiceCheckoutSession({
    writer: db as never,
    session: paidSession('cs_live_ambiguous', '48', 10000),
  });
  assert.equal(replay.ok, true);
  if (replay.ok) {
    assert.equal(replay.applied.needsReconciliation, true);
    assert.equal(replay.applied.amountPaid, 100);
  }
  assert.equal(Number(db.invoice().amount_paid), 100);
  const flagged = db.invoice().invoice_data as Row;
  assert.deepEqual(flagged.stripe_checkout_sessions_needing_reconciliation, ['cs_live_ambiguous']);
});
