import assert from 'node:assert/strict';
import test from 'node:test';
import { createHmac } from 'node:crypto';
import { NextRequest } from 'next/server';
import { runSendInvoice } from '../../app/api/billing/send-invoice/route.ts';
import { runUpgradeWebhook } from '../../app/api/billing/upgrade/webhook/route.ts';
import { runConfirmInvoice } from '../../app/api/billing/invoices/confirm/route.ts';
import { resetDocumentSendRateLimit } from './send-rate-limit.ts';
import { alreadyAppliedSession } from './apply-invoice-payment.ts';
import { applyInvoiceCheckoutSession } from './persist-invoice-payment.ts';

type Row = Record<string, unknown>;

const WEBHOOK_SECRET = 'whsec_invoice_credit_test';

function sign(body: string, timestamp: string): string {
  const v1 = createHmac('sha256', WEBHOOK_SECRET).update(`${timestamp}.${body}`).digest('hex');
  return `t=${timestamp},v1=${v1}`;
}

function sharedDb(invoice: Row) {
  const tables: Record<string, Row[]> = {
    user_profiles: [
      {
        id: 'user-1',
        organization_id: 7,
        first_name: 'Ada',
        last_name: 'Lovelace',
        role: 'company_admin',
      },
    ],
    organization_memberships: [{ user_id: 'user-1', organization_id: 7, role: 'company_admin' }],
    organizations: [
      {
        id: 7,
        name: 'Cedar Laser Service',
        email: 'shop@cedar.test',
        type: 'laser_service',
      },
    ],
    service_invoices: [invoice],
    service_invoice_stripe_payments: [],
    notifications: [],
  };
  let notes = 0;
  const payments = new Set<string>();
  const client = {
    notes: () => notes,
    notifications: () => tables.notifications,
    invoice: () => tables.service_invoices[0],
    auth: {
      getUser: async () => ({ data: { user: { id: 'user-1', email: 'ada@cedar.test' } }, error: null }),
    },
    rpc(fn: string, args: Record<string, unknown>) {
      if (fn === 'take_document_send_slot') {
        return Promise.resolve({ data: { ok: true, id: 1, stamp: 1 }, error: null });
      }
      if (fn === 'release_document_send_slot') {
        return Promise.resolve({ data: null, error: null });
      }
      if (fn === 'flag_service_invoice_checkout_reconciliation') {
        const row = tables.service_invoices[0];
        const raw = row.invoice_data;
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
        row.invoice_data = typeof raw === 'string' ? JSON.stringify(data) : data;
        return Promise.resolve({ data: { added, invoice_id: args.p_invoice_id }, error: null });
      }
      const row = tables.service_invoices[0];
      const sessionId = String(args.p_session_id || '');
      const amount = Math.round((Number(args.p_amount) || 0) * 100) / 100;
      if (String(args.p_invoice_id) !== String(row.id)) {
        return Promise.resolve({ data: { ok: false, reason: 'invoice_not_found' }, error: null });
      }
      if (payments.has(sessionId)) {
        return Promise.resolve({
          data: { ok: true, claimed: false, status: row.status, amount_paid: row.amount_paid },
          error: null,
        });
      }
      const total = Math.round((Number(row.total) || 0) * 100) / 100;
      const paid = Math.round((Number(row.amount_paid) || 0) * 100) / 100;
      const newPaid = Math.round((paid + amount) * 100) / 100;
      const status = total > 0 && newPaid + 0.004 >= total ? 'paid' : 'partially_paid';
      payments.add(sessionId);
      tables.service_invoice_stripe_payments.push({
        invoice_id: row.id,
        session_id: sessionId,
        outcome: 'credited',
      });
      row.amount_paid = newPaid;
      row.status = status;
      row.stripe_session_id = sessionId;
      const data =
        row.invoice_data && typeof row.invoice_data === 'object'
          ? { ...(row.invoice_data as Record<string, unknown>) }
          : {};
      const ids = Array.isArray(data.stripe_checkout_session_ids)
        ? data.stripe_checkout_session_ids.map(String)
        : [];
      if (!ids.includes(sessionId)) ids.push(sessionId);
      data.stripe_checkout_session_id = sessionId;
      data.stripe_checkout_session_ids = ids;
      data.stripe_credited_session_id = sessionId;
      const credited = Array.isArray(data.stripe_credited_session_ids)
        ? data.stripe_credited_session_ids.map(String)
        : [];
      if (!credited.includes(sessionId)) credited.push(sessionId);
      data.stripe_credited_session_ids = credited;
      delete data.stripe_open_checkout_session_id;
      data.deposit = newPaid;
      row.invoice_data = data;
      return Promise.resolve({ data: { ok: true, claimed: true, status, amount_paid: newPaid }, error: null });
    },
    from(table: string) {
      const filters: { col: string; val: unknown }[] = [];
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
        insert(row: Row) {
          op = 'insert';
          if (table === 'notifications') {
            notes += 1;
            tables.notifications.push(row);
          }
          if (table === 'service_invoice_stripe_payments') {
            tables.service_invoice_stripe_payments.push(row);
            payments.add(String(row.session_id || ''));
          }
          return Promise.resolve({ error: null });
        },
        eq(col: string, val: unknown) {
          filters.push({ col, val });
          return api;
        },
        filter(col: string, _op: string, val: unknown) {
          filters.push({ col, val });
          return api;
        },
        is(col: string, val: unknown) {
          filters.push({ col, val });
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
            return Promise.resolve({ data: tables.organization_memberships, error: null });
          }
          if (table === 'service_invoice_stripe_payments') {
            const rows = (tables.service_invoice_stripe_payments || []).filter((row) =>
              filters.every((filter) => row[filter.col] != null && String(row[filter.col]) === String(filter.val))
            );
            return Promise.resolve({ data: rows, error: null });
          }
          return api;
        },
        maybeSingle: async () => {
          const rows = tables[table] || [];
          const found = rows.find((row) =>
            filters.every((filter) => {
              if (filter.col === 'invoice_data->>stripe_checkout_session_id') {
                const data = row.invoice_data as { stripe_checkout_session_id?: string } | undefined;
                return String(data?.stripe_checkout_session_id || '') === String(filter.val);
              }
              if (filter.col === 'invoice_data') {
                return JSON.stringify(row[filter.col] ?? null) === JSON.stringify(filter.val ?? null);
              }
              if (filter.val == null) return row[filter.col] == null;
              return row[filter.col] != null && String(row[filter.col]) === String(filter.val);
            })
          );
          if (op === 'select') {
            return { data: found ? { ...found, invoice_data: found.invoice_data } : null, error: null };
          }
          if (op === 'update' && found && payload) {
            Object.assign(found, payload);
            return { data: { id: found.id }, error: null };
          }
          return { data: null, error: null };
        },
        then(onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) {
          if (op === 'update' && payload) {
            const found = (tables[table] || []).find((row) =>
              filters.every((filter) => {
                if (filter.col === 'invoice_data->>stripe_checkout_session_id') {
                  const data = row.invoice_data as { stripe_checkout_session_id?: string } | undefined;
                  return String(data?.stripe_checkout_session_id || '') === String(filter.val);
                }
                if (filter.col === 'updated_at') return true;
                return row[filter.col] != null && String(row[filter.col]) === String(filter.val);
              })
            );
            if (found) Object.assign(found, payload);
            return Promise.resolve({ data: found ? [{ id: found.id }] : [], error: null }).then(
              onFulfilled,
              onRejected
            );
          }
          if (table === 'organization_memberships') {
            return Promise.resolve({ data: tables.organization_memberships, error: null }).then(
              onFulfilled,
              onRejected
            );
          }
          return Promise.resolve({ data: null, error: null }).then(onFulfilled, onRejected);
        },
      };
      return api;
    },
  };
  return client;
}

