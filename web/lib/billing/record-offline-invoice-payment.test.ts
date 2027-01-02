import assert from 'node:assert/strict';
import test from 'node:test';
import {
  closeSettledInvoiceCheckout,
  recordOfflineInvoicePayment,
  type OfflinePaymentInvoice,
  type OfflinePaymentWriter,
} from './record-offline-invoice-payment.ts';

const CHECKOUT = 'https://checkout.stripe.com/c/pay/cs_live_offline';
const SESSION = 'cs_live_offline';

function memoryWriter(initial: OfflinePaymentInvoice) {
  let stored: Record<string, unknown> = {
    ...initial,
    invoice_data: initial.invoice_data,
  };
  const writes: Record<string, unknown>[] = [];
  const writer: OfflinePaymentWriter = {
    from() {
      return {
        update(payload: Record<string, unknown>) {
          return {
            eq: async () => {
              writes.push(payload);
              stored = { ...stored, ...payload };
              return { error: null };
            },
          };
        },
      };
    },
  };
  return {
    writer,
    writes,
    row: () => stored,
  };
}

function openInvoice(extra: Partial<OfflinePaymentInvoice> = {}): OfflinePaymentInvoice {
  return {
    id: 9,
    status: 'sent',
    total: 80,
    amount_paid: 0,
    invoice_data: {
      payment_url: CHECKOUT,
      stripe_checkout_session_id: SESSION,
      stripe_open_checkout_session_id: SESSION,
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

test('a partial offline payment stays recorded and leaves the Checkout session open', async () => {
  const db = memoryWriter(openInvoice());
  const expired: string[] = [];
  const result = await recordOfflineInvoicePayment({
    invoice: openInvoice(),
    addAmount: 30,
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
  assert.equal(result.amount_paid, 30);
  assert.equal(result.settled, false);
  assert.deepEqual(expired, []);
  assert.equal(db.writes.length, 1);
  const data = db.writes[0].invoice_data as { payment_url?: unknown };
  assert.equal(data.payment_url, CHECKOUT);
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

test('settle after a form save closes checkout only when the remaining balance is gone', async () => {
  const unpaid = memoryWriter(openInvoice({ amount_paid: 30, status: 'partially_paid' }));
  const unpaidExpired: string[] = [];
  const unpaidClose = await closeSettledInvoiceCheckout({
    invoice: openInvoice({ amount_paid: 30, status: 'partially_paid' }),
    writer: unpaid.writer,
    expireCheckout: async (sessionId) => {
      unpaidExpired.push(sessionId);
      return 'expired';
    },
  });
  assert.equal(unpaidClose.closed, false);
  assert.deepEqual(unpaidExpired, []);
  assert.equal(unpaid.writes.length, 0);

  const paid = memoryWriter(openInvoice({ amount_paid: 80, status: 'paid' }));
  const paidExpired: string[] = [];
  const paidClose = await closeSettledInvoiceCheckout({
    invoice: openInvoice({ amount_paid: 80, status: 'paid' }),
    writer: paid.writer,
    expireCheckout: async (sessionId) => {
      paidExpired.push(sessionId);
      return 'expired';
    },
  });
  assert.equal(paidClose.closed, true);
  assert.deepEqual(paidExpired, [SESSION]);
  assert.equal((paid.row().invoice_data as { payment_url?: unknown }).payment_url, null);
});
