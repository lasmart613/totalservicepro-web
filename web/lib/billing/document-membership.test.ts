import assert from 'node:assert/strict';
import test from 'node:test';
import { NextRequest } from 'next/server';
import { runSendInvoice } from '../../app/api/billing/send-invoice/route.ts';
import { runSendEstimate } from '../../app/api/billing/send-estimate/route.ts';
import { runSendReport } from '../../app/api/billing/send-report/route.ts';
import { runSendPurchaseOrder } from '../../app/api/billing/send-purchase-order/route.ts';
import { MEMBERSHIP_LOOKUP_ERROR } from '../org-current-membership.ts';

type Row = Record<string, unknown>;

const profile = { id: 'user-1', organization_id: 7, first_name: 'Ada', last_name: 'Lovelace' };

function memoryClient(
  tables: Record<string, Row[]>,
  opts: { failMembership?: boolean } = {}
) {
  const writes: string[] = [];
  const reads: string[] = [];
  const client = {
    writes,
    reads,
    from(table: string) {
      const filters: { col: string; val: unknown }[] = [];
      const api = {
        select() {
          return api;
        },
        eq(col: string, val: unknown) {
          filters.push({ col, val });
          return api;
        },
        maybeSingle: async () => {
          reads.push(table);
          if (opts.failMembership && table === 'organization_memberships') {
            return { data: null, error: { message: 'db down' } };
          }
          const found = (tables[table] || []).find((row) =>
            filters.every((filter) => row[filter.col] != null && String(row[filter.col]) === String(filter.val))
          );
          return { data: found || null, error: null };
        },
        update() {
          writes.push(table);
          const upd = {
            eq() {
              return upd;
            },
            then(onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) {
              return Promise.resolve({ data: null, error: null }).then(onFulfilled, onRejected);
            },
          };
          return upd;
        },
        insert() {
          writes.push(table);
          return Promise.resolve({ error: null });
        },
      };
      return api;
    },
    auth: {
      getUser: async () => ({ data: { user: { id: 'user-1', email: 'ada@cedar.test' } }, error: null }),
    },
  };
  return client;
}

function request(url: string, body: unknown) {
  return new NextRequest(url, {
    method: 'POST',
    headers: { authorization: 'Bearer session-token', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

const cases = [
  {
    name: 'send-invoice',
    url: 'https://repairplanet.net/api/billing/send-invoice',
    body: { invoice_id: 42, include_payment_link: true },
    table: 'service_invoices',
    notFound: 'Invoice not found.',
    row: {
      id: 42,
      organization_id: 7,
      customer_name: 'Cedar Clinic',
      invoice_number: 'INV-100',
      total: 120,
      invoice_data: { custEmail: 'clinic@cedar.test' },
    },
    run: runSendInvoice,
  },
  {
    name: 'send-estimate',
    url: 'https://repairplanet.net/api/billing/send-estimate',
    body: { estimate_id: 42 },
    table: 'service_estimates',
    notFound: 'Estimate not found.',
    row: {
      id: 42,
      organization_id: 7,
      estimate_number: 'EST-100',
      status: 'draft',
      estimate_data: { custEmail: 'clinic@cedar.test' },
    },
    run: runSendEstimate,
  },
  {
    name: 'send-report',
    url: 'https://repairplanet.net/api/billing/send-report',
    body: { report_id: 42 },
    table: 'service_reports',
    notFound: 'Service report not found.',
    row: {
      id: 42,
      organization_id: 7,
      customer_email: 'clinic@cedar.test',
      report_number: 'R-100',
    },
    run: runSendReport,
  },
  {
    name: 'send-purchase-order',
    url: 'https://repairplanet.net/api/billing/send-purchase-order',
    body: { purchase_order_id: 42 },
    table: 'purchase_orders',
    notFound: 'Purchase order not found.',
    row: {
      id: 42,
      organization_id: 7,
      supplier_email: 'vendor@acme.test',
      po_number: 'PO-100',
    },
    run: runSendPurchaseOrder,
  },
] as const;

test('stale profile org without current membership cannot send or load documents', async () => {
  for (const item of cases) {
    const user = memoryClient({
      user_profiles: [profile],
      organization_memberships: [],
      [item.table]: [item.row],
    });
    const admin = memoryClient({ [item.table]: [item.row] });
    const res = await item.run(request(item.url, item.body), {
      userClient: user as never,
      adminClient: admin as never,
    });
    const json = await res.json();
    assert.equal(res.status, 404, item.name);
    assert.equal(json.error, item.notFound, item.name);
    assert.equal(user.reads.includes(item.table), false, item.name);
    assert.equal(admin.reads.includes(item.table), false, item.name);
    assert.equal(user.writes.length, 0, item.name);
    assert.equal(admin.writes.length, 0, item.name);
  }
});

test('membership lookup errors fail closed before a service-role document load', async () => {
  for (const item of cases) {
    const user = memoryClient(
      {
        user_profiles: [profile],
        organization_memberships: [{ user_id: 'user-1', organization_id: 7 }],
        [item.table]: [item.row],
      },
      { failMembership: true }
    );
    const admin = memoryClient({ [item.table]: [item.row] });
    const res = await item.run(request(item.url, item.body), {
      userClient: user as never,
      adminClient: admin as never,
    });
    const json = await res.json();
    assert.equal(res.status, 503, item.name);
    assert.equal(json.error, MEMBERSHIP_LOOKUP_ERROR, item.name);
    assert.equal(admin.reads.includes(item.table), false, item.name);
    assert.equal(admin.writes.length, 0, item.name);
  }
});
