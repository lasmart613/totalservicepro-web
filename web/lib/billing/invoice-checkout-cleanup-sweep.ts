/**
 * Retry unfinished Checkout cleanup. Older open sessions stay payable until
 * this finishes. The scheduled function calls this; send and webhook retries
 * still run the same cleanup.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import {
  finishPendingInvoiceCheckoutCleanup,
  invoiceCheckoutCleanupTarget,
  type ReviewCheckoutDeps,
} from './invoice-review-checkout.ts';

const LEASE_MS = 2 * 60 * 1000;
const BATCH = 5;
const BUDGET_MS = 18_000;

export type CheckoutCleanupSweepSummary = {
  ok: boolean;
  claimed: number;
  finished: number;
  failed: number;
  skipped: number;
};

export async function runInvoiceCheckoutCleanupSweep(input: {
  writer: SupabaseClient;
  checkoutReview?: ReviewCheckoutDeps;
  now?: () => number;
}): Promise<CheckoutCleanupSweepSummary> {
  const now = input.now ?? (() => Date.now());
  const started = now();
  const summary: CheckoutCleanupSweepSummary = { ok: true, claimed: 0, finished: 0, failed: 0, skipped: 0 };
  const { data, error } = await input.writer
    .from('service_invoice_checkout_cleanup')
    .select('invoice_id, claimed_until, updated_at')
    .eq('pending', true)
    .order('updated_at', { ascending: true })
    .limit(BATCH);
  if (error) {
    console.warn('[billing] checkout cleanup sweep lookup failed', error.message || error);
    return { ...summary, ok: false };
  }

  for (const row of data || []) {
    if (now() - started > BUDGET_MS) break;
    const invoiceId = String(row.invoice_id || '').trim();
    if (!invoiceId) {
      summary.skipped += 1;
      continue;
    }
    const claimedUntil = row.claimed_until == null ? 0 : Date.parse(String(row.claimed_until));
    if (Number.isFinite(claimedUntil) && claimedUntil > now()) {
      summary.skipped += 1;
      continue;
    }
    const leaseUntil = new Date(now() + LEASE_MS).toISOString();
    const claimed = await input.writer
      .from('service_invoice_checkout_cleanup')
      .update({ claimed_until: leaseUntil, updated_at: new Date(now()).toISOString() })
      .eq('invoice_id', invoiceId)
      .eq('pending', true)
      .select('invoice_id');
    if (claimed.error || !Array.isArray(claimed.data) || claimed.data.length === 0) {
      summary.skipped += 1;
      continue;
    }
    summary.claimed += 1;
    const invoice = await input.writer
      .from('service_invoices')
      .select('id, stripe_session_id, invoice_data')
      .eq('id', invoiceId)
      .maybeSingle();
    if (invoice.error || !invoice.data) {
      summary.failed += 1;
      summary.ok = false;
    } else {
      const finished = await finishPendingInvoiceCheckoutCleanup(
        input.writer,
        invoiceCheckoutCleanupTarget(invoice.data),
        input.checkoutReview
      );
      if (finished) summary.finished += 1;
      else {
        summary.failed += 1;
        summary.ok = false;
      }
    }
    await input.writer
      .from('service_invoice_checkout_cleanup')
      .update({ claimed_until: null })
      .eq('invoice_id', invoiceId);
  }
  return summary;
}
