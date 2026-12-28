import assert from 'node:assert/strict';
import test from 'node:test';
import {
  customerActionConfirmationTitle,
  customerActionFromEstimate,
  customerActionLabel,
  estimateConfirmMode,
  estimateValidityText,
  isConstraintWriteError,
  isEstimateAwaitingCustomerAction,
  missingColumnFromWriteError,
  parseCustomerActionKind,
  parseEstimateEmailAction,
  resolveCustomerActionApply,
  writeWithColumnRetry,
} from './save-helpers.ts';

test('parseCustomerActionKind accepts email aliases', () => {
  assert.equal(parseCustomerActionKind('approve'), 'approved');
  assert.equal(parseCustomerActionKind('Approved'), 'approved');
  assert.equal(parseCustomerActionKind('reject'), 'rejected');
  assert.equal(parseCustomerActionKind('modify'), 'changes_requested');
  assert.equal(parseCustomerActionKind('request_changes'), 'changes_requested');
  assert.equal(parseCustomerActionKind('modification requested'), 'changes_requested');
  assert.equal(parseCustomerActionKind('nope'), null);
});

test('parseEstimateEmailAction maps stored kinds back to CTA query values', () => {
  assert.equal(parseEstimateEmailAction('approved'), 'approve');
  assert.equal(parseEstimateEmailAction('rejected'), 'reject');
  assert.equal(parseEstimateEmailAction('changes_requested'), 'modify');
});

test('customerActionFromEstimate reads rejected from column or JSON', () => {
  assert.equal(customerActionFromEstimate({ customer_action: 'rejected' }).action, 'rejected');
  assert.equal(
    customerActionFromEstimate({ estimate_data: { customer_action: 'modify' } }).action,
    'changes_requested'
  );
});

test('labels match the customer confirmation copy', () => {
  assert.equal(customerActionLabel('approved'), 'Approved');
  assert.equal(customerActionLabel('rejected'), 'Rejected');
  assert.equal(customerActionLabel('changes_requested'), 'Modification requested');
  assert.equal(customerActionConfirmationTitle('approved'), 'Estimate approved');
  assert.equal(customerActionConfirmationTitle('rejected'), 'Estimate rejected');
  assert.equal(customerActionConfirmationTitle('changes_requested'), 'Modification requested');
});

test('resolveCustomerActionApply is idempotent and treats approve/reject as terminal', () => {
  assert.deepEqual(resolveCustomerActionApply(null, 'approved'), {
    already: false,
    apply: true,
    conflict: false,
  });
  assert.deepEqual(resolveCustomerActionApply('approved', 'approved'), {
    already: true,
    apply: false,
    conflict: false,
  });
  assert.deepEqual(resolveCustomerActionApply('approved', 'rejected'), {
    already: true,
    apply: false,
    conflict: true,
  });
  assert.deepEqual(resolveCustomerActionApply('changes_requested', 'approved'), {
    already: false,
    apply: true,
    conflict: false,
  });
  assert.deepEqual(resolveCustomerActionApply('changes_requested', 'rejected'), {
    already: false,
    apply: true,
    conflict: false,
  });
});

test('confirm page offers approve after a modification and keeps approve or reject final', () => {
  assert.deepEqual(estimateConfirmMode({ customerAction: null, requested: 'approve' }), {
    kind: 'confirm',
    action: 'approve',
    priorModification: false,
  });
  assert.deepEqual(estimateConfirmMode({ customerAction: null, requested: 'reject' }), {
    kind: 'confirm',
    action: 'reject',
    priorModification: false,
  });
  assert.deepEqual(
    estimateConfirmMode({ customerAction: 'changes_requested', requested: 'approve' }),
    { kind: 'confirm', action: 'approve', priorModification: true }
  );
  assert.deepEqual(
    estimateConfirmMode({ customerAction: 'changes_requested', requested: 'reject' }),
    { kind: 'confirm', action: 'reject', priorModification: true }
  );
  assert.deepEqual(estimateConfirmMode({ customerAction: 'approved', requested: 'approve' }), {
    kind: 'final',
    action: 'approved',
  });
  assert.deepEqual(estimateConfirmMode({ customerAction: 'rejected', requested: 'reject' }), {
    kind: 'final',
    action: 'rejected',
  });
  assert.equal(estimateConfirmMode({ customerAction: null, requested: null, expired: true }).kind, 'expired');
});

