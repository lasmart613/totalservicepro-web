import { NextRequest, NextResponse } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import { loadBillingCaller } from '@/lib/billing/billing-caller';
import {
  approvedTicketRefFromEstimate,
  callerRoleOnEstimateForMembership,
  customerOrgIdFromEstimate,
} from '@/lib/billing/approve-estimate';
import {
  applyEstimateCustomerAction,
  notifyShopOfCustomerAction,
  publicEstimatePayload,
  resolveOrgNotifyEmails,
} from '@/lib/billing/estimate-action';
import { isEstimateExpired, parseCustomerActionKind } from '@/lib/billing/save-helpers';
import { getSupabaseAdmin, hasServiceRole } from '@/lib/supabase/admin';
import { loadOrgMoneyPrefs } from '@/lib/org-money';
import { resolveNumberingTimeZone } from '@/lib/org-timezone';
import type { OrgMoneyPrefs } from '@/lib/money-format';
import { listCurrentMembershipOrgIds } from '@/lib/org-current-membership';

export const dynamic = 'force-dynamic';

type EstimateIdDeps = {
  userClient?: SupabaseClient;
  adminClient?: SupabaseClient | null;
  user?: { id: string; email?: string | null };
};

function parseEstimateId(raw: string): string | number | null {
  const id = String(raw || '').trim();
  if (!id || id === 'new') return null;
  return /^\d+$/.test(id) ? Number(id) : id;
}

const EST_SELECTS = [
  'id, created_by, organization_id, customer_name, customer_organization_id, total, estimate_data, estimate_number, status, customer_action, customer_action_at, customer_action_note, customer_action_token, approved_ticket_id, approved_ticket_number, device_model, services, issues, created_at',
  'id, created_by, organization_id, customer_name, customer_organization_id, total, estimate_data, estimate_number, status, customer_action, customer_action_at, customer_action_note, customer_action_token, device_model, created_at',
  'id, created_by, organization_id, customer_name, customer_organization_id, total, estimate_data, estimate_number, status, created_at',
];

async function loadEstimate(
  client: SupabaseClient,
  estimateId: string | number
): Promise<any | null> {
  for (const cols of EST_SELECTS) {
    const { data, error } = await client.from('service_estimates').select(cols).eq('id', estimateId).maybeSingle();
    if (!error && data) return data;
    if (error && !/column|schema cache|does not exist/i.test(error.message || '')) break;
  }
  return null;
}

async function callerContext(req: NextRequest, deps: EstimateIdDeps) {
  if (deps.userClient && deps.user) {
    return { user: deps.user, supabase: deps.userClient };
  }
  const auth = await loadBillingCaller(req);
  if ('error' in auth) return auth;
  return { user: auth.user, supabase: auth.supabase };
}

function viewerPayload(
  estimate: any,
  companyName: string,
  role: 'shop' | 'customer',
  money?: OrgMoneyPrefs | null,
  timeZone?: string | null
) {
  const ticket = approvedTicketRefFromEstimate(estimate);
  return {
    role,
    estimate: {
      ...publicEstimatePayload(estimate, companyName, money),
      timeZone: timeZone || null,
      estimateId: estimate.id,
      customerOrgLinked: customerOrgIdFromEstimate(estimate) != null,
    },
    request: ticket.id || ticket.number
      ? { id: ticket.id, number: ticket.number }
      : null,
  };
}

async function resolveAdmin(deps: EstimateIdDeps): Promise<SupabaseClient | null> {
  if (deps.adminClient !== undefined) return deps.adminClient;
  if (!hasServiceRole()) return null;
  return getSupabaseAdmin();
}

/**
 * GET /api/billing/estimates/:id
 * Signed-in shop member or clinic customer can read the estimate.
 */
export async function GET(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> | { id: string } }
) {
  return runEstimateGet(req, ctx);
}

