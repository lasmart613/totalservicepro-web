import { NextRequest, NextResponse } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import { loadBillingCaller } from '@/lib/billing/billing-caller';
import { callerRoleOnEstimateForMembership, isEstimateCustomer } from '@/lib/billing/approve-estimate';
import { publicEstimatePayload, resolveOrgNotifyEmails } from '@/lib/billing/estimate-action';
import { isEstimateAwaitingCustomerAction } from '@/lib/billing/save-helpers';
import { loadOrgMoneyPrefs } from '@/lib/org-money';
import { resolveNumberingTimeZone } from '@/lib/org-timezone';
import { getSupabaseAdmin, hasServiceRole } from '@/lib/supabase/admin';
import {
  listCurrentMembershipOrgIds,
  MEMBERSHIP_LOOKUP_ERROR,
  membershipIncludesOrg,
} from '@/lib/org-current-membership';

export const dynamic = 'force-dynamic';

const EST_SELECTS = [
  'id, created_by, organization_id, customer_name, customer_organization_id, total, estimate_data, estimate_number, status, customer_action, customer_action_at, customer_action_note, customer_action_token, approved_ticket_id, approved_ticket_number, device_model, created_at',
  'id, created_by, organization_id, customer_name, customer_organization_id, total, estimate_data, estimate_number, status, customer_action, customer_action_at, customer_action_note, created_at',
  'id, created_by, organization_id, customer_name, customer_organization_id, total, estimate_data, estimate_number, status, created_at',
];

type EstimatesListDeps = {
  userClient?: SupabaseClient;
  adminClient?: SupabaseClient | null;
  user?: { id: string; email?: string | null };
};

function mergeRows(batches: any[][]): any[] {
  const seen: Record<string, boolean> = {};
  const out: any[] = [];
  for (const batch of batches) {
    for (const row of batch || []) {
      if (!row || row.id == null) continue;
      const k = String(row.id);
      if (seen[k]) continue;
      seen[k] = true;
      out.push(row);
    }
  }
  out.sort(
    (a, b) => new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime()
  );
  return out;
}

async function selectEstimates(
  client: SupabaseClient,
  build: (q: any) => any
): Promise<any[]> {
  for (const cols of EST_SELECTS) {
    const { data, error } = await build(client.from('service_estimates').select(cols));
    if (!error) return data || [];
    if (!/column|schema cache|does not exist/i.test(error.message || '')) break;
  }
  return [];
}

/**
 * GET /api/billing/estimates
 * Clinic inbox: estimates addressed to a customer org the caller currently
 * belongs to, or to the signed-in customer email.
 */
export async function GET(req: NextRequest) {
  return runEstimatesList(req);
}

export async function runEstimatesList(req: NextRequest, deps: EstimatesListDeps = {}) {
  try {
    let user: { id: string; email?: string | null };
    let supabase: SupabaseClient;
    if (deps.userClient && deps.user) {
      user = deps.user;
      supabase = deps.userClient;
    } else {
      const auth = await loadBillingCaller(req);
      if ('error' in auth) return auth.error;
      user = auth.user;
      supabase = auth.supabase;
    }

    const admin =
      deps.adminClient !== undefined
        ? deps.adminClient
        : hasServiceRole()
          ? getSupabaseAdmin()
          : null;
    if (!admin) {
      return NextResponse.json({ error: 'This page is temporarily unavailable.' }, { status: 503 });
    }

    const memberships = await listCurrentMembershipOrgIds(supabase, user.id);
    if (!memberships.ok) {
      return NextResponse.json({ error: memberships.error }, { status: memberships.status });
    }

    let profileOrgId: string | number | null = null;
    try {
      const { data: prof, error: profileError } = await supabase
        .from('user_profiles')
        .select('organization_id')
        .eq('id', user.id)
        .maybeSingle();
      if (profileError) {
        return NextResponse.json({ error: MEMBERSHIP_LOOKUP_ERROR }, { status: 503 });
      }
      profileOrgId = prof?.organization_id ?? null;
    } catch {
      return NextResponse.json({ error: MEMBERSHIP_LOOKUP_ERROR }, { status: 503 });
    }

    const email = String(user.email || '').trim().toLowerCase();
    const batches: any[][] = [];

    // Active org is used only when it is still a current membership.
    const customerOrgIds =
      profileOrgId != null && membershipIncludesOrg(memberships.orgIds, profileOrgId)
        ? [profileOrgId]
        : memberships.orgIds;

    for (const orgId of customerOrgIds) {
      batches.push(
        await selectEstimates(admin, (q) =>
          q.eq('customer_organization_id', orgId).order('created_at', { ascending: false }).limit(80)
        )
      );
    }
    if (email) {
      batches.push(
        await selectEstimates(admin, (q) =>
          q.filter('estimate_data->>custEmail', 'eq', email).limit(40)
        )
      );
      batches.push(
        await selectEstimates(admin, (q) =>
          q.filter('estimate_data->>email', 'eq', email).limit(40)
        )
      );
    }

    const viewer = { membershipOrgIds: memberships.orgIds, email };
    const rows = mergeRows(batches).filter((est) => {
      const role = callerRoleOnEstimateForMembership(est, viewer);
      return role === 'customer' || isEstimateCustomer(est, { email });
    });

    const estimates = await Promise.all(
      rows.map(async (est) => {
        const { companyName } = await resolveOrgNotifyEmails(admin, est);
        const moneyPrefs = await loadOrgMoneyPrefs(admin, est.organization_id);
        const zone = await resolveNumberingTimeZone(admin, est.organization_id, { allowBrowser: false });
        return {
          ...publicEstimatePayload(est, companyName, moneyPrefs),
          timeZone: zone.timeZone,
          estimateId: est.id,
          status: est.status || null,
          deviceModel: est.device_model || null,
          awaitingAction: isEstimateAwaitingCustomerAction(est),
        };
      })
    );

    return NextResponse.json({
      ok: true,
      estimates,
      awaiting: estimates.filter((e) => e.awaitingAction).length,
    });
  } catch (e: any) {
    console.error('estimates list GET', e);
    return NextResponse.json({ error: e?.message || 'Server error' }, { status: 500 });
  }
}
