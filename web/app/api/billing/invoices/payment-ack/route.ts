import { NextRequest, NextResponse } from 'next/server';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { documentOwnedByOrganization, loadSenderCompany, storedCustomerEmail } from '@/lib/billing/owned-doc-mail';
import { buildOwnedInvoiceMessage } from '@/lib/billing/owned-doc-mail';
import {
  deliverInvoicePaymentAck,
  type PaymentAckSendResult,
} from '@/lib/billing/invoice-payment-ack-send';
import { serverPaymentAckEnv } from '@/lib/billing/invoice-payment-ack';
import { fetchDirectoryContactSources, pickCrmReachEmail } from '@/lib/customer-contacts';
import { loadOrgMoneyPrefs } from '@/lib/org-money';
import { resolveNumberingTimeZone } from '@/lib/org-timezone';

export const dynamic = 'force-dynamic';

const NOT_FOUND = 'Invoice not found.';
const CLAIM_MS = 15 * 60 * 1000;

type AckDeps = {
  userClient?: SupabaseClient;
  env?: Record<string, string | undefined>;
};

/**
 * POST /api/billing/invoices/payment-ack
 * Body: { invoice_id }
 * The body cannot choose the recipient, the HTML, or the allow flag.
 * The allow flag is read only from server env, and Netlify contexts never send.
 */
export async function POST(req: NextRequest) {
  return runPaymentAck(req);
}

export async function runPaymentAck(req: NextRequest, deps: AckDeps = {}) {
  try {
    const auth = req.headers.get('authorization') || '';
    const token = auth.replace(/^Bearer\s+/i, '').trim();
    if (!token) return NextResponse.json({ error: 'Sign in required' }, { status: 401 });

    const body = (await req.json().catch(() => ({}))) as { invoice_id?: unknown };
    const invoiceId = body.invoice_id;
    if (invoiceId == null || String(invoiceId).trim() === '') {
      return NextResponse.json({ error: 'Invoice id is required.' }, { status: 400 });
    }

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

    const { data: profile, error: profileError } = await supabase
      .from('user_profiles')
      .select('organization_id')
      .eq('id', user.id)
      .maybeSingle();
    if (profileError) return NextResponse.json({ error: 'Could not load your profile' }, { status: 503 });
    const callerOrgId = profile?.organization_id ?? null;

    const { data: row, error: loadError } = await supabase
      .from('service_invoices')
      .select('*')
      .eq('id', invoiceId as string | number)
      .maybeSingle();
    if (loadError || !row || !documentOwnedByOrganization(row, callerOrgId)) {
      return NextResponse.json({ error: NOT_FOUND }, { status: 404 });
    }

    const env = serverPaymentAckEnv(deps.env || process.env);
    // No fetch is passed. deliverInvoicePaymentAck then refuses the process
    // fetch, so preview, local, and production cannot post with the Resend key.
    const result = await deliverInvoicePaymentAck({
      row,
      env,
      recipient: await recipientOnFile(supabase, row),
      shopName: await shopName(supabase, callerOrgId),
      timeZone: (await resolveNumberingTimeZone(supabase, callerOrgId, { allowBrowser: false })).timeZone,
      moneyPrefs: callerOrgId != null ? await loadOrgMoneyPrefs(supabase, callerOrgId) : null,
      loadInvoiceHtml: async () => {
        if (!callerOrgId) return null;
        const company = await loadSenderCompany(supabase, callerOrgId);
        return buildOwnedInvoiceMessage({
          row,
          company,
          theme: null,
          paymentUrl: null,
          moneyPrefs: callerOrgId != null ? await loadOrgMoneyPrefs(supabase, callerOrgId) : null,
          timeZone: (await resolveNumberingTimeZone(supabase, callerOrgId, { allowBrowser: false })).timeZone,
        });
      },
      ...claimOps(supabase, invoiceId as string | number),
    });
    return NextResponse.json(result);
  } catch {
    const failed: PaymentAckSendResult = { emailSent: false, reason: 'send_failed' };
    return NextResponse.json(failed);
  }
}

async function recipientOnFile(
  supabase: SupabaseClient,
  row: Record<string, unknown>
): Promise<string | null> {
  const stored = storedCustomerEmail(row, 'invoice');
  const orgId = row.customer_organization_id;
  try {
    if (orgId != null && String(orgId).trim() !== '') {
      const sources = await fetchDirectoryContactSources(supabase, orgId as string | number);
      const picked = pickCrmReachEmail({
        directoryContacts: sources.directoryContacts,
        contactRows: sources.contactRows,
        officeEmail: sources.officeEmail,
        formEmail: stored,
      });
      if (picked.email) return picked.email;
    }
  } catch {
    /* use the address stored on the invoice */
  }
  return stored || null;
}

async function shopName(supabase: SupabaseClient, orgId: unknown): Promise<string> {
  if (orgId == null || String(orgId).trim() === '') return '';
  try {
    const company = await loadSenderCompany(supabase, orgId as string | number);
    return company.company_name || '';
  } catch {
    return '';
  }
}

function claimOps(supabase: SupabaseClient, invoiceId: string | number) {
  let claimId = '';
  return {
    async claim() {
      claimId = crypto.randomUUID();
      const now = new Date().toISOString();
      const { data, error } = await supabase
        .from('service_invoices')
        .update({ payment_ack_claim: claimId, payment_ack_claimed_at: now })
        .eq('id', invoiceId)
        .is('payment_ack_sent_at', null)
        .not('payment_ack_pending_at', 'is', null)
        .is('payment_ack_claim', null)
        .select('id')
        .maybeSingle();
      if (!error && data?.id != null) return true;
      const current = await supabase
        .from('service_invoices')
        .select('payment_ack_claim, payment_ack_claimed_at, payment_ack_sent_at')
        .eq('id', invoiceId)
        .maybeSingle();
      const held = current.data;
      if (!held || held.payment_ack_sent_at || !held.payment_ack_claim) return false;
      const claimedMs = Date.parse(String(held.payment_ack_claimed_at || ''));
      if (!Number.isFinite(claimedMs) || claimedMs >= Date.now() - CLAIM_MS) return false;
      const takeover = await supabase
        .from('service_invoices')
        .update({ payment_ack_claim: claimId, payment_ack_claimed_at: now })
        .eq('id', invoiceId)
        .eq('payment_ack_claim', held.payment_ack_claim)
        .is('payment_ack_sent_at', null)
        .select('id')
        .maybeSingle();
      return !takeover.error && takeover.data?.id != null;
    },
    async markSent(providerId: string | null) {
      void providerId;
      const { data, error } = await supabase
        .from('service_invoices')
        .update({
          payment_ack_sent_at: new Date().toISOString(),
          payment_ack_claim: null,
          payment_ack_claimed_at: null,
        })
        .eq('id', invoiceId)
        .eq('payment_ack_claim', claimId)
        .is('payment_ack_sent_at', null)
        .select('id')
        .maybeSingle();
      return !error && data?.id != null;
    },
    async releaseClaim() {
      if (!claimId) return;
      await supabase
        .from('service_invoices')
        .update({ payment_ack_claim: null, payment_ack_claimed_at: null })
        .eq('id', invoiceId)
        .eq('payment_ack_claim', claimId)
        .is('payment_ack_sent_at', null);
    },
  };
}
