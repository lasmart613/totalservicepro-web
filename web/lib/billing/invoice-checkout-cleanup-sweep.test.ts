import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInvoiceCheckoutCleanupSweep } from './invoice-checkout-cleanup-sweep.ts';

test('the cleanup sweep is scheduled every 5 minutes and stays off outside production', () => {
  const web = join(dirname(fileURLToPath(import.meta.url)), '../..');
  const fn = readFileSync(join(web, 'netlify/functions/invoice-checkout-cleanup.mts'), 'utf8');
  assert.match(fn, /schedule: '\*\/5 \* \* \* \*'/);
  assert.match(fn, /isProductionDeploy/);
  assert.equal(fn.includes('process.env.INVOICE_CHECKOUT'), false);
});

test('the cleanup sweep finishes a pending invoice and leaves a later pay link alone', async () => {
  const expired: string[] = [];
  const cleanup = {
    invoice_id: 44,
    pending: true,
    cutoff_at: '2026-12-28T03:00:00.000Z',
    scan_after: null as string | null,
    claimed_until: null as string | null,
    updated_at: '2026-12-28T03:00:00.000Z',
  };
  const writer = {
    from(table: string) {
      const filters: Record<string, unknown> = {};
      const api = {
        select() {
          return api;
        },
        eq(col: string, val: unknown) {
          filters[col] = val;
          return api;
        },
        order() {
          return api;
        },
        limit: async () => ({ data: [{ ...cleanup }], error: null }),
        update(patch: Record<string, unknown>) {
          const upd = {
            eq() {
              return upd;
            },
            select: async () => {
              Object.assign(cleanup, patch);
              return { data: [{ invoice_id: 44 }], error: null };
            },
            then(onFulfilled: (value: unknown) => unknown) {
              Object.assign(cleanup, patch);
              return Promise.resolve({ error: null }).then(onFulfilled);
            },
          };
          return upd;
        },
        maybeSingle: async () => {
          if (table === 'service_invoice_checkout_cleanup') {
            return {
              data: { pending: cleanup.pending, cutoff_at: cleanup.cutoff_at, scan_after: cleanup.scan_after },
              error: null,
            };
          }
          if (table === 'service_invoices') {
            return { data: { id: 44, stripe_session_id: 'cs_test_old_open', invoice_data: {} }, error: null };
          }
          return { data: null, error: null };
        },
        then(onFulfilled: (value: unknown) => unknown) {
          return Promise.resolve({ data: [], error: null }).then(onFulfilled);
        },
      };
      return api;
    },
  };
  const summary = await runInvoiceCheckoutCleanupSweep({
    writer: writer as never,
    now: () => Date.parse('2026-12-28T03:10:00.000Z'),
    checkoutReview: {
      listOpenCheckout: async () => ({
        data: [
          {
            id: 'cs_test_after_resolution',
            status: 'open',
            created: Math.floor(Date.parse('2026-12-28T03:05:00.000Z') / 1000),
            metadata: { invoice_id: '44' },
          },
        ],
        hasMore: false,
      }),
      retrieveCheckout: async (sessionId) => ({
        id: sessionId,
        status: 'open',
        payment_status: 'unpaid',
        created:
          sessionId === 'cs_test_after_resolution'
            ? Math.floor(Date.parse('2026-12-28T03:05:00.000Z') / 1000)
            : Math.floor(Date.parse('2026-12-28T02:00:00.000Z') / 1000),
        metadata: { invoice_id: '44' },
      }),
      expireCheckout: async (sessionId) => {
        expired.push(sessionId);
        return 'expired';
      },
    },
  });
  assert.equal(summary.finished, 1);
  assert.deepEqual(expired, ['cs_test_old_open']);
  assert.equal(cleanup.pending, false);
});
