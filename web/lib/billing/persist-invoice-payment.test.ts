import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildInvoicePaymentPatch, invoiceSessionClaimFilter } from './apply-invoice-payment.ts';
import {
  applyInvoiceCheckoutSession,
  invoiceCheckoutWebhookDecision,
} from './persist-invoice-payment.ts';
import { buildNewListingInvoicePayload } from './listing-invoice.ts';
import { buildVoidInvoicePatch } from './void-invoice.ts';

const here = dirname(fileURLToPath(import.meta.url));

test('invoice session claim filter is null-or-different-session', () => {
  assert.equal(
    invoiceSessionClaimFilter('cs_test_race1'),
    'stripe_session_id.is.null,stripe_session_id.neq.cs_test_race1'
  );
  assert.equal(invoiceSessionClaimFilter('cs test'), null);
});

test('overlapping checkout deliveries credit a session only once', async () => {
  let claimedSession: string | null = null;
  let writes = 0;
  let notes = 0;
  let lastFilter = '';

  const writer = {
    from(table: string) {
      const filters: Record<string, unknown> = {};
      let op: 'select' | 'update' | 'insert' = 'select';
      let payload: Record<string, unknown> | null = null;
      const api = {
        select() {
          return api;
        },
        update(next: Record<string, unknown>) {
          op = 'update';
          payload = next;
          return api;
        },
        insert() {
          op = 'insert';
          if (table === 'notifications') notes += 1;
          return Promise.resolve({ error: null });
        },
        eq(col: string, val: unknown) {
          filters[col] = val;
          return api;
        },
        is(col: string, val: unknown) {
          filters[col] = val;
          return api;
        },
        or(filter: string) {
          if (table === 'service_invoices') lastFilter = filter;
          return api;
        },
        limit() {
          return api;
        },
        maybeSingle: async () => {
          if (table === 'service_invoices' && op === 'select') {
            return {
              data: {
                id: '44',
                total: 100,
                status: 'sent',
                amount_paid: 0,
                invoice_number: '1044',
                customer_name: 'Clinic',
                created_by: 'user-1',
                organization_id: 42,
                invoice_data: {},
              },
              error: null,
            };
          }
          if (table === 'service_invoices' && op === 'update') {
            const session = String(payload?.stripe_session_id || '');
            if (claimedSession && claimedSession === session) {
              return { data: null, error: null };
            }
            claimedSession = session;
            writes += 1;
            return { data: { id: filters.id }, error: null };
          }
          return { data: null, error: null };
        },
      };
      return api;
    },
  };

  const session = {
    id: 'cs_test_race1',
    mode: 'payment',
    status: 'complete',
    payment_status: 'paid',
    amount_total: 10000,
    metadata: { kind: 'invoice_pay', invoice_id: '44' },
  };

  const [first, second] = await Promise.all([
    applyInvoiceCheckoutSession({ writer: writer as never, session }),
    applyInvoiceCheckoutSession({ writer: writer as never, session }),
  ]);

  const results = [first, second];
  assert.equal(results.filter((row) => row.ok && row.applied.alreadyApplied).length, 1);
  assert.equal(results.filter((row) => row.ok && !row.applied.alreadyApplied).length, 1);
  const credited = results.find((row) => row.ok && !row.applied.alreadyApplied);
  assert.ok(credited && credited.ok);
  if (credited && credited.ok) assert.equal(credited.applied.amountPaid, 100);
  assert.equal(writes, 1);
  assert.equal(notes, 1);
  assert.equal(claimedSession, 'cs_test_race1');
  assert.equal(lastFilter, invoiceSessionClaimFilter('cs_test_race1'));
});

