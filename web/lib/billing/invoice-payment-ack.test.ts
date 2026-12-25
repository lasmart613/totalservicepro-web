import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildPaymentAckContent,
  paymentAckEligibility,
  paymentAckGate,
  paymentAckPlainText,
  paymentAckSubject,
  serverPaymentAckEnv,
} from './invoice-payment-ack.ts';
import { deliverInvoicePaymentAck } from './invoice-payment-ack-send.ts';

const here = dirname(fileURLToPath(import.meta.url));

const paidRow = {
  id: 8806202,
  organization_id: 88062,
  status: 'paid',
  total: 40,
  amount_paid: 40,
  paid_at: '2026-09-28T15:04:05.000Z',
  payment_method: 'Check',
  check_number: '1042',
  invoice_number: 'INV-1042',
  invoice_data: {},
  payment_ack_pending_at: '2026-09-28T15:04:06.000Z',
  payment_ack_sent_at: null,
};

function calls() {
  const seen: Array<{ url: string; body: Record<string, unknown> }> = [];
  let claims = 0;
  let marks = 0;
  let releases = 0;
  let documents = 0;
  let held = false;
  return {
    seen,
    counts: () => ({ claims, marks, releases, documents }),
    fetchImpl: async (url: string, init?: { body?: string }) => {
      seen.push({ url, body: JSON.parse(String(init?.body || '{}')) });
      return new Response(JSON.stringify({ id: 'msg-test' }), { status: 200 });
    },
    claim: async () => {
      claims += 1;
      if (held) return false;
      held = true;
      return true;
    },
    markSent: async () => {
      marks += 1;
      return true;
    },
    releaseClaim: async () => {
      releases += 1;
      held = false;
    },
    loadInvoiceHtml: async () => {
      documents += 1;
      return '<p>invoice</p>';
    },
  };
}

test('payment ack stays off unless the server allow flag is set outside Netlify', () => {
  assert.deepEqual(paymentAckGate({}), { deliver: false, reason: 'gate_off' });
  assert.deepEqual(paymentAckGate({ INVOICE_PAYMENT_ACK_SEND: 'yes' }), { deliver: false, reason: 'gate_off' });
  assert.deepEqual(paymentAckGate({ INVOICE_PAYMENT_ACK_SEND: 'allow' }), { deliver: true });
  for (const context of ['production', 'deploy-preview', 'branch-deploy', 'preview']) {
    assert.deepEqual(
      paymentAckGate({
        CONTEXT: context,
        INVOICE_PAYMENT_ACK_SEND: 'allow',
        RESEND_API_KEY: 'live-key',
      }),
      { deliver: false, reason: 'netlify_context' },
      context
    );
  }
  assert.deepEqual(
    paymentAckGate({ NETLIFY: 'true', CONTEXT: 'dev', INVOICE_PAYMENT_ACK_SEND: 'allow' }),
    { deliver: false, reason: 'netlify_context' }
  );
  const fromBody = serverPaymentAckEnv({
    INVOICE_PAYMENT_ACK_SEND: undefined,
    CONTEXT: undefined,
  });
  assert.equal(fromBody.INVOICE_PAYMENT_ACK_SEND, undefined);
  assert.deepEqual(paymentAckGate(fromBody), { deliver: false, reason: 'gate_off' });
});

test('acknowledgement copy names amount, date, method, and check number', () => {
  const text = paymentAckPlainText({
    shopName: 'North Shop',
    customerName: 'City Clinic',
    invoiceNumber: 'INV-1042',
    invoiceDateLabel: '9/1/2026',
    amountLabel: '$40.00',
    dateLabel: '9/28/2026',
    method: 'Check',
    checkNumber: '1042',
    reference: 'PO-77',
    balanceLabel: '$0.00',
  });
  assert.equal(
    text,
    [
      'We received your payment. Thank you.',
      '',
      'Shop: North Shop',
      'Customer: City Clinic',
      'Invoice: INV-1042',
      'Invoice date: 9/1/2026',
      'Amount received: $40.00',
      'Date received: 9/28/2026',
      'Method: Check',
      'Check number: 1042',
      'PO / reference: PO-77',
      'Balance remaining: $0.00',
      '',
      'This invoice is paid in full. A copy of the invoice marked PAID is included in this message.',
      '',
      'North Shop',
    ].join('\n')
  );
  assert.equal(paymentAckSubject('INV-1042'), 'Payment received for invoice INV-1042');
  assert.equal(paymentAckSubject(''), 'Payment received for your invoice');
  const cash = paymentAckPlainText({
    shopName: 'North Shop',
    customerName: 'City Clinic',
    invoiceNumber: 'INV-2',
    invoiceDateLabel: '9/1/2026',
    amountLabel: '$10.00',
    dateLabel: '9/1/2026',
    method: 'Cash',
    checkNumber: null,
    reference: '',
    balanceLabel: '$0.00',
  });
  assert.equal(cash.includes('Check number'), false);
  assert.equal(cash.includes('PO / reference'), false);
  const built = buildPaymentAckContent({
    row: { ...paidRow, customer_name: 'City Clinic', invoice_date: '2026-09-01', invoice_data: { po_number: 'PO-77' } },
    shopName: 'North Shop',
    timeZone: 'UTC',
    invoiceHtml: '<p>invoice body</p>',
  });
  assert.equal(built.subject, 'Payment received for invoice INV-1042');
  assert.match(built.text, /Shop: North Shop/);
  assert.match(built.text, /Customer: City Clinic/);
  assert.match(built.text, /Invoice: INV-1042/);
  assert.match(built.text, /Invoice date:/);
  assert.match(built.text, /Amount received:/);
  assert.match(built.text, /Date received:/);
  assert.match(built.text, /Method: Check/);
  assert.match(built.text, /Check number: 1042/);
  assert.match(built.text, /PO \/ reference: PO-77/);
  assert.match(built.text, /Balance remaining:/);
  assert.match(built.html, /PAID/);
  assert.match(built.html, /<p>invoice body<\/p>/);
  const fallback = buildPaymentAckContent({
    row: { ...paidRow, customer_name: 'City Clinic', invoice_date: '2026-09-01' },
    shopName: 'North Shop',
    timeZone: 'UTC',
  });
  assert.match(fallback.html, /Invoice copy — PAID/);
  assert.match(fallback.html, /Invoice date:/);
  assert.equal(paidRow.paid_at, '2026-09-28T15:04:05.000Z');
});

