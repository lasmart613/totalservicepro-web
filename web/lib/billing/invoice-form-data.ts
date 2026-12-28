/**
 * Invoice form writes must overlay form fields onto invoice_data already stored.
 * send-invoice stores payment_url and stripe_checkout_session_id after the draft
 * save; the follow-up "sent" save has to keep those or the webhook cannot match
 * the Checkout session.
 */

import { sealClientInvoicePaymentKeys } from './invoice-payment-fields.ts';
import {
  applyInvoiceStatusGuard,
  invoicePaymentWriteRejected,
  preserveUnchangedLegacyDeposit,
  type InvoiceStatusGuardResult,
  type StoredInvoicePayment,
} from './invoice-status-guard.ts';

type InvoiceDataClient = {
  from: (table: string) => any;
};

export const INVOICE_STORED_PAYMENT_LOAD_FAILED =
  'Could not load this invoice\'s recorded payment. Nothing was saved.';

/**
 * Object invoice_data, or a JSON string that encodes an object.
 * Arrays, numbers, booleans, and strings that are not object JSON return null.
 */
export function decodeStoredInvoiceDataObject(existing: unknown): Record<string, unknown> | null {
  if (existing == null || existing === '') return {};
  if (typeof existing === 'object' && !Array.isArray(existing)) {
    return existing as Record<string, unknown>;
  }
  if (typeof existing === 'string') {
    try {
      const parsed = JSON.parse(existing);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
}

export function mergeFormInvoiceData(
  existing: unknown,
  formFields: Record<string, unknown>
): Record<string, unknown> {
  const stored = decodeStoredInvoiceDataObject(existing);
  if (stored == null) {
    throw new Error('invoice_data cannot be changed by the client');
  }
  return sealClientInvoicePaymentKeys(existing, { ...stored, ...formFields });
}

export async function loadStoredInvoiceData(
  client: InvoiceDataClient,
  invoiceId: string | number
): Promise<unknown> {
  const { data, error } = await client
    .from('service_invoices')
    .select('invoice_data')
    .eq('id', invoiceId)
    .maybeSingle();
  if (error || !data || !Object.prototype.hasOwnProperty.call(data, 'invoice_data')) {
    return undefined;
  }
  return data.invoice_data;
}

export type StoredInvoicePaymentRow = {
  status?: unknown;
  amount_paid?: unknown;
  paid_at?: unknown;
  payment_method?: unknown;
  invoice_data?: unknown;
};

export type StoredInvoicePaymentLoadFailure = 'returned_error' | 'thrown' | 'missing';

export type StoredInvoicePaymentLoad =
  | { ok: true; stored: StoredInvoicePaymentRow }
  | { ok: false; reason: StoredInvoicePaymentLoadFailure };

export type StoredInvoicePaymentForSave =
  | { ok: true; stored: StoredInvoicePaymentRow | undefined }
  | { ok: false; reason: StoredInvoicePaymentLoadFailure };

function storedPaymentFromRow(data: Record<string, unknown>): StoredInvoicePaymentRow {
  return {
    status: data.status,
    amount_paid: data.amount_paid,
    paid_at: data.paid_at,
    payment_method: data.payment_method,
    invoice_data: data.invoice_data,
  };
}

/**
 * Payment columns already stored. A later save must not continue when this
 * read fails, throws, or finds no row — otherwise an unrelated save can
 * replace a legacy deposit with the recorded payment.
 */
export async function loadStoredInvoicePayment(
  client: InvoiceDataClient,
  invoiceId: string | number
): Promise<StoredInvoicePaymentLoad> {
  try {
    const { data, error } = await client
      .from('service_invoices')
      .select('status, amount_paid, paid_at, payment_method, invoice_data')
      .eq('id', invoiceId)
      .maybeSingle();
    if (error) return { ok: false, reason: 'returned_error' };
    if (!data) return { ok: false, reason: 'missing' };
    return { ok: true, stored: storedPaymentFromRow(data) };
  } catch {
    return { ok: false, reason: 'thrown' };
  }
}

/** New invoices have no stored payment. Existing invoices must load or the save stops. */
export async function storedInvoicePaymentForSave(
  client: InvoiceDataClient,
  existingId: string | number | null | undefined
): Promise<StoredInvoicePaymentForSave> {
  if (existingId == null || existingId === '') {
    return { ok: true, stored: undefined };
  }
  return loadStoredInvoicePayment(client, existingId);
}

export type InvoiceFormPaymentWrite =
  | { ok: false; reason: 'load_failed'; loadReason: StoredInvoicePaymentLoadFailure }
  | { ok: false; reason: 'payment_rejected'; stored: StoredInvoicePaymentRow | undefined }
  | {
      ok: true;
      stored: StoredInvoicePaymentRow | undefined;
      guarded: InvoiceStatusGuardResult;
    };

/**
 * Load the stored payment, keep an unchanged legacy deposit, then apply the
 * status and payment guards. A failed load returns before any write payload
 * is produced.
 */
export async function prepareInvoiceFormPaymentWrite(opts: {
  client: InvoiceDataClient;
  existingId: string | number | null | undefined;
  payload: Record<string, unknown>;
  receivedUnchanged: boolean;
  existingStatus: unknown;
  requestedStatus: unknown;
  previousInvoiceData?: unknown;
}): Promise<InvoiceFormPaymentWrite> {
  const loaded = await storedInvoicePaymentForSave(opts.client, opts.existingId);
  if (!loaded.ok) {
    return { ok: false, reason: 'load_failed', loadReason: loaded.reason };
  }
  const stored: StoredInvoicePayment | undefined = loaded.stored;
  const guarded = applyInvoiceStatusGuard(
    preserveUnchangedLegacyDeposit(opts.payload, stored, opts.receivedUnchanged),
    opts.existingStatus,
    opts.requestedStatus,
    opts.previousInvoiceData,
    stored
  );
  if (invoicePaymentWriteRejected(guarded.payload, stored ?? { status: opts.existingStatus })) {
    return { ok: false, reason: 'payment_rejected', stored: loaded.stored };
  }
  return { ok: true, stored: loaded.stored, guarded };
}

/** New invoices have no stored JSON. Updates merge so non-form keys survive. */
export async function invoiceDataForSave(
  client: InvoiceDataClient,
  existingId: string | number | null | undefined,
  formFields: Record<string, unknown>
): Promise<Record<string, unknown>> {
  if (existingId == null || existingId === '') {
    return mergeFormInvoiceData(undefined, formFields);
  }
  const stored = await loadStoredInvoiceData(client, existingId);
  if (stored === undefined) {
    return mergeFormInvoiceData(undefined, formFields);
  }
  return mergeFormInvoiceData(stored, formFields);
}
