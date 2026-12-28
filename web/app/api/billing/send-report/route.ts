import { NextRequest, NextResponse } from 'next/server';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { getSupabaseAdmin, hasServiceRole } from '@/lib/supabase/admin';
import { publicSiteOrigin, wrapCustomerFacingDocumentEmail } from '@/lib/customer-invite';
import { fetchDirectoryContactSources, pickCrmReachEmail } from '@/lib/customer-contacts';
import { getCompanyTheme } from '@/lib/company-theme';
import {
  buildOwnedReportMessage,
  documentAccountLinks,
  documentCustomerOrgId,
  documentOwnedByOrganization,
  loadOwnedDocument,
  loadSenderCompany,
  ownedDocumentSubject,
  ownedSendRequest,
  resendMessage,
  resolveOwnedRecipient,
  sanitizeMailResponse,
  senderCompanyFromOrg,
  storedCustomerEmail,
} from '@/lib/billing/owned-doc-mail';
import {
  releaseDocumentSendSlot,
  takeDocumentSendSlot,
  type HeldDocumentSendSlot,
} from '@/lib/billing/send-rate-limit';
import { postResendEmail } from '@/lib/mail/outgoing-mail';
import { ccBesidesRecipient, parseDocumentCc } from '@/lib/billing/document-cc';
import { lookupCurrentOrgMembership } from '@/lib/org-current-membership';

/** Same body for a missing report and a report owned by another shop. */
const REPORT_NOT_FOUND = 'Service report not found.';

type SendReportDeps = {
  userClient?: SupabaseClient;
  adminClient?: SupabaseClient | null;
};

const REPORT_SELECTS = [
  'id, created_by, organization_id, customer_name, customer_organization_id, customer_email, report_number, status',
  'id, created_by, organization_id, customer_name, customer_email, report_number, status',
];

/**
 * POST /api/billing/send-report
 * Body: { report_id }
 * Mail is sent only for a service report the caller's organization owns.
 * The HTML and recipient come from that report. The body cannot supply them.
 * No customer-invite claim token is minted.
 */
export async function POST(req: NextRequest) {
  return runSendReport(req);
}