test('only a newly fully paid invoice is eligible, and a sent flag blocks another send', () => {
  assert.equal(paymentAckEligibility(paidRow).send, true);
  assert.equal(paymentAckEligibility({ ...paidRow, status: 'partially_paid', amount_paid: 10 }).reason, 'not_paid');
  assert.equal(paymentAckEligibility({ ...paidRow, amount_paid: 10 }).reason, 'not_paid');
  assert.equal(paymentAckEligibility({ ...paidRow, payment_ack_sent_at: '2026-09-28T16:00:00Z' }).reason, 'already_sent');
  assert.equal(paymentAckEligibility({ ...paidRow, payment_ack_pending_at: null }).reason, 'not_pending');
  assert.equal(paymentAckEligibility({ ...paidRow, id: 29 }).reason, 'refused');
  assert.equal(paymentAckEligibility({ ...paidRow, organization_id: 4 }).reason, 'refused');
  assert.equal(
    paymentAckEligibility({ ...paidRow, invoice_number: 'LUX-INV-20260928-01' }).reason,
    'refused'
  );
});

test('a closed gate never calls Resend, including preview and production with the allow flag', async () => {
  const envs = [
    {},
    { INVOICE_PAYMENT_ACK_SEND: 'allow', CONTEXT: 'production', RESEND_API_KEY: 'live-key' },
    { INVOICE_PAYMENT_ACK_SEND: 'allow', CONTEXT: 'deploy-preview', NETLIFY: 'true', RESEND_API_KEY: 'live-key' },
    { INVOICE_PAYMENT_ACK_SEND: 'allow', CONTEXT: 'branch-deploy', RESEND_API_KEY: 'live-key' },
    { INVOICE_PAYMENT_ACK_SEND: 'allow', NETLIFY: 'true', RESEND_API_KEY: 'live-key' },
  ];
  for (const env of envs) {
    const sink = calls();
    const result = await deliverInvoicePaymentAck({
      row: paidRow,
      env,
      recipient: 'clinic@example.test',
      fetchImpl: sink.fetchImpl,
      claim: sink.claim,
      markSent: sink.markSent,
      releaseClaim: sink.releaseClaim,
      loadInvoiceHtml: sink.loadInvoiceHtml,
    });
    assert.equal(result.emailSent, false, JSON.stringify(env));
    assert.equal(sink.seen.length, 0, JSON.stringify(env));
    assert.deepEqual(sink.counts(), { claims: 0, marks: 0, releases: 0, documents: 0 }, JSON.stringify(env));
  }
});

