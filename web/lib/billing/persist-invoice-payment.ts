/**
 * Write a payment onto service_invoices and notify the shop.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import {
  alreadyAppliedSession,
  buildInvoicePaymentPatch,
  checkoutLooksLikeInvoicePay,
  checkoutSessionNeedsReconciliation,
  flagLegacySessionForReconciliation,
  invoiceSessionClaimFilter,
  money2,
  parseInvoiceData,
  sessionAlreadyFlaggedForReconciliation,
  type InvoicePaymentPatch,
  type InvoicePaymentRow,
} from './apply-invoice-payment.ts';
import type { StripeObject } from './stripe-subscription.ts';
import { formatOrgMoney } from '../money-format.ts';
import { loadOrgMoneyPrefs } from '../org-money.ts';
import { invoicePayoutRecord } from './stripe-connect.ts';
import { flagVoidInvoicePayment, isVoidInvoiceStatus } from './void-invoice.ts';

export type AppliedInvoicePayment = {
  invoiceId: string;
  status: string;
  amountPaid: number;
  alreadyApplied: boolean;
  needsReconciliation?: boolean;
};

/**
 * Live `notifications_type_check` allowlist. `invoice_paid` is not in this list,
 * so shop payment and reconciliation notices use `general` and keep the invoice link.
 */
export const LIVE_NOTIFICATION_TYPES = [
  'thread_reply',
  'post_reply',
  'answer_accepted',
  'mention',
  'reaction',
  'ticket_assigned',
  'ticket_updated',
  'ticket_scheduled',
  'listing_offer',
  'offer_accepted',
  'offer_declined',
  'bid_accepted',
  'bid_declined',
  'general',
  'system',
] as const;

export const INVOICE_PAYMENT_NOTIFICATION_TYPE = 'general' as const;
export const INVOICE_RECONCILIATION_NOTIFICATION_TYPE = 'general' as const;

function meta(session: StripeObject): Record<string, string> {
  const m = session.metadata;
  if (!m || typeof m !== 'object') return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(m)) {
    if (v != null) out[k] = String(v);
  }
  return out;
}

export type InvoiceCheckoutApplyResult =
  | { ok: true; applied: AppliedInvoicePayment }
  | { ok: false; reason: string; retry: boolean };

export type InvoiceCheckoutWebhookDecision =
  | { action: 'applied' }
  | { action: 'not_invoice' }
  | { action: 'void' }
  | { action: 'retry' }
  | { action: 'ignore' };

/**
 * Invoice Checkout sessions stay on the invoice path. They never fall through
 * to the subscription upgrader. Retryable write/load failures ask Stripe to
 * retry. Permanent invoice refusals are acknowledged without applying a plan.
 */
export function invoiceCheckoutWebhookDecision(
  result: InvoiceCheckoutApplyResult
): InvoiceCheckoutWebhookDecision {
  if (result.ok) return { action: 'applied' };
  if (result.reason === 'not_invoice_checkout') return { action: 'not_invoice' };
  if (result.reason === 'invoice_void') return { action: 'void' };
  if (result.retry) return { action: 'retry' };
  return { action: 'ignore' };
}

