/**
 * While an invoice has an unresolved invoice_data_invalid payment, other
 * Checkout sessions for that invoice must not stay payable. Open sessions are
 * listed with GET /v1/checkout/sessions on the same platform account that
 * creates invoice Checkout sessions, then filtered by verified invoice
 * ownership. Known sessions are expired even if that list call fails.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { checkoutBelongsToInvoice } from './apply-invoice-payment.ts';
import {
  expireCheckoutSession,
  INVOICE_CHECKOUT_LIST_WINDOW_SECONDS,
  listOpenCheckoutSessions,
} from './stripe-pay.ts';
import { retrieveCheckoutSession, StripeSubscriptionError, type StripeObject } from './stripe-subscription.ts';
import { checkoutCurrencyCode, fromStripeMinorUnits } from './stripe-currency.ts';
import type { CheckoutExpireClass } from './void-invoice.ts';

const SESSION_ID = /^cs_(test|live)_[A-Za-z0-9_]+$/;

export type ReviewCheckoutDeps = {
  retrieveCheckout?: (sessionId: string) => Promise<StripeObject>;
  expireCheckout?: (sessionId: string) => Promise<CheckoutExpireClass>;
  listOpenCheckout?: (input: {
    createdGte: number;
    startingAfter?: string | null;
  }) => Promise<{ data: StripeObject[]; hasMore: boolean }>;
  nowSeconds?: () => number;
};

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

function sessionBelongsToInvoice(session: StripeObject, invoiceId: string): boolean {
  const belongs = checkoutBelongsToInvoice({
    metadata: (session.metadata && typeof session.metadata === 'object'
      ? session.metadata
      : {}) as Record<string, string>,
    client_reference_id: session.client_reference_id,
  });
  return belongs.ok && belongs.invoiceId === invoiceId;
}

function sessionPaid(session: StripeObject): boolean {
  return String(session.payment_status || '') === 'paid';
}

function sessionMissing(error: unknown): boolean {
  if (error instanceof StripeSubscriptionError) {
    return (
      error.stripeHttpStatus === 404 ||
      error.stripeCode === 'resource_missing' ||
      /no such checkout/i.test(error.message)
    );
  }
  const message = error instanceof Error ? error.message : String(error || '');
  return /no such checkout|resource_missing/i.test(message);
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

export async function markInvoiceCheckoutCleanupPending(
  writer: SupabaseClient,
  invoiceId: string,
  cutoffAt: Date | null = null
): Promise<boolean> {
  const { error } = await writer.from('service_invoice_checkout_cleanup').upsert({
    invoice_id: Number(invoiceId),
    pending: true,
    cutoff_at: cutoffAt ? cutoffAt.toISOString() : null,
    updated_at: new Date().toISOString(),
  });
  if (error) {
    console.warn('[billing] checkout cleanup record failed', error.message || error);
    return false;
  }
  return true;
}

export async function invoiceCheckoutCleanupPending(
  writer: SupabaseClient,
  invoiceId: string
): Promise<{ pending: boolean; cutoffAt: string | null; scanAfter: string | null } | null> {
  const { data, error } = await writer
    .from('service_invoice_checkout_cleanup')
    .select('pending, cutoff_at, scan_after')
    .eq('invoice_id', invoiceId)
    .maybeSingle();
  if (error) return null;
  if (!data) return { pending: false, cutoffAt: null, scanAfter: null };
  return {
    pending: data.pending === true,
    cutoffAt: data.cutoff_at == null ? null : String(data.cutoff_at),
    scanAfter: data.scan_after == null || String(data.scan_after).trim() === '' ? null : String(data.scan_after),
  };
}

async function saveInvoiceCheckoutScanAfter(
  writer: SupabaseClient,
  invoiceId: string,
  scanAfter: string | null
): Promise<boolean> {
  const { error } = await writer
    .from('service_invoice_checkout_cleanup')
    .update({ scan_after: scanAfter, pending: true, updated_at: new Date().toISOString() })
    .eq('invoice_id', invoiceId);
  if (error) {
    console.warn('[billing] checkout cleanup scan position failed', error.message || error);
    return false;
  }
  return true;
}

async function clearInvoiceCheckoutCleanup(writer: SupabaseClient, invoiceId: string): Promise<boolean> {
  const { error } = await writer
    .from('service_invoice_checkout_cleanup')
    .update({ pending: false, scan_after: null, updated_at: new Date().toISOString() })
    .eq('invoice_id', invoiceId);
  if (error) {
    console.warn('[billing] checkout cleanup clear failed', error.message || error);
    return false;
  }
  return true;
}

async function recordCompletedSessionForReview(
  writer: SupabaseClient,
  invoiceId: string,
  session: StripeObject
): Promise<boolean> {
  const sessionId = String(session.id || '').trim();
  if (!SESSION_ID.test(sessionId)) return true;
  if (!sessionPaid(session)) return true;
  const { data, error } = await writer
    .from('service_invoice_stripe_payments')
    .select('invoice_id, outcome')
    .eq('session_id', sessionId)
    .maybeSingle();
  if (error) return false;
  if (data) return String(data.invoice_id) === invoiceId;
  const amountTotal = Number(session.amount_total);
  const currency = checkoutCurrencyCode(session.currency) || 'usd';
  const amount =
    Number.isInteger(amountTotal) && amountTotal > 0 ? fromStripeMinorUnits(amountTotal, currency) : 0;
  const inserted = await writer.from('service_invoice_stripe_payments').insert({
    invoice_id: Number(invoiceId),
    session_id: sessionId,
    amount: Number.isFinite(amount) ? amount : 0,
    outcome: 'invoice_data_invalid',
  });
  if (!inserted.error) return true;
  if (!/duplicate|unique|23505/i.test(inserted.error.message || '')) return false;
  const again = await writer
    .from('service_invoice_stripe_payments')
    .select('invoice_id, outcome')
    .eq('session_id', sessionId)
    .maybeSingle();
  if (again.error || !again.data) return false;
  return String(again.data.invoice_id) === invoiceId;
}

function listedPage(value: unknown): { data: StripeObject[]; hasMore: boolean } | null {
  if (!value || typeof value !== 'object') return null;
  const page = value as { data?: unknown; hasMore?: unknown };
  if (!Array.isArray(page.data) || typeof page.hasMore !== 'boolean') return null;
  return { data: page.data as StripeObject[], hasMore: page.hasMore };
}

function pageCursor(data: StripeObject[]): string | null {
  const id = String(data[data.length - 1]?.id || '').trim();
  return id || null;
}

/**
 * Expire open Checkout sessions for an invoice that has, or recently had, a
 * payment under review. Known sessions are expired even when discovery fails.
 * Returns false when cleanup is incomplete and the caller should retry.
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
  const expire =
    deps.expireCheckout ?? (async (sessionId: string) => (await expireCheckoutSession(sessionId)).classification);
  const listOpen = deps.listOpenCheckout ?? listOpenCheckoutSessions;
  const nowSeconds = deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000));

  const pending = await invoiceCheckoutCleanupPending(writer, invoiceId);
  if (!pending) return false;
  // Cleanup already finished after resolution. A late retry must not expire a
  // pay link created after that resolution.
  if (!pending.pending && pending.cutoffAt) return true;
  if (!pending.pending) {
    const marked = await markInvoiceCheckoutCleanupPending(writer, invoiceId);
    if (!marked) return false;
  }

  const ids: string[] = [];
  addSessionId(ids, invoice.stripe_session_id);
  for (const id of sessionIdsFromInvoiceData(invoice.invoice_data)) addSessionId(ids, id);
  const ledgerIds = await ledgerSessionIds(writer, invoiceId);
  if (!ledgerIds) return false;
  for (const id of ledgerIds) addSessionId(ids, id);

  const skip = String(exceptSessionId || '').trim();
  const cutoffMs = pending.cutoffAt ? Date.parse(pending.cutoffAt) : Number.NaN;
  const handled = new Set<string>();
  let expireFailed = false;

  const expireOne = async (sessionId: string) => {
    if (!sessionId || sessionId === skip || handled.has(sessionId)) return;
    handled.add(sessionId);
    let session: StripeObject;
    try {
      session = await retrieve(sessionId);
    } catch (e) {
      if (sessionMissing(e)) return;
      console.warn('[billing] invoice checkout retrieve failed', e);
      expireFailed = true;
      return;
    }
    if (!sessionBelongsToInvoice(session, invoiceId)) return;
    const created = Number(session.created);
    if (pending.cutoffAt && Number.isFinite(cutoffMs) && Number.isFinite(created) && created * 1000 > cutoffMs) {
      return;
    }

    if (sessionPaid(session)) {
      const recorded = await recordCompletedSessionForReview(writer, invoiceId, session);
      if (!recorded) expireFailed = true;
      return;
    }
    if (String(session.status || '') !== 'open') return;

    let classification: CheckoutExpireClass = 'failed';
    try {
      classification = await expire(sessionId);
    } catch (e) {
      console.warn('[billing] invoice checkout expire failed', e);
      classification = 'failed';
    }
    if (classification === 'expired' || classification === 'already_expired') return;
    if (classification === 'completed') {
      let latest = session;
      try {
        latest = await retrieve(sessionId);
      } catch (e) {
        if (!sessionMissing(e)) expireFailed = true;
        return;
      }
      if (sessionPaid(latest)) {
        const recorded = await recordCompletedSessionForReview(writer, invoiceId, latest);
        if (!recorded) expireFailed = true;
      }
      return;
    }
    expireFailed = true;
  };

  for (const sessionId of ids) await expireOne(sessionId);

  let discoveryFailed = false;
  let scanComplete = false;
  const createdGte = nowSeconds() - INVOICE_CHECKOUT_LIST_WINDOW_SECONDS;
  let startingAfter = pending.scanAfter;
  let startedFromBeginning = !startingAfter;
  let cursorRecovered = false;
  try {
    for (let page = 0; page < 10000; page += 1) {
      let listed: { data: StripeObject[]; hasMore: boolean } | null = null;
      try {
        listed = listedPage(await listOpen({ createdGte, startingAfter }));
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e || '');
        const cursorRejected =
          Boolean(startingAfter) &&
          /no such checkout|resource_missing|starting_after|cursor/i.test(message);
        if (!cursorRejected || cursorRecovered) throw e;
        cursorRecovered = true;
        const reset = await saveInvoiceCheckoutScanAfter(writer, invoiceId, null);
        if (!reset) {
          discoveryFailed = true;
          break;
        }
        startingAfter = null;
        startedFromBeginning = true;
        handled.clear();
        continue;
      }
      if (!listed) {
        discoveryFailed = true;
        break;
      }
      for (const session of listed.data) {
        if (String(session.status || '') !== 'open') continue;
        if (!sessionBelongsToInvoice(session, invoiceId)) continue;
        const sessionId = String(session.id || '').trim();
        if (SESSION_ID.test(sessionId)) await expireOne(sessionId);
      }
      if (expireFailed) break;
      if (!listed.hasMore) {
        if (!startedFromBeginning) {
          const reset = await saveInvoiceCheckoutScanAfter(writer, invoiceId, null);
          if (!reset) {
            discoveryFailed = true;
            break;
          }
          startingAfter = null;
          startedFromBeginning = true;
          handled.clear();
          continue;
        }
        scanComplete = true;
        break;
      }
      const cursor = pageCursor(listed.data);
      if (!cursor || cursor === startingAfter) {
        discoveryFailed = true;
        break;
      }
      const saved = await saveInvoiceCheckoutScanAfter(writer, invoiceId, cursor);
      if (!saved) {
        discoveryFailed = true;
        break;
      }
      startingAfter = cursor;
    }
    if (!scanComplete) discoveryFailed = true;
  } catch (e) {
    console.warn('[billing] invoice checkout list failed', e);
    discoveryFailed = true;
  }

  if (discoveryFailed || expireFailed || !scanComplete) return false;
  return clearInvoiceCheckoutCleanup(writer, invoiceId);
}

export function invoiceCheckoutCleanupTarget(row: {
  id?: unknown;
  invoice_data?: unknown;
  stripe_session_id?: unknown;
}) {
  return {
    id: row.id as string | number | null | undefined,
    stripe_session_id: row.stripe_session_id == null ? null : String(row.stripe_session_id),
    invoice_data: row.invoice_data,
  };
}

/** Finish pending cleanup before a new pay link is created or returned. */
export async function finishPendingInvoiceCheckoutCleanup(
  writer: SupabaseClient,
  invoice: { id?: string | number | null; stripe_session_id?: string | null; invoice_data?: unknown },
  deps: ReviewCheckoutDeps = {}
): Promise<boolean> {
  const invoiceId = invoice.id == null ? '' : String(invoice.id).trim();
  if (!invoiceId) return false;
  const pending = await invoiceCheckoutCleanupPending(writer, invoiceId);
  if (!pending) return false;
  if (!pending.pending) return true;
  return expireInvoiceCheckoutSessionsForReview(writer, invoice, '', deps);
}