export async function runEstimateGet(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> | { id: string } },
  deps: EstimateIdDeps = {}
) {
  try {
    const raw = await Promise.resolve(ctx.params);
    const estimateId = parseEstimateId(raw?.id);
    if (estimateId == null) {
      return NextResponse.json({ error: 'Invalid estimate' }, { status: 400 });
    }

    const ctxAuth = await callerContext(req, deps);
    if ('error' in ctxAuth) return ctxAuth.error;

    const admin = await resolveAdmin(deps);
    if (!admin) {
      return NextResponse.json({ error: 'This page is temporarily unavailable.' }, { status: 503 });
    }

    const memberships = await listCurrentMembershipOrgIds(ctxAuth.supabase, ctxAuth.user.id);
    if (!memberships.ok) {
      return NextResponse.json({ error: memberships.error }, { status: memberships.status });
    }

    const est = await loadEstimate(admin, estimateId);
    if (!est) return NextResponse.json({ error: 'Estimate not found' }, { status: 404 });

    const role = callerRoleOnEstimateForMembership(est, {
      membershipOrgIds: memberships.orgIds,
      email: ctxAuth.user.email,
    });
    if (!role) {
      return NextResponse.json(
        { error: 'Sign in as the clinic this estimate was written for.' },
        { status: 403 }
      );
    }

    const { companyName } = await resolveOrgNotifyEmails(admin, est);
    const moneyPrefs = await loadOrgMoneyPrefs(admin, est.organization_id);
    const zone = await resolveNumberingTimeZone(admin, est.organization_id, { allowBrowser: false });
    return NextResponse.json(viewerPayload(est, companyName, role, moneyPrefs, zone.timeZone));
  } catch (e: any) {
    console.error('estimate GET', e);
    return NextResponse.json({ error: e?.message || 'Server error' }, { status: 500 });
  }
}

/**
 * POST /api/billing/estimates/:id
 * Body: { action: 'approve' | 'reject' | 'modify', note? }
 * Approve is clinic-only and creates one unscheduled shop-owned ticket.
 */
export async function POST(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> | { id: string } }
) {
  return runEstimatePost(req, ctx);
}

export async function runEstimatePost(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> | { id: string } },
  deps: EstimateIdDeps = {}
) {
  try {
    const raw = await Promise.resolve(ctx.params);
    const estimateId = parseEstimateId(raw?.id);
    if (estimateId == null) {
      return NextResponse.json({ error: 'Invalid estimate' }, { status: 400 });
    }

    const ctxAuth = await callerContext(req, deps);
    if ('error' in ctxAuth) return ctxAuth.error;

    const admin = await resolveAdmin(deps);
    if (!admin) {
      return NextResponse.json({ error: 'This page is temporarily unavailable.' }, { status: 503 });
    }

    const body = await req.json().catch(() => ({}));
    const action = parseCustomerActionKind(body.action);
    if (!action) {
      return NextResponse.json({ error: 'Unknown action' }, { status: 400 });
    }

    const memberships = await listCurrentMembershipOrgIds(ctxAuth.supabase, ctxAuth.user.id);
    if (!memberships.ok) {
      return NextResponse.json({ error: memberships.error }, { status: memberships.status });
    }

    const est = await loadEstimate(admin, estimateId);
    if (!est) return NextResponse.json({ error: 'Estimate not found' }, { status: 404 });

    const role = callerRoleOnEstimateForMembership(est, {
      membershipOrgIds: memberships.orgIds,
      email: ctxAuth.user.email,
    });
    if (action === 'approved' && role !== 'customer') {
      return NextResponse.json(
        { error: 'Sign in as the clinic this estimate was written for to approve it.' },
        { status: 403 }
      );
    }
    if (!role) {
      return NextResponse.json(
        { error: 'Sign in as the clinic this estimate was written for.' },
        { status: 403 }
      );
    }

    const { companyName } = await resolveOrgNotifyEmails(admin, est);
    const moneyPrefs = await loadOrgMoneyPrefs(admin, est.organization_id);
    const zone = await resolveNumberingTimeZone(admin, est.organization_id, { allowBrowser: false });
    const payload = { ...publicEstimatePayload(est, companyName, moneyPrefs), timeZone: zone.timeZone };

    if (payload.expired || isEstimateExpired(est)) {
      return NextResponse.json(
        {
          error: 'This estimate has expired. Please contact the company to request an updated quote.',
          estimate: { ...payload, estimateId: est.id },
          expired: true,
        },
        { status: 409 }
      );
    }

    const note = String(body.note || '').trim() || null;
    const result = await applyEstimateCustomerAction(admin, est, action, note);
    if (!result.already) {
      await notifyShopOfCustomerAction(admin, est, result.action, note);
    }
    const created = result.ticket;
    const existing = approvedTicketRefFromEstimate(est);
    const request = created
      ? { id: created.id, number: created.ticket_number }
      : existing.id || existing.number
        ? { id: existing.id, number: existing.number }
        : null;
    return NextResponse.json({
      ok: true,
      already: result.already,
      conflict: result.conflict,
      action: result.action,
      estimate: {
        ...payload,
        estimateId: est.id,
        customerAction: result.action,
        customerActionAt: result.already ? payload.customerActionAt : new Date().toISOString(),
        customerActionNote:
          result.action === 'changes_requested' ? note || payload.customerActionNote : payload.customerActionNote,
      },
      request,
      companyName,
    });
  } catch (e: any) {
    console.error('estimate POST', e);
    return NextResponse.json({ error: e?.message || 'Server error' }, { status: 500 });
  }
}
