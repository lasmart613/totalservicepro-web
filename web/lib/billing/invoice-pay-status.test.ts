import assert from 'node:assert/strict';
import test from 'node:test';
import { NextRequest } from 'next/server';
import { parseInvoiceData } from './apply-invoice-payment.ts';
import { INVOICE_PAYMENT_LINK_UNAVAILABLE } from './invoice-payment-url.ts';
import {
  INVOICE_PAY_LINK_REPLACED,
  INVOICE_PAY_STATUS_NOT_FOUND,
  invoicePayStatusDecision,
} from './invoice-pay-status.ts';
import { runInvoicePayStatus, type InvoicePayStatusDeps } from '../../app/api/billing/invoices/pay-status/route.ts';

const row = {
  status: 'sent',
  total: 120,
  amount_paid: 0,
  invoice_data: {
    payment_url: 'https://checkout.stripe.com/c/pay/cs_test_new',
    stripe_checkout_session_id: 'cs_test_new',
    replaced_checkout_session_ids: ['cs_test_old'],
    stripe_checkout_session_ids: ['cs_test_webhook'],
    line_items: [{ description: 'Service' }],
  },
};

test('a replaced emailed link is not a 404 and does not reveal the new URL', () => {
  const replaced = invoicePayStatusDecision(row, 'cs_test_old');
  assert.equal(replaced.httpStatus, 200);
  assert.equal(replaced.body.payable, false);
  assert.equal(replaced.body.message, INVOICE_PAY_LINK_REPLACED);
  assert.equal('paymentUrl' in replaced.body, false);

  const current = invoicePayStatusDecision(row, 'cs_test_new');
  assert.equal(current.httpStatus, 200);
  assert.equal(current.body.payable, true);
  assert.equal(current.body.paymentUrl, 'https://checkout.stripe.com/c/pay/cs_test_new');
});

test('unknown and voided sessions stay the same not-found body', () => {
  const missing = invoicePayStatusDecision(null, 'cs_test_stranger');
  const stranger = invoicePayStatusDecision(row, 'cs_test_stranger');
  assert.equal(missing.httpStatus, 404);
  assert.equal(stranger.httpStatus, 404);
  assert.deepEqual(missing.body, INVOICE_PAY_STATUS_NOT_FOUND);
  assert.deepEqual(stranger.body, missing.body);

  const voidedStranger = invoicePayStatusDecision(
    { status: 'void', invoice_data: row.invoice_data },
    'cs_test_stranger'
  );
  assert.equal(voidedStranger.httpStatus, 404);
  assert.deepEqual(voidedStranger.body, missing.body);

  const voidedCustomer = invoicePayStatusDecision({ status: 'void', invoice_data: row.invoice_data }, 'cs_test_new');
  assert.equal(voidedCustomer.httpStatus, 200);
  assert.equal(voidedCustomer.body.voided, true);
  assert.equal(voidedCustomer.body.message, 'This invoice was voided');
});

const CHECKOUT = 'https://checkout.stripe.com/c/pay/cs_live_1';
const SESSION = 'cs_live_1';

function request(query: string) {
  return new NextRequest(`https://repairplanet.net/api/billing/invoices/pay-status${query}`);
}

function deps(
  invoice: {
    status?: string | null;
    invoice_data?: unknown;
    amount_paid?: number | string | null;
    total?: number | string | null;
  } | null,
  error: { message?: string } | null = null
): InvoicePayStatusDeps {
  return {
    hasServiceRole: () => true,
    loadInvoice: async () => ({ data: invoice, error }),
    checkReview: async () => 'clear',
    checkCleanup: async () => ({ pending: false, cutoffAt: null }),
  };
}

test('a matching session returns only an allowed Checkout URL', async () => {
  const res = await runInvoicePayStatus(
    request('?id=9&session=' + SESSION),
    deps({
      status: 'sent',
      total: 80,
      amount_paid: 0,
      invoice_data: {
        payment_url: '  https://checkout.stripe.com/c/pay/cs_live_1  ',
        stripe_checkout_session_id: SESSION,
      },
    })
  );
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { voided: false, payable: true, paymentUrl: CHECKOUT });
});

