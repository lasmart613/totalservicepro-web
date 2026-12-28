/**
 * An invoice with an unresolved invoice_data_invalid payment must not get a
 * new pay link. The ledger is readable only with the service role. If that
 * check cannot run, the pay link stays hidden.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

export const INVOICE_PAYMENT_NEEDS_REVIEW =
  'This invoice has a payment that needs review. A new payment link was not created.';

export const INVOICE_PAYMENT_REVIEW_UNCHECKED =
  'The payment review record could not be checked, so a payment link was not created.';

export const INVOICE_PAY_PAGE_NEEDS_REVIEW =
  'This payment needs review before this invoice can be paid.';

export type InvoicePaymentReviewState = 'clear' | 'needs_review' | 'unchecked';

type ReviewClient = {
  from: (table: string) => {
    select: (columns: string) => {
      eq: (column: string, value: unknown) => {
        eq: (column: string, value: unknown) => {
          limit: (count: number) => PromiseLike<{
            data: { session_id?: unknown }[] | null;
            error: { message?: string } | null;
          }>;
        };
      };
    };
  };
};

/** Unresolved review rows for one invoice. A failed read is unchecked, not clear. */
export async function invoicePaymentReviewState(
  client: SupabaseClient | ReviewClient | null | undefined,
  invoiceId: string | number | null | undefined
): Promise<InvoicePaymentReviewState> {
  const id = invoiceId == null ? '' : String(invoiceId).trim();
  if (!client || !id) return 'unchecked';
  try {
    const { data, error } = await client
      .from('service_invoice_stripe_payments')
      .select('session_id')
      .eq('invoice_id', id)
      .eq('outcome', 'invoice_data_invalid')
      .limit(1);
    if (error) {
      console.warn('[billing] invoice payment review lookup failed', error.message || error);
      return 'unchecked';
    }
    return Array.isArray(data) && data.length > 0 ? 'needs_review' : 'clear';
  } catch (e) {
    console.warn('[billing] invoice payment review lookup failed', e);
    return 'unchecked';
  }
}

export function invoicePaymentReviewMessage(state: InvoicePaymentReviewState): string | null {
  if (state === 'needs_review') return INVOICE_PAYMENT_NEEDS_REVIEW;
  if (state === 'unchecked') return INVOICE_PAYMENT_REVIEW_UNCHECKED;
  return null;
}
