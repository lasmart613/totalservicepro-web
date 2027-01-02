import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseAdmin, hasServiceRole } from '@/lib/supabase/admin';
import { invoicePayStatusDecision } from '@/lib/billing/invoice-pay-status';
import {
  INVOICE_PAY_PAGE_NEEDS_REVIEW,
  invoicePaymentReviewState,
} from '@/lib/billing/invoice-payment-review';
import { invoiceCheckoutCleanupPending } from '@/lib/billing/invoice-review-checkout';

export const dynamic = 'force-dynamic';

type InvoicePayRow = {
  id?: string | number;
  status?: string | null;
  invoice_data?: unknown;
  amount_paid?: number | string | null;
  total?: number | string | null;
};

export type InvoicePayStatusDeps = {
  hasServiceRole?: () => boolean;
  loadInvoice?: (id: string) => Promise<{
    data: InvoicePayRow | null;
    error: { message?: string } | null;
  }>;
  checkReview?: (invoiceId: string) => Promise<'clear' | 'needs_review' | 'unchecked'>;
  checkCleanup?: (invoiceId: string) => Promise<{ pending: boolean; cutoffAt: string | null } | null>;
};

/**
 * Public payment-page status. The email links here instead of Stripe.
 * A matching checkout session is required before a live pay URL is returned.
 * The pay URL must be an allowed Stripe Checkout URL.
 */
export async function GET(req: NextRequest) {
  return runInvoicePayStatus(req);
}

export async function runInvoicePayStatus(req: NextRequest, deps: InvoicePayStatusDeps = {}) {
  const id = String(req.nextUrl.searchParams.get('id') || '').trim();
  const session = String(req.nextUrl.searchParams.get('session') || '').trim();
  if (!id) return NextResponse.json({ error: 'Invoice id is required.' }, { status: 400 });
  const serviceReady = deps.hasServiceRole ?? hasServiceRole;
  if (!serviceReady()) {
    return NextResponse.json({ error: 'Payment status is unavailable.' }, { status: 503 });
  }

  const load = deps.loadInvoice ?? loadInvoicePayRow;
  const { data, error } = await load(id);
  if (error || !data) return NextResponse.json({ error: 'Invoice not found.' }, { status: 404 });
  const decision = invoicePayStatusDecision(data, session);
  if (decision.body.payable === true) {
    const review = deps.checkReview
      ? await deps.checkReview(id)
      : await invoicePaymentReviewState(getSupabaseAdmin(), id);
    if (review !== 'clear') {
      return NextResponse.json(
        { voided: false, payable: false, message: INVOICE_PAY_PAGE_NEEDS_REVIEW },
        { status: 200 }
      );
    }
    const cleanup = deps.checkCleanup
      ? await deps.checkCleanup(id)
      : await invoiceCheckoutCleanupPending(getSupabaseAdmin(), id);
    if (!cleanup || cleanup.pending) {
      return NextResponse.json(
        { voided: false, payable: false, message: INVOICE_PAY_PAGE_NEEDS_REVIEW },
        { status: 200 }
      );
    }
  }
  return NextResponse.json(decision.body, { status: decision.httpStatus });
}

async function loadInvoicePayRow(id: string) {
  const { data, error } = await getSupabaseAdmin()
    .from('service_invoices')
    .select('id, status, invoice_data, amount_paid, total')
    .eq('id', id)
    .maybeSingle();
  return { data, error };
}
