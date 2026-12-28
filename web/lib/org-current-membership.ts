/**
 * Current organization membership for service-role document work.
 * user_profiles.organization_id is the active pointer and can be stale.
 * A missing membership is not access. A lookup error fails closed.
 */

export const MEMBERSHIP_LOOKUP_ERROR = 'Could not verify organization membership.';

type MembershipQueryResult = {
  data: unknown;
  error: { message?: string } | null;
};

type MembershipQuery = {
  eq: (column: string, value: unknown) => MembershipQuery;
  maybeSingle: () => Promise<MembershipQueryResult>;
} & PromiseLike<MembershipQueryResult>;

export type MembershipClient = {
  from: (table: string) => {
    select: (columns: string) => unknown;
  };
};

function membershipQuery(value: unknown): MembershipQuery {
  return value as MembershipQuery;
}

export type CurrentMembershipResult =
  | { ok: true; member: boolean }
  | { ok: false; status: 503; error: string };

export type CurrentMembershipRoleResult =
  | { ok: true; member: false; role: null }
  | { ok: true; member: true; role: string | null }
  | { ok: false; status: 503; error: string };

export type CurrentMembershipOrgIdsResult =
  | { ok: true; orgIds: string[] }
  | { ok: false; status: 503; error: string };

function normalizeId(value: unknown): string | null {
  if (value == null) return null;
  const text = String(value).trim();
  return text ? text : null;
}

/**
 * True only when organization_memberships has a row for this user and org.
 * Does not read user_profiles.organization_id.
 */
export async function lookupCurrentOrgMembership(
  client: MembershipClient,
  userId: string,
  organizationId: unknown
): Promise<CurrentMembershipResult> {
  const id = String(userId || '').trim();
  const orgId = normalizeId(organizationId);
  if (!id || !orgId) return { ok: true, member: false };

  try {
    const { data, error } = await membershipQuery(
      client.from('organization_memberships').select('user_id, organization_id')
    )
      .eq('user_id', id)
      .eq('organization_id', organizationId)
      .maybeSingle();
    if (error) return { ok: false, status: 503, error: MEMBERSHIP_LOOKUP_ERROR };
    return { ok: true, member: Boolean(data) };
  } catch {
    return { ok: false, status: 503, error: MEMBERSHIP_LOOKUP_ERROR };
  }
}

/**
 * Current membership plus the role stored on that membership row.
 * user_profiles.role is not consulted: it can stay elevated after a demotion
 * or stay set after the person has left the org.
 */
export async function lookupCurrentOrgMembershipRole(
  client: MembershipClient,
  userId: string,
  organizationId: unknown
): Promise<CurrentMembershipRoleResult> {
  const id = String(userId || '').trim();
  const orgId = normalizeId(organizationId);
  if (!id || !orgId) return { ok: true, member: false, role: null };

  try {
    const { data, error } = await membershipQuery(
      client.from('organization_memberships').select('user_id, organization_id, role')
    )
      .eq('user_id', id)
      .eq('organization_id', organizationId)
      .maybeSingle();
    if (error) return { ok: false, status: 503, error: MEMBERSHIP_LOOKUP_ERROR };
    if (!data || typeof data !== 'object') return { ok: true, member: false, role: null };
    const raw = (data as { role?: unknown }).role;
    const role = raw == null ? null : String(raw).trim() || null;
    return { ok: true, member: true, role };
  } catch {
    return { ok: false, status: 503, error: MEMBERSHIP_LOOKUP_ERROR };
  }
}

/** Every org the caller currently belongs to. Lookup errors fail closed. */
export async function listCurrentMembershipOrgIds(
  client: MembershipClient,
  userId: string
): Promise<CurrentMembershipOrgIdsResult> {
  const id = String(userId || '').trim();
  if (!id) return { ok: true, orgIds: [] };

  try {
    const { data, error } = await membershipQuery(
      client.from('organization_memberships').select('organization_id')
    ).eq('user_id', id);
    if (error) return { ok: false, status: 503, error: MEMBERSHIP_LOOKUP_ERROR };
    const orgIds: string[] = [];
    const rows = Array.isArray(data) ? data : [];
    for (const row of rows) {
      const orgId = normalizeId(
        row && typeof row === 'object' ? (row as { organization_id?: unknown }).organization_id : null
      );
      if (orgId && !orgIds.includes(orgId)) orgIds.push(orgId);
    }
    return { ok: true, orgIds };
  } catch {
    return { ok: false, status: 503, error: MEMBERSHIP_LOOKUP_ERROR };
  }
}

export function membershipIncludesOrg(
  orgIds: Array<string | number | null | undefined>,
  organizationId: unknown
): boolean {
  const want = normalizeId(organizationId);
  if (!want) return false;
  return orgIds.some((id) => normalizeId(id) === want);
}
