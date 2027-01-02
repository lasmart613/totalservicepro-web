/**
 * Record a cash, check, or other offline invoice payment.
 * Any payment that reduces the remaining balance expires the open Checkout
 * session and clears payment_url. An expire failure is logged and does not
 * undo the payment. A completed Checkout is refused so staff do not double-record.
 */

import {
  alreadyAppliedSession,
  buildInvoicePaymentPatch,
  existingPaidAmount,
  money2,
  type InvoicePaymentRow,
} from './apply-invoice-payment.ts';
import {
  checkoutAmountExceedsRemaining,
  invoiceRemainingBalance,
  invoiceSettledByAmounts,
  storedCheckoutAmount,
} from './invoice-pay-status.ts';
import { readableInvoiceData } from './invoice-row-load.ts';
import { checkoutSessionIds, isVoidInvoiceStatus, VOIDED_INVOICE_MESSAGE, type CheckoutExpireClass } from './void-invoice.ts';

export const OFFLINE_PAYMENT_ALREADY_PAID = 'This invoice is already paid.';
export const OFFLINE_PAYMENT_CHECKOUT_COMPLETED =
  'This invoice has a completed checkout and the offline payment was not recorded.';
export const OFFLINE_PAYMENT_CONFLICT = 'The invoice changed. Try again.';
export const OFFLINE_PAYMENT_UNREADABLE = 'This invoice payment record cannot be updated.';
export const OFFLINE_PAYMENT_WRITE_FAILED = 'Could not record payment.';
export const OFFLINE_CHECKOUT_WRITE_FAILED = 'Could not close the payment link.';
export const OFFLINE_PAYMENT_OVERPAY = 'Amount received is more than the remaining balance.';

export type OfflinePaymentInvoice = InvoicePaymentRow & {
  organization_id?: string | number | null;
  updated_at?: string | null;
};

export type OfflinePaymentWriter = {
  from: (table: string) => {
    update: (payload: Record<string, unknown>) => OfflinePaymentUpdate;
  };
};

type OfflinePaymentUpdate = {
  eq: (column: string, value: unknown) => OfflinePaymentUpdate;
  is: (column: string, value: null) => OfflinePaymentUpdate;
  select: (columns: string) => Promise<{
    data: unknown;
    error: { message?: string } | null;
  }>;
};

export type RecordOfflinePaymentResult =
  | {
      ok: true;
      status: string;
      amount_paid: number;
      settled: boolean;
      checkoutClosed: boolean;
    }
  | { ok: false; status: 400 | 409 | 500; error: string };

export type CloseCheckoutResult =
  | { ok: true; closed: boolean; expireFailed: boolean }
  | { ok: false; status: 409 | 500; error: string };

export function parseOfflinePaymentAmount(value: unknown): number | null {
  const amount = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const rounded = money2(amount);
  if (!Number.isFinite(rounded) || rounded <= 0) return null;
  return rounded;
}

function expireLogDetail(error: unknown): { code?: string; message: string } {
  if (error && typeof error === 'object') {
    const record = error as { code?: unknown; message?: unknown };
    return {
      ...(record.code != null ? { code: String(record.code) } : {}),
      message: String(record.message || 'expire failed'),
    };
  }
  return { message: String(error || 'expire failed') };
}

function openCheckoutSessionIds(invoiceData: unknown): string[] {
  const data = readableInvoiceData(invoiceData);
  if (!data) return [];
  const ids = checkoutSessionIds(data);
  const open = String(data.stripe_open_checkout_session_id || '').trim();
  if (open && !ids.includes(open)) ids.push(open);
  return ids;
}

function sessionsToExpire(invoice: OfflinePaymentInvoice): string[] {
  return openCheckoutSessionIds(invoice.invoice_data).filter(
    (sessionId) => !alreadyAppliedSession(invoice, sessionId)
  );
}

function clearedPaymentUrlData(invoiceData: unknown): Record<string, unknown> | null {
  const data = readableInvoiceData(invoiceData);
  if (!data) return null;
  data.payment_url = null;
  return data;
}

function selectedRows(data: unknown): number {
  return Array.isArray(data) ? data.length : 0;
}

