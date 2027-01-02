import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { invoiceDataForSave, mergeFormInvoiceData } from './invoice-form-data.ts';
import { writeWithColumnRetry } from './save-helpers.ts';

const here = dirname(fileURLToPath(import.meta.url));

const formFields = {
  line_items: [{ description: 'Flashlamp', qty: 1, unit_price: 250, ext: 250 }],
  deposit: 0,
  manufacturer: 'Candela',
  model: 'GentleMax',
  serial: 'SN-100',
  custEmail: 'clinic@example.com',
};

test('form save merges over stored invoice_data and keeps Stripe session keys', () => {
  const merged = mergeFormInvoiceData(
    {
      line_items: [{ description: 'old' }],
      deposit: 10,
      payment_url: 'https://checkout.stripe.com/c/pay/cs_test_abc',
      stripe_checkout_session_id: 'cs_test_abc',
      stripe_checkout_session_ids: ['cs_test_abc'],
      payment_amount: 250,
      payment_kind: 'deposit',
    },
    formFields
  );
  assert.equal(merged.payment_url, 'https://checkout.stripe.com/c/pay/cs_test_abc');
  assert.equal(merged.stripe_checkout_session_id, 'cs_test_abc');
  assert.deepEqual(merged.stripe_checkout_session_ids, ['cs_test_abc']);
  assert.equal(merged.payment_amount, 250);
  assert.equal(merged.payment_kind, 'deposit');
  assert.deepEqual(merged.line_items, formFields.line_items);
  assert.equal(merged.deposit, 0);
  assert.equal(merged.manufacturer, 'Candela');
  assert.equal(merged.custEmail, 'clinic@example.com');
});

test('string invoice_data is parsed before the form overlay', () => {
  const merged = mergeFormInvoiceData(
    JSON.stringify({
      stripe_checkout_session_id: 'cs_live_1',
      payment_url: 'https://checkout.stripe.com/c/pay/cs_live_1',
      line_items: [],
    }),
    formFields
  );
  assert.equal(merged.stripe_checkout_session_id, 'cs_live_1');
  assert.equal(merged.payment_url, 'https://checkout.stripe.com/c/pay/cs_live_1');
  assert.deepEqual(merged.line_items, formFields.line_items);
});

test('re-save after send reads the stored session id instead of replacing invoice_data', async () => {
  const stored = {
    line_items: [{ description: 'draft' }],
    payment_url: 'https://checkout.stripe.com/c/pay/cs_test_resend',
    stripe_checkout_session_id: 'cs_test_resend',
    payment_amount: 180,
    payment_kind: 'deposit',
  };
  const client = {
    from(table: string) {
      assert.equal(table, 'service_invoices');
      return {
        select(cols: string) {
          assert.equal(cols, 'invoice_data');
          return {
            eq(column: string, id: string | number) {
              assert.equal(column, 'id');
              assert.equal(id, 41);
              return {
                maybeSingle: async () => ({ data: { invoice_data: stored }, error: null }),
              };
            },
          };
        },
      };
    },
  };

  const merged = await invoiceDataForSave(client, 41, formFields);
  assert.equal(merged.stripe_checkout_session_id, 'cs_test_resend');
  assert.equal(merged.payment_url, stored.payment_url);
  assert.equal(merged.payment_amount, 180);
  assert.deepEqual(merged.line_items, formFields.line_items);

  const created = await invoiceDataForSave(client, null, formFields);
  assert.equal(created.stripe_checkout_session_id, undefined);
  assert.deepEqual(created.line_items, formFields.line_items);
});

function invoiceSaveClient(stored: unknown, onWrite: (body: Record<string, unknown>) => { data: unknown; error: { message: string } | null }) {
  const writes: Record<string, unknown>[] = [];
  return {
    writes,
    from(table: string) {
      assert.equal(table, 'service_invoices');
      return {
        select(cols: string) {
          assert.equal(cols, 'invoice_data');
          return {
            eq() {
              return {
                maybeSingle: async () => ({ data: { invoice_data: stored }, error: null }),
              };
            },
          };
        },
        update(body: Record<string, unknown>) {
          writes.push({ ...body, invoice_data: body.invoice_data });
          return {
            eq() {
              return {
                select: async () => onWrite(body),
              };
            },
          };
        },
      };
    },
  };
}

