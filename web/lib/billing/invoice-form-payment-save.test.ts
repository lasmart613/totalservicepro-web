import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  INVOICE_STORED_PAYMENT_LOAD_FAILED,
  loadStoredInvoicePayment,
  prepareInvoiceFormPaymentWrite,
  storedInvoicePaymentForSave,
} from './invoice-form-data.ts';
import { preserveUnchangedLegacyDeposit } from './invoice-status-guard.ts';

const here = dirname(fileURLToPath(import.meta.url));
const paidAt = '2026-12-01T12:00:00.000Z';

const legacyStored = {
  status: 'paid',
  amount_paid: 120,
  paid_at: paidAt,
  payment_method: 'Check',
  invoice_data: { deposit: 0, note: 'legacy deposit below recorded payment' },
};

function unrelatedSavePayload() {
  return {
    customer_name: 'Larry Clinic',
    description: 'notes only',
    total: 120,
    status: 'paid',
    amount_paid: 120,
    paid_at: paidAt,
    payment_method: 'Check',
    invoice_data: { deposit: 120, note: 'notes only' },
  };
}

function paymentClient(result: {
  data?: Record<string, unknown> | null;
  error?: { message: string } | null;
  throws?: boolean;
}) {
  const calls: string[] = [];
  return {
    calls,
    from(table: string) {
      calls.push(`from:${table}`);
      return {
        select(cols: string) {
          calls.push(`select:${cols}`);
          return {
            eq(column: string, id: string | number) {
              calls.push(`eq:${column}:${id}`);
              return {
                maybeSingle: async () => {
                  calls.push('maybeSingle');
                  if (result.throws) throw new Error('network down');
                  return { data: result.data ?? null, error: result.error ?? null };
                },
              };
            },
          };
        },
      };
    },
  };
}

async function saveThenFollowUp(
  client: ReturnType<typeof paymentClient>,
  existingId: string | number | null,
  payload: Record<string, unknown>,
  receivedUnchanged: boolean
) {
  const writes: Record<string, unknown>[] = [];
  const followUps: string[] = [];
  const prepared = await prepareInvoiceFormPaymentWrite({
    client,
    existingId,
    payload,
    receivedUnchanged,
    existingStatus: existingId ? 'paid' : 'draft',
    requestedStatus: existingId ? 'draft' : 'draft',
    previousInvoiceData: existingId ? legacyStored.invoice_data : undefined,
  });
  if (!prepared.ok) {
    return { prepared, writes, followUps, savedId: null as string | number | null };
  }
  writes.push(prepared.guarded.payload);
  followUps.push('send');
  return { prepared, writes, followUps, savedId: existingId ?? 99 };
}

test('returned payment-load errors stop the save and skip send', async () => {
  const client = paymentClient({ error: { message: 'permission denied' } });
  const loaded = await loadStoredInvoicePayment(client, 41);
  assert.deepEqual(loaded, { ok: false, reason: 'returned_error' });

  const result = await saveThenFollowUp(client, 41, unrelatedSavePayload(), true);
  assert.equal(result.prepared.ok, false);
  if (!result.prepared.ok) assert.equal(result.prepared.reason, 'load_failed');
  assert.equal(result.savedId, null);
  assert.equal(result.writes.length, 0);
  assert.equal(result.followUps.length, 0);
});

test('thrown payment-load errors stop the save and skip send', async () => {
  const client = paymentClient({ throws: true });
  const loaded = await loadStoredInvoicePayment(client, 41);
  assert.deepEqual(loaded, { ok: false, reason: 'thrown' });

  const result = await saveThenFollowUp(client, 41, unrelatedSavePayload(), true);
  assert.equal(result.prepared.ok, false);
  if (!result.prepared.ok) {
    assert.equal(result.prepared.reason, 'load_failed');
    assert.equal(result.prepared.loadReason, 'thrown');
  }
  assert.equal(result.savedId, null);
  assert.equal(result.writes.length, 0);
  assert.equal(result.followUps.length, 0);
});

test('a missing existing invoice stops the save and skips send', async () => {
  const client = paymentClient({ data: null, error: null });
  const loaded = await loadStoredInvoicePayment(client, 41);
  assert.deepEqual(loaded, { ok: false, reason: 'missing' });

  const result = await saveThenFollowUp(client, 41, unrelatedSavePayload(), true);
  assert.equal(result.prepared.ok, false);
  if (!result.prepared.ok) {
    assert.equal(result.prepared.reason, 'load_failed');
    assert.equal(result.prepared.loadReason, 'missing');
  }
  assert.equal(result.savedId, null);
  assert.equal(result.writes.length, 0);
  assert.equal(result.followUps.length, 0);
});