test('a bad payment_url is the same unavailable response as a missing link', async () => {
  const missing = await runInvoicePayStatus(
    request('?id=9&session=' + SESSION),
    deps({ status: 'sent', total: 80, amount_paid: 0, invoice_data: { stripe_checkout_session_id: SESSION } })
  );
  const missingBody = await missing.json();
  const refused = [
    'https://evil.example/phish',
    'http://checkout.stripe.com/c/pay/cs_live_1',
    'javascript:alert(1)',
    'https://user:pass@checkout.stripe.com/c/pay/cs_live_1',
    'https://checkout.stripe.com.evil.example/c/pay/cs_live_1',
    'https://invoice.stripe.com/i/acct_real',
  ];
  for (const payment_url of refused) {
    const res = await runInvoicePayStatus(
      request('?id=9&session=' + SESSION),
      deps({
        status: 'sent',
        total: 80,
        amount_paid: 0,
        invoice_data: { stripe_checkout_session_id: SESSION, payment_url },
      })
    );
    assert.equal(res.status, 200, payment_url);
    assert.deepEqual(await res.json(), missingBody, payment_url);
    assert.equal(missingBody.message, INVOICE_PAYMENT_LINK_UNAVAILABLE);
  }
});

test('an unresolved review hides a previously stored pay link', async () => {
  const res = await runInvoicePayStatus(request('?id=9&session=' + SESSION), {
    hasServiceRole: () => true,
    loadInvoice: async () => ({
      data: {
        status: 'sent',
        total: 80,
        amount_paid: 0,
        invoice_data: { stripe_checkout_session_id: SESSION, payment_url: CHECKOUT },
      },
      error: null,
    }),
    checkReview: async () => 'needs_review',
  });
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.payable, false);
  assert.equal(body.paymentUrl, undefined);
  assert.match(String(body.message), /needs review/);
});

test('a pay link stays hidden while Checkout cleanup is still pending', async () => {
  const res = await runInvoicePayStatus(request('?id=9&session=' + SESSION), {
    hasServiceRole: () => true,
    loadInvoice: async () => ({
      data: {
        status: 'sent',
        total: 80,
        amount_paid: 0,
        invoice_data: { stripe_checkout_session_id: SESSION, payment_url: CHECKOUT },
      },
      error: null,
    }),
    checkReview: async () => 'clear',
    checkCleanup: async () => ({ pending: true, cutoffAt: '2026-12-28T03:00:00.000Z' }),
  });
  const body = await res.json();
  assert.equal(body.payable, false);
  assert.equal(body.paymentUrl, undefined);
});

test('a pay link stays hidden when the review ledger cannot be checked', async () => {
  const res = await runInvoicePayStatus(request('?id=9&session=' + SESSION), {
    hasServiceRole: () => true,
    loadInvoice: async () => ({
      data: {
        status: 'sent',
        total: 80,
        amount_paid: 0,
        invoice_data: { stripe_checkout_session_id: SESSION, payment_url: CHECKOUT },
      },
      error: null,
    }),
    checkReview: async () => 'unchecked',
  });
  const body = await res.json();
  assert.equal(body.payable, false);
  assert.equal(body.paymentUrl, undefined);
});

test('string invoice_data still pays only an allowed Checkout URL', async () => {
  const stored = JSON.stringify({
    payment_url: CHECKOUT,
    stripe_checkout_session_id: SESSION,
  });
  assert.equal(parseInvoiceData(stored).payment_url, CHECKOUT);
  const ok = await runInvoicePayStatus(
    request('?id=9&session=' + SESSION),
    deps({ status: 'sent', total: 80, amount_paid: 0, invoice_data: stored })
  );
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { voided: false, payable: true, paymentUrl: CHECKOUT });

  const planted = JSON.stringify({
    payment_url: 'https://evil.example/phish',
    stripe_checkout_session_id: SESSION,
  });
  const blocked = await runInvoicePayStatus(
    request('?id=9&session=' + SESSION),
    deps({ status: 'sent', total: 80, amount_paid: 0, invoice_data: planted })
  );
  assert.equal(blocked.status, 200);
  const body = await blocked.json();
  assert.equal(body.payable, false);
  assert.equal(body.paymentUrl, undefined);
  assert.equal(JSON.stringify(body).includes('evil.example'), false);
});

