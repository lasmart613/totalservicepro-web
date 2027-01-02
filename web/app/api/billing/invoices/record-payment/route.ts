import { NextRequest, NextResponse } from 'next/server';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { getSupabaseAdmin, hasServiceRole } from '@/lib/supabase/admin';
import { loadInvoiceRow } from '@/lib/billing/invoice-row-load';
import { expireCheckoutSession } from '@/lib/billing/stripe-pay';
import {
  documentOwnedByOrganization,
  loadOwnedDocument,
} from '@/lib/billing/owned-doc-mail';
import { recordOfflineInvoicePayment } from '@/lib/billing/record-offline-invoice-payment';
import { lookupCurrentOrgMembership } from '@/lib/org-current-membership';
import { ORG_ROLE_LOOKUP_ERROR } from '@/lib/org-role';
import type { CheckoutExpireClass } from '@/lib/billing/void-invoice';

export const dynamic = 'force-dynamic';

const INVOICE_NOT_FOUND = 'Invoice not found.';

export type RecordPaymentDeps = {
  userClient?: SupabaseClient;
  adminClient?: SupabaseClient | null;
  expireCheckout?: (sessionId: string) => Promise<CheckoutExpireClass>;
};

/**
 * POST /api/billing/invoices/record-payment
 * Body: { invoice_id, amount, method }
 * Records a cash, check, or other offline payment. A full payment expires
 * any open Checkout session and clears payment_url.
 */
export async function POST(req: NextRequest) {
  return runRecordOfflinePayment(req);
}

export async function runRecordOfflinePayment(req: NextRequest, deps: RecordPaymentDeps = {}) {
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

    const body = (await req.json().catch(() => ({}))) as {
      invoice_id?: unknown;
      amount?: unknown;
      method?: unknown;
    };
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

    const writer = admin ?? supabase;
    const expire =
      deps.expireCheckout ??
      (async (sessionId: string) => (await expireCheckoutSession(sessionId)).classification);
    const result = await recordOfflineInvoicePayment({
      invoice: loaded.row as never,
      addAmount: Number(body.amount) || 0,
      method: String(body.method || ''),
      writer: writer as never,
      expireCheckout: expire,
    });
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: 400 });
    return NextResponse.json({
      ok: true,
      status: result.status,
      amount_paid: result.amount_paid,
    });
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : 'Could not record payment';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
