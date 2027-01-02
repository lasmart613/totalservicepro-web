import { NextRequest, NextResponse } from 'next/server';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { getSupabaseAdmin, hasServiceRole } from '@/lib/supabase/admin';
import { loadInvoiceRow } from '@/lib/billing/invoice-row-load';
import { expireCheckoutSession } from '@/lib/billing/stripe-pay';
import {
  documentOwnedByOrganization,
  loadOwnedDocument,
} from '@/lib/billing/owned-doc-mail';
import { closeSettledInvoiceCheckout } from '@/lib/billing/record-offline-invoice-payment';
import { invoiceSettledByAmounts } from '@/lib/billing/invoice-pay-status';
import { lookupCurrentOrgMembership } from '@/lib/org-current-membership';
import { ORG_ROLE_LOOKUP_ERROR } from '@/lib/org-role';
import type { CheckoutExpireClass } from '@/lib/billing/void-invoice';

export const dynamic = 'force-dynamic';

const INVOICE_NOT_FOUND = 'Invoice not found.';

export type SettleCheckoutDeps = {
  userClient?: SupabaseClient;
  adminClient?: SupabaseClient | null;
  expireCheckout?: (sessionId: string) => Promise<CheckoutExpireClass>;
};

/**
 * POST /api/billing/invoices/settle-checkout
 * Body: { invoice_id }
 * After an offline payment already stored on the invoice, expire any open
 * Checkout session and clear payment_url when the remaining balance is gone.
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

    const body = (await req.json().catch(() => ({}))) as { invoice_id?: unknown };
    const invoiceId = body.invoice_id;
    if (invoiceId == null || String(invoiceId).trim() === '') {
      return NextResponse.json({ error: 'Invoice id is required.' }, { status: 400 });
    }

    const admin =
      deps.adminClient !== undefined ? deps.adminClient : hasServiceRole() ? getSupabaseAdmin() : null;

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

    if (!invoiceSettledByAmounts(loaded.row as { amount_paid?: unknown; total?: unknown })) {
      return NextResponse.json({ ok: true, settled: false });
    }

    const writer = admin ?? supabase;
    const expire =
      deps.expireCheckout ??
      (async (sessionId: string) => (await expireCheckoutSession(sessionId)).classification);
    const closed = await closeSettledInvoiceCheckout({
      invoice: loaded.row as never,
      writer: writer as never,
      expireCheckout: expire,
    });
    return NextResponse.json({ ok: true, settled: true, checkoutClosed: closed.closed });
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : 'Could not close the payment link.';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