test('a fully offline-paid invoice is not payable even with a stale payment_url', async () => {
  const paid = invoicePayStatusDecision(
    {
      status: 'paid',
      total: 80,
      amount_paid: 80,
      invoice_data: { stripe_checkout_session_id: SESSION, payment_url: CHECKOUT },
    },
    SESSION
  );
  assert.equal(paid.httpStatus, 200);
  assert.equal(paid.body.payable, false);
  assert.equal('paymentUrl' in paid.body, false);

  const res = await runInvoicePayStatus(
    request('?id=9&session=' + SESSION),
    deps({
      status: 'paid',
      total: 80,
      amount_paid: 80,
      invoice_data: { stripe_checkout_session_id: SESSION, payment_url: CHECKOUT },
    })
  );
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.payable, false);
  assert.equal(body.paymentUrl, undefined);
  assert.equal(JSON.stringify(body).includes('checkout.stripe.com'), false);
});

test('a partial offline payment stays payable for the remainder', async () => {
  const staleFull = invoicePayStatusDecision(
    {
      status: 'partially_paid',
      total: 80,
      amount_paid: 30,
      invoice_data: {
        stripe_checkout_session_id: SESSION,
        payment_url: CHECKOUT,
        payment_amount: 80,
      },
    },
    SESSION
  );
  assert.equal(staleFull.httpStatus, 200);
  assert.equal(staleFull.body.payable, false);
  assert.equal('paymentUrl' in staleFull.body, false);

  const remainderUrl = 'https://checkout.stripe.com/c/pay/cs_live_remain';
  const remainder = invoicePayStatusDecision(
    {
      status: 'partially_paid',
      total: 80,
      amount_paid: 30,
      invoice_data: {
        stripe_checkout_session_id: 'cs_live_remain',
        payment_url: remainderUrl,
        payment_amount: 50,
      },
    },
    'cs_live_remain'
  );
  assert.equal(remainder.httpStatus, 200);
  assert.equal(remainder.body.payable, true);
  assert.equal(remainder.body.paymentUrl, remainderUrl);

  const res = await runInvoicePayStatus(
    request('?id=9&session=' + SESSION),
    deps({
      status: 'partially_paid',
      total: 80,
      amount_paid: 30,
      invoice_data: {
        stripe_checkout_session_id: SESSION,
        payment_url: CHECKOUT,
        payment_amount: 80,
      },
    })
  );
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.payable, false);
  assert.equal(body.paymentUrl, undefined);
});

test('a legacy link with no payment_amount is not returned after a partial payment', () => {
  const legacy = invoicePayStatusDecision(
    {
      status: 'partially_paid',
      total: 80,
      amount_paid: 30,
      invoice_data: { stripe_checkout_session_id: SESSION, payment_url: CHECKOUT },
    },
    SESSION
  );
  assert.equal(legacy.httpStatus, 200);
  assert.equal(legacy.body.payable, false);
  assert.equal('paymentUrl' in legacy.body, false);
});

test('a legacy paid invoice is not payable from status or a stored deposit', () => {
  const byStatus = invoicePayStatusDecision(
    {
      status: 'paid',
      total: 80,
      amount_paid: 0,
      invoice_data: { stripe_checkout_session_id: SESSION, payment_url: CHECKOUT },
    },
    SESSION
  );
  assert.equal(byStatus.body.payable, false);
  assert.equal('paymentUrl' in byStatus.body, false);

  const byDeposit = invoicePayStatusDecision(
    {
      status: 'sent',
      total: 80,
      amount_paid: 0,
      invoice_data: {
        stripe_checkout_session_id: SESSION,
        payment_url: CHECKOUT,
        deposit: 80,
      },
    },
    SESSION
  );
  assert.equal(byDeposit.body.payable, false);
  assert.equal('paymentUrl' in byDeposit.body, false);
});
