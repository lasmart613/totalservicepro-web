/**
 * Server loader for the team dashboard.
 * Authorizes with the caller's JWT and lookupCurrentOrgMembership, then reads
 * only that organization's rows. Does not write.
 */

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import {
  lookupCurrentOrgMembership,
  lookupCurrentOrgMembershipRole,
} from './org-current-membership.ts';
import { getOrgRole, ORG_ROLE_LOOKUP_ERROR, reportingOrganizationId } from './org-role.ts';
import { isoDateInTimeZone, resolveOrgTimeZone } from './org-timezone.ts';
import { getSupabaseAdmin, hasServiceRole } from './supabase/admin.ts';
import { fetchAllPages } from './supabase/paginate.ts';
import { decideTeamDashboardAccess } from './team-dashboard-access.ts';
import {
  assembleTeamDashboard,
  weekEndSunday,
  weekStartMonday,
  type TeamDashboardEstimateInput,
  type TeamDashboardInvoiceInput,
  type TeamDashboardMemberInput,
  type TeamDashboardProfileInput,
  type TeamDashboardTicketInput,
  type TeamDashboardPayload,
} from './team-dashboard.ts';

export type { TeamDashboardPayload };

export type AuthorizedTeamDashboard =
  | { ok: true; dashboard: TeamDashboardPayload }
  | { ok: false; status: 401 | 403 | 404 | 500 | 503; error: string };

export type TeamDashboardQuery = {
  rangeStart?: string | null;
  rangeEnd?: string | null;
  memberId?: string | null;
};

type PageClient = {
  from: (table: string) => {
    select: (columns: string) => {
      eq: (column: string, value: unknown) => {
        order: (column: string, options?: { ascending?: boolean }) => {
          range: (from: number, to: number) => PromiseLike<{ data: unknown; error: { message?: string } | null }>;
        };
      };
      in: (column: string, values: unknown[]) => PromiseLike<{ data: unknown; error: { message?: string } | null }>;
    };
  };
};

function supabaseUrl(): string {
  return process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL || '';
}

function supabaseAnonKey(): string {
  return process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY || '';
}

