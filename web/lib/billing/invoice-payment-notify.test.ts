import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { notificationClickPath } from '../notification-link.ts';
import {
  INVOICE_PAYMENT_NOTIFICATION_TYPE,
  LIVE_NOTIFICATION_TYPES,
  applyInvoiceCheckoutSession,
  notifyShopOfPayment,
} from './persist-invoice-payment.ts';

const here = dirname(fileURLToPath(import.meta.url));
const ORIGIN = 'https://repairplanet.net';
const LIVE_ALLOWED = new Set<string>(LIVE_NOTIFICATION_TYPES);

type Note = Record<string, unknown>;

function invoiceRow() {
  return {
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
}

function notifyWriter(opts?: {
  rejectType?: boolean;
  missingLinkColumn?: boolean;
}) {
  const notes: Note[] = [];
  const writer = {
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
        insert(row: Note) {
          op = 'insert';
          if (table !== 'notifications') return Promise.resolve({ error: null });
          const type = String(row.type || '');
          if (opts?.rejectType || !LIVE_ALLOWED.has(type)) {
            return Promise.resolve({
              error: {
                message:
                  'new row for relation "notifications" violates check constraint "notifications_type_check"',
              },
            });
          }
          if (opts?.missingLinkColumn && 'link' in row) {
            return Promise.resolve({
              error: { message: "Could not find the 'link' column of 'notifications' in the schema cache" },
            });
          }
          notes.push({ ...row });
          return Promise.resolve({ error: null });
        },
        eq() {
          return api;
        },
        or() {
          return api;
        },
        order() {
          return api;
        },
        limit() {
          if (table === 'organization_memberships') {
            return Promise.resolve({
              data: [{ user_id: 'user-1', role: 'admin' }],
              error: null,
            });
          }
          return api;
        },
        maybeSingle: async () => {
          if (table === 'service_invoices' && op === 'select') {
            return { data: invoiceRow(), error: null };
          }
          if (table === 'service_invoices' && op === 'update') {
            return { data: { id: '44' }, error: null };
          }
          if (table === 'organizations') {
            return { data: { id: 42, currency_code: 'usd' }, error: null };
          }
          if (table === 'service_invoice_stripe_payments') {
            return { data: null, error: null };
          }
          return { data: null, error: null };
        },
      };
      return api;
    },
    rpc() {
      return Promise.resolve({
        data: { ok: true, claimed: true, status: 'paid', amount_paid: 100 },
        error: null,
      });
    },
  };
  return writer;
}

test('live notification types include general and exclude invoice_paid', () => {
  assert.equal(LIVE_NOTIFICATION_TYPES.includes('general'), true);
  assert.equal(LIVE_NOTIFICATION_TYPES.includes('system'), true);
  assert.equal((LIVE_NOTIFICATION_TYPES as readonly string[]).includes('invoice_paid'), false);
  assert.equal(INVOICE_PAYMENT_NOTIFICATION_TYPE, 'general');
  assert.equal(LIVE_ALLOWED.has(INVOICE_PAYMENT_NOTIFICATION_TYPE), true);
});

test('shop payment notices use general and keep the invoice link', async () => {
  const writer = notifyWriter();
  await notifyShopOfPayment(writer as never, invoiceRow(), 'paid', 100);
  const notes = writer.notes();
  assert.equal(notes.length, 1);
  assert.equal(notes[0].type, 'general');
  assert.equal(notes[0].link, '/invoices/new?id=44');
  assert.equal(notes[0].user_id, 'user-1');
  assert.match(String(notes[0].message), /payment received on invoice 1044/);
  assert.equal(notificationClickPath(String(notes[0].link), String(notes[0].type), ORIGIN), '/invoices/new?id=44');
});

test('a live type check would reject invoice_paid and still accept the shop notice', async () => {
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

  await notifyShopOfPayment(writer as never, invoiceRow(), 'partially_paid', 40);
  assert.equal(writer.notes().length, 1);
  assert.equal(writer.notes()[0].type, 'general');
  assert.equal(writer.notes()[0].link, '/invoices/new?id=44');
});

test('a missing link column still stores a general notice without dropping the payment path', async () => {
  const writer = notifyWriter({ missingLinkColumn: true });
  await notifyShopOfPayment(writer as never, invoiceRow(), 'paid', 100);
  assert.equal(writer.notes().length, 1);
  assert.equal(writer.notes()[0].type, 'general');
  assert.equal('link' in writer.notes()[0], false);
});

test('a rejected notification insert is logged and does not undo a credited payment', async () => {
  const warnings: unknown[][] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args);
  };
  try {
    const writer = notifyWriter({ rejectType: true });
    const result = await applyInvoiceCheckoutSession({
      writer: writer as never,
      session: {
        id: 'cs_test_notify1',
        mode: 'payment',
        status: 'complete',
        payment_status: 'paid',
        amount_total: 10000,
        currency: 'usd',
        metadata: { kind: 'invoice_pay', invoice_id: '44' },
      },
    });
    assert.equal(result.ok, true);
    if (result.ok) assert.equal(result.applied.alreadyApplied, false);
    assert.equal(writer.notes().length, 0);
    assert.match(JSON.stringify(warnings), /invoice pay notify/);
  } finally {
    console.warn = original;
  }
});

test('invoice payment notify source stays on an allowed type', () => {
  const src = readFileSync(join(here, 'persist-invoice-payment.ts'), 'utf8');
  assert.match(src, /INVOICE_PAYMENT_NOTIFICATION_TYPE/);
  assert.match(src, /type: INVOICE_PAYMENT_NOTIFICATION_TYPE/);
  assert.doesNotMatch(src, /type:\s*'invoice_paid'/);
  assert.match(src, /link = `\/invoices\/new\?id=\$\{inv\.id\}`/);
});

test('web, Android, and invoice routes open a general payment notice by its stored link', () => {
  const page = readFileSync(join(here, '../../app/notifications/page.tsx'), 'utf8');
  assert.match(page, /notificationClickPath\(n\.link, n\.type/);
  assert.match(page, /\{n\.message \|\| n\.type\}/);
  assert.doesNotMatch(page, /invoice_paid/);
  assert.doesNotMatch(page, /n\.type === ['"]general['"]/);

  const android = readFileSync(join(here, '../../../app/src/main/java/com/photometrytools/MainActivity.java'), 'utf8');
  assert.match(android, /ASSET_TO_PATH\.put\("notifications", "\/notifications"\)/);
  assert.match(android, /ASSET_TO_PATH\.put\("invoice_form", "\/invoices\/new"\)/);
  assert.doesNotMatch(android, /invoice_paid/);

  assert.equal(notificationClickPath('/invoices/new?id=44', 'general', ORIGIN), '/invoices/new?id=44');
  assert.equal(notificationClickPath('invoice_form.html?id=44', 'general', ORIGIN), '/invoices/new?id=44');
});
