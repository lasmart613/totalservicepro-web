import assert from 'node:assert/strict';
import test from 'node:test';
import {
  alreadyAppliedSession,
  buildInvoicePaymentPatch,
  checkoutBelongsToInvoice,
  checkoutLooksLikeInvoicePay,
  checkoutSessionNeedsReconciliation,
  invoiceFullyPaid,
  invoiceSessionClaimFilter,
  invoiceSessionCreditFilter,
  paymentStatusFromAmounts,
} from './apply-invoice-payment.ts';

test('full payment marks paid; short payment is partially_paid', () => {
  assert.equal(paymentStatusFromAmounts(100, 100), 'paid');
  assert.equal(paymentStatusFromAmounts(100, 100.004), 'paid');
  assert.equal(paymentStatusFromAmounts(100, 40), 'partially_paid');
  assert.equal(paymentStatusFromAmounts(100, 0), 'sent');
});

test('Stripe invoice checkout is detected from metadata, not subscription mode', () => {
  assert.equal(
    checkoutLooksLikeInvoicePay({ mode: 'payment', metadata: { invoice_id: '12', kind: 'invoice_pay' } }),
    true
  );
  assert.equal(checkoutLooksLikeInvoicePay({ mode: 'subscription', metadata: { invoice_id: '12' } }), false);
  assert.equal(checkoutLooksLikeInvoicePay({ mode: 'payment', metadata: {} }), false);
});

test('an open pay-link session id is not proof of payment', () => {
  const inv = {
    id: 9,
    total: 250,
    invoice_data: { deposit: 50, stripe_checkout_session_id: 'cs_live_old' },
  };
  assert.equal(alreadyAppliedSession(inv, 'cs_live_old'), false);
  assert.equal(alreadyAppliedSession({ ...inv, stripe_session_id: 'cs_live_old' }, 'cs_live_old'), true);
  assert.equal(alreadyAppliedSession({ ...inv, stripe_session_id: 'cs_live_old' }, 'cs_live_new'), false);
  assert.equal(invoiceFullyPaid({ id: 9, total: 250, status: 'paid', amount_paid: 0 }), true);
  assert.equal(invoiceFullyPaid({ id: 9, total: 250, status: 'sent', amount_paid: 250 }), true);
  assert.equal(invoiceFullyPaid({ id: 9, total: 250, status: 'partially_paid', amount_paid: 50 }), false);
  assert.equal(
    invoiceSessionClaimFilter('cs_test_race1'),
    'stripe_session_id.is.null,stripe_session_id.eq.cs_test_race1'
  );
  assert.equal(invoiceSessionCreditFilter('cs_test_race1'), 'stripe_session_id.is.null');
  assert.deepEqual(checkoutBelongsToInvoice({ metadata: { invoice_id: '9' }, client_reference_id: '9' }), {
    ok: true,
    invoiceId: '9',
  });
  assert.equal(
    checkoutBelongsToInvoice({ metadata: { invoice_id: '9' }, client_reference_id: '8' }).ok,
    false
  );
});

test('an unpaid pay-link session is not treated as a credited payment', () => {
  const inv = {
    id: 9,
    total: 250,
    amount_paid: 0,
    status: 'sent',
    invoice_data: {
      stripe_checkout_session_id: 'cs_live_open',
      payment_url: 'https://checkout.stripe.com/c/pay/cs_live_open',
      payment_amount: 250,
    },
  };
  assert.equal(alreadyAppliedSession(inv, 'cs_live_open'), false);
});

