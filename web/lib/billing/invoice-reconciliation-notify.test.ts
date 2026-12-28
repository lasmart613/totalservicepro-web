import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  INVOICE_RECONCILIATION_NOTIFICATION_TYPE,
  LIVE_NOTIFICATION_TYPES,
  applyInvoiceCheckoutSession,
} from './persist-invoice-payment.ts';

const here = dirname(fileURLToPath(import.meta.url));
const LIVE_ALLOWED = new Set<string>(LIVE_NOTIFICATION_TYPES);

type Note = Record<string, unknown>;

function reconcileInvoice() {
  return {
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
      stripe_checkout_session_id: 'cs_test_recon1',
      stripe_checkout_session_ids: ['cs_test_recon1'],
      last_payment_method: 'Check',
    },
  };
}

function notifyWriter() {
  const notes: Note[] = [];
  let stored = reconcileInvoice();
  const writer = {
    notes: () => notes,
    async rpc(name: string, args: { p_session_id?: unknown }) {
      if (name !== 'flag_service_invoice_checkout_reconciliation') {
        return { data: null, error: { message: `missing function ${name}` } };
      }
      const data = { ...(stored.invoice_data as Record<string, unknown>) };
      const sessionId = String(args.p_session_id || '');
      const flagged = Array.isArray(data.stripe_checkout_sessions_needing_reconciliation)
        ? [...(data.stripe_checkout_sessions_needing_reconciliation as unknown[])].map(String)
        : [];
      const added = Boolean(sessionId) && !flagged.includes(sessionId);
      if (added) flagged.push(sessionId);
      data.stripe_checkout_sessions_needing_reconciliation = flagged;
      stored = { ...stored, invoice_data: data };
      return { data: { added }, error: null };
    },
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
        insert(row: Note) {
          if (table !== 'notifications') return Promise.resolve({ error: null });
          const type = String(row.type || '');
          if (!LIVE_ALLOWED.has(type)) {
            return Promise.resolve({
              error: {
                message:
                  'new row for relation "notifications" violates check constraint "notifications_type_check"',
              },
            });
          }
          notes.push({ ...row });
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
            stored = { ...stored, ...payload };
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

test('live notification types include general and exclude invoice_paid', () => {
  assert.equal(LIVE_NOTIFICATION_TYPES.includes('general'), true);
  assert.equal(LIVE_NOTIFICATION_TYPES.includes('system'), true);
  assert.equal((LIVE_NOTIFICATION_TYPES as readonly string[]).includes('invoice_paid'), false);
  assert.equal(INVOICE_RECONCILIATION_NOTIFICATION_TYPE, 'general');
  assert.equal(LIVE_ALLOWED.has(INVOICE_RECONCILIATION_NOTIFICATION_TYPE), true);
});

test('a reconciliation notice uses general, keeps the invoice link, and survives the live type check', async () => {
  const writer = notifyWriter();
  const rejected = await writer.from('notifications').insert({
    user_id: 'user-1',
    type: 'invoice_paid',
    message: 'paid',
    is_read: false,
    link: '/invoices/new?id=44',
  });
  assert.match(String(rejected.error?.message), /notifications_type_check/);
  assert.equal(writer.notes().length, 0);

  const result = await applyInvoiceCheckoutSession({
    writer: writer as never,
    session: {
      id: 'cs_test_recon1',
      mode: 'payment',
      status: 'complete',
      payment_status: 'paid',
      amount_total: 10000,
      metadata: { kind: 'invoice_pay', invoice_id: '44' },
    },
  });
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.applied.needsReconciliation, true);
  assert.equal(writer.notes().length, 1);
  assert.equal(writer.notes()[0].type, 'general');
  assert.equal(writer.notes()[0].link, '/invoices/new?id=44');
});

test('reconciliation notify source uses general and keeps the invoice link', () => {
  const src = readFileSync(join(here, 'persist-invoice-payment.ts'), 'utf8');
  const reconcileAt = src.indexOf('async function notifyShopOfReconciliation');
  const paymentAt = src.indexOf('export async function notifyShopOfPayment');
  assert.ok(reconcileAt > 0);
  assert.ok(paymentAt > reconcileAt);
  const reconcileSrc = src.slice(reconcileAt, paymentAt);
  const paymentSrc = src.slice(paymentAt);
  assert.match(reconcileSrc, /type: INVOICE_RECONCILIATION_NOTIFICATION_TYPE/);
  assert.doesNotMatch(reconcileSrc, /type:\s*'invoice_paid'/);
  assert.match(reconcileSrc, /link = `\/invoices\/new\?id=\$\{inv\.id\}`/);
  assert.match(paymentSrc, /type: INVOICE_PAYMENT_NOTIFICATION_TYPE/);
});
