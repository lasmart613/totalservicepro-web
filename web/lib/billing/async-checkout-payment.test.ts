import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyInvoiceCheckoutSession } from './persist-invoice-payment.ts';
import { applyPartCheckoutSession } from './apply-part-order.ts';
import { partOrderFromCheckoutSession } from './stripe-connect.ts';

const here = dirname(fileURLToPath(import.meta.url));
const QA_ORG = 2655;

function invoiceWriter(initial: Record<string, unknown>) {
  const row = {
    ...initial,
    invoice_data:
      initial.invoice_data && typeof initial.invoice_data === 'object'
        ? { ...(initial.invoice_data as Record<string, unknown>) }
        : {},
  };
  let creditWrites = 0;
  const payments = new Set<string>();
  const writer = {
    rpc(_fn: string, args: Record<string, unknown>) {
      const sessionId = String(args.p_session_id || '');
      if (payments.has(sessionId)) {
        return Promise.resolve({
          data: { ok: true, claimed: false, status: row.status, amount_paid: row.amount_paid },
          error: null,
        });
      }
      const amount = Math.round((Number(args.p_amount) || 0) * 100) / 100;
      const paid = Math.round((Number(row.amount_paid) || 0) * 100) / 100;
      const total = Math.round((Number(row.total) || 0) * 100) / 100;
      const newPaid = Math.round((paid + amount) * 100) / 100;
      payments.add(sessionId);
      creditWrites += 1;
      row.amount_paid = newPaid;
      row.status = total > 0 && newPaid + 0.004 >= total ? 'paid' : 'partially_paid';
      row.stripe_session_id = sessionId;
      return Promise.resolve({
        data: { ok: true, claimed: true, status: row.status, amount_paid: newPaid },
        error: null,
      });
    },
    from(table: string) {
      const filters: Record<string, unknown> = {};
      const api = {
        select() {
          return api;
        },
        update() {
          return api;
        },
        insert() {
          return Promise.resolve({ error: null });
        },
        eq(col: string, val: unknown) {
          filters[col] = val;
          return api;
        },
        or() {
          return api;
        },
        order() {
          return api;
        },
        limit() {
          if (table === 'organization_memberships') {
            return Promise.resolve({ data: [{ user_id: 'admin-1', role: 'owner' }], error: null });
          }
          return api;
        },
        maybeSingle: async () => {
          if (table === 'organizations') {
            return { data: { id: QA_ORG, currency_code: 'usd' }, error: null };
          }
          if (table === 'service_invoice_stripe_payments') {
            const sessionId = String(filters.session_id || '');
            if (!payments.has(sessionId)) return { data: null, error: null };
            return { data: { invoice_id: String(row.id), outcome: 'credited' }, error: null };
          }
          if (table !== 'service_invoices') return { data: null, error: null };
          return { data: { ...row, invoice_data: { ...(row.invoice_data as Record<string, unknown>) } }, error: null };
        },
      };
      return api;
    },
  };
  return {
    writer,
    get creditWrites() {
      return creditWrites;
    },
    get amountPaid() {
      return Number(row.amount_paid) || 0;
    },
  };
}

function partWriter() {
  const orders = new Map<string, { id: string; listing_id: string; payout_status: string }>();
  let inserts = 0;
  const writer = {
    rpc(name: string) {
      if (name !== 'marketplace_order_claim_stock') {
        return Promise.resolve({ data: null, error: { message: 'missing function' } });
      }
      return Promise.resolve({ data: 'claimed', error: null });
    },
    from(table: string) {
      const filters: Record<string, unknown> = {};
      let payload: Record<string, unknown> | null = null;
      const api = {
        select() {
          return api;
        },
        insert(next: Record<string, unknown>) {
          payload = next;
          return api;
        },
        update() {
          return api;
        },
        eq(col: string, val: unknown) {
          filters[col] = val;
          return api;
        },
        maybeSingle: async () => {
          if (table === 'marketplace_orders' && payload) {
            const sessionId = String(payload.stripe_checkout_session_id || '');
            if (orders.has(sessionId)) {
              return { data: null, error: { message: 'duplicate key value violates unique constraint' } };
            }
            inserts += 1;
            const row = {
              id: `order-${inserts}`,
              listing_id: String(payload.listing_id || ''),
              payout_status: String(payload.payout_status || 'held'),
            };
            orders.set(sessionId, row);
            return { data: { id: row.id }, error: null };
          }
          if (table === 'marketplace_orders') {
            const found = orders.get(String(filters.stripe_checkout_session_id || ''));
            return { data: found || null, error: null };
          }
          if (table === 'marketplace_listings') {
            return { data: { id: filters.id, quantity: 3, status: 'active' }, error: null };
          }
          return { data: null, error: null };
        },
      };
      return api;
    },
  };
  return {
    writer,
    get inserts() {
      return inserts;
    },
  };
}