export async function applyInvoiceCheckoutSession(input: {
  writer: SupabaseClient;
  session: StripeObject;
}): Promise<InvoiceCheckoutApplyResult> {
  const session = input.session;
  if (!checkoutLooksLikeInvoicePay(session)) {
    return { ok: false, reason: 'not_invoice_checkout', retry: false };
  }
  if (String(session.status || '') !== 'complete') return { ok: false, reason: 'not_complete', retry: false };
  const pay = String(session.payment_status || '');
  if (pay && pay !== 'paid' && pay !== 'no_payment_required') {
    return { ok: false, reason: 'not_paid', retry: false };
  }

  const m = meta(session);
  const invoiceId = String(m.invoice_id || '').trim();
  if (!invoiceId) return { ok: false, reason: 'missing_invoice_id', retry: false };

  const sessionId = String(session.id || '').trim();
  const amountCents = Number(session.amount_total);
  if (!Number.isFinite(amountCents) || amountCents < 50) return { ok: false, reason: 'bad_amount', retry: false };

  const { data: inv, error } = await input.writer
    .from('service_invoices')
    .select('*')
    .eq('id', invoiceId)
    .maybeSingle();
  if (error) return { ok: false, reason: error.message || 'load_failed', retry: true };
  if (!inv) {
    console.warn('[billing/invoice-payment] paid checkout session has no invoice row', {
      invoiceId,
      sessionId: sessionId || null,
    });
    return { ok: false, reason: 'invoice_not_found', retry: false };
  }

  const row = inv as InvoicePaymentRow;
  if (isVoidInvoiceStatus(row.status)) {
    const flagged = flagVoidInvoicePayment(row.invoice_data, {
      sessionId,
      amount: amountCents / 100,
    });
    await input.writer
      .from('service_invoices')
      .update({ invoice_data: flagged, updated_at: new Date().toISOString() })
      .eq('id', invoiceId);
    return { ok: false, reason: 'invoice_void', retry: false };
  }
  if (sessionId && alreadyAppliedSession(row, sessionId)) {
    return {
      ok: true,
      applied: {
        invoiceId,
        status: String(row.status || 'paid'),
        amountPaid: money2(Number(row.amount_paid) || 0),
        alreadyApplied: true,
      },
    };
  }
  if (sessionId && checkoutSessionNeedsReconciliation(row, sessionId)) {
    return flagAmbiguousLegacySession(input.writer, row, invoiceId, sessionId);
  }

  const patch = buildInvoicePaymentPatch({
    invoice: row,
    addAmount: amountCents / 100,
    method: 'Stripe',
    sessionId,
  });
  Object.assign(patch.invoice_data, invoicePayoutRecord(m));

  const claim = await claimInvoicePayment(input.writer, invoiceId, patch, sessionId);
  if (!claim.ok) return { ok: false, reason: claim.reason, retry: true };
  if (!claim.claimed) {
    return {
      ok: true,
      applied: {
        invoiceId,
        status: String(row.status || 'paid'),
        amountPaid: money2(Number(row.amount_paid) || 0),
        alreadyApplied: true,
      },
    };
  }

  await notifyShopOfPayment(input.writer, row, patch.status, patch.amount_paid);

  return {
    ok: true,
    applied: {
      invoiceId,
      status: patch.status,
      amountPaid: patch.amount_paid,
      alreadyApplied: false,
    },
  };
}

/**
 * A mixed legacy list id is not credited and not skipped. The amount stays
 * unchanged, the session is recorded for a person to check in Stripe, and a
 * replay does not notify again.
 */
type InvoiceStateQuery = {
  eq: (col: string, val: unknown) => InvoiceStateQuery;
  select: (cols: string) => { maybeSingle: () => Promise<{ data: { id?: unknown } | null; error: { message?: string } | null }> };
};

/** Compare-and-swap token. Never put invoice_data or customer fields in the filter URL. */
export function invoiceUpdatedAtToken(row: InvoicePaymentRow): string | null {
  const value = String(row.updated_at || '').trim();
  return value || null;
}

function applyPreviousInvoiceState(query: InvoiceStateQuery, updatedAt: string): InvoiceStateQuery {
  return query.eq('updated_at', updatedAt);
}

function invoiceSnapshotChanged(before: InvoicePaymentRow, after: InvoicePaymentRow): boolean {
  if (invoiceUpdatedAtToken(before) !== invoiceUpdatedAtToken(after)) return true;
  if (String(before.amount_paid ?? '') !== String(after.amount_paid ?? '')) return true;
  if (String(before.status ?? '') !== String(after.status ?? '')) return true;
  if (String(before.stripe_session_id ?? '') !== String(after.stripe_session_id ?? '')) return true;
  return JSON.stringify(parseInvoiceData(before.invoice_data)) !== JSON.stringify(parseInvoiceData(after.invoice_data));
}

async function loadInvoiceRow(
  writer: SupabaseClient,
  invoiceId: string
): Promise<{ ok: true; row: InvoicePaymentRow | null } | { ok: false; reason: string }> {
  const { data, error } = await writer.from('service_invoices').select('*').eq('id', invoiceId).maybeSingle();
  if (error) return { ok: false, reason: error.message || 'load_failed' };
  return { ok: true, row: (data as InvoicePaymentRow | null) || null };
}

