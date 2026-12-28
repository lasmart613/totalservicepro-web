/**
 * Apply a Stripe Checkout payment (or a manual cash/check amount) onto a TSP invoice.
 * Idempotent on stripe session id. Does not invent amounts.
 */
import { isVoidInvoiceStatus, VOIDED_INVOICE_MESSAGE } from './void-invoice.ts';

export type InvoicePaymentRow = {
  id: string | number;
  total?: number | string | null;
  status?: string | null;
  invoice_number?: string | null;
  customer_name?: string | null;
  created_by?: string | null;
  organization_id?: string | number | null;
  invoice_data?: unknown;
  amount_paid?: number | string | null;
  payment_method?: string | null;
  updated_at?: string | null;
  /** Claim column. Set only when a Checkout payment is applied. */
  stripe_session_id?: string | null;
};

export type InvoicePaymentPatch = {
  status: 'paid' | 'partially_paid' | 'sent';
  amount_paid: number;
  paid_at: string | null;
  payment_method: string;
  invoice_data: Record<string, unknown>;
  updated_at: string;
};

export function parseInvoiceData(val: unknown): Record<string, unknown> {
  if (!val) return {};
  if (typeof val === 'object' && !Array.isArray(val)) return { ...(val as Record<string, unknown>) };
  if (typeof val === 'string') {
    try {
      const p = JSON.parse(val);
      return p && typeof p === 'object' && !Array.isArray(p) ? { ...p } : {};
    } catch {
      return {};
    }
  }
  return {};
}

/**
 * Object invoice_data only. A JSON string is not parsed.
 * The public pay page uses this so a string cannot satisfy the session
 * check or supply payment_url. Other callers keep parseInvoiceData.
 */
export function invoiceDataObject(val: unknown): Record<string, unknown> | null {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return null;
  return { ...(val as Record<string, unknown>) };
}

export function money2(n: number): number {
  return Math.round((Number(n) || 0) * 100) / 100;
}

export function paymentStatusFromAmounts(
  total: number,
  amountPaid: number
): 'paid' | 'partially_paid' | 'sent' {
  const t = Math.round(money2(total) * 100);
  const p = Math.round(money2(amountPaid) * 100);
  if (p <= 0) return 'sent';
  if (t > 0 && p >= t) return 'paid';
  if (p >= t && t === 0 && p > 0) return 'paid';
  return 'partially_paid';
}

export function existingPaidAmount(inv: InvoicePaymentRow): number {
  const data = parseInvoiceData(inv.invoice_data);
  const fromCol = Number(inv.amount_paid);
  if (Number.isFinite(fromCol) && fromCol > 0) return money2(fromCol);
  const dep = Number(data.deposit);
  if (Number.isFinite(dep) && dep > 0) return money2(dep);
  return 0;
}

/** Checkout session ids are cs_ + letters, digits, and underscores. */
const STRIPE_SESSION_ID_SAFE = /^[A-Za-z0-9_]+$/;

export const INVOICE_STRIPE_SESSION_COLUMN = 'stripe_session_id';

/**
 * PostgREST filter for an atomic claim:
 * UPDATE ... WHERE stripe_session_id IS NULL OR stripe_session_id <> $session
 * Returns null when the id cannot be placed safely in the filter string.
 */
export function invoiceSessionClaimFilter(sessionId: string): string | null {
  const id = String(sessionId || '').trim();
  if (!STRIPE_SESSION_ID_SAFE.test(id)) return null;
  return `${INVOICE_STRIPE_SESSION_COLUMN}.is.null,${INVOICE_STRIPE_SESSION_COLUMN}.eq.${id}`;
}

/**
 * Crediting UPDATE filter. Rows affected means this delivery claimed the
 * invoice. A later delivery of the same session does not match, so it cannot
 * add the amount again. Same-session success is a follow-up read, not a
 * second write. Pair with invoiceSessionClaimFilter.
 */
export function invoiceSessionCreditFilter(sessionId: string): string | null {
  if (!invoiceSessionClaimFilter(sessionId)) return null;
  return `${INVOICE_STRIPE_SESSION_COLUMN}.is.null`;
}

/** Compare-and-swap filter for a later payment on a not-yet-paid invoice. */
export function invoiceSessionEqualsFilter(sessionId: string): string | null {
  const id = String(sessionId || '').trim();
  if (!invoiceSessionClaimFilter(id)) return null;
  return `${INVOICE_STRIPE_SESSION_COLUMN}.eq.${id}`;
}

function textId(value: unknown): string {
  if (value == null) return '';
  return String(value).trim();
}

function creditedSessionIds(data: Record<string, unknown>): string[] {
  const ids = data.stripe_checkout_session_ids;
  if (!Array.isArray(ids)) return [];
  return ids.map(String).map((id) => id.trim()).filter(Boolean);
}

