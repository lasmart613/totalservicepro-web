import assert from 'node:assert/strict';
import test from 'node:test';
import { NextRequest } from 'next/server';
import { parseInvoiceData } from './apply-invoice-payment.ts';
import { INVOICE_PAYMENT_LINK_UNAVAILABLE } from './invoice-payment-url.ts';
import { runInvoicePayStatus, type InvoicePayStatusDeps } from '../../app/api/billing/invoices/pay-status/route.ts';

const CHECKOUT = 'https://checkout.stripe.com/c/pay/cs_live_1#fidkdWxOYHwn';
const SESSION = 'cs_live_1';

function request(query: string) {
  return new NextRequest(`https://repairplanet.net/api/billing/invoices/pay-status${query}`);
}

function deps(
  row: { status?: string | null; invoice_data?: unknown } | null,
  error: { message?: string } | null = null
): InvoicePayStatusDeps {
  return {
    hasServiceRole: () => true,
    loadInvoice: async () => ({ data: row, error }),
  };
}

test('a matching session returns only an allowed Checkout URL', async () => {
  const res = await runInvoicePayStatus(
    request('?id=9&session=' + SESSION),
    deps({
      status: 'sent',
      invoice_data: {
        payment_url: '  HTTPS://checkout.stripe.com/c/pay/cs_live_1#fidkdWxOYHwn  ',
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
    deps({ status: 'sent', invoice_data: { stripe_checkout_session_id: SESSION } })
  );
  const missingBody = await missing.json();
  const attacks = [
    'https://evil.example/phish',
    'http://checkout.stripe.com/c/pay/cs_live_1',
    'javascript:alert(1)',
    'https://user:pass@checkout.stripe.com/c/pay/cs_live_1',
    'https://checkout.stripe.com.evil.example/c/pay/cs_live_1',
    'https://invoice.stripe.com/i/acct_real',
  ];
  for (const payment_url of attacks) {
    const res = await runInvoicePayStatus(
      request('?id=9&session=' + SESSION),
      deps({
        status: 'sent',
        invoice_data: { stripe_checkout_session_id: SESSION, payment_url },
      })
    );
    assert.equal(res.status, 200, payment_url);
    assert.deepEqual(await res.json(), missingBody, payment_url);
    assert.equal(missingBody.message, INVOICE_PAYMENT_LINK_UNAVAILABLE);
  }
});

test('string invoice_data still pays only an allowed Checkout URL', async () => {
  const stored = JSON.stringify({
    payment_url: CHECKOUT,
    stripe_checkout_session_id: SESSION,
  });
  assert.equal(parseInvoiceData(stored).payment_url, CHECKOUT);
  const ok = await runInvoicePayStatus(
    request('?id=9&session=' + SESSION),
    deps({ status: 'sent', invoice_data: stored })
  );
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { voided: false, payable: true, paymentUrl: CHECKOUT });

  const planted = JSON.stringify({
    payment_url: 'https://evil.example/phish',
    stripe_checkout_session_id: SESSION,
  });
  const blocked = await runInvoicePayStatus(
    request('?id=9&session=' + SESSION),
    deps({ status: 'sent', invoice_data: planted })
  );
  assert.equal(blocked.status, 200);
  const body = await blocked.json();
  assert.equal(body.payable, false);
  assert.equal(body.paymentUrl, undefined);
  assert.equal(JSON.stringify(body).includes('evil.example'), false);
});