function reconciliationResult(row: InvoicePaymentRow, invoiceId: string): InvoiceCheckoutApplyResult {
  return {
    ok: true,
    applied: {
      invoiceId,
      status: String(row.status || 'sent'),
      amountPaid: money2(Number(row.amount_paid) || 0),
      alreadyApplied: true,
      needsReconciliation: true,
    },
  };
}

async function flagAmbiguousLegacySession(
  writer: SupabaseClient,
  row: InvoicePaymentRow,
  invoiceId: string,
  sessionId: string
): Promise<InvoiceCheckoutApplyResult> {
  let current = row;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (alreadyAppliedSession(current, sessionId)) {
      return {
        ok: true,
        applied: {
          invoiceId,
          status: String(current.status || 'paid'),
          amountPaid: money2(Number(current.amount_paid) || 0),
          alreadyApplied: true,
        },
      };
    }
    if (!checkoutSessionNeedsReconciliation(current, sessionId)) {
      return { ok: false, reason: 'invoice_changed', retry: true };
    }
    if (sessionAlreadyFlaggedForReconciliation(current, sessionId)) {
      return reconciliationResult(current, invoiceId);
    }

    const seenAt = invoiceUpdatedAtToken(current);
    if (!seenAt) return { ok: false, reason: 'invoice_changed', retry: true };

    const latest = await loadInvoiceRow(writer, invoiceId);
    if (!latest.ok) return { ok: false, reason: latest.reason, retry: true };
    if (!latest.row) return { ok: false, reason: 'invoice_not_found', retry: false };
    if (invoiceSnapshotChanged(current, latest.row)) {
      current = latest.row;
      continue;
    }
    current = latest.row;
    const updatedAt = invoiceUpdatedAtToken(current);
    if (!updatedAt) return { ok: false, reason: 'invoice_changed', retry: true };

    const invoice_data = flagLegacySessionForReconciliation(current.invoice_data, sessionId);
    const query = applyPreviousInvoiceState(
      writer
        .from('service_invoices')
        .update({ invoice_data, updated_at: new Date().toISOString() })
        .eq('id', invoiceId) as unknown as InvoiceStateQuery,
      updatedAt
    );
    const { data, error } = await query.select('id').maybeSingle();
    if (error) return { ok: false, reason: error.message || 'update_failed', retry: true };
    if (!data) {
      const loaded = await loadInvoiceRow(writer, invoiceId);
      if (!loaded.ok) return { ok: false, reason: loaded.reason, retry: true };
      if (!loaded.row) return { ok: false, reason: 'invoice_not_found', retry: false };
      current = loaded.row;
      continue;
    }

    console.warn('[billing/invoice-payment] legacy checkout session needs reconciliation', {
      invoiceId,
      sessionId,
    });
    await notifyShopOfReconciliation(writer, current);
    return reconciliationResult(current, invoiceId);
  }
  return { ok: false, reason: 'invoice_changed', retry: true };
}

/**
 * One session credits once. The conditional update returns a row only for the
 * delivery that claimed stripe_session_id. Overlapping deliveries get no row
 * and must not notify or add the amount again.
 * If the column is not migrated yet, fall back to a plain update.
 */
async function claimInvoicePayment(
  writer: SupabaseClient,
  invoiceId: string,
  patch: InvoicePaymentPatch,
  sessionId: string
): Promise<{ ok: true; claimed: boolean } | { ok: false; reason: string }> {
  const filter = sessionId ? invoiceSessionClaimFilter(sessionId) : null;
  const payload: Record<string, unknown> = {
    ...patch,
    ...(sessionId && filter ? { stripe_session_id: sessionId } : {}),
  };
  let useFilter = Boolean(filter);
  let lastErr: { message?: string } | null = null;

  for (let i = 0; i < 8; i++) {
    let query = writer.from('service_invoices').update(payload).eq('id', invoiceId);
    if (useFilter && filter) query = query.or(filter);
    const { data, error } = await query.select('id').maybeSingle();
    if (!error) {
      if (useFilter && !data) return { ok: true, claimed: false };
      return { ok: true, claimed: true };
    }
    lastErr = error;
    const col = error.message?.match(/Could not find the '([^']+)' column/i)?.[1];
    if (col === 'stripe_session_id') {
      delete payload.stripe_session_id;
      useFilter = false;
      continue;
    }
    if (col && col in payload) {
      delete payload[col];
      continue;
    }
    break;
  }
  return { ok: false, reason: lastErr?.message || 'update_failed' };
}

