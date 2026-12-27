import { NextRequest, NextResponse } from 'next/server';
import { postResendEmail } from '@/lib/mail/outgoing-mail';
import { createClient } from '@supabase/supabase-js';
import { getSupabaseAdmin, hasServiceRole } from '@/lib/supabase/admin';
import { clinicLeadClientIp } from '@/lib/clinic-lead-confirmation';
import {
  classifyProductIssueRequest,
  isMissingProductIssueSourceColumn,
  parseProductIssueSource,
  productIssuePreflight,
  productIssueRequestOrigin,
  productIssueVaryHeader,
} from '@/lib/product-issue-cors';
import {
  parseProductIssue,
  planProductIssueMail,
  productIssueConfirmationHtml,
  productIssueConfirmationSubject,
  productIssueConfirmationText,
  productIssueHtml,
  productIssueSubject,
  productIssueText,
  productIssuesFromAddress,
  PRODUCT_ISSUE_CONFIRM_REPLY_TO,
  PRODUCT_ISSUE_LATER_MESSAGE,
  PRODUCT_ISSUE_UNEXPECTED_ERROR,
} from '@/lib/product-issues';

export const dynamic = 'force-dynamic';

const recentByIp = new Map<string, number[]>();
const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_MAX = 6;

// Netlify's client IP first, else the last (proxy-appended) XFF hop.
function clientIp(req: NextRequest): string {
  return clinicLeadClientIp((name) => req.headers.get(name));
}

function rateLimited(ip: string): boolean {
  const now = Date.now();
  const prev = (recentByIp.get(ip) || []).filter((t) => now - t < RATE_WINDOW_MS);
  if (prev.length >= RATE_MAX) {
    recentByIp.set(ip, prev);
    return true;
  }
  prev.push(now);
  recentByIp.set(ip, prev);
  return false;
}