test('a failed load would otherwise replace a legacy deposit with the recorded payment', () => {
  const unsafe = preserveUnchangedLegacyDeposit(unrelatedSavePayload(), undefined, true);
  assert.equal((unsafe.invoice_data as { deposit: number }).deposit, 120);
});

test('a successful unrelated save keeps the stored legacy deposit', async () => {
  const client = paymentClient({ data: legacyStored });
  const loaded = await loadStoredInvoicePayment(client, 41);
  assert.equal(loaded.ok, true);
  if (loaded.ok) {
    assert.equal(loaded.stored.amount_paid, 120);
    assert.deepEqual(loaded.stored.invoice_data, legacyStored.invoice_data);
  }

  const result = await saveThenFollowUp(client, 41, unrelatedSavePayload(), true);
  assert.equal(result.prepared.ok, true);
  if (result.prepared.ok) {
    assert.equal((result.prepared.guarded.payload.invoice_data as { deposit: number }).deposit, 0);
    assert.equal(result.prepared.guarded.payload.description, 'notes only');
  }
  assert.equal(result.writes.length, 1);
  assert.equal((result.writes[0].invoice_data as { deposit: number }).deposit, 0);
  assert.deepEqual(result.followUps, ['send']);
});

test('creating a new invoice skips the payment load and still prepares a write', async () => {
  const client = paymentClient({ throws: true });
  const skipped = await storedInvoicePaymentForSave(client, null);
  assert.deepEqual(skipped, { ok: true, stored: undefined });
  assert.deepEqual(client.calls, []);

  const created = await saveThenFollowUp(
    client,
    null,
    {
      customer_name: 'New Clinic',
      description: 'first draft',
      total: 250,
      status: 'draft',
      amount_paid: 0,
      invoice_data: { deposit: 0, line_items: [] },
    },
    false
  );
  assert.equal(created.prepared.ok, true);
  assert.equal(created.writes.length, 1);
  assert.equal(created.writes[0].customer_name, 'New Clinic');
  assert.deepEqual(client.calls, []);
});

test('a successful load still refuses an explicit deposit below the recorded payment', async () => {
  const client = paymentClient({ data: legacyStored });
  const prepared = await prepareInvoiceFormPaymentWrite({
    client,
    existingId: 41,
    payload: {
      ...unrelatedSavePayload(),
      invoice_data: { deposit: 10 },
    },
    receivedUnchanged: false,
    existingStatus: 'paid',
    requestedStatus: 'draft',
    previousInvoiceData: legacyStored.invoice_data,
  });
  assert.equal(prepared.ok, false);
  if (!prepared.ok) assert.equal(prepared.reason, 'payment_rejected');
});

test('invoice form stops before write or send when the stored payment load fails', () => {
  const src = readFileSync(join(here, '../../app/invoices/new/InvoiceFormClient.tsx'), 'utf8');
  const saveStart = src.indexOf('async function saveInvoice');
  const saveEnd = src.indexOf('function buildInvoiceEmailHtml');
  const saveFn = src.slice(saveStart, saveEnd);
  const prepareAt = saveFn.indexOf('prepareInvoiceFormPaymentWrite');
  const failAt = saveFn.indexOf('if (!prepared.ok)');
  const writeAt = saveFn.indexOf('writeWithColumnRetry');
  assert.ok(prepareAt > 0 && failAt > prepareAt && writeAt > failAt);
  const failBlock = saveFn.slice(failAt, saveFn.indexOf('const guarded = prepared.guarded'));
  assert.match(failBlock, /INVOICE_STORED_PAYMENT_LOAD_FAILED/);
  assert.match(failBlock, /toast\.error/);
  assert.match(failBlock, /return null;/);
  assert.doesNotMatch(failBlock, /writeWithColumnRetry/);
  assert.doesNotMatch(failBlock, /return existingId/);
  assert.match(src, /INVOICE_STORED_PAYMENT_LOAD_FAILED/);
  assert.equal(
    INVOICE_STORED_PAYMENT_LOAD_FAILED,
    "Could not load this invoice's recorded payment. Nothing was saved."
  );

  const finalize = src.slice(src.indexOf('async function finalizeAndEmail'), src.indexOf('async function resendEmail'));
  assert.match(finalize, /id = await saveInvoice\('draft'/);
  assert.match(finalize, /if \(!id\) return;/);
  const sendAt = finalize.indexOf('sendBillingDocEmail');
  const stopAt = finalize.indexOf('if (!id) return;');
  assert.ok(stopAt > 0 && sendAt > stopAt);
});