async function writeInvoice(
  writer: OfflinePaymentWriter,
  invoice: OfflinePaymentInvoice,
  payload: Record<string, unknown>
): Promise<{ error: { message?: string } | null; rows: number }> {
  let body: Record<string, unknown> = { ...payload };
  let lastError: { message?: string } | null = null;
  for (let attempt = 0; attempt < 8; attempt++) {
    let query = writer.from('service_invoices').update(body).eq('id', invoice.id);
    if (invoice.updated_at) query = query.eq('updated_at', invoice.updated_at);
    if (invoice.amount_paid == null) query = query.is('amount_paid', null);
    else query = query.eq('amount_paid', invoice.amount_paid);
    const wrote = await query.select('id');
    if (!wrote.error) return { error: null, rows: selectedRows(wrote.data) };
    lastError = wrote.error;
    const col = wrote.error.message?.match(/Could not find the '([^']+)' column/i)?.[1];
    if (col && col in body) {
      delete body[col];
      continue;
    }
    break;
  }
  return { error: lastError, rows: 0 };
}

async function expireOpenSessions(input: {
  invoice: OfflinePaymentInvoice;
  expireCheckout: (sessionId: string) => Promise<CheckoutExpireClass>;
  log: (message: string, detail?: unknown) => void;
}): Promise<{ expireFailed: boolean; completed: boolean }> {
  let expireFailed = false;
  for (const sessionId of sessionsToExpire(input.invoice)) {
    try {
      const expired = await input.expireCheckout(sessionId);
      if (expired === 'completed') {
        if (alreadyAppliedSession(input.invoice, sessionId)) continue;
        return { expireFailed, completed: true };
      }
      if (expired === 'failed') {
        expireFailed = true;
        input.log('could not expire invoice checkout after offline payment', {
          invoiceId: input.invoice.id,
          sessionId,
        });
      }
    } catch (error) {
      expireFailed = true;
      input.log('could not expire invoice checkout after offline payment', {
        invoiceId: input.invoice.id,
        sessionId,
        ...expireLogDetail(error),
      });
    }
  }
  return { expireFailed, completed: false };
}

function paymentAcceptanceError(
  invoice: OfflinePaymentInvoice,
  addAmount: unknown
): { status: 400 | 409; error: string } | null {
  const add = parseOfflinePaymentAmount(addAmount);
  if (add == null) return { status: 400, error: 'Enter an amount received.' };
  if (isVoidInvoiceStatus(invoice.status)) return { status: 409, error: VOIDED_INVOICE_MESSAGE };
  if (invoiceSettledByAmounts(invoice)) return { status: 409, error: OFFLINE_PAYMENT_ALREADY_PAID };
  if (!readableInvoiceData(invoice.invoice_data)) return { status: 409, error: OFFLINE_PAYMENT_UNREADABLE };
  const remaining = invoiceRemainingBalance(invoice);
  if (add > remaining + 0.004) return { status: 400, error: OFFLINE_PAYMENT_OVERPAY };
  return null;
}

export async function closeInvoiceCheckoutAfterOfflinePayment(input: {
  invoice: OfflinePaymentInvoice;
  writer: OfflinePaymentWriter;
  expireCheckout: (sessionId: string) => Promise<CheckoutExpireClass>;
  log?: (message: string, detail?: unknown) => void;
}): Promise<CloseCheckoutResult> {
  const log = input.log ?? ((message, detail) => console.error(message, detail));
  const readable = readableInvoiceData(input.invoice.invoice_data);
  if (!readable) return { ok: false, status: 409, error: OFFLINE_PAYMENT_UNREADABLE };
  if (isVoidInvoiceStatus(input.invoice.status)) {
    return { ok: false, status: 409, error: VOIDED_INVOICE_MESSAGE };
  }

  const paid = existingPaidAmount(input.invoice);
  const hasOpen =
    (readable.payment_url != null && String(readable.payment_url).trim() !== '') ||
    sessionsToExpire(input.invoice).length > 0;
  const shouldClose =
    invoiceSettledByAmounts(input.invoice) ||
    checkoutAmountExceedsRemaining(input.invoice) ||
    (paid > 0 && storedCheckoutAmount(input.invoice.invoice_data) == null && hasOpen);
  if (!shouldClose) return { ok: true, closed: false, expireFailed: false };

  const expired = await expireOpenSessions({
    invoice: input.invoice,
    expireCheckout: input.expireCheckout,
    log,
  });
  if (expired.completed) {
    return { ok: false, status: 409, error: OFFLINE_PAYMENT_CHECKOUT_COMPLETED };
  }

  const hadUrl = readable.payment_url != null && String(readable.payment_url).trim() !== '';
  if (!hadUrl && sessionsToExpire(input.invoice).length === 0) {
    return { ok: true, closed: true, expireFailed: expired.expireFailed };
  }

  const clearedData = clearedPaymentUrlData(input.invoice.invoice_data);
  if (!clearedData) return { ok: false, status: 409, error: OFFLINE_PAYMENT_UNREADABLE };

  const cleared = await writeInvoice(input.writer, input.invoice, {
    invoice_data: clearedData,
    updated_at: new Date().toISOString(),
  });
  if (cleared.error) {
    log('could not clear invoice payment_url after offline payment', {
      invoiceId: input.invoice.id,
    });
    return { ok: false, status: 500, error: OFFLINE_CHECKOUT_WRITE_FAILED };
  }
  if (cleared.rows === 0) return { ok: false, status: 409, error: OFFLINE_PAYMENT_CONFLICT };
  return { ok: true, closed: true, expireFailed: expired.expireFailed };
}

