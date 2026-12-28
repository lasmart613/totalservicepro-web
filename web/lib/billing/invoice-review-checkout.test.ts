import assert from 'node:assert/strict';
import test from 'node:test';
import {
  expireInvoiceCheckoutSessionsForReview,
  finishPendingInvoiceCheckoutCleanup,
} from './invoice-review-checkout.ts';

type Payment = { invoice_id: number; session_id: string; outcome: string; amount: number };
type Cleanup = { invoice_id: number; pending: boolean; cutoff_at: string | null; scan_after: string | null };

function writer(input: {
  payments?: Payment[];
  cleanup?: Cleanup | null;
  paymentReadError?: boolean;
  duplicateInvoiceId?: number;
}) {
  const payments = [...(input.payments || [])];
  let cleanup = input.cleanup === undefined ? null : input.cleanup;
  return {
    payments,
    get cleanup() {
      return cleanup;
    },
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
        upsert(next: Cleanup) {
          cleanup = {
            invoice_id: Number(next.invoice_id),
            pending: next.pending === true,
            cutoff_at: next.cutoff_at == null ? null : String(next.cutoff_at),
            scan_after: next.scan_after == null ? cleanup?.scan_after ?? null : String(next.scan_after),
          };
          return Promise.resolve({ error: null });
        },
        insert(next: Payment) {
          if (input.duplicateInvoiceId != null) {
            payments.push({
              invoice_id: input.duplicateInvoiceId,
              session_id: next.session_id,
              outcome: 'invoice_data_invalid',
              amount: next.amount,
            });
            return Promise.resolve({ error: { message: 'duplicate key value violates unique constraint' } });
          }
          payments.push(next);
          return Promise.resolve({ error: null });
        },
        update(next: Partial<Cleanup>) {
          return {
            eq(col: string, val: unknown) {
              filters[col] = val;
              if (cleanup && String(cleanup.invoice_id) === String(val)) {
                cleanup = {
                  ...cleanup,
                  ...next,
                  pending: next.pending === true,
                  scan_after:
                    next.scan_after === undefined
                      ? cleanup.scan_after
                      : next.scan_after == null
                        ? null
                        : String(next.scan_after),
                };
              }
              return Promise.resolve({ error: null });
            },
          };
        },
        maybeSingle: async () => {
          if (table === 'service_invoice_checkout_cleanup') {
            if (!cleanup || String(cleanup.invoice_id) !== String(filters.invoice_id)) {
              return { data: null, error: null };
            }
            return {
              data: { pending: cleanup.pending, cutoff_at: cleanup.cutoff_at, scan_after: cleanup.scan_after },
              error: null,
            };
          }
          if (input.paymentReadError) return { data: null, error: { message: 'ledger unavailable' } };
          const row = payments.find((payment) => payment.session_id === String(filters.session_id || ''));
          if (!row) return { data: null, error: null };
          return { data: { invoice_id: row.invoice_id, outcome: row.outcome }, error: null };
        },
        then(
          onFulfilled: (value: unknown) => unknown,
          onRejected?: (reason: unknown) => unknown
        ) {
          if (table === 'service_invoice_stripe_payments') {
            const rows = payments
              .filter((payment) => String(payment.invoice_id) === String(filters.invoice_id))
              .map((payment) => ({ session_id: payment.session_id }));
            return Promise.resolve({ data: rows, error: null }).then(onFulfilled, onRejected);
          }
          return Promise.resolve({ data: null, error: null }).then(onFulfilled, onRejected);
        },
      };
      return api;
    },
  };
}

test('a ledger read error while recording a completed session fails closed', async () => {
  const db = writer({ paymentReadError: true });
  const ok = await expireInvoiceCheckoutSessionsForReview(
    db as never,
    { id: 44, stripe_session_id: 'cs_test_paid_other' },
    'cs_test_review',
    {
      listOpenCheckout: async () => ({ data: [], hasMore: false }),
      retrieveCheckout: async (sessionId) => ({
        id: sessionId,
        status: 'complete',
        payment_status: 'paid',
        amount_total: 2500,
        currency: 'usd',
        metadata: { invoice_id: '44' },
      }),
      expireCheckout: async () => 'completed',
    }
  );
  assert.equal(ok, false);
  assert.equal(db.payments.length, 0);
});

test('a duplicate completed-session row for another invoice is not treated as recorded', async () => {
  const db = writer({ duplicateInvoiceId: 99 });
  const ok = await expireInvoiceCheckoutSessionsForReview(
    db as never,
    { id: 44, stripe_session_id: 'cs_test_dup_other' },
    'cs_test_review',
    {
      listOpenCheckout: async () => ({ data: [], hasMore: false }),
      retrieveCheckout: async (sessionId) => ({
        id: sessionId,
        status: 'complete',
        payment_status: 'paid',
        amount_total: 2500,
        currency: 'usd',
        metadata: { invoice_id: '44' },
      }),
      expireCheckout: async () => 'completed',
    }
  );
  assert.equal(ok, false);
});