test('isEstimateAwaitingCustomerAction is sent + not terminal + not expired', () => {
  const fresh = new Date().toISOString();
  assert.equal(
    isEstimateAwaitingCustomerAction({ status: 'sent', created_at: fresh }),
    true
  );
  assert.equal(
    isEstimateAwaitingCustomerAction({ status: 'pending', created_at: fresh, customer_action: 'changes_requested' }),
    true
  );
  assert.equal(
    isEstimateAwaitingCustomerAction({ status: 'sent', created_at: fresh, customer_action: 'approved' }),
    false
  );
  assert.equal(isEstimateAwaitingCustomerAction({ status: 'draft', created_at: fresh }), false);
  assert.equal(isEstimateAwaitingCustomerAction({ status: 'invoiced', created_at: fresh }), false);
});

test('missingColumnFromWriteError ignores trigger and constraint messages', () => {
  assert.equal(
    missingColumnFromWriteError({
      code: 'PGRST204',
      message: "Could not find the 'invoice_data' column of 'service_invoices' in the schema cache",
    }),
    'invoice_data'
  );
  assert.equal(
    missingColumnFromWriteError({
      code: '42703',
      message: 'column "estimate_data" of relation "service_estimates" does not exist',
    }),
    'estimate_data'
  );
  assert.equal(
    missingColumnFromWriteError({
      code: '23502',
      message: 'null value in column "customer_name" of relation "service_invoices" violates not-null constraint',
    }),
    null
  );
  assert.equal(
    missingColumnFromWriteError({
      message: 'null value in column "customer_name" of relation "service_invoices" violates not-null constraint',
    }),
    null
  );
  assert.equal(missingColumnFromWriteError({ code: 'P0001', message: 'invoice_data cannot be changed by the client' }), null);
  assert.equal(missingColumnFromWriteError({ message: 'invoice_data must be a JSON object' }), null);
  assert.equal(missingColumnFromWriteError({ message: 'invoice payment fields cannot be changed by the client' }), null);
  assert.equal(isConstraintWriteError({ code: '23502', message: 'null value in column "customer_name"' }), true);
  assert.equal(isConstraintWriteError({ code: '42703', message: 'column "estimate_data" does not exist' }), false);
});

function recordingClient(
  handler: (
    op: 'insert' | 'update',
    body: Record<string, unknown>
  ) => { data: unknown; error: { code?: string; message: string } | null }
) {
  const writes: Array<{ op: 'insert' | 'update'; body: Record<string, unknown> }> = [];
  return {
    writes,
    from() {
      return {
        insert(body: Record<string, unknown>) {
          writes.push({ op: 'insert', body: { ...body } });
          return {
            select: async () => handler('insert', body),
          };
        },
        update(body: Record<string, unknown>) {
          writes.push({ op: 'update', body: { ...body } });
          return {
            eq() {
              return {
                select: async () => handler('update', body),
              };
            },
          };
        },
      };
    },
  };
}

test('writeWithColumnRetry retries only when a column is actually missing', async () => {
  let updateCalls = 0;
  const updateClient = recordingClient((_op, body) => {
    updateCalls += 1;
    if (updateCalls === 1) {
      return {
        data: null,
        error: {
          code: 'PGRST204',
          message: "Could not find the 'legacy_col' column of 'service_invoices' in the schema cache",
        },
      };
    }
    assert.equal('legacy_col' in body, false);
    assert.equal('invoice_data' in body, true);
    return { data: [{ id: 41 }], error: null };
  });
  const updated = await writeWithColumnRetry(
    updateClient,
    'service_invoices',
    { invoice_data: { line_items: [] }, legacy_col: 'x' },
    41
  );
  assert.equal(updated.error, null);
  assert.equal(updated.persisted, true);
  assert.equal(updateClient.writes.length, 2);

  let insertCalls = 0;
  const insertClient = recordingClient((_op, body) => {
    insertCalls += 1;
    if (insertCalls === 1) {
      return {
        data: null,
        error: {
          code: '42703',
          message: 'column "legacy_col" of relation "service_estimates" does not exist',
        },
      };
    }
    assert.equal('legacy_col' in body, false);
    assert.equal('estimate_data' in body, true);
    return { data: [{ id: 9 }], error: null };
  });
  const inserted = await writeWithColumnRetry(
    insertClient,
    'service_estimates',
    { estimate_data: { line_items: [] }, legacy_col: 'x' },
    null
  );
  assert.equal(inserted.error, null);
  assert.equal(inserted.persisted, true);
  assert.equal(insertClient.writes.length, 2);
});

