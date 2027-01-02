import assert from 'node:assert/strict';
import test from 'node:test';
import { NextRequest } from 'next/server';
import { runRecordOfflinePayment } from '../../app/api/billing/invoices/record-payment/route.ts';
import { runSettleInvoiceCheckout } from '../../app/api/billing/invoices/settle-checkout/route.ts';
import { INVOICE_PAYMENT_NEEDS_REVIEW } from './invoice-payment-review.ts';

const invoice = {
  id: 9,
  organization_id: 7,
  status: 'sent',
  total: 80,
  amount_paid: 0,
  updated_at: '2026-12-01T00:00:00.000Z',
  invoice_data: {
    payment_url: 'https://checkout.stripe.com/c/pay/cs_live_offline',
    stripe_checkout_session_id: 'cs_live_offline',
    payment_amount: 80,
  },
};

function request(path: string, body: Record<string, unknown>) {
  return new NextRequest(`https://repairplanet.net${path}`, {
    method: 'POST',
    headers: { authorization: 'Bearer session-token', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function client(opts: {
  membershipRole: string;
  invoice?: Record<string, unknown> | null;
  writes?: Record<string, unknown>[];
  failWrite?: boolean;
  conflict?: boolean;
}) {
  const orgId = 7;
  let stored = { ...(opts.invoice ?? invoice) };
  return {
    auth: {
      getUser: async () => ({ data: { user: { id: 'user-1', email: 'ada@shop.test' } }, error: null }),
    },
    from(table: string) {
      const api = {
        select() {
          return api;
        },
        eq() {
          return api;
        },
        maybeSingle: async () => {
          if (table === 'user_profiles') {
            return { data: { id: 'user-1', organization_id: orgId, role: opts.membershipRole }, error: null };
          }
          if (table === 'organization_memberships') {
            return { data: { user_id: 'user-1', organization_id: orgId, role: opts.membershipRole }, error: null };
          }
          if (table === 'organizations') {
            return { data: { id: orgId, created_by: 'user-1' }, error: null };
          }
          if (table === 'service_invoices') {
            return { data: stored, error: null };
          }
          return { data: null, error: null };
        },
        update(payload: Record<string, unknown>) {
          const updateApi = {
            eq() {
              return updateApi;
            },
            is() {
              return updateApi;
            },
            select: async () => {
              if (opts.failWrite) {
                return { data: null, error: { message: 'null value in column "status" violates not-null constraint' } };
              }
              if (opts.conflict) return { data: [], error: null };
              opts.writes?.push(payload);
              stored = { ...stored, ...payload };
              return { data: [{ id: stored.id }], error: null };
            },
          };
          return updateApi;
        },
      };
      return api;
    },
  };
}

test('plain members cannot record an offline payment or settle checkout', async () => {
  const writes: Record<string, unknown>[] = [];
  const user = client({ membershipRole: 'fse', writes });
  const admin = client({ membershipRole: 'fse', writes });
  const recorded = await runRecordOfflinePayment(
    request('/api/billing/invoices/record-payment', { invoice_id: 9, amount: 80, method: 'Cash' }),
    { userClient: user as never, adminClient: admin as never, expireCheckout: async () => 'expired', checkReview: async () => 'clear' }
  );
  assert.equal(recorded.status, 403);
  const settled = await runSettleInvoiceCheckout(
    request('/api/billing/invoices/settle-checkout', { invoice_id: 9 }),
    { userClient: user as never, adminClient: admin as never, expireCheckout: async () => 'expired', checkReview: async () => 'clear' }
  );
  assert.equal(settled.status, 403);
  assert.equal(writes.length, 0);
});

test('an open invoice_data_invalid review refuses record-payment and settle-checkout', async () => {
  const user = client({ membershipRole: 'company_admin' });
  const admin = client({ membershipRole: 'company_admin' });
  const recorded = await runRecordOfflinePayment(
    request('/api/billing/invoices/record-payment', { invoice_id: 9, amount: 80, method: 'Check' }),
    {
      userClient: user as never,
      adminClient: admin as never,
      expireCheckout: async () => 'expired',
      checkReview: async () => 'needs_review',
    }
  );
  assert.equal(recorded.status, 409);
  assert.equal(((await recorded.json()) as { error?: string }).error, INVOICE_PAYMENT_NEEDS_REVIEW);

  const settled = await runSettleInvoiceCheckout(
    request('/api/billing/invoices/settle-checkout', { invoice_id: 9 }),
    {
      userClient: user as never,
      adminClient: admin as never,
      expireCheckout: async () => 'expired',
      checkReview: async () => 'needs_review',
    }
  );
  assert.equal(settled.status, 409);
});

test('record-payment review-unchecked says the invoice data must be reviewed', async () => {
  const user = client({ membershipRole: 'company_admin' });
  const admin = client({ membershipRole: 'company_admin' });
  const recorded = await runRecordOfflinePayment(
    request('/api/billing/invoices/record-payment', { invoice_id: 9, amount: 80, method: 'Cash' }),
    {
      userClient: user as never,
      adminClient: admin as never,
      expireCheckout: async () => 'expired',
      checkReview: async () => 'unchecked',
    }
  );
  assert.equal(recorded.status, 409);
  assert.equal(
    ((await recorded.json()) as { error?: string }).error,
    'This payment cannot be recorded until the invoice data is reviewed.'
  );
});

test('record-payment rejects Infinity and 1e309', async () => {
  const user = client({ membershipRole: 'owner' });
  const admin = client({ membershipRole: 'owner' });
  for (const amount of [Infinity, '1e309', 0, -5]) {
    const res = await runRecordOfflinePayment(
      request('/api/billing/invoices/record-payment', { invoice_id: 9, amount, method: 'Cash' }),
      { userClient: user as never, adminClient: admin as never, checkReview: async () => 'clear' }
    );
    assert.equal(res.status, 400, String(amount));
  }
});

test('record-payment write errors are 500 and hide the database text', async () => {
  const user = client({ membershipRole: 'admin' });
  const admin = client({ membershipRole: 'admin', failWrite: true });
  const res = await runRecordOfflinePayment(
    request('/api/billing/invoices/record-payment', { invoice_id: 9, amount: 80, method: 'Cash' }),
    {
      userClient: user as never,
      adminClient: admin as never,
      expireCheckout: async () => 'expired',
      checkReview: async () => 'clear',
    }
  );
  const body = (await res.json()) as { error?: string };
  assert.equal(res.status, 500);
  assert.equal(body.error, 'Could not record payment.');
  assert.equal(String(body.error).includes('not-null'), false);
});

test('an owner can record a full offline payment', async () => {
  const writes: Record<string, unknown>[] = [];
  const user = client({ membershipRole: 'owner', writes });
  const admin = client({ membershipRole: 'owner', writes });
  const res = await runRecordOfflinePayment(
    request('/api/billing/invoices/record-payment', { invoice_id: 9, amount: 80, method: 'Cash' }),
    {
      userClient: user as never,
      adminClient: admin as never,
      expireCheckout: async () => 'expired',
      checkReview: async () => 'clear',
    }
  );
  assert.equal(res.status, 200, await res.clone().text());
  const body = (await res.json()) as { ok?: boolean; status?: string };
  assert.equal(body.ok, true);
  assert.equal(body.status, 'paid');
});
