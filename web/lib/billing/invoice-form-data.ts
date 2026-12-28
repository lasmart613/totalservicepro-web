/**
 * Invoice form writes must overlay form fields onto invoice_data already stored.
 * send-invoice stores payment_url and stripe_checkout_session_id after the draft
 * save; the follow-up "sent" save has to keep those or the webhook cannot match
 * the Checkout session.
 */

import { sealClientInvoicePaymentKeys } from './invoice-payment-fields.ts';

type InvoiceDataClient = {
  from: (table: string) => any;
};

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

/** Payment columns already stored. Used so a later save cannot clear them. */
export async function loadStoredInvoicePayment(
  client: InvoiceDataClient,
  invoiceId: string | number
): Promise<StoredInvoicePaymentRow | undefined> {
  const { data, error } = await client
    .from('service_invoices')
    .select('status, amount_paid, paid_at, payment_method, invoice_data')
    .eq('id', invoiceId)
    .maybeSingle();
  if (error || !data) return undefined;
  return {
    status: data.status,
    amount_paid: data.amount_paid,
    paid_at: data.paid_at,
    payment_method: data.payment_method,
    invoice_data: data.invoice_data,
  };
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
