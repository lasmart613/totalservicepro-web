import assert from 'node:assert/strict';
import test from 'node:test';
import {
  closeInvoiceCheckoutAfterOfflinePayment,
  OFFLINE_PAYMENT_ALREADY_PAID,
  OFFLINE_PAYMENT_CHECKOUT_COMPLETED,
  OFFLINE_PAYMENT_CONFLICT,
  OFFLINE_PAYMENT_OVERPAY,
  OFFLINE_PAYMENT_UNREADABLE,
  OFFLINE_PAYMENT_WRITE_FAILED,
  parseOfflinePaymentAmount,
  recordOfflineInvoicePayment,
  type OfflinePaymentInvoice,
  type OfflinePaymentWriter,
} from './record-offline-invoice-payment.ts';
import { VOIDED_INVOICE_MESSAGE } from './void-invoice.ts';

const CHECKOUT = 'https://checkout.stripe.com/c/pay/cs_live_offline';
const SESSION = 'cs_live_offline';

function memoryWriter(
  initial: OfflinePaymentInvoice,
  opts: { failWrite?: boolean; conflict?: boolean } = {}
) {
  let stored: Record<string, unknown> = {
    ...initial,
    invoice_data: initial.invoice_data,
  };
  const writes: Record<string, unknown>[] = [];
  const filters: Record<string, unknown>[] = [];
  const writer: OfflinePaymentWriter = {
    from() {
      return {
        update(payload: Record<string, unknown>) {
          const seen: Record<string, unknown> = {};
          const api = {
            eq(column: string, value: unknown) {
              seen[column] = value;
              return api;
            },
            is(column: string, value: null) {
              seen[`${column}:is`] = value;
              return api;
            },
            select: async () => {
              filters.push({ ...seen });
              if (opts.failWrite) {
                return { data: null, error: { message: 'duplicate key value violates unique constraint' } };
              }
              if (opts.conflict) return { data: [], error: null };
              if (seen.updated_at != null && stored.updated_at != null && seen.updated_at !== stored.updated_at) {
                return { data: [], error: null };
              }
              if (Object.prototype.hasOwnProperty.call(seen, 'amount_paid:is')) {
                if (stored.amount_paid != null) return { data: [], error: null };
              } else if (
                seen.amount_paid !== undefined &&
                (stored.amount_paid == null || Number(seen.amount_paid) !== Number(stored.amount_paid))
              ) {
                return { data: [], error: null };
              }
              writes.push(payload);
              stored = { ...stored, ...payload };
              return { data: [{ id: stored.id }], error: null };
            },
          };
          return api;
        },
      };
    },
  };
  return {
    writer,
    writes,
    filters,
    row: () => stored,
  };
}

function openInvoice(extra: Partial<OfflinePaymentInvoice> = {}): OfflinePaymentInvoice {
  return {
    id: 9,
    status: 'sent',
    total: 80,
    amount_paid: 0,
    updated_at: '2026-12-01T00:00:00.000Z',
    invoice_data: {
      payment_url: CHECKOUT,
      stripe_checkout_session_id: SESSION,
      stripe_open_checkout_session_id: SESSION,
      payment_amount: 80,
    },
    ...extra,
  };
}

