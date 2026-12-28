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

/**
 * Keep recorded payments on the save body. A paid invoice cannot move back to
 * sent or partial. amount_paid cannot fall. paid_at stays once it is set.
 * Legitimate increases (partial → paid, a larger recorded amount) still write.
 */
export function protectRecordedInvoicePayment(
  payload: Record<string, unknown>,
  stored: StoredInvoicePayment | null | undefined
): Record<string, unknown> {
  const body: Record<string, unknown> = { ...payload };
  if (!stored) return body;
  const existingStatus = normalizeInvoiceStatus(stored.status);
  const requestedStatus = normalizeInvoiceStatus(body.status ?? existingStatus);
  const storedPaid = moneyAmount(stored.amount_paid);
  const storedPaidAt = stored.paid_at == null || stored.paid_at === '' ? null : stored.paid_at;

  if (invoicePaymentBlocksStatusChange(existingStatus, requestedStatus)) {
    delete body.status;
  }

  if (storedPaid > 0 && 'amount_paid' in body && moneyAmount(body.amount_paid) + 0.004 < storedPaid) {
    body.amount_paid = storedPaid;
  }

  if (storedPaidAt != null && (body.paid_at == null || body.paid_at === '')) {
    body.paid_at = storedPaidAt;
  } else if (PAID_STATUSES.has(existingStatus) && storedPaidAt != null && 'paid_at' in body) {
    body.paid_at = storedPaidAt;
  }

  if (
    (PAID_STATUSES.has(existingStatus) || PARTIAL_STATUSES.has(existingStatus) || storedPaid > 0) &&
    stored.payment_method != null &&
    stored.payment_method !== '' &&
    (body.payment_method == null || body.payment_method === '')
  ) {
    body.payment_method = stored.payment_method;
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
