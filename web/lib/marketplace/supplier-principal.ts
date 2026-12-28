/**
 * Current supplier founder or directory claimant.
 * Founded supplier orgs store membership role parts_supplier, not owner.
 * A claimant is recorded on directory_listing_invites.consumed_by with consumed_at set.
 * Extra founder or claimant rights apply only while the current membership role
 * is parts_supplier or supplier. A lower role keeps only that role's permissions.
 * user_profiles is not consulted. Former or inactive members are not principals.
 */

import { isSupplierOrgType } from '../org-types.ts';
import { normalizeRole, type RoleLike } from '../roles.ts';

/** Founder or claimant org-wide rights require this current membership role. */
export function supplierPrincipalRoleMayManage(role?: RoleLike): boolean {
  const r = normalizeRole(role);
  return r === 'parts_supplier' || r === 'supplier';
}

export type SupplierPrincipalOrg = {
  id?: string | number | null;
  type?: string | null;
  created_by?: string | null;
  creator_shop_org_id?: string | number | null;
};

export function supplierFounderMayManage(input: {
  userId?: string | null;
  member: boolean;
  role?: RoleLike;
  org: SupplierPrincipalOrg | null | undefined;
  hasCustomerLink: boolean;
}): boolean {
  if (!input.userId || !input.member || !input.org) return false;
  if (!supplierPrincipalRoleMayManage(input.role)) return false;
  if (!isSupplierOrgType(input.org.type)) return false;
  if (input.org.created_by !== input.userId) return false;
  if (input.org.creator_shop_org_id != null && String(input.org.creator_shop_org_id).trim() !== '') return false;
  if (input.hasCustomerLink) return false;
  return true;
}

export function supplierClaimantMayManage(input: {
  userId?: string | null;
  member: boolean;
  role?: RoleLike;
  orgType?: string | null;
  consumedBy?: string | null;
  consumedAt?: string | null;
}): boolean {
  if (!input.userId || !input.member) return false;
  if (!supplierPrincipalRoleMayManage(input.role)) return false;
  if (!isSupplierOrgType(input.orgType)) return false;
  if (input.consumedBy !== input.userId) return false;
  if (input.consumedAt == null || String(input.consumedAt).trim() === '') return false;
  return true;
}

type PrincipalResult = { data: unknown; error: { message?: string } | null };

type PrincipalQuery = {
  select: (columns: string) => PrincipalQuery;
  eq: (column: string, value: unknown) => PrincipalQuery;
  limit: (count: number) => Promise<PrincipalResult>;
  maybeSingle: () => Promise<PrincipalResult>;
};

export type SupplierPrincipalClient = {
  from: (table: string) => unknown;
};

function query(client: SupplierPrincipalClient, table: string): PrincipalQuery {
  return client.from(table) as PrincipalQuery;
}

export async function lookupSupplierPrincipal(
  client: SupplierPrincipalClient,
  userId: string,
  organizationId: unknown,
  member: boolean
): Promise<boolean> {
  if (!userId || !member || organizationId == null || organizationId === '') return false;
  try {
    const memberRes = await query(client, 'organization_memberships')
      .select('role')
      .eq('user_id', userId)
      .eq('organization_id', organizationId)
      .limit(1);
    if (memberRes.error || !Array.isArray(memberRes.data) || memberRes.data.length === 0) return false;
    const membership = memberRes.data[0];
    if (!membership || typeof membership !== 'object') return false;
    const role = (membership as { role?: string | null }).role;
    if (!supplierPrincipalRoleMayManage(role)) return false;

    const orgRes = await query(client, 'organizations')
      .select('id, type, created_by, creator_shop_org_id')
      .eq('id', organizationId)
      .maybeSingle();
    if (orgRes.error || !orgRes.data || typeof orgRes.data !== 'object') return false;
    const org = orgRes.data as SupplierPrincipalOrg;
    const linkRes = await query(client, 'organization_customers')
      .select('customer_organization_id')
      .eq('customer_organization_id', organizationId)
      .limit(1);
    if (linkRes.error || !Array.isArray(linkRes.data)) return false;
    const hasCustomerLink = linkRes.data.length > 0;
    if (supplierFounderMayManage({ userId, member, role, org, hasCustomerLink })) return true;

    const claimRes = await query(client, 'directory_listing_invites')
      .select('consumed_by, organization_id, consumed_at')
      .eq('organization_id', organizationId)
      .eq('consumed_by', userId)
      .limit(1);
    if (claimRes.error || !Array.isArray(claimRes.data) || claimRes.data.length === 0) return false;
    const claim = claimRes.data[0];
    if (!claim || typeof claim !== 'object') return false;
    return supplierClaimantMayManage({
      userId,
      member,
      role,
      orgType: org.type,
      consumedBy: (claim as { consumed_by?: string | null }).consumed_by,
      consumedAt: (claim as { consumed_at?: string | null }).consumed_at,
    });
  } catch {
    return false;
  }
}