async function optionalCaller(req: NextRequest): Promise<{
  userId?: string;
  email?: string | null;
}> {
  const auth = req.headers.get('authorization') || '';
  const token = auth.replace(/^Bearer\s+/i, '').trim();
  if (!token) return {};
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
  const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY;
  if (!url || !anon) return {};
  try {
    const supabase = createClient(url, anon, {
      global: { headers: { Authorization: `Bearer ${token}` } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const {
      data: { user },
    } = await supabase.auth.getUser(token);
    if (!user) return {};
    return { userId: user.id, email: user.email || null };
  } catch {
    return {};
  }
}

async function sendResendEmail(opts: {
  to: string[];
  subject: string;
  html: string;
  text: string;
  replyTo?: string;
}): Promise<{ ok: boolean; error?: string }> {
  const key = process.env.RESEND_API_KEY;
  if (!key) return { ok: false, error: 'RESEND_API_KEY not configured' };
  const to = opts.to.filter(Boolean);
  if (!to.length) return { ok: false, error: 'No recipients' };
  const from = productIssuesFromAddress();
  const body: Record<string, unknown> = {
    from,
    to,
    subject: opts.subject,
    html: opts.html,
    text: opts.text,
  };
  if (opts.replyTo) body.reply_to = opts.replyTo;
  const rr = await postResendEmail({ apiKey: key, message: body });
  if (!rr.ok) {
    const result = await rr.json().catch(() => ({}));
    return { ok: false, error: result?.message || `Email provider error (${rr.status})` };
  }
  return { ok: true };
}

async function confirmationAlreadySent(opts: {
  email: string;
  whatHappened: string;
}): Promise<boolean> {
  if (!hasServiceRole()) return false;
  try {
    const admin = getSupabaseAdmin();
    const { data, error } = await admin
      .from('product_issue_reports')
      .select('id')
      .eq('reporter_email', opts.email)
      .eq('what_happened', opts.whatHappened)
      .eq('confirmation_sent', true)
      .limit(1);
    if (error) {
      console.error('[product-issues] confirmation lookup', error.message);
      return false;
    }
    return Array.isArray(data) && data.length > 0;
  } catch (err) {
    console.error('[product-issues] confirmation lookup', err);
    return false;
  }
}

/**
 * OPTIONS /api/product-issues
 * Preflight for medicalrepairnetwork.com and its Netlify previews.
 * Other origins get 204 with no Access-Control-Allow-Origin.
 */
function withOriginVary(res: NextResponse): NextResponse {
  res.headers.set('Vary', productIssueVaryHeader(res.headers.get('Vary')));
  return res;
}

export function OPTIONS(req: NextRequest) {
  const preflight = productIssuePreflight(req.headers.get('origin'));
  return withOriginVary(new NextResponse(null, { status: preflight.status, headers: preflight.headers }));
}

/**
 * POST /api/product-issues
 * Short tester report. Delivers to the product inbox and QA, then sends one
 * confirmation to the reporter when we have a valid address.
 * Any cross-origin request ignores Authorization and stays anonymous.
 * Same-origin requests, and requests with no Origin, still use the session.
 * An allowlisted Origin is recorded as medicalrepairnetwork. The JSON source
 * field cannot override that.
 */
export async function POST(req: NextRequest) {
  const requestClass = classifyProductIssueRequest({
    originHeader: req.headers.get('origin'),
    requestOrigin: productIssueRequestOrigin({
      forwardedHost: req.headers.get('x-forwarded-host'),
      host: req.headers.get('host'),
      forwardedProto: req.headers.get('x-forwarded-proto'),
      fallbackOrigin: req.nextUrl.origin,
    }),
  });
  const json = (body: unknown, status = 200) => {
    const res = requestClass.corsHeaders
      ? NextResponse.json(body, { status, headers: requestClass.corsHeaders })
      : NextResponse.json(body, { status });
    return withOriginVary(res);
  };

  try {
    if (rateLimited(clientIp(req))) {
      return json(
        { error: 'Too many reports from this network. Try again in a few minutes.' },
        429
      );
    }

    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const parsed = parseProductIssue({
      whatHappened: body.whatHappened ?? body.what_happened ?? body.description,
      pageUrl: body.pageUrl ?? body.page_url ?? body.url,
      userAgent: body.userAgent ?? body.user_agent,
    });
    if (!parsed.ok) {
      return json({ error: parsed.error }, 400);
    }
    const sourceField = parseProductIssueSource(body.source);
    if (!sourceField.ok) {
      return json({ error: sourceField.error }, 400);
    }

    // A cross-origin browser must not attach a RepairPlanet session.
    const caller: { userId?: string; email?: string | null } = requestClass.crossOrigin
      ? {}
      : await optionalCaller(req);
    const planned = planProductIssueMail({
      sessionEmail: caller.email,
      submittedEmail: body.email ?? body.reporterEmail ?? body.reporter_email,
    });
    if (!planned.ok) {
      return json({ error: planned.error }, 400);
    }
    const alreadySent = planned.plan.reporterEmail
      ? await confirmationAlreadySent({
          email: planned.plan.reporterEmail,
          whatHappened: parsed.report.whatHappened,
        })
      : false;
    const plan = {
      ...planned.plan,
      confirmationTo: alreadySent ? null : planned.plan.confirmationTo,
    };

    const subject = productIssueSubject(parsed.report);
    const text = productIssueText({
      report: parsed.report,
      reporterEmail: plan.reporterEmail,
      reporterUserId: caller.userId,
      confirmationSent: !!plan.confirmationTo,
      source: requestClass.source,
      sourceOrigin: requestClass.sourceOrigin,
    });
    const html = productIssueHtml({
      report: parsed.report,
      reporterEmail: plan.reporterEmail,
      reporterUserId: caller.userId,
      confirmationSent: !!plan.confirmationTo,
      source: requestClass.source,
      sourceOrigin: requestClass.sourceOrigin,
    });

    let stored = false;
    let storedId: string | null = null;
    if (hasServiceRole()) {
      try {
        const admin = getSupabaseAdmin();
        const row: Record<string, unknown> = {
          what_happened: parsed.report.whatHappened,
          page_url: parsed.report.pageUrl || null,
          user_agent: parsed.report.userAgent || null,
          reporter_user_id: caller.userId || null,
          reporter_email: plan.reporterEmail || null,
          confirmation_sent: false,
          source: requestClass.source,
        };
        let { data, error } = await admin
          .from('product_issue_reports')
          .insert(row)
          .select('id')
          .maybeSingle();
        if (error && isMissingProductIssueSourceColumn(error)) {
          console.warn('[product-issues] source column missing; storing without it');
          delete row.source;
          ({ data, error } = await admin
            .from('product_issue_reports')
            .insert(row)
            .select('id')
            .maybeSingle());
        }
        if (!error) {
          stored = true;
          storedId = data?.id ? String(data.id) : null;
        } else {
          console.error('[product-issues] persist', error.message);
        }
      } catch (e) {
        console.error('[product-issues] persist', e);
      }
    }

    const delivered = await sendResendEmail({
      to: plan.teamRecipients,
      subject,
      html,
      text,
    });
    if (delivered.ok && stored && storedId && hasServiceRole()) {
      try {
        await getSupabaseAdmin()
          .from('product_issue_reports')
          .update({ delivered_to_inbox: true })
          .eq('id', storedId);
      } catch {
        /* ignore */
      }
    }

    if (!delivered.ok && !stored) {
      console.error('[product-issues] undelivered', {
        pageUrl: parsed.report.pageUrl,
        what: parsed.report.whatHappened.slice(0, 200),
        inboxError: delivered.error,
      });
      return json({ error: PRODUCT_ISSUE_LATER_MESSAGE }, 503);
    }

    let confirmed = false;
    if (plan.confirmationTo) {
      const confirm = await sendResendEmail({
        to: [plan.confirmationTo],
        subject: productIssueConfirmationSubject(),
        html: productIssueConfirmationHtml(),
        text: productIssueConfirmationText(),
        replyTo: PRODUCT_ISSUE_CONFIRM_REPLY_TO,
      });
      confirmed = confirm.ok;
      if (!confirm.ok) {
        console.error('[product-issues] confirmation', confirm.error);
      } else if (stored && storedId && hasServiceRole()) {
        try {
          await getSupabaseAdmin()
            .from('product_issue_reports')
            .update({ confirmation_sent: true })
            .eq('id', storedId);
        } catch {
          /* ignore */
        }
      }
    }

    console.info('[product-issues] accepted', {
      stored,
      emailed: delivered.ok,
      confirmed,
      source: requestClass.source,
      pageUrl: parsed.report.pageUrl,
    });

    return json({
      ok: true,
      stored,
      emailed: delivered.ok,
      confirmed,
      message: plan.confirmationTo
        ? 'Thanks — the Total Service Pro team has your report. We emailed you a confirmation.'
        : 'Thanks — the Total Service Pro team has your report.',
    });
  } catch (e: unknown) {
    console.error('[product-issues]', e);
    return json({ error: PRODUCT_ISSUE_UNEXPECTED_ERROR }, 500);
  }
}