const invoice = {
  id: 44,
  total: 100,
  status: 'sent',
  amount_paid: 0,
  invoice_number: '1044',
  customer_name: 'Clinic',
  created_by: 'user-1',
  organization_id: QA_ORG,
  stripe_session_id: null,
  invoice_data: {
    payment_currency: 'usd',
    payment_amount_minor: 10000,
    stripe_checkout_session_id: 'cs_test_async',
  },
};

function invoiceSession(paymentStatus: string) {
  return {
    id: 'cs_test_async',
    mode: 'payment',
    status: 'complete',
    payment_status: paymentStatus,
    amount_total: 10000,
    currency: 'usd',
    metadata: {
      kind: 'invoice_pay',
      invoice_id: '44',
      charge_currency: 'usd',
      charge_amount_minor: '10000',
    },
  };
}

function partSession(paymentStatus: string) {
  return {
    id: 'cs_test_part_async',
    mode: 'payment',
    status: 'complete',
    payment_status: paymentStatus,
    amount_total: 5000,
    currency: 'usd',
    metadata: {
      marketplace_kind: 'part',
      marketplace_listing_id: 'listing-qa',
      seller_organization_id: String(QA_ORG),
      quantity: '1',
    },
  };
}

test('an unpaid delayed invoice Checkout session is not credited', async () => {
  const db = invoiceWriter(invoice);
  const result = await applyInvoiceCheckoutSession({
    writer: db.writer as never,
    session: invoiceSession('unpaid'),
  });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.reason, 'not_paid');
    assert.equal(result.retry, false);
  }
  assert.equal(db.creditWrites, 0);
  assert.equal(db.amountPaid, 0);
});

test('a paid delayed invoice Checkout session credits once', async () => {
  const db = invoiceWriter(invoice);
  const session = invoiceSession('paid');
  const first = await applyInvoiceCheckoutSession({ writer: db.writer as never, session });
  const second = await applyInvoiceCheckoutSession({ writer: db.writer as never, session });
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  if (first.ok) assert.equal(first.applied.alreadyApplied, false);
  if (second.ok) assert.equal(second.applied.alreadyApplied, true);
  assert.equal(db.creditWrites, 1);
  assert.equal(db.amountPaid, 100);
});

test('an unpaid delayed part Checkout session is not recorded', async () => {
  const parsed = partOrderFromCheckoutSession(partSession('unpaid'));
  assert.equal(parsed.ok, false);
  if (!parsed.ok) assert.equal(parsed.reason, 'not_paid');
  const db = partWriter();
  const result = await applyPartCheckoutSession({
    writer: db.writer as never,
    session: partSession('unpaid'),
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, 'not_paid');
  assert.equal(db.inserts, 0);
});

test('a paid delayed part Checkout session records once', async () => {
  const db = partWriter();
  const session = partSession('paid');
  const first = await applyPartCheckoutSession({ writer: db.writer as never, session });
  const second = await applyPartCheckoutSession({ writer: db.writer as never, session });
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  if (first.ok) assert.equal(first.applied.alreadyApplied, false);
  if (second.ok) assert.equal(second.applied.alreadyApplied, true);
  assert.equal(db.inserts, 1);
});

test('the webhook credits delayed payments only for invoices and part orders', () => {
  const webhook = readFileSync(join(here, '../../app/api/billing/upgrade/webhook/route.ts'), 'utf8');
  assert.match(webhook, /checkout\.session\.async_payment_succeeded/);
  assert.match(webhook, /isCheckoutPaymentEvent/);
  assert.match(webhook, /async_payment_not_invoice_or_part/);
  assert.match(webhook, /must later be subscribed to this event/);
  assert.match(webhook, /invoiceCheckoutWebhookDecision/);
});
