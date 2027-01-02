import assert from 'node:assert/strict';
import test from 'node:test';
import { NextRequest } from 'next/server';
import { runVoidInvoice } from '../../app/api/billing/invoices/void/route.ts';

type Row = Record<string, unknown>;

const unpaidDraft: Row = {
  id: 5,
  organization_id: 7,
  status: 'draft',
  amount_paid: 0,
  invoice_data: {},
};

const unpaidSent: Row = {
  id: 5,
  organization_id: 7,
  status: 'sent',
  amount_paid: 0,
  invoice_data: {},
};

function request() {
  return new NextRequest('https://repairplanet.net/api/billing/invoices/void', {
    method: 'POST',
    headers: { authorization: 'Bearer session-token', 'content-type': 'application/json' },
    body: JSON.stringify({ invoice_id: 5 }),
  });
}

function matches(row: Row, filters: Array<{ op: string; col: string; val: unknown }>) {
  return filters.every((filter) => {
    if (filter.op === 'eq') {
      if (filter.col === 'amount_paid') {
        return row.amount_paid != null && Number(row.amount_paid) === Number(filter.val);
      }
      return String(row[filter.col]) === String(filter.val);
    }
    if (filter.op === 'in') {
      return Array.isArray(filter.val) && filter.val.map(String).includes(String(row[filter.col]));
    }
    if (filter.op === 'or') {
      const clauses = String(filter.val || '')
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean);
      return clauses.some((clause) => {
        if (clause === 'amount_paid.is.null') return row.amount_paid == null;
        if (clause === 'amount_paid.eq.0') return row.amount_paid != null && Number(row.amount_paid) === 0;
        return false;
      });
    }
    return false;
  });
}

function client(opts: {
  invoice: Row;
  beforeUpdate?: (invoice: Row) => void;
  updates?: Row[];
}) {
  const invoice = opts.invoice;
  return {
    auth: {
      getUser: async () => ({ data: { user: { id: 'user-1', email: 'ada@shop.test' } }, error: null }),
    },
    from(table: string) {
      const filters: Array<{ op: string; col: string; val: unknown }> = [];
      let patch: Row | null = null;
      const api = {
        select() {
          return api;
        },
        eq(col: string, val: unknown) {
          filters.push({ op: 'eq', col, val });
          return api;
        },
        in(col: string, val: unknown) {
          filters.push({ op: 'in', col, val });
          return api;
        },
        or(val: string) {
          filters.push({ op: 'or', col: '', val });
          return api;
        },
        maybeSingle: async () => {
          if (table === 'user_profiles') {
            return { data: { id: 'user-1', organization_id: 7, role: 'company_admin' }, error: null };
          }
          if (table === 'organization_memberships') {
            return { data: { user_id: 'user-1', organization_id: 7, role: 'company_admin' }, error: null };
          }
          if (table === 'organizations') {
            return { data: { id: 7, created_by: 'user-1' }, error: null };
          }
          if (table === 'service_invoices') {
            return { data: { ...invoice }, error: null };
          }
          return { data: null, error: null };
        },
        update(next: Row) {
          patch = next;
          return api;
        },
        then(resolve: (value: { data: Row[]; error: null }) => unknown, reject?: (reason: unknown) => unknown) {
          return Promise.resolve()
            .then(() => {
              if (table !== 'service_invoices' || !patch) return { data: [], error: null };
              opts.beforeUpdate?.(invoice);
              if (!matches(invoice, filters)) return { data: [], error: null };
              Object.assign(invoice, patch);
              opts.updates?.push({ ...invoice });
              return { data: [{ id: invoice.id }], error: null };
            })
            .then(resolve, reject);
        },
      };
      return api;
    },
  };
}

test('void of an unpaid draft invoice succeeds', async () => {
  const invoice = { ...unpaidDraft, invoice_data: {} };
  const updates: Row[] = [];
  const response = await runVoidInvoice(request(), {
    userClient: client({ invoice, updates }) as never,
    adminClient: null,
  });
  const body = (await response.json()) as { ok?: boolean; status?: string };
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.ok, true);
  assert.equal(body.status, 'void');
  assert.equal(invoice.status, 'void');
  assert.equal(updates.length, 1);
});