test('a recorded full offline payment expires the session and clears payment_url', async () => {
  const db = memoryWriter(openInvoice());
  const expired: string[] = [];
  const result = await recordOfflineInvoicePayment({
    invoice: openInvoice(),
    addAmount: 80,
    method: 'Cash',
    writer: db.writer,
    expireCheckout: async (sessionId) => {
      expired.push(sessionId);
      return 'expired';
    },
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.status, 'paid');
  assert.equal(result.amount_paid, 80);
  assert.equal(result.settled, true);
  assert.deepEqual(expired, [SESSION]);
  const last = db.writes[db.writes.length - 1];
  const data = last.invoice_data as { payment_url?: unknown };
  assert.equal(data.payment_url, null);
  assert.equal((db.row().invoice_data as { payment_url?: unknown }).payment_url, null);
});

test('a partial offline payment expires the full-amount session and clears payment_url', async () => {
  const invoice = openInvoice({ total: 1000, invoice_data: {
    payment_url: CHECKOUT,
    stripe_checkout_session_id: SESSION,
    stripe_open_checkout_session_id: SESSION,
    payment_amount: 1000,
  } });
  const db = memoryWriter(invoice);
  const expired: string[] = [];
  const result = await recordOfflineInvoicePayment({
    invoice,
    addAmount: 400,
    method: 'Check',
    writer: db.writer,
    expireCheckout: async (sessionId) => {
      expired.push(sessionId);
      return 'expired';
    },
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.status, 'partially_paid');
  assert.equal(result.amount_paid, 400);
  assert.equal(result.settled, false);
  assert.deepEqual(expired, [SESSION]);
  const last = db.writes[db.writes.length - 1];
  assert.equal((last.invoice_data as { payment_url?: unknown }).payment_url, null);
});

test('an expire failure is handled safely and does not undo the payment', async () => {
  const db = memoryWriter(openInvoice());
  const logs: string[] = [];
  const result = await recordOfflineInvoicePayment({
    invoice: openInvoice(),
    addAmount: 80,
    method: 'Check',
    writer: db.writer,
    expireCheckout: async () => {
      throw new Error('stripe unavailable');
    },
    log: (message) => {
      logs.push(message);
    },
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.status, 'paid');
  assert.equal(result.amount_paid, 80);
  assert.equal(db.writes[0].amount_paid, 80);
  assert.equal(db.writes[0].status, 'paid');
  assert.ok(logs.some((line) => /expire/i.test(line)));
  const last = db.writes[db.writes.length - 1];
  assert.equal((last.invoice_data as { payment_url?: unknown }).payment_url, null);
});

test('unreadable invoice_data is refused and is not replaced with an empty object', async () => {
  const invoice = openInvoice({ invoice_data: '{not-json' });
  const db = memoryWriter(invoice);
  const result = await recordOfflineInvoicePayment({
    invoice,
    addAmount: 80,
    method: 'Cash',
    writer: db.writer,
    expireCheckout: async () => 'expired',
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.status, 409);
  assert.equal(result.error, OFFLINE_PAYMENT_UNREADABLE);
  assert.equal(db.writes.length, 0);
  assert.equal(db.row().invoice_data, '{not-json');
});

test('a settled invoice refuses another offline payment', async () => {
  const invoice = openInvoice({ status: 'paid', amount_paid: 80 });
  const db = memoryWriter(invoice);
  const result = await recordOfflineInvoicePayment({
    invoice,
    addAmount: 10,
    method: 'Cash',
    writer: db.writer,
    expireCheckout: async () => 'expired',
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.status, 409);
  assert.equal(result.error, OFFLINE_PAYMENT_ALREADY_PAID);
  assert.equal(db.writes.length, 0);
});

test('a completed Checkout refuses the offline payment and leaves payment_url', async () => {
  const db = memoryWriter(openInvoice());
  const result = await recordOfflineInvoicePayment({
    invoice: openInvoice(),
    addAmount: 80,
    method: 'Cash',
    writer: db.writer,
    expireCheckout: async () => 'completed',
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.status, 409);
  assert.equal(result.error, OFFLINE_PAYMENT_CHECKOUT_COMPLETED);
  assert.equal(db.writes.length, 0);
  assert.equal((db.row().invoice_data as { payment_url?: unknown }).payment_url, CHECKOUT);
});

test('offline amounts must be finite and greater than zero', () => {
  assert.equal(parseOfflinePaymentAmount(40), 40);
  assert.equal(parseOfflinePaymentAmount('12.50'), 12.5);
  assert.equal(parseOfflinePaymentAmount(0), null);
  assert.equal(parseOfflinePaymentAmount(-1), null);
  assert.equal(parseOfflinePaymentAmount(Infinity), null);
  assert.equal(parseOfflinePaymentAmount('1e309'), null);
  assert.equal(parseOfflinePaymentAmount(Number.NaN), null);
});

test('a write error is a 500 without the raw database text', async () => {
  const db = memoryWriter(openInvoice(), { failWrite: true });
  const result = await recordOfflineInvoicePayment({
    invoice: openInvoice(),
    addAmount: 80,
    method: 'Cash',
    writer: db.writer,
    expireCheckout: async () => 'expired',
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.status, 500);
  assert.equal(result.error, OFFLINE_PAYMENT_WRITE_FAILED);
  assert.equal(result.error.includes('duplicate key'), false);
});

test('a concurrent amount_paid change returns 409 and does not overwrite', async () => {
  const db = memoryWriter(openInvoice(), { conflict: true });
  const result = await recordOfflineInvoicePayment({
    invoice: openInvoice(),
    addAmount: 80,
    method: 'Cash',
    writer: db.writer,
    expireCheckout: async () => 'expired',
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.status, 409);
  assert.equal(result.error, OFFLINE_PAYMENT_CONFLICT);
  assert.equal(db.writes.length, 0);
  assert.ok(db.filters[0].amount_paid === 0 || db.filters[0].updated_at);
});

test('settle after a form save closes checkout when the stored amount exceeds the remainder', async () => {
  const unpaid = memoryWriter(
    openInvoice({
      amount_paid: 0,
      status: 'sent',
    })
  );
  const unpaidExpired: string[] = [];
  const unpaidClose = await closeInvoiceCheckoutAfterOfflinePayment({
    invoice: openInvoice({ amount_paid: 0, status: 'sent' }),
    writer: unpaid.writer,
    expireCheckout: async (sessionId) => {
      unpaidExpired.push(sessionId);
      return 'expired';
    },
  });
  assert.equal(unpaidClose.ok, true);
  if (unpaidClose.ok) assert.equal(unpaidClose.closed, false);
  assert.deepEqual(unpaidExpired, []);
  assert.equal(unpaid.writes.length, 0);

  const partialInvoice = openInvoice({
    amount_paid: 30,
    status: 'partially_paid',
    invoice_data: {
      payment_url: CHECKOUT,
      stripe_checkout_session_id: SESSION,
      payment_amount: 80,
    },
  });
  const partial = memoryWriter(partialInvoice);
  const partialExpired: string[] = [];
  const partialClose = await closeInvoiceCheckoutAfterOfflinePayment({
    invoice: partialInvoice,
    writer: partial.writer,
    expireCheckout: async (sessionId) => {
      partialExpired.push(sessionId);
      return 'expired';
    },
  });
  assert.equal(partialClose.ok, true);
  if (partialClose.ok) assert.equal(partialClose.closed, true);
  assert.deepEqual(partialExpired, [SESSION]);
  assert.equal((partial.row().invoice_data as { payment_url?: unknown }).payment_url, null);

  const paid = memoryWriter(openInvoice({ amount_paid: 80, status: 'paid' }));
  const paidExpired: string[] = [];
  const paidClose = await closeInvoiceCheckoutAfterOfflinePayment({
    invoice: openInvoice({ amount_paid: 80, status: 'paid' }),
    writer: paid.writer,
    expireCheckout: async (sessionId) => {
      paidExpired.push(sessionId);
      return 'expired';
    },
  });
  assert.equal(paidClose.ok, true);
  if (paidClose.ok) assert.equal(paidClose.closed, true);
  assert.deepEqual(paidExpired, [SESSION]);
  assert.equal((paid.row().invoice_data as { payment_url?: unknown }).payment_url, null);
});

test('legacy paid status is treated as settled even when amount_paid is zero', async () => {
  const invoice = openInvoice({ status: 'paid', amount_paid: 0 });
  const db = memoryWriter(invoice);
  const result = await recordOfflineInvoicePayment({
    invoice,
    addAmount: 80,
    method: 'Cash',
    writer: db.writer,
    expireCheckout: async () => 'expired',
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.error, OFFLINE_PAYMENT_ALREADY_PAID);
});

test('a null amount_paid uses an IS NULL match and still records the payment', async () => {
  const invoice = openInvoice({ amount_paid: null });
  const db = memoryWriter(invoice);
  const result = await recordOfflineInvoicePayment({
    invoice,
    addAmount: 80,
    method: 'Cash',
    writer: db.writer,
    expireCheckout: async () => 'expired',
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.amount_paid, 80);
  assert.ok(db.filters.some((filter) => Object.prototype.hasOwnProperty.call(filter, 'amount_paid:is')));
  assert.equal(db.filters.some((filter) => filter.amount_paid === null), false);
});

test('a credited deposit session is not expired and does not refuse a later offline payment', async () => {
  const invoice = openInvoice({
    total: 1000,
    amount_paid: 300,
    status: 'partially_paid',
    stripe_session_id: 'cs_live_deposit',
    invoice_data: {
      payment_url: CHECKOUT,
      stripe_checkout_session_id: SESSION,
      stripe_open_checkout_session_id: SESSION,
      stripe_checkout_session_ids: ['cs_live_deposit', SESSION],
      stripe_credited_session_id: 'cs_live_deposit',
      stripe_credited_session_ids: ['cs_live_deposit'],
      payment_amount: 1000,
    },
  });
  const db = memoryWriter(invoice);
  const expired: string[] = [];
  const result = await recordOfflineInvoicePayment({
    invoice,
    addAmount: 700,
    method: 'Check',
    writer: db.writer,
    expireCheckout: async (sessionId) => {
      expired.push(sessionId);
      if (sessionId === 'cs_live_deposit') return 'completed';
      return 'already_expired';
    },
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.amount_paid, 1000);
  assert.deepEqual(expired, [SESSION]);
});

test('acceptance checks run before any Checkout expire', async () => {
  const invoice = openInvoice();
  const db = memoryWriter(invoice);
  const expired: string[] = [];
  const overpay = await recordOfflineInvoicePayment({
    invoice,
    addAmount: 90,
    method: 'Cash',
    writer: db.writer,
    expireCheckout: async (sessionId) => {
      expired.push(sessionId);
      return 'expired';
    },
  });
  assert.equal(overpay.ok, false);
  if (!overpay.ok) {
    assert.equal(overpay.status, 400);
    assert.equal(overpay.error, OFFLINE_PAYMENT_OVERPAY);
  }
  const voided = await recordOfflineInvoicePayment({
    invoice: openInvoice({ status: 'void' }),
    addAmount: 80,
    method: 'Cash',
    writer: db.writer,
    expireCheckout: async (sessionId) => {
      expired.push(sessionId);
      return 'expired';
    },
  });
  assert.equal(voided.ok, false);
  if (!voided.ok) {
    assert.equal(voided.status, 409);
    assert.equal(voided.error, VOIDED_INVOICE_MESSAGE);
  }
  assert.deepEqual(expired, []);
  assert.equal(db.writes.length, 0);
});

test('an expire failure log keeps only the error code and message', async () => {
  const db = memoryWriter(openInvoice());
  const details: unknown[] = [];
  const result = await recordOfflineInvoicePayment({
    invoice: openInvoice(),
    addAmount: 80,
    method: 'Check',
    writer: db.writer,
    expireCheckout: async () => {
      const error = new Error('stripe unavailable') as Error & { code?: string; secret?: string };
      error.code = 'stripe_down';
      error.secret = 'do-not-log';
      throw error;
    },
    log: (_message, detail) => {
      details.push(detail);
    },
  });
  assert.equal(result.ok, true);
  const logged = details[0] as { code?: string; message?: string; error?: unknown };
  assert.equal(logged.code, 'stripe_down');
  assert.equal(logged.message, 'stripe unavailable');
  assert.equal('error' in logged, false);
  assert.equal(JSON.stringify(logged).includes('do-not-log'), false);
});