async function notifyShopOfReconciliation(
  writer: SupabaseClient,
  inv: InvoicePaymentRow
): Promise<void> {
  const ids = new Set<string>();
  if (inv.created_by) ids.add(String(inv.created_by));
  if (inv.organization_id != null) {
    try {
      const { data: profiles } = await writer
        .from('user_profiles')
        .select('id, role, organization_id, active_organization_id')
        .or(`organization_id.eq.${inv.organization_id},active_organization_id.eq.${inv.organization_id}`)
        .limit(30);
      for (const p of profiles || []) {
        const role = String(p.role || '').toLowerCase();
        if (['admin', 'company_admin', 'billing_manager', 'service_manager'].includes(role)) {
          ids.add(String(p.id));
        }
      }
    } catch (e) {
      console.warn('invoice pay reconcile notify roster', e);
    }
  }
  const num = inv.invoice_number || `#${inv.id}`;
  const message = `Check Stripe: a payment on invoice ${num} may already be recorded. It was not credited automatically.`;
  const link = `/invoices/new?id=${inv.id}`;
  for (const userId of ids) {
    try {
      const row: Record<string, unknown> = {
        user_id: userId,
        type: INVOICE_RECONCILIATION_NOTIFICATION_TYPE,
        message,
        is_read: false,
        link,
      };
      let { error } = await writer.from('notifications').insert(row);
      if (error && /column|schema/i.test(error.message || '')) {
        delete row.link;
        ({ error } = await writer.from('notifications').insert(row));
      }
      if (error) console.warn('invoice pay reconcile notify', error.message);
    } catch (e) {
      console.warn('invoice pay reconcile notify', e);
    }
  }
}

export async function notifyShopOfPayment(
  writer: SupabaseClient,
  inv: InvoicePaymentRow,
  status: string,
  amountPaid: number
): Promise<void> {
  const ids = new Set<string>();
  if (inv.created_by) ids.add(String(inv.created_by));
  if (inv.organization_id != null) {
    try {
      const { data: profiles } = await writer
        .from('user_profiles')
        .select('id, role, organization_id, active_organization_id')
        .or(`organization_id.eq.${inv.organization_id},active_organization_id.eq.${inv.organization_id}`)
        .limit(30);
      for (const p of profiles || []) {
        const role = String(p.role || '').toLowerCase();
        if (['admin', 'company_admin', 'billing_manager', 'service_manager'].includes(role)) {
          ids.add(String(p.id));
        }
      }
    } catch (e) {
      console.warn('invoice pay notify roster', e);
    }
  }
  const num = inv.invoice_number || `#${inv.id}`;
  const who = inv.customer_name || 'A customer';
  const label = status === 'paid' ? 'paid in full' : 'sent a partial payment';
  let shown = formatOrgMoney(money2(amountPaid));
  try {
    const prefs = await loadOrgMoneyPrefs(writer, inv.organization_id);
    shown = formatOrgMoney(money2(amountPaid), prefs);
  } catch {
    /* USD locale format */
  }
  const message = `${who} ${label} on invoice ${num} (${shown}).`;
  const link = `/invoices/new?id=${inv.id}`;
  for (const userId of ids) {
    try {
      let row: Record<string, unknown> = {
        user_id: userId,
        type: INVOICE_PAYMENT_NOTIFICATION_TYPE,
        message,
        is_read: false,
        link,
      };
      let { error } = await writer.from('notifications').insert(row);
      if (error && /column|schema/i.test(error.message || '')) {
        delete row.link;
        ({ error } = await writer.from('notifications').insert(row));
      }
      if (error) console.warn('invoice pay notify', error.message);
    } catch (e) {
      console.warn('invoice pay notify', e);
    }
  }
}
