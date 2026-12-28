/**
 * Save Draft must not demote a finalized invoice.
 *
 * The invoice form writes service_invoices from the browser. Finalize & Send
 * sets status to sent, then Save Draft used to write status draft again, so
 * the list pill flipped to Draft. This helper keeps the stored status when
 * the requested status is draft (or blank) and the row is already something
 * else. The database trigger service_invoices_keep_finalized_status is the
 * same rule for a direct update that still sends status draft.
 *
 * draft → draft and draft → sent stay as requested. sent → paid and void
 * stay as requested because those requests are not draft.
 */

import { parseJsonField } from './save-helpers.ts';

/** Columns and invoice_data keys that record a send. A draft write must not clear them. */
export const INVOICE_DELIVERY_FIELDS = [
  'sent_at',
  'emailed_at',
  'email_sent',
  'email_sent_at',
  'delivered_at',
  'delivery_status',
  'delivery',
  'last_emailed_at',
  'resend_email_id',
  'email_id',
  'cc_emails',
] as const;

/**
 * Money and void columns. A draft write must not clear these once the invoice
 * is paid, partially paid, or void (including the stored aliases).
 */
export const INVOICE_PAYMENT_LOCK_STATUSES = [
  'paid',
  'partially_paid',
  'partial',
  'void',
  'voided',
  'cancelled',
  'canceled',
] as const;

const PAYMENT_LOCK = new Set<string>(INVOICE_PAYMENT_LOCK_STATUSES);

export function normalizeInvoiceStatus(status: unknown): string {
  return String(status ?? '')
    .trim()
    .toLowerCase();
}

/** Blank and draft are the only statuses Save Draft may write. */
export function invoiceStatusBlocksDraftDowngrade(status: unknown): boolean {
  const existing = normalizeInvoiceStatus(status);
  return existing !== '' && existing !== 'draft';
}

/** Tooltip on the disabled Save Draft button. Save changes is the edit path. */
export function invoiceDraftLockedHint(status: unknown): string {
  const existing = normalizeInvoiceStatus(status);
  if (existing === 'paid') return 'Already paid. Edits are saved without changing status';
  if (existing === 'partially_paid' || existing === 'partial') {
    return 'Already partially paid. Edits are saved without changing status';
  }
  if (existing === 'void' || existing === 'voided' || existing === 'cancelled' || existing === 'canceled') {
    return 'Already void. Edits are saved without changing status';
  }
  return 'Already sent. Edits are saved without changing status';
}

export function resolveInvoiceSaveStatus(
  existingStatus: unknown,
  requestedStatus: unknown
): { status: string; downgradeBlocked: boolean } {
  const existing = normalizeInvoiceStatus(existingStatus);
  const requested = normalizeInvoiceStatus(requestedStatus) || 'draft';
  if (requested === 'draft' && existing !== '' && existing !== 'draft') {
    return { status: existing, downgradeBlocked: true };
  }
  return { status: requested, downgradeBlocked: false };
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Put delivery / email-sent keys back when a draft save dropped or cleared them.
 * Keys the stored JSON never had are left alone.
 */
export function preserveInvoiceDeliveryFields(
  nextData: unknown,
  previousData: unknown
): Record<string, unknown> {
  const next =
    nextData && typeof nextData === 'object' && !Array.isArray(nextData)
      ? { ...(nextData as Record<string, unknown>) }
      : { ...parseJsonField(nextData) };
  if (previousData == null) return next;
  const previous = parseJsonField(previousData);
  for (const key of INVOICE_DELIVERY_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(previous, key)) continue;
    const prev = previous[key];
    if (prev == null || prev === '') continue;
    if (sameJson(next[key], prev)) continue;
    next[key] = prev;
  }
  return next;
}

export type InvoiceStatusGuardResult = {
  payload: Record<string, unknown>;
  status: string;
  downgradeBlocked: boolean;
};

