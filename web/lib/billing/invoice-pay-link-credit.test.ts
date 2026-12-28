import assert from 'node:assert/strict';
import test from 'node:test';
import { mergePaymentFieldsIntoInvoiceData } from './invoice-row-load.ts';
import { applyInvoiceCheckoutSession } from './persist-invoice-payment.ts';
import { alreadyAppliedSession } from './apply-invoice-payment.ts';

type InvoiceState = {
  id: string;
  total: number;
  status: string;
  amount_paid: number;
  invoice_number: string;
  customer_name: string;
  created_by: string;
  organization_id: number;
  stripe_session_id: string | null;
  invoice_data: Record<string, unknown>;
};

function memoryWriter(initial: InvoiceState) {
  let invoice = { ...initial, invoice_data: { ...initial.invoice_data } };
  let notes = 0;
  const writer = {
    notes: () => notes,
    invoice: () => invoice,
    from(table: string) {
      let op: 'select' | 'update' | 'insert' = 'select';
      let payload: Record<string, unknown> | null = null;
      const api = {
        select() {
          return api;
        },
        update(next: Record<string, unknown>) {
          op = 'update';
          payload = next;
          return api;
        },
        insert() {
          if (table === 'notifications') notes += 1;
          return Promise.resolve({ error: null });
        },
        eq() {
          return api;
        },
        or(filter: string) {
          api.filter = filter;
          return api;
        },
        filter: '',
        limit() {
          return api;
        },
        maybeSingle: async () => {
          if (table !== 'service_invoices') return { data: null, error: null };
          if (op === 'select') return { data: { ...invoice, invoice_data: { ...invoice.invoice_data } }, error: null };
          if (op === 'update' && payload) {
            const session = String(payload.stripe_session_id || '');
            if (api.filter && invoice.stripe_session_id && invoice.stripe_session_id === session) {
              return { data: null, error: null };
            }
            invoice = {
              ...invoice,
              ...payload,
              invoice_data: {
                ...invoice.invoice_data,
                ...((payload.invoice_data as Record<string, unknown>) || {}),
              },
              stripe_session_id:
                payload.stripe_session_id == null
                  ? invoice.stripe_session_id
                  : String(payload.stripe_session_id),
              amount_paid: Number(payload.amount_paid ?? invoice.amount_paid),
              status: String(payload.status ?? invoice.status),
            };
            return { data: { id: invoice.id }, error: null };
          }
          return { data: null, error: null };
        },
      };
      return api;
    },
  };
  return writer;
}

test('a pay link created before payment is credited once by webhook and confirm', async () => {
  const writer = memoryWriter({
    id: '44',
    total: 100,
    status: 'sent',
    amount_paid: 0,
    invoice_number: '1044',
    customer_name: 'Clinic',
    created_by: 'user-1',
    organization_id: 42,
    stripe_session_id: null,
    invoice_data: { line_items: [{ description: 'Repair', ext: 100 }] },
  });

  const linked = mergePaymentFieldsIntoInvoiceData(writer.invoice(), {
    payment_url: 'https://checkout.stripe.com/c/pay/cs_test_link1',
    stripe_checkout_session_id: 'cs_test_link1',
    payment_amount: 100,
    payment_kind: 'full',
  });
  assert.ok(linked);
  writer.invoice().invoice_data = linked;
  assert.equal(alreadyAppliedSession(writer.invoice(), 'cs_test_link1'), false);

  const session = {
    id: 'cs_test_link1',
    mode: 'payment',
    status: 'complete',
    payment_status: 'paid',
    amount_total: 10000,
    metadata: { kind: 'invoice_pay', invoice_id: '44' },
  };

  const webhook = await applyInvoiceCheckoutSession({ writer: writer as never, session });
  assert.equal(webhook.ok, true);
  if (webhook.ok) {
    assert.equal(webhook.applied.alreadyApplied, false);
    assert.equal(webhook.applied.amountPaid, 100);
  }
  assert.equal(writer.invoice().amount_paid, 100);
  assert.equal(writer.invoice().status, 'paid');
  assert.equal(writer.notes(), 1);

  const webhookReplay = await applyInvoiceCheckoutSession({ writer: writer as never, session });
  const confirmReplay = await applyInvoiceCheckoutSession({ writer: writer as never, session });
  assert.equal(webhookReplay.ok, true);
  assert.equal(confirmReplay.ok, true);
  if (webhookReplay.ok) assert.equal(webhookReplay.applied.alreadyApplied, true);
  if (confirmReplay.ok) assert.equal(confirmReplay.applied.alreadyApplied, true);
  assert.equal(writer.invoice().amount_paid, 100);
  assert.equal(writer.notes(), 1);
});

test('a missing invoice is logged without customer details', async () => {
  const warnings: unknown[][] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args);
  };
  try {
    const writer = {
      from() {
        const api = {
          select() {
            return api;
          },
          eq() {
            return api;
          },
          maybeSingle: async () => ({ data: null, error: null }),
        };
        return api;
      },
    };
    const result = await applyInvoiceCheckoutSession({
      writer: writer as never,
      session: {
        id: 'cs_test_missing',
        mode: 'payment',
        status: 'complete',
        payment_status: 'paid',
        amount_total: 5000,
        metadata: { kind: 'invoice_pay', invoice_id: 'missing-9' },
        customer_email: 'clinic@example.com',
      },
    });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.reason, 'invoice_not_found');
    const logged = JSON.stringify(warnings);
    assert.match(logged, /missing-9/);
    assert.match(logged, /cs_test_missing/);
    assert.equal(logged.includes('clinic@example.com'), false);
  } finally {
    console.warn = original;
  }
});