test('an open local gate sends once and stamps the flag only after the provider accepts', async () => {
  const sink = calls();
  const env = { INVOICE_PAYMENT_ACK_SEND: 'allow', RESEND_API_KEY: 'local-test-key', APP_MAIL_BCC: 'off' };
  const [first, second] = await Promise.all([
    deliverInvoicePaymentAck({
      row: paidRow,
      env,
      recipient: 'clinic@example.test',
      shopName: 'North Shop',
      fetchImpl: sink.fetchImpl,
      claim: sink.claim,
      markSent: sink.markSent,
      releaseClaim: sink.releaseClaim,
      loadInvoiceHtml: sink.loadInvoiceHtml,
    }),
    deliverInvoicePaymentAck({
      row: paidRow,
      env,
      recipient: 'clinic@example.test',
      shopName: 'North Shop',
      fetchImpl: sink.fetchImpl,
      claim: sink.claim,
      markSent: sink.markSent,
      releaseClaim: sink.releaseClaim,
      loadInvoiceHtml: sink.loadInvoiceHtml,
    }),
  ]);
  const sent = [first, second].filter((item) => item.emailSent);
  const skipped = [first, second].filter((item) => item.reason === 'in_flight');
  assert.equal(sent.length, 1);
  assert.equal(skipped.length, 1);
  assert.equal(sink.seen.length, 1);
  assert.equal(sink.seen[0].url, 'https://api.resend.com/emails');
  assert.equal(sink.seen[0].body.subject, 'Payment received for invoice INV-1042');
  assert.match(String(sink.seen[0].body.text), /Check number: 1042/);
  assert.match(String(sink.seen[0].body.html), /PAID/);
  assert.equal(sink.counts().marks, 1);
  assert.equal(sink.counts().releases, 0);
  assert.match(String(sink.seen[0].body.text), /Invoice date:/);
  assert.match(String(sink.seen[0].body.text), /Balance remaining:/);
  assert.match(String(sink.seen[0].body.html), /PAID/);

  const originalFetch = globalThis.fetch;
  let networkCalls = 0;
  globalThis.fetch = (async () => {
    networkCalls += 1;
    throw new Error('network');
  }) as typeof fetch;
  try {
    const blocked = calls();
    const localProdKey = await deliverInvoicePaymentAck({
      row: paidRow,
      env,
      recipient: 'clinic@example.test',
      fetchImpl: globalThis.fetch,
      claim: blocked.claim,
      markSent: blocked.markSent,
      releaseClaim: blocked.releaseClaim,
    });
    assert.equal(localProdKey.reason, 'no_transport');
    assert.equal(networkCalls, 0);
    assert.equal(blocked.counts().claims, 0);
    const omitted = await deliverInvoicePaymentAck({
      row: paidRow,
      env,
      recipient: 'clinic@example.test',
      claim: blocked.claim,
      markSent: blocked.markSent,
      releaseClaim: blocked.releaseClaim,
    });
    assert.equal(omitted.reason, 'no_transport');
    assert.equal(networkCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }

  const failed = calls();
  const refused = await deliverInvoicePaymentAck({
    row: paidRow,
    env,
    recipient: 'lasmart613@yahoo.com',
    fetchImpl: failed.fetchImpl,
    claim: failed.claim,
    markSent: failed.markSent,
    releaseClaim: failed.releaseClaim,
  });
  assert.equal(refused.reason, 'refused');
  assert.equal(failed.seen.length, 0);

  const bounced = calls();
  const bounce = await deliverInvoicePaymentAck({
    row: paidRow,
    env,
    recipient: 'clinic@example.test',
    fetchImpl: async () => new Response(JSON.stringify({ message: 'no' }), { status: 502 }),
    claim: bounced.claim,
    markSent: bounced.markSent,
    releaseClaim: bounced.releaseClaim,
  });
  assert.equal(bounce.reason, 'send_failed');
  assert.equal(bounced.counts().marks, 0);
  assert.equal(bounced.counts().releases, 1);
});

test('payment ack route reads the gate from server env and the clients only pass an invoice id', () => {
  const route = readFileSync(join(here, '../../app/api/billing/invoices/payment-ack/route.ts'), 'utf8');
  assert.match(route, /serverPaymentAckEnv\(deps\.env \|\| process\.env\)/);
  assert.doesNotMatch(route, /fetchImpl/);
  assert.doesNotMatch(route, /body\.INVOICE_PAYMENT_ACK_SEND|body\.allow|body\.send/);
  assert.doesNotMatch(route, /api\.resend\.com/);
  const page = readFileSync(join(here, '../../app/invoices/page.tsx'), 'utf8');
  const form = readFileSync(join(here, '../../app/invoices/new/InvoiceFormClient.tsx'), 'utf8');
  assert.match(page, /requestInvoicePaymentAck\(access, inv\.id\)/);
  assert.match(form, /requestInvoicePaymentAck\(access, savedId\)/);
  assert.match(page, /patch\.status === 'paid'/);
  assert.match(form, /guarded\.status === 'paid'/);
  const migration = readFileSync(
    join(here, '../../supabase/migrations/20261203_000982_service_invoice_payment_ack.sql'),
    'utf8'
  );
  assert.match(migration, /payment_ack_sent_at timestamptz/);
  assert.match(migration, /payment_ack_pending_at := now\(\)/);
  assert.doesNotMatch(migration, /NEW\.(paid_at|amount_paid|payment_method)\s*:=/);
  assert.doesNotMatch(migration, /pg_catalog\.(extract|coalesce|lower|btrim|now)/);
  assert.doesNotMatch(migration, /UPDATE public\.service_invoices/);
  assert.doesNotMatch(readFileSync(join(here, '../../netlify.toml'), 'utf8'), /INVOICE_PAYMENT_ACK_SEND/);
});
