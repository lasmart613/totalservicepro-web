/**
 * Current supplier founder or directory claimant.
 * Founded supplier orgs store membership role parts_supplier, not owner.
 * A claimant is recorded on directory_listing_invites.consumed_by.
 * user_profiles is not consulted. Former or inactive members are not principals.
 */

import { isSupplierOrgType } from '../org-types.ts';

export type SupplierPrincipalOrg = {
  id?: string | number | null;
  type?: string | null;
  created_by?: string | null;
  creator_shop_org_id?: string | number | null;
};

export function supplierFounderMayManage(input: {
  userId?: string | null;
  member: boolean;
  org: SupplierPrincipalOrg | null | undefined;
  hasCustomerLink: boolean;
}): boolean {
  if (!input.userId || !input.member || !input.org) return false;
  if (!isSupplierOrgType(input.org.type)) return false;
  if (input.org.created_by !== input.userId) return false;
  if (input.org.creator_shop_org_id != null && String(input.org.creator_shop_org_id).trim() !== '') return false;
  if (input.hasCustomerLink) return false;
  return true;
}

export function supplierClaimantMayManage(input: {
  userId?: string | null;
  member: boolean;
  orgType?: string | null;
  consumedBy?: string | null;
}): boolean {
  if (!input.userId || !input.member) return false;
  if (!isSupplierOrgType(input.orgType)) return false;
  return input.consumedBy === input.userId;
}

type PrincipalQuery = {
  select: (columns: string) => PrincipalQuery;
  eq: (column: string, value: unknown) => PrincipalQuery;
  maybeSingle: () => Promise<{ data: unknown; error: { message?: string } | null }>;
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
    const orgRes = await query(client, 'organizations')
      .select('id, type, created_by, creator_shop_org_id')
      .eq('id', organizationId)
      .maybeSingle();
    if (orgRes.error || !orgRes.data || typeof orgRes.data !== 'object') return false;
    const org = orgRes.data as SupplierPrincipalOrg;
    const linkRes = await query(client, 'organization_customers')
      .select('customer_organization_id')
      .eq('customer_organization_id', organizationId)
      .maybeSingle();
    const hasCustomerLink = !linkRes.error && !!linkRes.data;
    if (supplierFounderMayManage({ userId, member, org, hasCustomerLink })) return true;

    const claimRes = await query(client, 'directory_listing_invites')
      .select('consumed_by, organization_id')
      .eq('organization_id', organizationId)
      .eq('consumed_by', userId)
      .maybeSingle();
    if (claimRes.error || !claimRes.data || typeof claimRes.data !== 'object') return false;
    return supplierClaimantMayManage({
      userId,
      member,
      orgType: org.type,
      consumedBy: (claimRes.data as { consumed_by?: string | null }).consumed_by,
    });
  } catch {
    return false;
  }
}
