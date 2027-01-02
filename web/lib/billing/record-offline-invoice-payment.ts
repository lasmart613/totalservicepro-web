/**
 * Record a cash, check, or other offline invoice payment.
 * When the remaining balance is gone, expire any open Checkout session and
 * clear payment_url. An expire failure is logged and does not undo the payment.
 */

import {
  buildInvoicePaymentPatch,
  money2,
  parseInvoiceData,
  type InvoicePaymentRow,
} from './apply-invoice-payment.ts';
import { invoiceSettledByAmounts } from './invoice-pay-status.ts';
import { checkoutSessionIds, type CheckoutExpireClass } from './void-invoice.ts';

export type OfflinePaymentInvoice = InvoicePaymentRow & {
  organization_id?: string | number | null;
};

export type OfflinePaymentWriter = {
  from: (table: string) => {
    update: (payload: Record<string, unknown>) => {
      eq: (column: string, value: unknown) => Promise<{ error: { message?: string } | null }>;
    };
  };
};

export type RecordOfflinePaymentResult =
  | {
      ok: true;
      status: string;
      amount_paid: number;
      settled: boolean;
      checkoutClosed: boolean;
    }
  | { ok: false; error: string };

function openCheckoutSessionIds(invoiceData: unknown): string[] {
  const ids = checkoutSessionIds(invoiceData);
  const data = parseInvoiceData(invoiceData);
  const open = String(data.stripe_open_checkout_session_id || '').trim();
  if (open && !ids.includes(open)) ids.push(open);
  return ids;
}

function clearedPaymentUrlData(invoiceData: unknown): Record<string, unknown> {
  const data = parseInvoiceData(invoiceData);
  data.payment_url = null;
  return data;
}

async function writeInvoice(
  writer: OfflinePaymentWriter,
  invoiceId: string | number,
  payload: Record<string, unknown>
): Promise<{ error: { message?: string } | null }> {
  let body: Record<string, unknown> = { ...payload };
  let lastError: { message?: string } | null = null;
  for (let attempt = 0; attempt < 8; attempt++) {
    const { error } = await writer.from('service_invoices').update(body).eq('id', invoiceId);
    if (!error) return { error: null };
    lastError = error;
    const col = error.message?.match(/Could not find the '([^']+)' column/i)?.[1];
    if (col && col in body) {
      delete body[col];
      continue;
    }
    break;
  }
  return { error: lastError };
}

export async function closeSettledInvoiceCheckout(input: {
  invoice: OfflinePaymentInvoice;
  writer: OfflinePaymentWriter;
  expireCheckout: (sessionId: string) => Promise<CheckoutExpireClass>;
  log?: (message: string, detail?: unknown) => void;
}): Promise<{ closed: boolean; expireFailed: boolean }> {
  const log = input.log ?? ((message, detail) => console.error(message, detail));
  if (!invoiceSettledByAmounts(input.invoice)) {
    return { closed: false, expireFailed: false };
  }

  let expireFailed = false;
  for (const sessionId of openCheckoutSessionIds(input.invoice.invoice_data)) {
    try {
      const expired = await input.expireCheckout(sessionId);
      if (expired === 'failed') {
        expireFailed = true;
        log('could not expire invoice checkout after offline payment', {
          invoiceId: input.invoice.id,
          sessionId,
        });
      }
    } catch (error) {
      expireFailed = true;
      log('could not expire invoice checkout after offline payment', {
        invoiceId: input.invoice.id,
        sessionId,
        error,
      });
    }
  }

  const data = parseInvoiceData(input.invoice.invoice_data);
  const hadUrl = data.payment_url != null && String(data.payment_url).trim() !== '';
  if (!hadUrl && openCheckoutSessionIds(input.invoice.invoice_data).length === 0) {
    return { closed: true, expireFailed };
  }

  const cleared = await writeInvoice(input.writer, input.invoice.id, {
    invoice_data: clearedPaymentUrlData(input.invoice.invoice_data),
    updated_at: new Date().toISOString(),
  });
  if (cleared.error) {
    log('could not clear invoice payment_url after offline payment', {
      invoiceId: input.invoice.id,
      error: cleared.error,
    });
    return { closed: false, expireFailed };
  }
  return { closed: true, expireFailed };
}

export async function recordOfflineInvoicePayment(input: {
  invoice: OfflinePaymentInvoice;
  addAmount: number;
  method: string;
  writer: OfflinePaymentWriter;
  expireCheckout: (sessionId: string) => Promise<CheckoutExpireClass>;
  now?: Date;
  log?: (message: string, detail?: unknown) => void;
}): Promise<RecordOfflinePaymentResult> {
  const add = money2(Math.max(0, Number(input.addAmount) || 0));
  if (add <= 0) return { ok: false, error: 'Enter an amount received.' };
  const method = String(input.method || '').trim() || 'Other';

  let patch;
  try {
    patch = buildInvoicePaymentPatch({
      invoice: input.invoice,
      addAmount: add,
      method,
      now: input.now,
    });
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Could not record payment' };
  }

  const written = await writeInvoice(input.writer, input.invoice.id, { ...patch });
  if (written.error) {
    return { ok: false, error: written.error.message || 'Could not record payment' };
  }

  const settledInvoice: OfflinePaymentInvoice = {
    ...input.invoice,
    status: patch.status,
    amount_paid: patch.amount_paid,
    invoice_data: patch.invoice_data,
    total: input.invoice.total,
  };
  const settled = invoiceSettledByAmounts(settledInvoice);
  if (!settled) {
    return {
      ok: true,
      status: patch.status,
      amount_paid: patch.amount_paid,
      settled: false,
      checkoutClosed: false,
    };
  }

  const closed = await closeSettledInvoiceCheckout({
    invoice: settledInvoice,
    writer: input.writer,
    expireCheckout: input.expireCheckout,
    log: input.log,
  });
  return {
    ok: true,
    status: patch.status,
    amount_paid: patch.amount_paid,
    settled: true,
    checkoutClosed: closed.closed,
  };
}