test('void of an unpaid sent invoice succeeds', async () => {
  const invoice = { ...unpaidSent, invoice_data: {} };
  const updates: Row[] = [];
  const response = await runVoidInvoice(request(), {
    userClient: client({ invoice, updates }) as never,
    adminClient: null,
  });
  const body = (await response.json()) as { ok?: boolean; status?: string };
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.ok, true);
  assert.equal(invoice.status, 'void');
  assert.equal(updates.length, 1);
});

test('a payment landing between the load and the update returns 409 and leaves the invoice unchanged', async () => {
  const invoice = { ...unpaidSent, invoice_data: { note: 'keep' } };
  const updates: Row[] = [];
  const response = await runVoidInvoice(request(), {
    userClient: client({
      invoice,
      updates,
      beforeUpdate: (row) => {
        row.status = 'paid';
        row.amount_paid = 80;
        row.invoice_data = { note: 'keep', paid: true };
      },
    }) as never,
    adminClient: null,
  });
  const body = (await response.json()) as { ok?: boolean; error?: string };
  assert.equal(response.status, 409);
  assert.equal(body.ok, undefined);
  assert.equal(invoice.status, 'paid');
  assert.equal(invoice.amount_paid, 80);
  assert.deepEqual(invoice.invoice_data, { note: 'keep', paid: true });
  assert.equal(updates.length, 0);
});

test('an invoice found paid on the re-read after expire is aborted', async () => {
  const invoice: Row = {
    ...unpaidSent,
    invoice_data: { stripe_checkout_session_id: 'cs_test_void' },
  };
  const updates: Row[] = [];
  let expired = 0;
  const response = await runVoidInvoice(request(), {
    userClient: client({ invoice, updates }) as never,
    adminClient: null,
    expireCheckoutSession: async (sessionId) => {
      expired += 1;
      assert.equal(sessionId, 'cs_test_void');
      invoice.status = 'paid';
      invoice.amount_paid = 80;
      return { classification: 'expired', status: 200 };
    },
  });
  const body = (await response.json()) as { ok?: boolean; error?: string };
  assert.equal(expired, 1);
  assert.equal(response.status, 409);
  assert.equal(body.ok, undefined);
  assert.equal(invoice.status, 'paid');
  assert.equal(invoice.amount_paid, 80);
  assert.equal(updates.length, 0);
});

test('a legacy draft or sent invoice with null amount_paid voids successfully', async () => {
  for (const status of ['draft', 'sent'] as const) {
    const invoice: Row = {
      id: 5,
      organization_id: 7,
      status,
      amount_paid: null,
      invoice_data: {},
    };
    const updates: Row[] = [];
    const response = await runVoidInvoice(request(), {
      userClient: client({ invoice, updates }) as never,
      adminClient: null,
    });
    const body = (await response.json()) as { ok?: boolean; status?: string };
    assert.equal(response.status, 200, `${status}: ${JSON.stringify(body)}`);
    assert.equal(body.ok, true);
    assert.equal(invoice.status, 'void');
    assert.equal(updates.length, 1);
  }
});

test('already-void invoices are refused', async () => {
  const invoice: Row = { ...unpaidSent, status: 'void', invoice_data: {} };
  const updates: Row[] = [];
  const response = await runVoidInvoice(request(), {
    userClient: client({ invoice, updates }) as never,
    adminClient: null,
  });
  const body = (await response.json()) as { error?: string };
  assert.equal(response.status, 409);
  assert.equal(body.error, 'Only a draft or sent invoice with no payment can be voided.');
  assert.equal(invoice.status, 'void');
  assert.equal(updates.length, 0);
});

test('paid invoices are refused', async () => {
  const invoice: Row = { ...unpaidSent, status: 'paid', amount_paid: 80, invoice_data: {} };
  const updates: Row[] = [];
  const response = await runVoidInvoice(request(), {
    userClient: client({ invoice, updates }) as never,
    adminClient: null,
  });
  const body = (await response.json()) as { error?: string };
  assert.equal(response.status, 403);
  assert.equal(body.error, 'Only a draft or sent invoice with no payment can be voided.');
  assert.equal(invoice.status, 'paid');
  assert.equal(invoice.amount_paid, 80);
  assert.equal(updates.length, 0);
});