test('a late retry after resolution does not expire a pay link created after the cutoff', async () => {
  const cutoff = new Date('2026-12-28T03:00:00.000Z');
  const db = writer({
    cleanup: { invoice_id: 44, pending: true, cutoff_at: cutoff.toISOString(), scan_after: null },
  });
  const expired: string[] = [];
  const ok = await finishPendingInvoiceCheckoutCleanup(
    db as never,
    { id: 44, stripe_session_id: 'cs_test_old_open' },
    {
      listOpenCheckout: async () => ({
        data: [
          {
            id: 'cs_test_new_after_resolution',
            status: 'open',
            created: Math.floor(cutoff.getTime() / 1000) + 60,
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
          sessionId === 'cs_test_new_after_resolution'
            ? Math.floor(cutoff.getTime() / 1000) + 60
            : Math.floor(cutoff.getTime() / 1000) - 60,
        metadata: { invoice_id: '44' },
      }),
      expireCheckout: async (sessionId) => {
        expired.push(sessionId);
        return 'expired';
      },
    }
  );
  assert.equal(ok, true);
  assert.deepEqual(expired, ['cs_test_old_open']);
  assert.equal(db.cleanup?.pending, false);
});

test('a finished cleanup after resolution does not expire a later pay link', async () => {
  const db = writer({
    cleanup: {
      invoice_id: 44,
      pending: false,
      cutoff_at: '2026-12-28T03:00:00.000Z',
      scan_after: null,
    },
  });
  let expired = 0;
  const ok = await expireInvoiceCheckoutSessionsForReview(
    db as never,
    { id: 44, stripe_session_id: 'cs_test_new_after_resolution' },
    '',
    {
      listOpenCheckout: async () => ({ data: [], hasMore: false }),
      retrieveCheckout: async (sessionId) => ({
        id: sessionId,
        status: 'open',
        created: Math.floor(Date.parse('2026-12-28T03:01:00.000Z') / 1000),
        metadata: { invoice_id: '44' },
      }),
      expireCheckout: async () => {
        expired += 1;
        return 'expired';
      },
    }
  );
  assert.equal(ok, true);
  assert.equal(expired, 0);
});

function openSessions(count: number, invoiceAt: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: `cs_test_page_${String(index + 1).padStart(4, '0')}`,
    status: 'open',
    payment_status: 'unpaid',
    metadata: { invoice_id: index === invoiceAt ? '44' : '99' },
  }));
}

function pagedList(sessions: ReturnType<typeof openSessions>, failAfter: string | null = null) {
  return async (input: { createdGte: number; startingAfter?: string | null }) => {
    if (failAfter && input.startingAfter === failAfter) throw new Error('list interrupted');
    const start = input.startingAfter
      ? sessions.findIndex((session) => session.id === input.startingAfter) + 1
      : 0;
    const data = sessions.slice(start, start + 100);
    return { data, hasMore: start + data.length < sessions.length };
  };
}

test('cleanup expires an invoice session past the first 2,000 open Checkout sessions', async () => {
  const sessions = openSessions(2101, 2100);
  const db = writer({});
  const expired: string[] = [];
  const ok = await expireInvoiceCheckoutSessionsForReview(
    db as never,
    { id: 44 },
    'cs_test_review',
    {
      listOpenCheckout: pagedList(sessions),
      retrieveCheckout: async (sessionId) => {
        const session = sessions.find((item) => item.id === sessionId);
        return session || { id: sessionId, status: 'expired', metadata: { invoice_id: '44' } };
      },
      expireCheckout: async (sessionId) => {
        expired.push(sessionId);
        return 'expired';
      },
    }
  );
  assert.equal(ok, true);
  assert.deepEqual(expired, ['cs_test_page_2101']);
  assert.equal(db.cleanup?.pending, false);
  assert.equal(db.cleanup?.scan_after, null);
});

test('an interrupted scan keeps cleanup pending and the retry continues from the saved cursor', async () => {
  const sessions = openSessions(2101, 2100);
  const db = writer({});
  const expired: string[] = [];
  const first = await expireInvoiceCheckoutSessionsForReview(
    db as never,
    { id: 44, stripe_session_id: 'cs_test_known_open' },
    'cs_test_review',
    {
      listOpenCheckout: pagedList(sessions, 'cs_test_page_2000'),
      retrieveCheckout: async (sessionId) => ({
        id: sessionId,
        status: 'open',
        payment_status: 'unpaid',
        metadata: { invoice_id: '44' },
      }),
      expireCheckout: async (sessionId) => {
        expired.push(sessionId);
        return 'expired';
      },
    }
  );
  assert.equal(first, false);
  assert.equal(db.cleanup?.pending, true);
  assert.equal(db.cleanup?.scan_after, 'cs_test_page_2000');
  assert.deepEqual(expired, ['cs_test_known_open']);

  const second = await expireInvoiceCheckoutSessionsForReview(
    db as never,
    { id: 44, stripe_session_id: 'cs_test_known_open' },
    'cs_test_review',
    {
      listOpenCheckout: pagedList(sessions),
      retrieveCheckout: async (sessionId) => {
        const session = sessions.find((item) => item.id === sessionId);
        return (
          session || {
            id: sessionId,
            status: 'expired',
            payment_status: 'unpaid',
            metadata: { invoice_id: '44' },
          }
        );
      },
      expireCheckout: async (sessionId) => {
        expired.push(sessionId);
        return 'expired';
      },
    }
  );
  assert.equal(second, true);
  assert.equal(expired.includes('cs_test_page_2101'), true);
  assert.equal(db.cleanup?.pending, false);
});