function idList(val: unknown): string[] {
  if (!Array.isArray(val)) return [];
  return val.map(String).map((id) => id.trim()).filter(Boolean);
}

export const OPEN_CHECKOUT_SESSION_KEY = 'stripe_open_checkout_session_id';
export const CREDITED_CHECKOUT_SESSION_KEY = 'stripe_credited_session_id';
/** Sessions this apply path has credited. Distinct from the legacy mixed list. */
export const CREDITED_CHECKOUT_SESSIONS_KEY = 'stripe_credited_session_ids';
/** Legacy list hits that could not be classified without risking a double credit. */
export const SESSION_RECONCILE_KEY = 'stripe_checkout_sessions_needing_reconciliation';

export type CheckoutSessionCreditState = 'credited' | 'open' | 'reconcile';

function lastPaymentIsStripe(inv: InvoicePaymentRow, data: Record<string, unknown>): boolean {
  const method = String(
    data.last_payment_method || data.depositMethod || inv.payment_method || ''
  ).trim();
  return /^stripe$/i.test(method);
}

function provenCreditedSessionIds(inv: InvoicePaymentRow, data: Record<string, unknown>): string[] {
  const ids = idList(data[CREDITED_CHECKOUT_SESSIONS_KEY]);
  const marker = String(data[CREDITED_CHECKOUT_SESSION_KEY] || '').trim();
  if (marker && !ids.includes(marker)) ids.push(marker);
  const claim = String(inv.stripe_session_id || '').trim();
  if (claim && !ids.includes(claim)) ids.push(claim);
  return ids;
}

/**
 * Classify a Checkout session against the invoice row.
 * stripe_checkout_session_ids is not proof by itself: older cash and check
 * payments copied unpaid pay-link ids into that list. A list hit is credited
 * only when another field proves the credit. Otherwise a paid amount with
 * that list hit is flagged for reconciliation so a replay cannot double-credit
 * and a real unpaid link is not silently skipped.
 */
export function checkoutSessionCreditState(
  inv: InvoicePaymentRow,
  sessionId: string
): CheckoutSessionCreditState {
  const id = String(sessionId || '').trim();
  if (!id) return 'open';
  if (String(inv.stripe_session_id || '').trim() === id) return 'credited';
  const data = parseInvoiceData(inv.invoice_data);
  if (String(data[CREDITED_CHECKOUT_SESSION_KEY] || '').trim() === id) return 'credited';
  if (idList(data[CREDITED_CHECKOUT_SESSIONS_KEY]).includes(id)) return 'credited';

  const listed = creditedSessionIds(data).includes(id);
  if (!listed) return 'open';

  const paid = existingPaidAmount(inv);
  const current = String(data.stripe_checkout_session_id || '').trim();
  const open = String(data[OPEN_CHECKOUT_SESSION_KEY] || '').trim();
  // Latest legacy Stripe credit: the apply path stored this id as the current
  // session and recorded Stripe as the last method.
  if (paid > 0 && lastPaymentIsStripe(inv, data) && current === id) return 'credited';
  // Same credit after a later unpaid resend, but only when the mixed list
  // holds this one id. A longer list can still hide an unpaid copied id.
  if (
    paid > 0 &&
    lastPaymentIsStripe(inv, data) &&
    current &&
    current !== id &&
    creditedSessionIds(data).length === 1 &&
    !creditedSessionIds(data).includes(current) &&
    (!open || open === current)
  ) {
    return 'credited';
  }
  // Nothing has been credited yet, so a leftover list id cannot be a replay.
  if (paid <= 0 && !String(inv.stripe_session_id || '').trim()) return 'open';
  return 'reconcile';
}

/**
 * True only when this Checkout session was already credited.
 * send-invoice stores the open pay-link id before payment. That open id is
 * not proof of payment.
 */
export function alreadyAppliedSession(inv: InvoicePaymentRow, sessionId: string): boolean {
  return checkoutSessionCreditState(inv, sessionId) === 'credited';
}

export function checkoutSessionNeedsReconciliation(
  inv: InvoicePaymentRow,
  sessionId: string
): boolean {
  return checkoutSessionCreditState(inv, sessionId) === 'reconcile';
}

export function sessionAlreadyFlaggedForReconciliation(
  inv: InvoicePaymentRow,
  sessionId: string
): boolean {
  const id = String(sessionId || '').trim();
  if (!id) return false;
  const data = parseInvoiceData(inv.invoice_data);
  return idList(data[SESSION_RECONCILE_KEY]).includes(id);
}

