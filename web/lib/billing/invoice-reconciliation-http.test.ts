/**
 * Reconciliation flag writes through a real @supabase/supabase-js client.
 * The flag call is an RPC whose invoice id and session id travel in the
 * request body. Customer details and invoice_data must stay out of the URL.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { applyInvoiceCheckoutSession } from './persist-invoice-payment.ts';

type Row = Record<string, unknown>;

const CUSTOMER = 'Cedar Clinic QA';
const CUSTOMER_EMAIL = 'clinic-qa@example.test';
const SESSION = 'cs_test_http_recon';
const RPC = 'flag_service_invoice_checkout_reconciliation';

function invoiceDataObject() {
  return {
    deposit: 100,
    custEmail: CUSTOMER_EMAIL,
    custName: CUSTOMER,
    stripe_checkout_session_id: SESSION,
    stripe_checkout_session_ids: [SESSION],
    last_payment_method: 'Check',
  };
}

function invoiceRow(invoiceData: unknown): Row {
  return {
    id: 44,
    total: 100,
    status: 'paid',
    amount_paid: 100,
    payment_method: 'Check',
    invoice_number: '1044',
    customer_name: CUSTOMER,
    created_by: 'user-1',
    organization_id: 42,
    updated_at: '2026-12-01T00:00:00.000Z',
    stripe_session_id: null,
    invoice_data: invoiceData,
  };
}

function paidSession() {
  return {
    id: SESSION,
    mode: 'payment',
    status: 'complete',
    payment_status: 'paid',
    amount_total: 10000,
    metadata: { kind: 'invoice_pay', invoice_id: '44' },
  };
}

function json(status: number, body: unknown) {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function parseData(raw: unknown): Row {
  if (typeof raw === 'string') return JSON.parse(raw) as Row;
  return { ...((raw && typeof raw === 'object' ? raw : {}) as Row) };
}

function startMock(opts: {
  invoiceData: unknown;
  raceBeforeRpc?: boolean;
  missingFunction?: boolean;
}) {
  const requests: Array<{ method: string; url: string; body: string }> = [];
  const tables: Record<string, Row[]> = {
    service_invoices: [invoiceRow(opts.invoiceData)],
    user_profiles: [
      {
        id: 'user-1',
        role: 'company_admin',
        organization_id: 42,
        active_organization_id: 42,
      },
    ],
    notifications: [],
  };

  const fetchMock: typeof fetch = async (input, init = {}) => {
    const url = String(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const method = String(init.method || 'GET').toUpperCase();
    const body = String(init.body || '');
    requests.push({ method, url, body });
    const parsed = new URL(url);
    const path = parsed.pathname.replace(/^\/rest\/v1\//, '');

    if (method === 'POST' && path === `rpc/${RPC}`) {
      if (opts.missingFunction) {
        return json(404, {
          code: 'PGRST202',
          message: `Could not find the function public.${RPC}`,
        });
      }
      const args = JSON.parse(body || '{}') as { p_invoice_id?: unknown; p_session_id?: unknown };
      const current = tables.service_invoices[0];
      if (opts.raceBeforeRpc) {
        const raced = parseData(current.invoice_data);
        raced.deposit = 140;
        raced.note = 'concurrent payment';
        tables.service_invoices[0] = {
          ...current,
          amount_paid: 140,
          updated_at: '2026-12-01T00:01:00.000Z',
          invoice_data: typeof current.invoice_data === 'string' ? JSON.stringify(raced) : raced,
        };
      }
      const row = tables.service_invoices[0];
      const data = parseData(row.invoice_data);
      const sessionId = String(args.p_session_id || '');
      const flagged = Array.isArray(data.stripe_checkout_sessions_needing_reconciliation)
        ? [...(data.stripe_checkout_sessions_needing_reconciliation as unknown[])].map(String)
        : [];
      const added = Boolean(sessionId) && !flagged.includes(sessionId);
      if (added) flagged.push(sessionId);
      data.stripe_checkout_sessions_needing_reconciliation = flagged;
      row.invoice_data = typeof row.invoice_data === 'string' ? JSON.stringify(data) : data;
      return json(200, { added, invoice_id: args.p_invoice_id });
    }

    const table = path;
    if (!tables[table]) return json(404, { message: `missing ${table}` });

    const headers = new Headers(init.headers || {});
    const wantsObject = String(headers.get('accept') || '').includes('vnd.pgrst.object+json');
    const rows = tables[table].filter((row) => {
      for (const [key, raw] of parsed.searchParams) {
        if (key === 'select' || key === 'limit' || key === 'or' || key === 'order') continue;
        const expr = String(raw);
        if (!expr.startsWith('eq.')) return false;
        if (String(row[key] ?? '') !== decodeURIComponent(expr.slice(3))) return false;
      }
      return true;
    });

    if (method === 'GET') {
      if (wantsObject) {
        if (rows.length !== 1) return json(406, { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' });
        return json(200, rows[0]);
      }
      return json(200, rows);
    }

    if (method === 'PATCH') {
      return json(500, { message: 'reconciliation must not patch the invoice' });
    }

    if (method === 'POST' && table === 'notifications') {
      const payload = JSON.parse(body || '{}') as Row | Row[];
      const inserted = Array.isArray(payload) ? payload : [payload];
      tables.notifications.push(...inserted);
      return json(201, inserted);
    }

    return json(404, { message: `unhandled ${method} ${table}` });
  };

  const client = createClient('http://supabase.test', 'test-service-role-key', {
    auth: { autoRefreshToken: false, persistSession: false },
    global: { fetch: fetchMock },
  });

  return { client: client as unknown as SupabaseClient, requests, tables };
}

function assertSafeRequests(requests: Array<{ method: string; url: string; body: string }>) {
  const rpcs = requests.filter((req) => req.method === 'POST' && req.url.includes(`/rest/v1/rpc/${RPC}`));
  assert.ok(rpcs.length >= 1);
  for (const req of rpcs) {
    const parsed = new URL(req.url);
    assert.equal([...parsed.searchParams.keys()].length, 0);
    assert.equal(req.url.includes('invoice_data'), false);
    assert.equal(req.url.includes(CUSTOMER), false);
    assert.equal(req.url.includes(CUSTOMER_EMAIL), false);
    assert.equal(req.url.includes(SESSION), false);
    const args = JSON.parse(req.body || '{}') as Row;
    assert.equal(Number(args.p_invoice_id), 44);
    assert.equal(args.p_session_id, SESSION);
    assert.equal(req.body.includes(CUSTOMER), false);
    assert.equal(req.body.includes(CUSTOMER_EMAIL), false);
  }
  for (const req of requests) {
    assert.equal(req.method === 'PATCH', false);
    assert.equal(req.url.includes('invoice_data='), false);
    assert.equal(req.url.includes('[object Object]'), false);
    assert.equal(decodeURIComponent(req.url).includes(CUSTOMER_EMAIL), false);
    assert.equal(decodeURIComponent(req.url).includes(CUSTOMER), false);
  }
}

async function runCase(invoiceData: unknown, extra: { raceBeforeRpc?: boolean; missingFunction?: boolean } = {}) {
  const mock = startMock({ invoiceData, ...extra });
  const result = await applyInvoiceCheckoutSession({
    writer: mock.client,
    session: paidSession(),
  });
  return { ...mock, result };
}

test('real client flags object invoice_data through the RPC body', async () => {
  const { result, requests, tables } = await runCase(invoiceDataObject());
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.applied.needsReconciliation, true);
    assert.equal(result.applied.amountPaid, 100);
  }
  assertSafeRequests(requests);
  const data = tables.service_invoices[0].invoice_data as Row;
  assert.deepEqual(data.stripe_checkout_sessions_needing_reconciliation, [SESSION]);
  assert.equal(data.custEmail, CUSTOMER_EMAIL);
  assert.equal(tables.notifications.length, 1);
  assert.equal(tables.notifications[0].type, 'general');
  assert.equal(tables.notifications[0].link, '/invoices/new?id=44');
});

test('real client flags legacy JSON-string invoice_data through the RPC body', async () => {
  const { result, requests, tables } = await runCase(JSON.stringify(invoiceDataObject()));
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.applied.needsReconciliation, true);
  assertSafeRequests(requests);
  const stored = tables.service_invoices[0].invoice_data;
  const data = parseData(stored);
  assert.deepEqual(data.stripe_checkout_sessions_needing_reconciliation, [SESSION]);
  assert.equal(data.custEmail, CUSTOMER_EMAIL);
  assert.equal(tables.notifications.length, 1);
});

test('real client keeps a concurrent invoice change when the RPC flags the row', async () => {
  const { result, requests, tables } = await runCase(invoiceDataObject(), { raceBeforeRpc: true });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.applied.needsReconciliation, true);
    assert.equal(result.applied.amountPaid, 140);
  }
  assertSafeRequests(requests);
  assert.equal(Number(tables.service_invoices[0].amount_paid), 140);
  const data = tables.service_invoices[0].invoice_data as Row;
  assert.equal(data.note, 'concurrent payment');
  assert.equal(data.deposit, 140);
  assert.equal(data.custEmail, CUSTOMER_EMAIL);
  assert.deepEqual(data.stripe_checkout_sessions_needing_reconciliation, [SESSION]);
  assert.equal(tables.notifications.length, 1);
});

test('real client returns a retryable error when the reconciliation function is missing', async () => {
  const { result, requests, tables } = await runCase(invoiceDataObject(), { missingFunction: true });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.retry, true);
  assert.equal(requests.some((req) => req.method === 'PATCH'), false);
  assert.equal(tables.notifications.length, 0);
  const data = tables.service_invoices[0].invoice_data as Row;
  assert.equal(data.stripe_checkout_sessions_needing_reconciliation, undefined);
});
