/**
 * Public pay-page answer. Unknown invoices and unknown sessions share one
 * 404 body. A session this send replaced gets a replacement message and no URL.
 */

import { existingPaidAmount, money2, parseInvoiceData } from './apply-invoice-payment.ts';
import { allowedInvoicePaymentUrl, INVOICE_PAYMENT_LINK_UNAVAILABLE } from './invoice-payment-url.ts';
import { isVoidInvoiceStatus, sessionMatchesInvoice, VOIDED_INVOICE_MESSAGE } from './void-invoice.ts';

export const INVOICE_PAY_STATUS_NOT_FOUND = { error: 'Invoice not found.' };
export const INVOICE_PAY_LINK_REPLACED = 'This link was replaced. Use the latest email.';

export type InvoicePayStatusRow = {
  id?: string | number;
  status?: string | null;
  invoice_data?: unknown;
  amount_paid?: number | string | null;
  total?: number | string | null;
};

function invoicePaidAmount(row: InvoicePayStatusRow): number {
  return existingPaidAmount({
    id: row.id ?? 0,
    amount_paid: row.amount_paid,
    invoice_data: row.invoice_data,
    total: row.total,
    status: row.status,
  });
}

/** Remaining balance from total, amount_paid, and the invoice_data.deposit fallback. */
export function invoiceRemainingBalance(row: InvoicePayStatusRow): number {
  if (String(row.status || '').trim().toLowerCase() === 'paid') return 0;
  const total = money2(Number(row.total) || 0);
  return money2(total - invoicePaidAmount(row));
}

export function invoiceSettledByAmounts(row: InvoicePayStatusRow): boolean {
  if (String(row.status || '').trim().toLowerCase() === 'paid') return true;
  return invoiceRemainingBalance(row) <= 0;
}

/** Stored Checkout charge in major units, when the send recorded one. */
export function storedCheckoutAmount(invoiceData: unknown): number | null {
  const data = parseInvoiceData(invoiceData);
  const amount = Number(data.payment_amount);
  if (Number.isFinite(amount) && amount > 0) return money2(amount);
  return null;
}

export function checkoutAmountExceedsRemaining(row: InvoicePayStatusRow): boolean {
  const stored = storedCheckoutAmount(row.invoice_data);
  const remaining = invoiceRemainingBalance(row);
  if (stored == null) {
    const total = money2(Number(row.total) || 0);
    return invoicePaidAmount(row) > 0 && remaining + 0.004 < total;
  }
  return stored > remaining + 0.004;
}

export function replacedCheckoutSessionIds(invoiceData: unknown): string[] {
  const data = parseInvoiceData(invoiceData);
  const extra = data.replaced_checkout_session_ids;
  if (!Array.isArray(extra)) return [];
  const ids: string[] = [];
  for (const id of extra) {
    const value = String(id || '').trim();
    if (value && !ids.includes(value)) ids.push(value);
  }
  return ids;
}

export function invoicePayStatusDecision(
  row: InvoicePayStatusRow | null,
  session: string
): { httpStatus: number; body: Record<string, unknown> } {
  if (!row) return { httpStatus: 404, body: { ...INVOICE_PAY_STATUS_NOT_FOUND } };
  const dataRecord = parseInvoiceData(row.invoice_data);
  const current = String(dataRecord.stripe_checkout_session_id || '').trim();
  const asked = String(session || '').trim();
  const replaced = replacedCheckoutSessionIds(row.invoice_data);
  const knownSession =
    !!asked && (asked === current || replaced.includes(asked) || sessionMatchesInvoice(row.invoice_data, asked));
  if (isVoidInvoiceStatus(row.status) || dataRecord.voided === true) {
    if (!knownSession) return { httpStatus: 404, body: { ...INVOICE_PAY_STATUS_NOT_FOUND } };
    return { httpStatus: 200, body: { voided: true, message: VOIDED_INVOICE_MESSAGE } };
  }
  if (asked && asked !== current && replaced.includes(asked)) {
    return {
      httpStatus: 200,
      body: { voided: false, payable: false, message: INVOICE_PAY_LINK_REPLACED },
    };
  }
  if (!asked || !sessionMatchesInvoice(row.invoice_data, asked)) {
    return { httpStatus: 404, body: { ...INVOICE_PAY_STATUS_NOT_FOUND } };
  }
  if (invoiceSettledByAmounts(row) || checkoutAmountExceedsRemaining(row)) {
    return { httpStatus: 200, body: { voided: false, payable: false, message: INVOICE_PAYMENT_LINK_UNAVAILABLE } };
  }
  const paymentUrl = allowedInvoicePaymentUrl(dataRecord.payment_url);
  if (!paymentUrl) {
    return { httpStatus: 200, body: { voided: false, payable: false, message: INVOICE_PAYMENT_LINK_UNAVAILABLE } };
  }
  return { httpStatus: 200, body: { voided: false, payable: true, paymentUrl } };
}