test('applying a Stripe session is idempotent and adds to prior deposit', () => {
  const inv = {
    id: 9,
    total: 250,
    amount_paid: 50,
    status: 'partially_paid',
    invoice_data: {
      deposit: 50,
      stripe_checkout_session_id: 'cs_live_old',
      stripe_checkout_session_ids: ['cs_live_old'],
      last_payment_at: '2026-08-20T12:00:00Z',
      last_payment_method: 'Stripe',
    },
  };
  assert.equal(alreadyAppliedSession(inv, 'cs_live_old'), true);
  assert.equal(alreadyAppliedSession(inv, 'cs_live_new'), false);
  assert.equal(checkoutSessionNeedsReconciliation(inv, 'cs_live_old'), false);
  const patch = buildInvoicePaymentPatch({
    invoice: inv,
    addAmount: 200,
    method: 'Stripe',
    sessionId: 'cs_live_new',
    now: new Date('2026-08-25T12:00:00Z'),
  });
  assert.equal(patch.status, 'paid');
  assert.equal(patch.amount_paid, 250);
  assert.equal(patch.invoice_data.balanceDue, 0);
  assert.deepEqual(patch.invoice_data.stripe_checkout_session_ids, ['cs_live_old', 'cs_live_new']);
  assert.deepEqual(patch.invoice_data.stripe_credited_session_ids, ['cs_live_old', 'cs_live_new']);
});

test('crediting a session does not mark a newer unpaid pay link as credited', () => {
  const inv = {
    id: 9,
    total: 250,
    amount_paid: 50,
    status: 'partially_paid',
    invoice_data: {
      deposit: 50,
      stripe_checkout_session_id: 'cs_live_open',
      stripe_checkout_session_ids: ['cs_live_old'],
      last_payment_method: 'Stripe',
      payment_amount: 200,
      payment_url: 'https://checkout.stripe.com/c/pay/cs_live_open',
    },
  };
  assert.equal(alreadyAppliedSession(inv, 'cs_live_open'), false);
  assert.equal(alreadyAppliedSession(inv, 'cs_live_old'), true);
  assert.equal(checkoutSessionNeedsReconciliation(inv, 'cs_live_old'), false);
  const patch = buildInvoicePaymentPatch({
    invoice: inv,
    addAmount: 200,
    method: 'Stripe',
    sessionId: 'cs_live_open',
    now: new Date('2026-08-25T12:00:00Z'),
  });
  assert.deepEqual(patch.invoice_data.stripe_checkout_session_ids, ['cs_live_old', 'cs_live_open']);
});

test('a form deposit and an open pay link are not a credited Checkout session', () => {
  const inv = {
    id: 3,
    total: 100,
    amount_paid: 20,
    status: 'partially_paid',
    invoice_data: {
      deposit: 20,
      dueNow: 50,
      deferred: 50,
      stripe_checkout_session_id: 'cs_live_deposit30',
      stripe_open_checkout_session_id: 'cs_live_deposit30',
      payment_amount: 30,
      payment_url: 'https://checkout.stripe.com/c/pay/cs_live_deposit30',
    },
  };
  assert.equal(alreadyAppliedSession(inv, 'cs_live_deposit30'), false);
});

test('a credited legacy Stripe session stays a duplicate after a later cash payment', () => {
  const inv = {
    id: 41,
    total: 120,
    amount_paid: 120,
    status: 'paid',
    payment_method: 'Check',
    stripe_session_id: 'cs_live_legacy_paid',
    invoice_data: {
      deposit: 120,
      stripe_checkout_session_id: 'cs_live_legacy_paid',
      stripe_checkout_session_ids: ['cs_live_legacy_paid'],
      last_payment_method: 'Check',
    },
  };
  assert.equal(alreadyAppliedSession(inv, 'cs_live_legacy_paid'), true);
  assert.equal(checkoutSessionNeedsReconciliation(inv, 'cs_live_legacy_paid'), false);
});

test('a list-only legacy session after a later cash payment stays flagged', () => {
  const inv = {
    id: 42,
    total: 120,
    amount_paid: 120,
    status: 'paid',
    payment_method: 'Check',
    invoice_data: {
      deposit: 120,
      stripe_checkout_session_id: 'cs_live_legacy_list',
      stripe_checkout_session_ids: ['cs_live_legacy_list'],
      last_payment_method: 'Check',
    },
  };
  assert.equal(alreadyAppliedSession(inv, 'cs_live_legacy_list'), false);
  assert.equal(checkoutSessionNeedsReconciliation(inv, 'cs_live_legacy_list'), true);
});