test('000803 guards stripe_session_id and client invoice edits leave it unchanged', () => {
  const sql = readFileSync(
    join(here, '../../supabase/migrations/20261006_000803_service_invoice_stripe_session_claim.sql'),
    'utf8'
  );
  const firstSql = sql
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .trim()
    .split(';')[0]
    .trim();
  assert.equal(firstSql, "SET LOCAL lock_timeout = '5s'");
  assert.doesNotMatch(sql, /\bCONCURRENTLY\b/i);
  assert.doesNotMatch(sql, /\bCOMMIT\b/i);
  assert.doesNotMatch(sql, /guard_tenant_owner_cols\s*\(/);
  assert.doesNotMatch(sql, /CREATE OR REPLACE FUNCTION public\.guard_tenant_owner_cols/);

  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.service_invoices_guard_stripe_session\(\)/);
  assert.match(sql, /SECURITY DEFINER/);
  assert.match(sql, /SET search_path = public, pg_temp/);
  assert.match(sql, /IF auth\.uid\(\) IS NULL THEN\s+RETURN NEW;/);
  assert.match(sql, /IF TG_OP = 'INSERT' THEN/);
  assert.match(sql, /IF NEW\.stripe_session_id IS NOT NULL THEN/);
  assert.match(sql, /RAISE EXCEPTION 'stripe_session_id cannot be set by the client'/);
  assert.match(sql, /IF NEW\.stripe_session_id IS DISTINCT FROM OLD\.stripe_session_id THEN/);
  assert.match(sql, /RAISE EXCEPTION 'stripe_session_id cannot be changed by the client'/);
  assert.match(sql, /DROP TRIGGER IF EXISTS service_invoices_guard_stripe_session ON public\.service_invoices/);
  assert.match(
    sql,
    /CREATE TRIGGER service_invoices_guard_stripe_session\s+BEFORE INSERT OR UPDATE ON public\.service_invoices/
  );
  assert.match(
    sql,
    /REVOKE EXECUTE ON FUNCTION public\.service_invoices_guard_stripe_session\(\) FROM PUBLIC, anon, authenticated/
  );

  const patch = buildInvoicePaymentPatch({
    invoice: { id: 9, total: 40, amount_paid: 0, invoice_data: {} },
    addAmount: 10,
    method: 'Check',
  });
  assert.equal('stripe_session_id' in patch, false);
  const voided = buildVoidInvoicePatch({ invoice: { invoice_data: {} }, reason: 'duplicate' });
  assert.equal('stripe_session_id' in voided, false);
  const created = buildNewListingInvoicePayload({
    orgId: 4,
    userId: 'user-1',
    customer: { id: 8, name: 'Clinic' },
    listing: { id: 'listing-1', title: 'Tip', price: 12 },
    qty: 1,
    invoiceNumber: 'INV-1',
  });
  assert.equal('stripe_session_id' in created, false);

  const writers = [
    '../../app/invoices/page.tsx',
    '../../app/invoices/new/InvoiceFormClient.tsx',
    '../../app/api/billing/send-invoice/route.ts',
    '../../app/api/billing/invoices/void/route.ts',
    '../../app/api/billing/listing-invoice/route.ts',
    '../../components/marketplace/AddListingToInvoice.tsx',
  ].map((rel) => readFileSync(join(here, rel), 'utf8'));
  for (const src of writers) {
    assert.doesNotMatch(src, /stripe_session_id/);
  }

  const claim = readFileSync(join(here, 'persist-invoice-payment.ts'), 'utf8');
  assert.match(claim, /stripe_session_id: sessionId/);
  const webhook = readFileSync(join(here, '../../app/api/billing/upgrade/webhook/route.ts'), 'utf8');
  const confirm = readFileSync(join(here, '../../app/api/billing/invoices/confirm/route.ts'), 'utf8');
  assert.match(webhook, /getSupabaseAdmin\(\)/);
  assert.match(webhook, /applyInvoiceCheckoutSession\(\{\s*writer,/);
  assert.match(webhook, /invoiceCheckoutWebhookDecision/);
  assert.match(webhook, /invoiceDecision\.action === 'retry'/);
  assert.match(webhook, /status: 500/);
  assert.match(confirm, /hasServiceRole\(\)/);
  assert.match(confirm, /getSupabaseAdmin\(\)/);
  assert.match(confirm, /result\.retry/);
  assert.doesNotMatch(confirm, /from\('service_invoices'\)/);
});

function invoiceWriter(opts: {
  loadError?: string;
  updateError?: string;
  invoice?: Record<string, unknown> | null;
}) {
  let writes = 0;
  let notes = 0;
  const invoice =
    opts.invoice === undefined
      ? {
          id: '44',
          total: 100,
          status: 'sent',
          amount_paid: 0,
          invoice_number: '1044',
          customer_name: 'Clinic',
          created_by: 'user-1',
          organization_id: 42,
          invoice_data: {},
        }
      : opts.invoice;
  const writer = {
    writes: () => writes,
    notes: () => notes,
    from(table: string) {
      let op: 'select' | 'update' | 'insert' = 'select';
      const api = {
        select() {
          return api;
        },
        update() {
          op = 'update';
          return api;
        },
        insert() {
          op = 'insert';
          if (table === 'notifications') notes += 1;
          return Promise.resolve({ error: null });
        },
        eq() {
          return api;
        },
        is() {
          return api;
        },
        or() {
          return api;
        },
        limit() {
          return api;
        },
        maybeSingle: async () => {
          if (table === 'service_invoices' && op === 'select') {
            if (opts.loadError) return { data: null, error: { message: opts.loadError } };
            return { data: invoice, error: null };
          }
          if (table === 'service_invoices' && op === 'update') {
            if (opts.updateError) return { data: null, error: { message: opts.updateError } };
            writes += 1;
            return { data: { id: '44' }, error: null };
          }
          return { data: null, error: null };
        },
      };
      return api;
    },
  };
  return writer;
}

const paidInvoiceSession = {
  id: 'cs_test_retry1',
  mode: 'payment',
  status: 'complete',
  payment_status: 'paid',
  amount_total: 10000,
  metadata: { kind: 'invoice_pay', invoice_id: '44' },
};

test('a failed invoice payment write is retryable and does not notify', async () => {
  const writer = invoiceWriter({ updateError: 'write failed' });
  const result = await applyInvoiceCheckoutSession({
    writer: writer as never,
    session: paidInvoiceSession,
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.retry, true);
  assert.equal(invoiceCheckoutWebhookDecision(result).action, 'retry');
  assert.equal(writer.writes(), 0);
  assert.equal(writer.notes(), 0);
});

test('a failed invoice load is retryable', async () => {
  const writer = invoiceWriter({ loadError: 'load failed' });
  const result = await applyInvoiceCheckoutSession({
    writer: writer as never,
    session: paidInvoiceSession,
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.retry, true);
  assert.equal(invoiceCheckoutWebhookDecision(result).action, 'retry');
});

test('invoice checkout refusals stay on the invoice path', async () => {
  const missing = await applyInvoiceCheckoutSession({
    writer: invoiceWriter({ invoice: null }) as never,
    session: paidInvoiceSession,
  });
  assert.equal(missing.ok, false);
  if (!missing.ok) {
    assert.equal(missing.retry, false);
    assert.equal(invoiceCheckoutWebhookDecision(missing).action, 'ignore');
  }

  const subscription = await applyInvoiceCheckoutSession({
    writer: invoiceWriter({}) as never,
    session: { id: 'cs_sub', mode: 'subscription', metadata: {} },
  });
  assert.equal(subscription.ok, false);
  if (!subscription.ok) {
    assert.equal(invoiceCheckoutWebhookDecision(subscription).action, 'not_invoice');
  }
});

test('a retry after a successful invoice write credits the session only once', async () => {
  let stored: Record<string, unknown> = {
    id: '44',
    total: 100,
    status: 'sent',
    amount_paid: 0,
    invoice_number: '1044',
    customer_name: 'Clinic',
    created_by: 'user-1',
    organization_id: 42,
    invoice_data: {},
  };
  let writes = 0;
  let notes = 0;
  const writer = {
    from(table: string) {
      let op: 'select' | 'update' | 'insert' = 'select';
      let payload: Record<string, unknown> | null = null;
      const api = {
        select() {
          return api;
        },
        update(next: Record<string, unknown>) {
          op = 'update';
          payload = next;
          return api;
        },
        insert() {
          if (table === 'notifications') notes += 1;
          return Promise.resolve({ error: null });
        },
        eq() {
          return api;
        },
        is() {
          return api;
        },
        or() {
          return api;
        },
        limit() {
          return api;
        },
        maybeSingle: async () => {
          if (table === 'service_invoices' && op === 'select') {
            return { data: { ...stored }, error: null };
          }
          if (table === 'service_invoices' && op === 'update') {
            writes += 1;
            stored = { ...stored, ...payload };
            return { data: { id: '44' }, error: null };
          }
          return { data: null, error: null };
        },
      };
      return api;
    },
  };

  const first = await applyInvoiceCheckoutSession({
    writer: writer as never,
    session: paidInvoiceSession,
  });
  const second = await applyInvoiceCheckoutSession({
    writer: writer as never,
    session: paidInvoiceSession,
  });
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  if (first.ok) assert.equal(first.applied.alreadyApplied, false);
  if (second.ok) assert.equal(second.applied.alreadyApplied, true);
  assert.equal(writes, 1);
  assert.equal(notes, 1);
});

function parseStoredInvoiceData(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'string') return JSON.parse(raw) as Record<string, unknown>;
  return { ...((raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>) };
}

function applyReconcileRpc(
  stored: Record<string, unknown>,
  sessionId: string
): { added: boolean } {
  const data = parseStoredInvoiceData(stored.invoice_data);
  const flagged = Array.isArray(data.stripe_checkout_sessions_needing_reconciliation)
    ? [...(data.stripe_checkout_sessions_needing_reconciliation as unknown[])].map(String)
    : [];
  const added = Boolean(sessionId) && !flagged.includes(sessionId);
  if (added) flagged.push(sessionId);
  data.stripe_checkout_sessions_needing_reconciliation = flagged;
  stored.invoice_data = typeof stored.invoice_data === 'string' ? JSON.stringify(data) : data;
  return { added };
}

test('an ambiguous legacy session is flagged once and a failed flag write is retryable', async () => {
  const stored: Record<string, unknown> = {
    id: '44',
    total: 100,
    status: 'paid',
    amount_paid: 100,
    payment_method: 'Check',
    invoice_number: '1044',
    customer_name: 'Clinic',
    created_by: 'user-1',
    organization_id: 42,
    updated_at: '2026-12-01T00:00:00.000Z',
    invoice_data: {
      deposit: 100,
      stripe_checkout_session_id: 'cs_test_retry1',
      stripe_checkout_session_ids: ['cs_test_retry1'],
      last_payment_method: 'Check',
    },
  };
  let writes = 0;
  let notes = 0;
  let failWrite = true;
  let patches = 0;
  const writer = {
    async rpc(name: string, args: { p_session_id?: unknown }) {
      if (name !== 'flag_service_invoice_checkout_reconciliation') {
        return { data: null, error: { message: `missing function ${name}` } };
      }
      if (failWrite) return { data: null, error: { message: 'flag write failed' } };
      writes += 1;
      return { data: applyReconcileRpc(stored, String(args.p_session_id || '')), error: null };
    },
    from(table: string) {
      const api = {
        select() {
          return api;
        },
        update() {
          patches += 1;
          return api;
        },
        insert() {
          if (table === 'notifications') notes += 1;
          return Promise.resolve({ error: null });
        },
        eq() {
          return api;
        },
        is() {
          return api;
        },
        or() {
          return api;
        },
        limit() {
          return api;
        },
        maybeSingle: async () => {
          if (table === 'service_invoices') {
            return { data: { ...stored, invoice_data: stored.invoice_data }, error: null };
          }
          return { data: null, error: null };
        },
      };
      return api;
    },
  };

  const failed = await applyInvoiceCheckoutSession({
    writer: writer as never,
    session: paidInvoiceSession,
  });
  assert.equal(failed.ok, false);
  if (!failed.ok) {
    assert.equal(failed.retry, true);
    assert.equal(invoiceCheckoutWebhookDecision(failed).action, 'retry');
  }
  assert.equal(writes, 0);
  assert.equal(patches, 0);
  assert.equal(notes, 0);
  assert.equal(Number(stored.amount_paid), 100);

  failWrite = false;
  const first = await applyInvoiceCheckoutSession({
    writer: writer as never,
    session: paidInvoiceSession,
  });
  const second = await applyInvoiceCheckoutSession({
    writer: writer as never,
    session: paidInvoiceSession,
  });
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  if (first.ok) {
    assert.equal(first.applied.alreadyApplied, true);
    assert.equal(first.applied.needsReconciliation, true);
    assert.equal(first.applied.amountPaid, 100);
  }
  if (second.ok) assert.equal(second.applied.needsReconciliation, true);
  assert.equal(writes, 1);
  assert.equal(patches, 0);
  assert.equal(notes, 1);
  assert.equal(Number(stored.amount_paid), 100);
});

test('a missing reconciliation function is retryable and does not write the invoice', async () => {
  let patches = 0;
  let notes = 0;
  const stored = {
    id: '44',
    total: 100,
    status: 'paid',
    amount_paid: 100,
    payment_method: 'Check',
    invoice_number: '1044',
    created_by: 'user-1',
    organization_id: 42,
    invoice_data: {
      deposit: 100,
      stripe_checkout_session_id: 'cs_test_retry1',
      stripe_checkout_session_ids: ['cs_test_retry1'],
      last_payment_method: 'Check',
    },
  };
  const writer = {
    async rpc() {
      return { data: null, error: { message: 'Could not find the function public.flag_service_invoice_checkout_reconciliation' } };
    },
    from(table: string) {
      const api = {
        select() {
          return api;
        },
        update() {
          patches += 1;
          return api;
        },
        insert() {
          if (table === 'notifications') notes += 1;
          return Promise.resolve({ error: null });
        },
        eq() {
          return api;
        },
        maybeSingle: async () => ({ data: { ...stored }, error: null }),
      };
      return api;
    },
  };
  const result = await applyInvoiceCheckoutSession({
    writer: writer as never,
    session: paidInvoiceSession,
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.retry, true);
  assert.equal(patches, 0);
  assert.equal(notes, 0);
  assert.equal(
    (stored.invoice_data as Record<string, unknown>).stripe_checkout_sessions_needing_reconciliation,
    undefined
  );
});

test('a concurrent invoice change is not overwritten by a reconciliation flag', async () => {
  let stored: Record<string, unknown> = {
    id: '44',
    total: 100,
    status: 'paid',
    amount_paid: 100,
    payment_method: 'Check',
    invoice_number: '1044',
    customer_name: 'Clinic',
    created_by: 'user-1',
    organization_id: 42,
    updated_at: '2026-12-01T00:00:00.000Z',
    invoice_data: {
      deposit: 100,
      stripe_checkout_session_id: 'cs_test_retry1',
      stripe_checkout_session_ids: ['cs_test_retry1'],
      last_payment_method: 'Check',
    },
  };
  let writes = 0;
  let notes = 0;
  let patches = 0;
  const writer = {
    async rpc(name: string, args: { p_session_id?: unknown }) {
      if (name !== 'flag_service_invoice_checkout_reconciliation') {
        return { data: null, error: { message: `missing function ${name}` } };
      }
      stored = {
        ...stored,
        amount_paid: 140,
        updated_at: '2026-12-01T00:01:00.000Z',
        invoice_data: {
          ...(stored.invoice_data as Record<string, unknown>),
          deposit: 140,
          note: 'concurrent payment',
        },
      };
      writes += 1;
      return { data: applyReconcileRpc(stored, String(args.p_session_id || '')), error: null };
    },
    from(table: string) {
      const api = {
        select() {
          return api;
        },
        update() {
          patches += 1;
          return api;
        },
        insert() {
          if (table === 'notifications') notes += 1;
          return Promise.resolve({ error: null });
        },
        eq() {
          return api;
        },
        is() {
          return api;
        },
        or() {
          return api;
        },
        limit() {
          return api;
        },
        maybeSingle: async () => {
          if (table === 'service_invoices') {
            return { data: { ...stored, invoice_data: stored.invoice_data }, error: null };
          }
          return { data: null, error: null };
        },
      };
      return api;
    },
  };

  const result = await applyInvoiceCheckoutSession({
    writer: writer as never,
    session: paidInvoiceSession,
  });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.applied.needsReconciliation, true);
    assert.equal(result.applied.amountPaid, 140);
  }
  assert.equal(writes, 1);
  assert.equal(patches, 0);
  assert.equal(notes, 1);
  assert.equal(Number(stored.amount_paid), 140);
  const data = stored.invoice_data as Record<string, unknown>;
  assert.equal(data.note, 'concurrent payment');
  assert.equal(data.deposit, 140);
  assert.deepEqual(data.stripe_checkout_sessions_needing_reconciliation, ['cs_test_retry1']);
});

test('legacy JSON-string invoice_data can still be flagged for reconciliation', async () => {
  const raw = JSON.stringify({
    deposit: 100,
    stripe_checkout_session_id: 'cs_test_retry1',
    stripe_checkout_session_ids: ['cs_test_retry1'],
    last_payment_method: 'Check',
  });
  const stored: Record<string, unknown> = {
    id: '44',
    total: 100,
    status: 'paid',
    amount_paid: 100,
    payment_method: 'Check',
    invoice_number: '1044',
    created_by: 'user-1',
    organization_id: 42,
    updated_at: '2026-12-01T00:00:00+00:00',
    invoice_data: raw,
  };
  let writes = 0;
  let patches = 0;
  const writer = {
    async rpc(name: string, args: { p_session_id?: unknown }) {
      if (name !== 'flag_service_invoice_checkout_reconciliation') {
        return { data: null, error: { message: `missing function ${name}` } };
      }
      writes += 1;
      return { data: applyReconcileRpc(stored, String(args.p_session_id || '')), error: null };
    },
    from(table: string) {
      const api = {
        select() {
          return api;
        },
        update() {
          patches += 1;
          return api;
        },
        insert() {
          return Promise.resolve({ error: null });
        },
        eq() {
          return api;
        },
        is() {
          return api;
        },
        or() {
          return api;
        },
        limit() {
          return api;
        },
        maybeSingle: async () => {
          if (table === 'service_invoices') {
            return { data: { ...stored, invoice_data: stored.invoice_data }, error: null };
          }
          return { data: null, error: null };
        },
      };
      return api;
    },
  };

  const result = await applyInvoiceCheckoutSession({
    writer: writer as never,
    session: paidInvoiceSession,
  });
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.applied.needsReconciliation, true);
  assert.equal(writes, 1);
  assert.equal(patches, 0);
  assert.equal(typeof stored.invoice_data, 'string');
  assert.deepEqual(
    parseStoredInvoiceData(stored.invoice_data).stripe_checkout_sessions_needing_reconciliation,
    ['cs_test_retry1']
  );
});