export function flagLegacySessionForReconciliation(
  invoiceData: unknown,
  sessionId: string
): Record<string, unknown> {
  const data = parseInvoiceData(invoiceData);
  const id = String(sessionId || '').trim();
  const flagged = idList(data[SESSION_RECONCILE_KEY]);
  if (id && !flagged.includes(id)) flagged.push(id);
  if (flagged.length) data[SESSION_RECONCILE_KEY] = flagged;
  return data;
}


/**
 * The Checkout session belongs to one invoice. metadata.invoice_id and
 * client_reference_id must agree when both are set. Either one is enough.
 */
export function checkoutBelongsToInvoice(session: {
  metadata?: Record<string, string | undefined> | null;
  client_reference_id?: unknown;
}): { ok: true; invoiceId: string } | { ok: false; reason: 'missing_invoice_id' | 'invoice_mismatch' } {
  const meta = session.metadata || {};
  const fromMeta = textId(meta.invoice_id);
  const fromRef = textId(session.client_reference_id);
  if (fromMeta && fromRef && fromMeta !== fromRef) return { ok: false, reason: 'invoice_mismatch' };
  const invoiceId = fromMeta || fromRef;
  if (!invoiceId) return { ok: false, reason: 'missing_invoice_id' };
  return { ok: true, invoiceId };
}

/** Status paid, or amount_paid already covers the total. */
export function invoiceFullyPaid(inv: InvoicePaymentRow): boolean {
  if (String(inv.status || '').trim().toLowerCase() === 'paid') return true;
  const total = money2(Number(inv.total) || 0);
  if (total <= 0) return false;
  return existingPaidAmount(inv) + 0.004 >= total;
}

export function checkoutLooksLikeInvoicePay(session: {
  mode?: string | null;
  metadata?: Record<string, string | undefined> | null;
} | null | undefined): boolean {
  if (!session) return false;
  if (String(session.mode || '') === 'subscription') return false;
  const meta = session.metadata || {};
  if (String(meta.kind || '') === 'invoice_pay') return true;
  return Boolean(String(meta.invoice_id || '').trim());
}

export function buildInvoicePaymentPatch(input: {
  invoice: InvoicePaymentRow;
  addAmount: number;
  method: string;
  sessionId?: string | null;
  now?: Date;
}): InvoicePaymentPatch {
  if (isVoidInvoiceStatus(input.invoice.status)) {
    throw new Error(VOIDED_INVOICE_MESSAGE);
  }
  const now = input.now || new Date();
  const total = money2(Number(input.invoice.total) || 0);
  const prior = existingPaidAmount(input.invoice);
  const add = money2(Math.max(0, Number(input.addAmount) || 0));
  const amount_paid = money2(prior + add);
  const status = paymentStatusFromAmounts(total, amount_paid);
  const data = parseInvoiceData(input.invoice.invoice_data);
  const sessionId = String(input.sessionId || '').trim();
  // Only a Stripe Checkout credit writes session history. A cash or check
  // payment leaves credited-session keys and the reconciliation list exactly
  // as stored, including when those keys are absent. The browser save then
  // seals the same stored values, so the payment-field guard can accept it.
  if (sessionId) {
    const ids = creditedSessionIds(data);
    const creditedIds = provenCreditedSessionIds(input.invoice, data);
    const priorSession = String(data.stripe_checkout_session_id || '').trim();
    // Keep a previously credited session in the list. An unpaid open link is not
    // copied forward, so paying that later link can still credit.
    if (
      priorSession &&
      priorSession !== sessionId &&
      !ids.includes(priorSession) &&
      alreadyAppliedSession(input.invoice, priorSession)
    ) {
      ids.push(priorSession);
    }
    if (
      priorSession &&
      priorSession !== sessionId &&
      !creditedIds.includes(priorSession) &&
      alreadyAppliedSession(input.invoice, priorSession)
    ) {
      creditedIds.push(priorSession);
    }
    if (!ids.includes(sessionId)) ids.push(sessionId);
    if (!creditedIds.includes(sessionId)) creditedIds.push(sessionId);
    data.stripe_checkout_session_id = sessionId;
    data[CREDITED_CHECKOUT_SESSION_KEY] = sessionId;
    delete data[OPEN_CHECKOUT_SESSION_KEY];
    if (ids.length) data.stripe_checkout_session_ids = ids;
    if (creditedIds.length) data[CREDITED_CHECKOUT_SESSIONS_KEY] = creditedIds;
  }
  data.deposit = amount_paid;
  data.balanceDue = money2(Math.max(0, total - amount_paid));
  data.depositMethod = input.method;
  data.depositDate = now.toISOString().slice(0, 10);
  data.last_payment_method = input.method;
  data.last_payment_at = now.toISOString();
  return {
    status,
    amount_paid,
    paid_at: status === 'paid' ? now.toISOString() : null,
    payment_method: input.method,
    invoice_data: data,
    updated_at: now.toISOString(),
  };
}