test('legacy JSON-string invoice save keeps line items and locked payment fields', async () => {
  const stored = JSON.stringify({
    line_items: [{ description: 'old lamp', qty: 1, unit_price: 100, ext: 100 }],
    deposit: 10,
    manufacturer: 'Candela',
    payment_url: 'https://checkout.stripe.com/c/pay/cs_legacy',
    stripe_checkout_session_id: 'cs_legacy',
    stripe_credited_session_ids: ['cs_legacy'],
    stripe_checkout_sessions_needing_reconciliation: ['cs_open'],
    note: 'keep-me',
  });
  const client = invoiceSaveClient(stored, (body) => {
    const data = body.invoice_data as Record<string, unknown>;
    assert.equal(typeof data, 'object');
    assert.equal(Array.isArray(data), false);
    assert.deepEqual(data.line_items, formFields.line_items);
    assert.equal(data.manufacturer, 'Candela');
    assert.equal(data.note, 'keep-me');
    assert.equal(data.payment_url, 'https://checkout.stripe.com/c/pay/cs_legacy');
    assert.equal(data.stripe_checkout_session_id, 'cs_legacy');
    assert.deepEqual(data.stripe_credited_session_ids, ['cs_legacy']);
    assert.deepEqual(data.stripe_checkout_sessions_needing_reconciliation, ['cs_open']);
    return { data: [{ id: 41 }], error: null };
  });

  const invoice_data = await invoiceDataForSave(client, 41, {
    ...formFields,
    payment_url: 'https://evil.example/phish',
    stripe_checkout_session_id: 'cs_evil',
  });
  const result = await writeWithColumnRetry(
    client,
    'service_invoices',
    { description: 'edited lamp', invoice_data },
    41
  );
  assert.equal(result.error, null);
  assert.equal(result.persisted, true);
  assert.equal(result.id, 41);
  assert.equal(client.writes.length, 1);
  assert.equal(client.writes[0].description, 'edited lamp');
});

test('a rejected invoice write returns the error and does not drop invoice_data', async () => {
  const stored = JSON.stringify({
    line_items: [{ description: 'old lamp' }],
    payment_url: 'https://checkout.stripe.com/c/pay/cs_legacy',
    stripe_checkout_session_id: 'cs_legacy',
  });
  const client = invoiceSaveClient(stored, () => ({
    data: null,
    error: { message: 'invoice payment fields cannot be changed by the client' },
  }));
  const invoice_data = await invoiceDataForSave(client, 41, formFields);
  const result = await writeWithColumnRetry(
    client,
    'service_invoices',
    { description: 'edited lamp', invoice_data },
    41
  );
  assert.equal(result.error?.message, 'invoice payment fields cannot be changed by the client');
  assert.equal(result.persisted, false);
  assert.equal(client.writes.length, 1);
  assert.deepEqual((client.writes[0].invoice_data as Record<string, unknown>).line_items, formFields.line_items);
  assert.equal(
    (client.writes[0].invoice_data as Record<string, unknown>).payment_url,
    'https://checkout.stripe.com/c/pay/cs_legacy'
  );
});

test('legacy non-object invoice_data is refused before a form save writes', async () => {
  await assert.rejects(
    () => invoiceDataForSave(invoiceSaveClient(['legacy-array'], () => ({ data: [{ id: 41 }], error: null })), 41, formFields),
    /invoice_data cannot be changed by the client/
  );
  await assert.rejects(
    () => invoiceDataForSave(invoiceSaveClient('legacy-string', () => ({ data: [{ id: 41 }], error: null })), 41, formFields),
    /invoice_data cannot be changed by the client/
  );
  await assert.rejects(
    () => invoiceDataForSave(invoiceSaveClient(12, () => ({ data: [{ id: 41 }], error: null })), 41, formFields),
    /invoice_data cannot be changed by the client/
  );
});

test('invoice form saves through invoiceDataForSave before the post-send status update', () => {
  const src = readFileSync(join(here, '../../app/invoices/new/InvoiceFormClient.tsx'), 'utf8');
  assert.match(src, /invoiceDataForSave/);
  assert.match(src, /savedIdRef/);
  assert.match(src, /await saveInvoice\('sent'/);
  const saveStart = src.indexOf('async function saveInvoice');
  const saveEnd = src.indexOf('function buildInvoiceEmailHtml');
  const saveFn = src.slice(saveStart, saveEnd);
  assert.match(saveFn, /invoiceDataForSave\(supabase,\s*existingId,/);
  assert.match(saveFn, /invoice_data:\s*await invoiceDataForSave/);
  assert.doesNotMatch(saveFn, /invoice_data:\s*\{\s*line_items/);
  assert.match(saveFn, /throw result\.error \|\| new Error\('Could not save invoice.'\)/);
  assert.match(saveFn, /return null;/);
  const emailStart = src.indexOf('async function finalizeAndEmail');
  const emailFn = src.slice(emailStart, src.indexOf('async function resendEmail'));
  assert.match(emailFn, /id = await saveInvoice\('draft'/);
  assert.match(emailFn, /if \(!id\) return;/);
});

test('a form-saved partial payment compares the previous received amount before settle-checkout', () => {
  const src = readFileSync(join(here, '../../app/invoices/new/InvoiceFormClient.tsx'), 'utf8');
  const saveStart = src.indexOf('async function saveInvoice');
  const saveEnd = src.indexOf('function buildInvoiceEmailHtml');
  const saveFn = src.slice(saveStart, saveEnd);
  const previousAt = saveFn.indexOf('const previousReceived = loadedReceivedRef.current');
  const assignAt = saveFn.indexOf('loadedReceivedRef.current = received');
  const settleAt = saveFn.indexOf('/api/billing/invoices/settle-checkout');
  const compareAt = saveFn.indexOf('recordedPaid > previousReceived + 0.004');
  assert.ok(previousAt > 0 && assignAt > previousAt);
  assert.ok(compareAt > assignAt && settleAt > compareAt);
  assert.match(saveFn, /recordedPaid > previousReceived \+ 0\.004/);
});
