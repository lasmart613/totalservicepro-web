import { NextRequest, NextResponse } from 'next/server';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { getSupabaseAdmin, hasServiceRole } from '@/lib/supabase/admin';
import { loadInvoiceRow } from '@/lib/billing/invoice-row-load';
import { expireCheckoutSession } from '@/lib/billing/stripe-pay';
import {
  documentOwnedByOrganization,
  loadOwnedDocument,
} from '@/lib/billing/owned-doc-mail';
import { closeInvoiceCheckoutAfterOfflinePayment } from '@/lib/billing/record-offline-invoice-payment';
import {
  invoicePaymentReviewMessage,
  invoicePaymentReviewState,
} from '@/lib/billing/invoice-payment-review';
import { canVoidInvoiceRole, type CheckoutExpireClass } from '@/lib/billing/void-invoice';
import { lookupCurrentOrgMembership } from '@/lib/org-current-membership';
import { getOrgRole, ORG_ROLE_LOOKUP_ERROR, voidInvoiceRole } from '@/lib/org-role';

export const dynamic = 'force-dynamic';

const INVOICE_NOT_FOUND = 'Invoice not found.';
const SETTLE_FORBIDDEN = 'Only an organization admin can close an invoice payment link.';

export type SettleCheckoutDeps = {
  userClient?: SupabaseClient;
  adminClient?: SupabaseClient | null;
  expireCheckout?: (sessionId: string) => Promise<CheckoutExpireClass>;
  checkReview?: (invoiceId: string) => Promise<'clear' | 'needs_review' | 'unchecked'>;
};

/**
 * POST /api/billing/invoices/settle-checkout
 * Body: { invoice_id }
 * After an offline payment already stored on the invoice, expire an open
 * Checkout session whose amount is above the remaining balance and clear
 * payment_url.
 */
export async function POST(req: NextRequest) {
  return runSettleInvoiceCheckout(req);
}

export async function runSettleInvoiceCheckout(req: NextRequest, deps: SettleCheckoutDeps = {}) {
  try {
    const auth = req.headers.get('authorization') || '';
    const token = auth.replace(/^Bearer\s+/i, '').trim();
    if (!token) return NextResponse.json({ error: 'Sign in required' }, { status: 401 });

    let supabase: SupabaseClient;
    if (deps.userClient) {
      supabase = deps.userClient;
    } else {
      const url = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
      const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY;
      if (!url || !anon) return NextResponse.json({ error: 'Server misconfigured' }, { status: 500 });
      supabase = createClient(url, anon, {
        global: { headers: { Authorization: `Bearer ${token}` } },
        auth: { persistSession: false, autoRefreshToken: false },
      });
    }

    const {
      data: { user },
      error: userErr,
    } = await supabase.auth.getUser(token);
    if (userErr || !user) return NextResponse.json({ error: 'Invalid session' }, { status: 401 });

    const { data: prof, error: profileError } = await supabase
      .from('user_profiles')
      .select('organization_id')
      .eq('id', user.id)
      .maybeSingle();
    if (profileError) {
      return NextResponse.json({ error: ORG_ROLE_LOOKUP_ERROR }, { status: 503 });
    }
    const callerOrgId = prof?.organization_id ?? null;
    if (callerOrgId == null || String(callerOrgId).trim() === '') {
      return NextResponse.json({ error: INVOICE_NOT_FOUND }, { status: 404 });
    }
    const membership = await lookupCurrentOrgMembership(supabase, user.id, callerOrgId);
    if (!membership.ok) {
      return NextResponse.json({ error: membership.error }, { status: membership.status });
    }
    if (!membership.member) {
      return NextResponse.json({ error: INVOICE_NOT_FOUND }, { status: 404 });
    }

    const orgRole = await getOrgRole(supabase, user.id, callerOrgId);
    if (!orgRole.ok) {
      return NextResponse.json({ error: orgRole.error }, { status: orgRole.status });
    }
    if (!canVoidInvoiceRole(voidInvoiceRole(orgRole))) {
      return NextResponse.json({ error: SETTLE_FORBIDDEN }, { status: 403 });
    }

    const body = (await req.json().catch(() => ({}))) as { invoice_id?: unknown };
    const invoiceId = body.invoice_id;
    if (invoiceId == null || String(invoiceId).trim() === '') {
      return NextResponse.json({ error: 'Invoice id is required.' }, { status: 400 });
    }

    const admin =
      deps.adminClient !== undefined ? deps.adminClient : hasServiceRole() ? getSupabaseAdmin() : null;
    if (!admin) {
      return NextResponse.json({ error: 'Payment recording is unavailable.' }, { status: 503 });
    }

    const loaded = await loadOwnedDocument({
      userClient: supabase,
      adminClient: admin,
      table: 'service_invoices',
      id: invoiceId as string | number,
      callerOrgId,
      readNarrow: async (client) => (await loadInvoiceRow(client, invoiceId as string | number)).row,
      notFoundError: INVOICE_NOT_FOUND,
      serviceRoleAllowed: true,
    });
    if (!loaded.ok || !documentOwnedByOrganization(loaded.row, callerOrgId)) {
      return NextResponse.json({ error: INVOICE_NOT_FOUND }, { status: 404 });
    }

    const review = deps.checkReview
      ? await deps.checkReview(String(invoiceId))
      : await invoicePaymentReviewState(admin, invoiceId as string | number);
    const reviewMessage = invoicePaymentReviewMessage(review);
    if (reviewMessage) return NextResponse.json({ error: reviewMessage }, { status: 409 });

    const expire =
      deps.expireCheckout ??
      (async (sessionId: string) => (await expireCheckoutSession(sessionId)).classification);
    const closed = await closeInvoiceCheckoutAfterOfflinePayment({
      invoice: loaded.row as never,
      writer: admin as never,
      expireCheckout: expire,
    });
    if (!closed.ok) return NextResponse.json({ error: closed.error }, { status: closed.status });
    return NextResponse.json({ ok: true, settled: closed.closed, checkoutClosed: closed.closed });
  } catch {
    return NextResponse.json({ error: 'Could not close the payment link.' }, { status: 500 });
  }
}