test('a malformed Checkout list keeps cleanup pending after known sessions are expired', async () => {
  const db = writer({});
  const expired: string[] = [];
  const ok = await expireInvoiceCheckoutSessionsForReview(
    db as never,
    { id: 44, stripe_session_id: 'cs_test_known_malformed' },
    'cs_test_review',
    {
      listOpenCheckout: async () => ({ data: null, hasMore: false }) as never,
      retrieveCheckout: async (sessionId) => ({
        id: sessionId,
        status: 'open',
        payment_status: 'unpaid',
        metadata: { invoice_id: '44' },
      }),
      expireCheckout: async (sessionId) => {
        expired.push(sessionId);
        return 'expired';
      },
    }
  );
  assert.equal(ok, false);
  assert.deepEqual(expired, ['cs_test_known_malformed']);
  assert.equal(db.cleanup?.pending, true);
});

test('a cursor session expired by cleanup still reaches a later open invoice session', async () => {
  const sessions = [
    ...Array.from({ length: 99 }, (_, index) => ({
      id: `cs_test_closed_${String(index + 1).padStart(3, '0')}`,
      status: 'expired',
      payment_status: 'unpaid',
      metadata: { invoice_id: '99' },
    })),
    {
      id: 'cs_test_cursor_expired_by_cleanup',
      status: 'open',
      payment_status: 'unpaid',
      metadata: { invoice_id: '44' },
    },
    {
      id: 'cs_test_later_open',
      status: 'open',
      payment_status: 'unpaid',
      metadata: { invoice_id: '44' },
    },
  ];
  const db = writer({});
  const expired: string[] = [];
  const ok = await expireInvoiceCheckoutSessionsForReview(
    db as never,
    { id: 44 },
    'cs_test_review',
    {
      listOpenCheckout: async (input) => {
        const start = input.startingAfter
          ? sessions.findIndex((session) => session.id === input.startingAfter) + 1
          : 0;
        if (input.startingAfter && start === 0) throw new Error('No such checkout.session');
        const data = sessions.slice(start, start + 100);
        return { data, hasMore: start + data.length < sessions.length };
      },
      retrieveCheckout: async (sessionId) => {
        const session = sessions.find((item) => item.id === sessionId);
        if (!session) return { id: sessionId, status: 'expired', metadata: { invoice_id: '44' } };
        return {
          ...session,
          status: expired.includes(sessionId) ? 'expired' : session.status,
        };
      },
      expireCheckout: async (sessionId) => {
        expired.push(sessionId);
        return 'expired';
      },
    }
  );
  assert.equal(ok, true);
  assert.deepEqual(expired, ['cs_test_cursor_expired_by_cleanup', 'cs_test_later_open']);
  assert.equal(db.cleanup?.pending, false);
});

test('a cursor session that closed before retry is recovered and the later session is expired', async () => {
  const db = writer({
    cleanup: {
      invoice_id: 44,
      pending: true,
      cutoff_at: null,
      scan_after: 'cs_test_cursor_closed',
    },
  });
  const expired: string[] = [];
  let rejected = 0;
  const ok = await expireInvoiceCheckoutSessionsForReview(
    db as never,
    { id: 44 },
    'cs_test_review',
    {
      listOpenCheckout: async (input) => {
        if (input.startingAfter === 'cs_test_cursor_closed') {
          rejected += 1;
          throw new Error('No such checkout.session: cs_test_cursor_closed');
        }
        return {
          data: [
            {
              id: 'cs_test_cursor_closed',
              status: 'expired',
              payment_status: 'unpaid',
              metadata: { invoice_id: '44' },
            },
            {
              id: 'cs_test_after_closed_cursor',
              status: 'open',
              payment_status: 'unpaid',
              metadata: { invoice_id: '44' },
            },
          ],
          hasMore: false,
        };
      },
      retrieveCheckout: async (sessionId) => ({
        id: sessionId,
        status: sessionId === 'cs_test_after_closed_cursor' ? 'open' : 'expired',
        payment_status: 'unpaid',
        metadata: { invoice_id: '44' },
      }),
      expireCheckout: async (sessionId) => {
        expired.push(sessionId);
        return 'expired';
      },
    }
  );
  assert.equal(rejected, 1);
  assert.equal(ok, true);
  assert.deepEqual(expired, ['cs_test_after_closed_cursor']);
  assert.equal(db.cleanup?.pending, false);
});