export function userClientForToken(token: string): SupabaseClient | null {
  const url = supabaseUrl();
  const anon = supabaseAnonKey();
  if (!url || !anon || !token) return null;
  return createClient(url, anon, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

async function loadOrgRows<T>(
  client: PageClient,
  table: string,
  selects: readonly string[],
  organizationId: string | number
): Promise<{ rows: T[]; issue: string | null }> {
  let lastIssue = `${table} query failed`;
  for (const columns of selects) {
    const { data, error } = await fetchAllPages<T>(async (from, to) => {
      const res = await client
        .from(table)
        .select(columns)
        .eq('organization_id', organizationId)
        .order('id', { ascending: true })
        .range(from, to);
      return { data: (res.data as T[] | null) ?? null, error: res.error || null };
    });
    if (!error) return { rows: data, issue: null };
    lastIssue = error.message || lastIssue;
    if (!/column|schema cache/i.test(lastIssue)) {
      return { rows: data, issue: lastIssue };
    }
  }
  return { rows: [], issue: lastIssue };
}

async function loadProfiles(
  client: PageClient,
  userIds: string[]
): Promise<TeamDashboardProfileInput[]> {
  if (!userIds.length) return [];
  const { data, error } = await client
    .from('user_profiles')
    .select('id, first_name, last_name, email')
    .in('id', userIds);
  if (error || !Array.isArray(data)) return [];
  return data as TeamDashboardProfileInput[];
}

export async function loadAuthorizedTeamDashboard(
  token: string,
  query: TeamDashboardQuery = {},
  deps: {
    userClient?: SupabaseClient | null;
    adminClient?: PageClient | null;
    now?: Date;
  } = {}
): Promise<AuthorizedTeamDashboard> {
  const client = deps.userClient === undefined ? userClientForToken(token) : deps.userClient;
  if (!client) {
    return { ok: false, status: 500, error: 'Server misconfigured' };
  }

  const {
    data: { user },
    error: userError,
  } = await client.auth.getUser(token);
  if (userError || !user) {
    return { ok: false, status: 401, error: 'Sign in required' };
  }

  const { data: profile, error: profileError } = await client
    .from('user_profiles')
    .select('organization_id, active_organization_id')
    .eq('id', user.id)
    .maybeSingle();
  if (profileError) {
    return { ok: false, status: 503, error: ORG_ROLE_LOOKUP_ERROR };
  }

  const organizationId = reportingOrganizationId(profile);
  const membership = await lookupCurrentOrgMembership(client, user.id, organizationId);
  if (!membership.ok) {
    return { ok: false, status: membership.status, error: membership.error };
  }
  const roleLookup = await lookupCurrentOrgMembershipRole(client, user.id, organizationId);
  if (!roleLookup.ok) {
    return { ok: false, status: roleLookup.status, error: roleLookup.error };
  }

  const orgRole = await getOrgRole(client, user.id, organizationId);
  if (!orgRole.ok) {
    return { ok: false, status: orgRole.status, error: orgRole.error };
  }

  let orgType: string | null = null;
  let organizationName: string | null = null;
  let storedZone: string | null = null;
  let orgState: string | null = null;
  if (organizationId != null) {
    const { data: org, error: orgError } = await client
      .from('organizations')
      .select('id, name, type, timezone, state')
      .eq('id', organizationId)
      .maybeSingle();
    if (orgError && /timezone|column/i.test(orgError.message || '')) {
      const retry = await client
        .from('organizations')
        .select('id, name, type, state')
        .eq('id', organizationId)
        .maybeSingle();
      if (retry.error) return { ok: false, status: 503, error: ORG_ROLE_LOOKUP_ERROR };
      orgType = retry.data?.type ?? null;
      organizationName = retry.data?.name ?? null;
      orgState = retry.data?.state ?? null;
    } else if (orgError) {
      return { ok: false, status: 503, error: ORG_ROLE_LOOKUP_ERROR };
    } else {
      orgType = org?.type ?? null;
      organizationName = org?.name ?? null;
      storedZone = org?.timezone ?? null;
      orgState = org?.state ?? null;
    }
  }

  const access = decideTeamDashboardAccess({
    signedIn: true,
    membershipOk: true,
    member: membership.member && roleLookup.member,
    membershipRole: roleLookup.member ? roleLookup.role : null,
    isPlatformAdmin: orgRole.isPlatformAdmin,
    organizationId,
    orgType,
  });
  if (!access.ok) return access;

  const reader = (
    deps.adminClient !== undefined
      ? deps.adminClient || client
      : hasServiceRole()
        ? getSupabaseAdmin()
        : client
  ) as unknown as PageClient;

  const membershipsLoad = await loadOrgRows<TeamDashboardMemberInput>(
    reader,
    'organization_memberships',
    ['user_id, organization_id, role'],
    access.organizationId
  );
  if (membershipsLoad.issue && membershipsLoad.rows.length === 0) {
    return { ok: false, status: 503, error: 'Could not load team memberships.' };
  }

  const memberIds = membershipsLoad.rows
    .map((row) => String(row.user_id || '').trim())
    .filter(Boolean);
  const profiles = await loadProfiles(reader, memberIds);

  const ticketsLoad = await loadOrgRows<TeamDashboardTicketInput>(
    reader,
    'service_tickets',
    [
      'id, ticket_number, customer_name, status, service_date, scheduled_time, assigned_to, organization_id, service_type',
      'id, ticket_number, customer_name, status, service_date, assigned_to, organization_id, service_type',
      'id, ticket_number, customer_name, status, service_date, assigned_to, organization_id',
    ],
    access.organizationId
  );

  const estimatesLoad = await loadOrgRows<TeamDashboardEstimateInput>(
    reader,
    'service_estimates',
    [
      'id, estimate_number, customer_name, status, created_at, customer_action, organization_id, estimate_data',
      'id, estimate_number, customer_name, status, created_at, organization_id, estimate_data',
      'id, estimate_number, customer_name, status, created_at, organization_id',
    ],
    access.organizationId
  );

  const invoicesLoad = await loadOrgRows<TeamDashboardInvoiceInput>(
    reader,
    'service_invoices',
    [
      'id, invoice_number, customer_name, status, organization_id',
      'id, status, organization_id',
    ],
    access.organizationId
  );

  const timeZone = resolveOrgTimeZone({
    stored: storedZone,
    state: orgState,
    allowBrowser: false,
  }).timeZone;
  const today = isoDateInTimeZone(deps.now ?? new Date(), timeZone);
  const rangeStart = String(query.rangeStart || '').trim() || weekStartMonday(today);
  const rangeEnd = String(query.rangeEnd || '').trim() || weekEndSunday(today);

  const view = assembleTeamDashboard({
    organizationId: access.organizationId,
    today,
    timeZone,
    rangeStart,
    rangeEnd,
    memberId: query.memberId,
    memberships: membershipsLoad.rows,
    profiles,
    tickets: ticketsLoad.rows,
    estimates: estimatesLoad.issue ? [] : estimatesLoad.rows,
    invoices: invoicesLoad.issue ? [] : invoicesLoad.rows,
  });

  const roster = assembleTeamDashboard({
    organizationId: access.organizationId,
    today,
    timeZone,
    memberships: membershipsLoad.rows,
    profiles,
    tickets: [],
  }).members.map((row) => ({ userId: row.userId, name: row.name, role: row.role }));

  return {
    ok: true,
    dashboard: {
      ...view,
      organizationId: access.organizationId,
      organizationName,
      timeZone,
      roster,
    },
  };
}