test('writeWithColumnRetry returns NOT NULL errors without dropping the field', async () => {
  const notNull = {
    code: '23502',
    message: 'null value in column "customer_name" of relation "service_invoices" violates not-null constraint',
  };
  const payload = {
    customer_name: null,
    customer_state: 'California',
    invoice_data: { line_items: [{ description: 'Flashlamp' }] },
  };

  const updateClient = recordingClient(() => ({ data: null, error: notNull }));
  const updated = await writeWithColumnRetry(updateClient, 'service_invoices', payload, 41);
  assert.equal(updated.error?.code, '23502');
  assert.equal(updated.error?.message, notNull.message);
  assert.equal(updated.persisted, false);
  assert.equal(updateClient.writes.length, 1);
  assert.equal(updateClient.writes[0].body.customer_name, null);
  assert.equal(updateClient.writes[0].body.customer_state, 'California');
  assert.deepEqual(updateClient.writes[0].body.invoice_data, payload.invoice_data);

  const insertClient = recordingClient(() => ({ data: null, error: notNull }));
  const inserted = await writeWithColumnRetry(insertClient, 'service_invoices', payload, null);
  assert.equal(inserted.error?.code, '23502');
  assert.equal(inserted.error?.message, notNull.message);
  assert.equal(inserted.id, null);
  assert.equal(inserted.persisted, false);
  assert.equal(insertClient.writes.length, 1);
  assert.equal(insertClient.writes[0].body.customer_name, null);
  assert.equal(insertClient.writes[0].body.customer_state, 'California');
  assert.deepEqual(insertClient.writes[0].body.invoice_data, payload.invoice_data);
});

test('writeWithColumnRetry does not use the CHAR fallback for constraint errors', async () => {
  const checkError = {
    code: '23514',
    message: 'new row for relation "service_invoices" violates check constraint "customer_state_character(3)"',
  };
  const payload = { customer_state: 'California', invoice_data: { line_items: [] } };
  const client = recordingClient(() => ({ data: null, error: checkError }));
  const updated = await writeWithColumnRetry(client, 'service_invoices', payload, 41);
  assert.equal(updated.error?.code, '23514');
  assert.equal(client.writes.length, 1);
  assert.equal(client.writes[0].body.customer_state, 'California');

  const inserted = await writeWithColumnRetry(client, 'service_invoices', payload, null);
  assert.equal(inserted.error?.code, '23514');
  assert.equal(client.writes.length, 2);
  assert.equal(client.writes[1].body.customer_state, 'California');
});

test('writeWithColumnRetry returns a trigger rejection without dropping invoice_data', async () => {
  const client = recordingClient(() => ({
    data: null,
    error: { message: 'invoice_data cannot be changed by the client' },
  }));
  const payload = {
    status: 'draft',
    invoice_data: { line_items: [{ description: 'Flashlamp' }], payment_url: 'https://checkout.stripe.com/c/pay/cs_keep' },
  };
  const updated = await writeWithColumnRetry(client, 'service_invoices', payload, 41);
  assert.equal(updated.error?.message, 'invoice_data cannot be changed by the client');
  assert.equal(updated.persisted, false);
  assert.equal(client.writes.length, 1);
  assert.deepEqual(client.writes[0].body.invoice_data, payload.invoice_data);

  const inserted = await writeWithColumnRetry(client, 'service_invoices', payload, null);
  assert.equal(inserted.error?.message, 'invoice_data cannot be changed by the client');
  assert.equal(inserted.id, null);
  assert.equal(inserted.persisted, false);
  assert.equal(client.writes.length, 2);
  assert.deepEqual(client.writes[1].body.invoice_data, payload.invoice_data);
});

test('estimate validity text is a stable UTC string', () => {
  const text = estimateValidityText({
    expired: false,
    validDays: 30,
    validUntil: '2026-11-04T00:00:00.000Z',
  });
  assert.equal(text, 'Good for 30 days (through Nov 4, 2026)');
  assert.equal(
    estimateValidityText({ expired: true, validDays: 30, validUntil: '2026-11-04T00:00:00.000Z' }),
    'Expired on Nov 4, 2026'
  );
});