/** @deprecated Use closeInvoiceCheckoutAfterOfflinePayment. */
export const closeSettledInvoiceCheckout = closeInvoiceCheckoutAfterOfflinePayment;

export async function recordOfflineInvoicePayment(input: {
  invoice: OfflinePaymentInvoice;
  addAmount: unknown;
  method: string;
  writer: OfflinePaymentWriter;
  expireCheckout: (sessionId: string) => Promise<CheckoutExpireClass>;
  now?: Date;
  log?: (message: string, detail?: unknown) => void;
}): Promise<RecordOfflinePaymentResult> {
  const refused = paymentAcceptanceError(input.invoice, input.addAmount);
  if (refused) return { ok: false, ...refused };

  const add = parseOfflinePaymentAmount(input.addAmount);
  if (add == null) return { ok: false, status: 400, error: 'Enter an amount received.' };
  const method = String(input.method || '').trim() || 'Other';
  const log = input.log ?? ((message, detail) => console.error(message, detail));

  let patch;
  try {
    patch = buildInvoicePaymentPatch({
      invoice: input.invoice,
      addAmount: add,
      method,
      now: input.now,
    });
  } catch (error) {
    return {
      ok: false,
      status: 400,
      error: error instanceof Error ? error.message : 'Could not record payment',
    };
  }

  const expired = await expireOpenSessions({
    invoice: input.invoice,
    expireCheckout: input.expireCheckout,
    log,
  });
  if (expired.completed) {
    return { ok: false, status: 409, error: OFFLINE_PAYMENT_CHECKOUT_COMPLETED };
  }

  const readable = readableInvoiceData(input.invoice.invoice_data);
  if (!readable) return { ok: false, status: 409, error: OFFLINE_PAYMENT_UNREADABLE };
  const nextData = { ...readable, ...patch.invoice_data };
  const written = await writeInvoice(input.writer, input.invoice, {
    ...patch,
    invoice_data: nextData,
  });
  if (written.error) return { ok: false, status: 500, error: OFFLINE_PAYMENT_WRITE_FAILED };
  if (written.rows === 0) return { ok: false, status: 409, error: OFFLINE_PAYMENT_CONFLICT };

  const paidInvoice: OfflinePaymentInvoice = {
    ...input.invoice,
    status: patch.status,
    amount_paid: patch.amount_paid,
    invoice_data: nextData,
    total: input.invoice.total,
    updated_at: patch.updated_at,
  };
  const closed = await closeInvoiceCheckoutAfterOfflinePayment({
    invoice: paidInvoice,
    writer: input.writer,
    expireCheckout: async () => 'already_expired',
    log,
  });
  if (!closed.ok && closed.status === 500) {
    return {
      ok: true,
      status: patch.status,
      amount_paid: patch.amount_paid,
      settled: invoiceSettledByAmounts(paidInvoice),
      checkoutClosed: false,
    };
  }
  return {
    ok: true,
    status: patch.status,
    amount_paid: patch.amount_paid,
    settled: invoiceSettledByAmounts(paidInvoice),
    checkoutClosed: closed.ok ? closed.closed : false,
  };
}