function sendRequest() {
  return new NextRequest('https://repairplanet.net/api/billing/send-invoice', {
    method: 'POST',
    headers: { authorization: 'Bearer session-token', 'content-type': 'application/json' },
    body: JSON.stringify({ invoice_id: 42, include_payment_link: true }),
  });
}

function webhookRequest(sessionId: string) {
  const body = JSON.stringify({
    id: 'evt_invoice_pay',
    type: 'checkout.session.completed',
    data: { object: { id: sessionId } },
  });
  const timestamp = String(Math.floor(Date.now() / 1000));
  return new NextRequest('https://repairplanet.net/api/billing/upgrade/webhook', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'stripe-signature': sign(body, timestamp),
    },
    body,
  });
}

async function withMailAndSecrets<T>(run: () => Promise<T>): Promise<T> {
  const previous = {
    resend: process.env.RESEND_API_KEY,
    stripe: process.env.STRIPE_SECRET_KEY,
    webhook: process.env.STRIPE_WEBHOOK_SECRET,
  };
  process.env.RESEND_API_KEY = 'resend-test';
  process.env.STRIPE_SECRET_KEY = 'sk_test_invoice_credit';
  process.env.STRIPE_WEBHOOK_SECRET = WEBHOOK_SECRET;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: unknown) => {
    if (!String(url).includes('api.resend.com')) throw new Error(`unexpected fetch ${String(url)}`);
    return new Response(JSON.stringify({ id: 'msg-invoice' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  try {
    return await run();
  } finally {
    globalThis.fetch = originalFetch;
    if (previous.resend == null) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = previous.resend;
    if (previous.stripe == null) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = previous.stripe;
    if (previous.webhook == null) delete process.env.STRIPE_WEBHOOK_SECRET;
    else process.env.STRIPE_WEBHOOK_SECRET = previous.webhook;
  }
}

async function sendPayLink(db: ReturnType<typeof sharedDb>, sessionId: string, amountCents: number) {
  resetDocumentSendRateLimit();
  const res = await runSendInvoice(sendRequest(), {
    userClient: db as never,
    adminClient: db as never,
    createCheckout: async () => ({
      ok: true as const,
      url: `https://checkout.stripe.com/c/pay/${sessionId}`,
      sessionId,
      livemode: false,
    }),
  });
  const json = await res.json();
  assert.equal(res.status, 200, JSON.stringify(json));
  assert.equal(json.stripeSessionId, sessionId);
  const data = db.invoice().invoice_data as Record<string, unknown>;
  assert.equal(data.stripe_checkout_session_id, sessionId);
  assert.equal(data.stripe_open_checkout_session_id, sessionId);
  assert.equal(alreadyAppliedSession(db.invoice() as never, sessionId), false);
  return amountCents;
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

async function deliverWebhook(db: ReturnType<typeof sharedDb>, sessionId: string, amountCents: number) {
  const res = await runUpgradeWebhook(webhookRequest(sessionId), {
    writer: db as never,
    retrieveSession: async () => paidSession(sessionId, '42', amountCents),
  });
  const json = await res.json();
  assert.equal(res.status, 200, JSON.stringify(json));
  return json;
}

async function deliverConfirm(db: ReturnType<typeof sharedDb>, sessionId: string, amountCents: number) {
  const res = await runConfirmInvoice(sessionId, {
    writer: db as never,
    retrieveSession: async () => paidSession(sessionId, '42', amountCents),
  });
  const json = await res.json();
  assert.equal(res.status, 200, JSON.stringify(json));
  return json;
}

test('send-invoice link is credited once when the webhook arrives before confirm', async () => {
  await withMailAndSecrets(async () => {
    const db = sharedDb({
      id: 42,
      organization_id: 7,
      customer_name: 'Cedar Clinic',
      invoice_number: 'INV-100',
      total: 100,
      amount_paid: 0,
      status: 'sent',
      created_by: 'user-1',
      invoice_data: {
        custEmail: 'clinic@cedar.test',
        line_items: [{ description: 'Handpiece service', qty: 1, unit_price: 100, ext: 100 }],
      },
    });
    await sendPayLink(db, 'cs_test_full1', 10000);
    assert.equal(Number(db.invoice().amount_paid) || 0, 0);

    const first = await deliverWebhook(db, 'cs_test_full1', 10000);
    assert.equal(first.alreadyApplied, false);
    assert.equal(Number(db.invoice().amount_paid), 100);
    assert.equal(db.notes(), 1);

    const webhookReplay = await deliverWebhook(db, 'cs_test_full1', 10000);
    const confirm = await deliverConfirm(db, 'cs_test_full1', 10000);
    const confirmReplay = await deliverConfirm(db, 'cs_test_full1', 10000);
    assert.equal(webhookReplay.alreadyApplied, true);
    assert.equal(confirm.alreadyApplied, true);
    assert.equal(confirmReplay.alreadyApplied, true);
    assert.equal(Number(db.invoice().amount_paid), 100);
    assert.equal(db.notes(), 1);
  });
});

test('send-invoice link is credited once when confirm arrives before the webhook', async () => {
  await withMailAndSecrets(async () => {
    const db = sharedDb({
      id: 42,
      organization_id: 7,
      customer_name: 'Cedar Clinic',
      invoice_number: 'INV-100',
      total: 100,
      amount_paid: 0,
      status: 'sent',
      created_by: 'user-1',
      invoice_data: {
        custEmail: 'clinic@cedar.test',
        line_items: [{ description: 'Handpiece service', qty: 1, unit_price: 100, ext: 100 }],
      },
    });
    await sendPayLink(db, 'cs_test_full2', 10000);

    const first = await deliverConfirm(db, 'cs_test_full2', 10000);
    assert.equal(first.alreadyApplied, false);
    assert.equal(Number(db.invoice().amount_paid), 100);

    const confirmReplay = await deliverConfirm(db, 'cs_test_full2', 10000);
    const webhook = await deliverWebhook(db, 'cs_test_full2', 10000);
    const webhookReplay = await deliverWebhook(db, 'cs_test_full2', 10000);
    assert.equal(confirmReplay.alreadyApplied, true);
    assert.equal(webhook.alreadyApplied, true);
    assert.equal(webhookReplay.alreadyApplied, true);
    assert.equal(Number(db.invoice().amount_paid), 100);
    assert.equal(db.notes(), 1);
  });
});

test('a deposit link credits on top of an earlier recorded deposit', async () => {
  await withMailAndSecrets(async () => {
    const db = sharedDb({
      id: 42,
      organization_id: 7,
      customer_name: 'Cedar Clinic',
      invoice_number: 'INV-100',
      total: 100,
      amount_paid: 20,
      status: 'partially_paid',
      created_by: 'user-1',
      invoice_data: {
        custEmail: 'clinic@cedar.test',
        deposit: 20,
        dueNow: 50,
        deferred: 50,
        deferredReleased: false,
        line_items: [{ description: 'Handpiece service', qty: 1, unit_price: 100, ext: 100 }],
      },
    });
    await sendPayLink(db, 'cs_test_deposit30', 3000);
    assert.equal(Number(db.invoice().amount_paid), 20);
    const data = db.invoice().invoice_data as Record<string, unknown>;
    assert.equal(data.payment_amount, 30);

    const first = await deliverWebhook(db, 'cs_test_deposit30', 3000);
    assert.equal(first.alreadyApplied, false);
    assert.equal(Number(db.invoice().amount_paid), 50);

    const confirm = await deliverConfirm(db, 'cs_test_deposit30', 3000);
    const webhookReplay = await deliverWebhook(db, 'cs_test_deposit30', 3000);
    assert.equal(confirm.alreadyApplied, true);
    assert.equal(webhookReplay.alreadyApplied, true);
    assert.equal(Number(db.invoice().amount_paid), 50);
    assert.equal(db.notes(), 1);
  });
});

test('a cash-copied unpaid link is flagged through webhook and confirm instead of credited', async () => {
  await withMailAndSecrets(async () => {
    const db = sharedDb({
      id: 42,
      organization_id: 7,
      customer_name: 'Cedar Clinic',
      invoice_number: 'INV-100',
      total: 100,
      amount_paid: 100,
      status: 'paid',
      payment_method: 'Check',
      created_by: 'user-1',
      updated_at: '2026-12-01T00:00:00.000Z',
      invoice_data: {
        deposit: 100,
        stripe_checkout_session_id: 'cs_test_copied',
        stripe_checkout_session_ids: ['cs_test_copied'],
        last_payment_method: 'Check',
        line_items: [{ description: 'Handpiece service', qty: 1, unit_price: 100, ext: 100 }],
      },
    });

    const first = await deliverWebhook(db, 'cs_test_copied', 10000);
    assert.equal(first.alreadyApplied, true);
    assert.equal(first.needsReconciliation, true);
    assert.equal(Number(db.invoice().amount_paid), 100);
    assert.equal(db.notes(), 1);
    assert.equal(db.notifications()[0].type, 'general');
    assert.equal(db.notifications()[0].link, '/invoices/new?id=42');
    const flagged = db.invoice().invoice_data as Record<string, unknown>;
    assert.deepEqual(flagged.stripe_checkout_sessions_needing_reconciliation, ['cs_test_copied']);

    const webhookReplay = await deliverWebhook(db, 'cs_test_copied', 10000);
    const confirm = await deliverConfirm(db, 'cs_test_copied', 10000);
    const confirmReplay = await deliverConfirm(db, 'cs_test_copied', 10000);
    assert.equal(webhookReplay.needsReconciliation, true);
    assert.equal(confirm.needsReconciliation, true);
    assert.equal(confirmReplay.needsReconciliation, true);
    assert.equal(Number(db.invoice().amount_paid), 100);
    assert.equal(db.notes(), 1);
  });
});

test('an earlier credited partial stays idempotent through webhook and confirm', async () => {
  await withMailAndSecrets(async () => {
    const db = sharedDb({
      id: 42,
      organization_id: 7,
      customer_name: 'Cedar Clinic',
      invoice_number: 'INV-100',
      total: 100,
      amount_paid: 0,
      status: 'sent',
      created_by: 'user-1',
      invoice_data: {
        line_items: [{ description: 'Handpiece service', qty: 1, unit_price: 100, ext: 100 }],
      },
    });

    const first = await applyInvoiceCheckoutSession({
      writer: db as never,
      session: paidSession('cs_test_partial_a', '42', 4000),
    });
    assert.equal(first.ok, true);
    if (first.ok) assert.equal(first.applied.alreadyApplied, false);
    assert.equal(Number(db.invoice().amount_paid), 40);

    const second = await applyInvoiceCheckoutSession({
      writer: db as never,
      session: paidSession('cs_test_partial_b', '42', 6000),
    });
    assert.equal(second.ok, true);
    if (second.ok) assert.equal(second.applied.alreadyApplied, false);
    assert.equal(Number(db.invoice().amount_paid), 100);
    const data = db.invoice().invoice_data as Record<string, unknown>;
    assert.deepEqual(data.stripe_credited_session_ids, ['cs_test_partial_a', 'cs_test_partial_b']);

    const webhookReplay = await deliverWebhook(db, 'cs_test_partial_a', 4000);
    const confirmReplay = await deliverConfirm(db, 'cs_test_partial_a', 4000);
    const laterWebhook = await deliverWebhook(db, 'cs_test_partial_b', 6000);
    const laterConfirm = await deliverConfirm(db, 'cs_test_partial_b', 6000);
    assert.equal(webhookReplay.alreadyApplied, true);
    assert.equal(confirmReplay.alreadyApplied, true);
    assert.equal(laterWebhook.alreadyApplied, true);
    assert.equal(laterConfirm.alreadyApplied, true);
    assert.equal(webhookReplay.needsReconciliation, undefined);
    assert.equal(confirmReplay.needsReconciliation, undefined);
    assert.equal(Number(db.invoice().amount_paid), 100);
    assert.equal(db.notes(), 2);
  });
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
