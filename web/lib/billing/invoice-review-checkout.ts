/**
 * While an invoice has an unresolved invoice_data_invalid payment, other
 * Checkout sessions for that invoice must not stay payable. Sessions are
 * found from the invoice row, the ledger, and Stripe metadata, including
 * when invoice_data itself cannot be read. A session is expired only after
 * it is verified to belong to the invoice. A session that completed before
 * it could be expired is recorded for review and is not credited here.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { checkoutBelongsToInvoice } from './apply-invoice-payment.ts';
import { expireCheckoutSession } from './stripe-pay.ts';
import { retrieveCheckoutSession, type StripeObject } from './stripe-subscription.ts';
import { checkoutCurrencyCode, fromStripeMinorUnits } from './stripe-currency.ts';
import type { CheckoutExpireClass } from './void-invoice.ts';

const SESSION_ID = /^cs_(test|live)_[A-Za-z0-9_]+$/;

export type ReviewCheckoutDeps = {
  retrieveCheckout?: (sessionId: string) => Promise<StripeObject>;
  expireCheckout?: (sessionId: string) => Promise<CheckoutExpireClass>;
  searchCheckout?: (query: string) => Promise<StripeObject[]>;
};

async function searchInvoiceCheckoutSessions(query: string): Promise<StripeObject[]> {
  const { searchCheckoutSessionsStrict } = await import('./stripe-subscription.ts');
  return searchCheckoutSessionsStrict(query);
}

function addSessionId(ids: string[], value: unknown) {
  const id = String(value || '').trim();
  if (SESSION_ID.test(id) && !ids.includes(id)) ids.push(id);
}

function sessionIdsFromInvoiceData(invoiceData: unknown): string[] {
  const ids: string[] = [];
  let data: unknown = invoiceData;
  if (typeof invoiceData === 'string') {
    try {
      data = JSON.parse(invoiceData);
    } catch {
      return ids;
    }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return ids;
  const record = data as Record<string, unknown>;
  addSessionId(ids, record.stripe_checkout_session_id);
  addSessionId(ids, record.stripe_open_checkout_session_id);
  for (const key of ['stripe_checkout_session_ids', 'replaced_checkout_session_ids', 'stripe_credited_session_ids']) {
    const list = record[key];
    if (!Array.isArray(list)) continue;
    for (const id of list) addSessionId(ids, id);
  }
  return ids;
}

function sessionPaid(session: StripeObject): boolean {
  const status = String(session.status || '');
  const payment = String(session.payment_status || '');
  return status === 'complete' || payment === 'paid';
}

async function ledgerSessionIds(writer: SupabaseClient, invoiceId: string): Promise<string[] | null> {
  const { data, error } = await writer
    .from('service_invoice_stripe_payments')
    .select('session_id')
    .eq('invoice_id', invoiceId);
  if (error) return null;
  const ids: string[] = [];
  for (const row of data || []) addSessionId(ids, row.session_id);
  return ids;
}

async function recordCompletedSessionForReview(
  writer: SupabaseClient,
  invoiceId: string,
  session: StripeObject
): Promise<boolean> {
  const sessionId = String(session.id || '').trim();
  if (!SESSION_ID.test(sessionId)) return true;
  const { data } = await writer
    .from('service_invoice_stripe_payments')
    .select('invoice_id, outcome')
    .eq('session_id', sessionId)
    .maybeSingle();
  if (data) return String(data.invoice_id) === invoiceId;
  const amountTotal = Number(session.amount_total);
  const currency = checkoutCurrencyCode(session.currency) || 'usd';
  const amount =
    Number.isInteger(amountTotal) && amountTotal > 0 ? fromStripeMinorUnits(amountTotal, currency) : 0;
  const { error } = await writer.from('service_invoice_stripe_payments').insert({
    invoice_id: Number(invoiceId),
    session_id: sessionId,
    amount: Number.isFinite(amount) ? amount : 0,
    outcome: 'invoice_data_invalid',
  });
  if (error && !/duplicate|unique|23505/i.test(error.message || '')) return false;
  return true;
}

/**
 * Expire other open Checkout sessions for an invoice that has a payment under
 * review. Returns false when a lookup or expire failed and the caller should retry.
 */
export async function expireInvoiceCheckoutSessionsForReview(
  writer: SupabaseClient,
  invoice: { id?: string | number | null; stripe_session_id?: string | null; invoice_data?: unknown },
  exceptSessionId: string,
  deps: ReviewCheckoutDeps = {}
): Promise<boolean> {
  const invoiceId = invoice.id == null ? '' : String(invoice.id).trim();
  if (!invoiceId) return false;
  const retrieve = deps.retrieveCheckout ?? retrieveCheckoutSession;
  const expire = deps.expireCheckout ?? (async (sessionId: string) => (await expireCheckoutSession(sessionId)).classification);
  const search = deps.searchCheckout ?? searchInvoiceCheckoutSessions;

  const ids: string[] = [];
  addSessionId(ids, invoice.stripe_session_id);
  for (const id of sessionIdsFromInvoiceData(invoice.invoice_data)) addSessionId(ids, id);
  const ledgerIds = await ledgerSessionIds(writer, invoiceId);
  if (!ledgerIds) return false;
  for (const id of ledgerIds) addSessionId(ids, id);

  try {
    const found = await search(`metadata['invoice_id']:'${invoiceId.replace(/'/g, '')}'`);
    for (const session of found) addSessionId(ids, session.id);
  } catch (e) {
    console.warn('[billing] invoice checkout search failed', e);
    return false;
  }

  const skip = String(exceptSessionId || '').trim();
  for (const sessionId of ids) {
    if (sessionId === skip) continue;
    let session: StripeObject;
    try {
      session = await retrieve(sessionId);
    } catch (e) {
      console.warn('[billing] invoice checkout retrieve failed', e);
      return false;
    }
    const belongs = checkoutBelongsToInvoice({
      metadata: (session.metadata && typeof session.metadata === 'object'
        ? session.metadata
        : {}) as Record<string, string>,
      client_reference_id: session.client_reference_id,
    });
    if (!belongs.ok || belongs.invoiceId !== invoiceId) continue;

    if (sessionPaid(session)) {
      const recorded = await recordCompletedSessionForReview(writer, invoiceId, session);
      if (!recorded) return false;
      continue;
    }
    if (String(session.status || '') === 'expired') continue;

    let classification: CheckoutExpireClass = 'failed';
    try {
      classification = await expire(sessionId);
    } catch (e) {
      console.warn('[billing] invoice checkout expire failed', e);
      classification = 'failed';
    }
    if (classification === 'expired' || classification === 'already_expired') continue;
    if (classification === 'completed') {
      const recorded = await recordCompletedSessionForReview(writer, invoiceId, session);
      if (!recorded) return false;
      continue;
    }
    return false;
  }
  return true;
}