test('a cash payment that copied an unpaid pay-link id is not treated as credited', () => {
  const inv = {
    id: 4,
    total: 120,
    amount_paid: 120,
    status: 'paid',
    payment_method: 'Check',
    invoice_data: {
      deposit: 120,
      stripe_checkout_session_id: 'cs_live_copied',
      stripe_checkout_session_ids: ['cs_live_copied'],
      last_payment_method: 'Check',
    },
  };
  assert.equal(alreadyAppliedSession(inv, 'cs_live_copied'), false);
  assert.equal(checkoutSessionNeedsReconciliation(inv, 'cs_live_copied'), true);
});

test('an earlier credited partial stays idempotent from the credited session list', () => {
  const inv = {
    id: 5,
    total: 200,
    amount_paid: 150,
    status: 'partially_paid',
    stripe_session_id: 'cs_live_second',
    invoice_data: {
      deposit: 150,
      stripe_checkout_session_id: 'cs_live_second',
      stripe_checkout_session_ids: ['cs_live_first', 'cs_live_second'],
      stripe_credited_session_ids: ['cs_live_first', 'cs_live_second'],
      last_payment_method: 'Stripe',
    },
  };
  assert.equal(alreadyAppliedSession(inv, 'cs_live_first'), true);
  assert.equal(alreadyAppliedSession(inv, 'cs_live_second'), true);
  assert.equal(checkoutSessionNeedsReconciliation(inv, 'cs_live_first'), false);
});

test('a mixed legacy list after a later Stripe payment is flagged instead of credited', () => {
  const inv = {
    id: 6,
    total: 200,
    amount_paid: 80,
    status: 'partially_paid',
    stripe_session_id: 'cs_live_later',
    invoice_data: {
      deposit: 80,
      stripe_checkout_session_id: 'cs_live_later',
      stripe_checkout_session_ids: ['cs_live_copied', 'cs_live_later'],
      last_payment_method: 'Stripe',
    },
  };
  assert.equal(alreadyAppliedSession(inv, 'cs_live_later'), true);
  assert.equal(alreadyAppliedSession(inv, 'cs_live_copied'), false);
  assert.equal(checkoutSessionNeedsReconciliation(inv, 'cs_live_copied'), true);
});

test('a credited legacy session stays idempotent from the credited session list', () => {
  const inv = {
    id: 3,
    total: 80,
    amount_paid: 40,
    status: 'partially_paid',
    invoice_data: {
      deposit: 40,
      stripe_checkout_session_id: 'cs_live_legacy',
      stripe_checkout_session_ids: ['cs_live_legacy'],
      stripe_credited_session_id: 'cs_live_legacy',
    },
  };
  assert.equal(alreadyAppliedSession(inv, 'cs_live_legacy'), true);
});

test('cash partial leaves remaining balance', () => {
  const patch = buildInvoicePaymentPatch({
    invoice: { id: 1, total: 80, invoice_data: {} },
    addAmount: 20,
    method: 'Check',
  });
  assert.equal(patch.status, 'partially_paid');
  assert.equal(patch.amount_paid, 20);
  assert.equal(patch.invoice_data.balanceDue, 60);
  assert.equal(patch.payment_method, 'Check');
  assert.equal(patch.invoice_data.stripe_checkout_session_ids, undefined);
  assert.equal(patch.invoice_data.stripe_credited_session_ids, undefined);
});

test('a cash payment does not copy an unpaid open link into either session list', () => {
  const patch = buildInvoicePaymentPatch({
    invoice: {
      id: 8,
      total: 90,
      amount_paid: 0,
      invoice_data: {
        stripe_checkout_session_id: 'cs_live_unpaid',
        stripe_open_checkout_session_id: 'cs_live_unpaid',
      },
    },
    addAmount: 90,
    method: 'Check',
  });
  assert.equal(patch.invoice_data.stripe_checkout_session_ids, undefined);
  assert.equal(patch.invoice_data.stripe_credited_session_ids, undefined);
  assert.equal(alreadyAppliedSession({ id: 8, amount_paid: 90, invoice_data: patch.invoice_data }, 'cs_live_unpaid'), false);
});