export async function runSendReport(req: NextRequest, deps: SendReportDeps = {}) {
  let heldSlot: HeldDocumentSendSlot | null = null;
  let limitClient: SupabaseClient | null = null;
  try {
    const auth = req.headers.get('authorization') || '';
    const token = auth.replace(/^Bearer\s+/i, '').trim();
    if (!token) return respond({ error: 'Sign in required' }, 401);

    let supabase: SupabaseClient;
    if (deps.userClient) {
      supabase = deps.userClient;
    } else {
      const url = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
      const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY;
      if (!url || !anon) return respond({ error: 'Server misconfigured' }, 500);

      supabase = createClient(url, anon, {
        global: { headers: { Authorization: `Bearer ${token}` } },
        auth: { persistSession: false, autoRefreshToken: false },
      });
    }

    const {
      data: { user },
      error: userErr,
    } = await supabase.auth.getUser(token);
    if (userErr || !user) return respond({ error: 'Invalid session' }, 401);

    let callerOrgId: string | number | null = null;
    try {
      const { data: prof } = await supabase
        .from('user_profiles')
        .select('organization_id')
        .eq('id', user.id)
        .maybeSingle();
      callerOrgId = prof?.organization_id ?? null;
    } catch {
      callerOrgId = null;
    }

    const raw = await req.json().catch(() => ({}));
    const request = ownedSendRequest(raw, 'report_id');
    const ccParsed = parseDocumentCc(raw);
    const reportId = request.documentId;
    if (reportId == null) return respond({ error: 'Service report id is required.' }, 400);

    const admin: SupabaseClient | null =
      deps.adminClient !== undefined ? deps.adminClient : hasServiceRole() ? getSupabaseAdmin() : null;
    limitClient = admin;

    if (callerOrgId == null || String(callerOrgId).trim() === '') {
      return respond({ error: REPORT_NOT_FOUND }, 404);
    }
    const membership = await lookupCurrentOrgMembership(supabase, user.id, callerOrgId);
    if (!membership.ok) return respond({ error: membership.error }, membership.status);
    if (!membership.member) return respond({ error: REPORT_NOT_FOUND }, 404);

    const loaded = await loadOwnedDocument({
      userClient: supabase,
      adminClient: admin,
      table: 'service_reports',
      id: reportId,
      callerOrgId,
      narrowSelects: REPORT_SELECTS,
      notFoundError: REPORT_NOT_FOUND,
      serviceRoleAllowed: true,
    });
    if (!loaded.ok || !documentOwnedByOrganization(loaded.row, callerOrgId)) {
      return respond({ error: REPORT_NOT_FOUND }, 404);
    }
    const report = loaded.row;

    let crm: { email: string; source: 'crm_org' | 'crm_contact' | 'form' | 'none' } | null = null;
    const custOrgId = documentCustomerOrgId(report);
    if (custOrgId) {
      try {
        const sources = await fetchDirectoryContactSources(supabase, custOrgId);
        crm = pickCrmReachEmail({
          directoryContacts: sources.directoryContacts,
          contactRows: sources.contactRows,
          officeEmail: sources.officeEmail,
        });
      } catch {
        crm = null;
      }
    }
    const recipient = resolveOwnedRecipient({
      crm,
      storedEmail: storedCustomerEmail(report, 'report'),
    });
    if (!recipient.email) {
      return respond(
        {
          error:
            'No email on file for this customer. Add an email on the customer/clinic profile or the service report.',
        },
        400
      );
    }
    if (!ccParsed.ok) return respond({ error: ccParsed.error }, 400);
    const ccForSend = ccBesidesRecipient(ccParsed.emails, recipient.email);

    const resendKey = process.env.RESEND_API_KEY;
    if (!resendKey) {
      return respond(
        {
          ok: false,
          emailSent: false,
          error:
            'Email delivery is not configured (RESEND_API_KEY). Use the device email app with the address on file.',
          needsConfig: true,
        },
        503
      );
    }

    const sendLimit = await takeDocumentSendSlot({
      organizationId: callerOrgId,
      documentId: reportId,
      documentType: 'report',
      client: limitClient,
    });
    if (!sendLimit.ok) {
      if (sendLimit.scope === 'unavailable') {
        return respond({ error: sendLimit.message, emailSent: false }, 503);
      }
      return respond({ error: sendLimit.message, rateLimited: true }, 429);
    }
    heldSlot = {
      organizationId: callerOrgId,
      documentId: reportId,
      stamp: sendLimit.stamp,
      slotId: sendLimit.slotId,
      backend: sendLimit.backend,
    };

    const techName = await readTechName(supabase, user.id);
    const company =
      callerOrgId != null
        ? await loadSenderCompany(supabase, callerOrgId, techName)
        : senderCompanyFromOrg(null, techName);
    const theme = callerOrgId != null ? await getCompanyTheme(callerOrgId, supabase) : null;
    const subject = ownedDocumentSubject('report', report.report_number, company.company_name, request.locale);
    const html = buildOwnedReportMessage(report, theme, request.locale);
    const { signupUrl, loginUrl } = documentAccountLinks(publicSiteOrigin(req));
    const wrapped = wrapCustomerFacingDocumentEmail({
      subject,
      documentHtml: html,
      signupUrl,
      loginUrl,
      companyName: String(report.customer_name || '').trim(),
      theme,
      locale: request.locale,
    });

    const from =
      process.env.NOTIFY_FROM_EMAIL ||
      process.env.RESEND_FROM ||
      'Total Service Pro <contact@medicalrepairnetwork.com>';

    const rr = await postResendEmail({
      apiKey: resendKey,
      message: resendMessage({
        from,
        to: recipient.email,
        subject,
        html: wrapped,
        replyTo: company.email,
        cc: ccForSend,
      }),
    });

    const result = await rr.json().catch(() => ({}));
    if (!rr.ok) {
      console.error('Resend service-report send failed', result);
      if (heldSlot) {
        await releaseDocumentSendSlot({ ...heldSlot, documentType: 'report', client: limitClient });
        heldSlot = null;
      }
      const msg = result?.message || `Email provider error (${rr.status})`;
      const friendly =
        /verify a domain|own email address|testing emails|not verified/i.test(msg)
          ? `${msg} — Verify medicalrepairnetwork.com DNS in Resend before sending to customers.`
          : msg;
      return respond({ ok: false, emailSent: false, error: friendly }, 502, [recipient.email]);
    }

    heldSlot = null;
    return respond(
      {
        ok: true,
        emailSent: true,
        id: result?.id || null,
        to: recipient.email,
        ...(ccForSend.length ? { cc: ccForSend } : {}),
        emailSource: recipient.source,
        reportId,
      },
      200,
      [recipient.email, ...ccForSend]
    );
  } catch (e: any) {
    if (heldSlot) {
      await releaseDocumentSendSlot({ ...heldSlot, documentType: 'report', client: limitClient });
    }
    console.error('send-report', e);
    return respond({ error: e?.message || 'Server error' }, 500);
  }
}

function respond(body: Record<string, unknown>, status = 200, allowedEmails: string[] = []) {
  return NextResponse.json(sanitizeMailResponse(body, allowedEmails), { status });
}

async function readTechName(supabase: SupabaseClient, userId: string): Promise<string> {
  try {
    const { data } = await supabase
      .from('user_profiles')
      .select('first_name, last_name')
      .eq('id', userId)
      .maybeSingle();
    return [data?.first_name, data?.last_name].filter(Boolean).join(' ');
  } catch {
    return '';
  }
}