const PAID_STATUSES = new Set(['paid']);
const PARTIAL_STATUSES = new Set(['partially_paid', 'partial']);
const VOID_STATUSES = new Set(['void', 'voided', 'cancelled', 'canceled']);

function moneyAmount(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}

export type StoredInvoicePayment = {
  status?: unknown;
  amount_paid?: unknown;
  paid_at?: unknown;
  payment_method?: unknown;
  invoice_data?: unknown;
};

/** Paid invoices stay paid. A recorded amount cannot be cleared or reduced. */
export function invoicePaymentBlocksStatusChange(existingStatus: unknown, requestedStatus: unknown): boolean {
  const existing = normalizeInvoiceStatus(existingStatus);
  const requested = normalizeInvoiceStatus(requestedStatus);
  if (PAID_STATUSES.has(existing) && requested !== '' && requested !== 'paid' && !VOID_STATUSES.has(requested)) {
    return true;
  }
  if (PARTIAL_STATUSES.has(existing) && (requested === 'draft' || requested === 'sent' || requested === '')) {
    return true;
  }
  return false;
}

export const INVOICE_PAYMENT_NOT_SAVED =
  'Recorded payments stay on this invoice. The payment change was not saved.';

function invoiceDataDeposit(value: unknown): number | null {
  const data = parseJsonField(value);
  if (!Object.prototype.hasOwnProperty.call(data, 'deposit')) return null;
  const n = Number(data.deposit);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

/**
 * True when this save asks to clear or reduce a recorded payment, move a paid
 * invoice backward, or drop invoice_data.deposit below amount_paid.
 * Legitimate increases still return false.
 */
export function invoicePaymentWriteRejected(
  payload: Record<string, unknown>,
  stored: StoredInvoicePayment | null | undefined
): boolean {
  if (!stored) return false;
  const existingStatus = normalizeInvoiceStatus(stored.status);
  const requestedStatus = normalizeInvoiceStatus(
    Object.prototype.hasOwnProperty.call(payload, 'status') ? payload.status : existingStatus
  );
  const storedPaid = moneyAmount(stored.amount_paid);
  const storedPaidAt = stored.paid_at == null || stored.paid_at === '' ? null : stored.paid_at;

  if (invoicePaymentBlocksStatusChange(existingStatus, requestedStatus)) return true;
  if (storedPaid > 0 && 'amount_paid' in payload && moneyAmount(payload.amount_paid) + 0.004 < storedPaid) {
    return true;
  }
  if (
    PAID_STATUSES.has(existingStatus) &&
    storedPaidAt != null &&
    requestedStatus === 'paid' &&
    'paid_at' in payload &&
    (payload.paid_at == null || payload.paid_at === '')
  ) {
    return true;
  }
  const deposit = 'invoice_data' in payload ? invoiceDataDeposit(payload.invoice_data) : null;
  const storedDeposit = invoiceDataDeposit(stored.invoice_data);
  if (storedPaid > 0 && deposit != null && deposit + 0.004 < storedPaid && moneyAmount(payload.amount_paid) <= storedPaid + 0.004) {
    // Legacy rows can already store a deposit below amount_paid. An unrelated
    // save that leaves that deposit unchanged is allowed. A different deposit
    // that is still below the recorded payment is not.
    if (storedDeposit != null && Math.abs(deposit - storedDeposit) < 0.005) {
      return false;
    }
    return true;
  }
  return false;
}

/**
 * Notes-only saves hydrate Amount received from amount_paid. When the stored
 * deposit is already below that payment and the user did not change the
 * received amount, keep the stored deposit.
 */
export function preserveUnchangedLegacyDeposit(
  payload: Record<string, unknown>,
  stored: StoredInvoicePayment | null | undefined,
  receivedUnchanged: boolean
): Record<string, unknown> {
  if (!stored || !receivedUnchanged || !('invoice_data' in payload)) return payload;
  const storedPaid = moneyAmount(stored.amount_paid);
  const storedDeposit = invoiceDataDeposit(stored.invoice_data);
  if (storedPaid <= 0 || storedDeposit == null || storedDeposit + 0.004 >= storedPaid) return payload;
  const nextPaid = 'amount_paid' in payload ? moneyAmount(payload.amount_paid) : storedPaid;
  if (nextPaid > storedPaid + 0.004) return payload;
  const data = { ...parseJsonField(payload.invoice_data) };
  data.deposit = storedDeposit;
  return { ...payload, invoice_data: data };
}

/**
 * Keep a legitimate payment increase. Do not rewrite a refused payment change
 * into a successful save. Callers must reject the write when
 * invoicePaymentWriteRejected is true. An unchanged legacy deposit stays as
 * stored when amount_paid does not rise.
 */
export function protectRecordedInvoicePayment(
  payload: Record<string, unknown>,
  stored: StoredInvoicePayment | null | undefined
): Record<string, unknown> {
  const body: Record<string, unknown> = { ...payload };
  if (!stored || invoicePaymentWriteRejected(body, stored)) return body;
  const storedPaid = moneyAmount(stored.amount_paid);
  const nextPaid = 'amount_paid' in body ? moneyAmount(body.amount_paid) : storedPaid;
  if (nextPaid > storedPaid + 0.004 && 'invoice_data' in body) {
    const data = { ...parseJsonField(body.invoice_data) };
    const deposit = invoiceDataDeposit(data);
    if (deposit == null || deposit + 0.004 < nextPaid) {
      data.deposit = nextPaid;
      body.invoice_data = data;
    }
  }
  return body;
}

/**
 * Copy of the save body. When the draft downgrade is blocked, status is
 * omitted so the update keeps the row's status. Delivery fields are omitted
 * so a draft payload cannot null them. Paid / void money columns are omitted
 * for those statuses. Other field edits stay in the body.
 */
export function applyInvoiceStatusGuard(
  payload: Record<string, unknown>,
  existingStatus: unknown,
  requestedStatus: unknown,
  previousInvoiceData?: unknown,
  storedPayment?: StoredInvoicePayment | null
): InvoiceStatusGuardResult {
  const stored: StoredInvoicePayment = {
    status: storedPayment?.status ?? existingStatus,
    amount_paid: storedPayment?.amount_paid,
    paid_at: storedPayment?.paid_at,
    payment_method: storedPayment?.payment_method,
  };
  const paymentBlocked = invoicePaymentBlocksStatusChange(existingStatus, requestedStatus);
  const decision = resolveInvoiceSaveStatus(existingStatus, requestedStatus);
  const body: Record<string, unknown> = { ...payload };
  if (!decision.downgradeBlocked && !paymentBlocked) {
    body.status = decision.status;
    return {
      payload: protectRecordedInvoicePayment(body, storedPayment ? stored : { status: existingStatus }),
      status: decision.status,
      downgradeBlocked: false,
    };
  }
  if (paymentBlocked && !decision.downgradeBlocked) {
    delete body.status;
    const kept = protectRecordedInvoicePayment(body, stored);
    return {
      payload: kept,
      status: normalizeInvoiceStatus(existingStatus),
      downgradeBlocked: true,
    };
  }

  delete body.status;
  for (const key of INVOICE_DELIVERY_FIELDS) {
    if (key in body) delete body[key];
  }
  delete body.paid_at;
  if (PAYMENT_LOCK.has(normalizeInvoiceStatus(existingStatus))) {
    delete body.amount_paid;
    delete body.payment_method;
    delete body.voided_at;
    delete body.void_reason;
  }
  if ('invoice_data' in body) {
    body.invoice_data = preserveInvoiceDeliveryFields(body.invoice_data, previousInvoiceData);
  }
  return { payload: body, status: decision.status, downgradeBlocked: true };
}
