/**
 * Who may save an organization profile through /api/org/profile.
 * Authorization uses the current organization_memberships role, not
 * user_profiles.role. An empty role does not skip the gate.
 */

import { canAccessCompanyProfile, isOwnerish } from './roles.ts';
import { isOwnerOrgType, isSupplierOrgType } from './org-types.ts';
import { canManageAllOrgListings } from './marketplace/ownership.ts';
import { supplierPrincipalRoleMayManage } from './marketplace/supplier-principal.ts';

export function orgProfileRoleMayEdit(
  membershipRole: string | null | undefined,
  orgType: string | null | undefined
): boolean {
  if (canAccessCompanyProfile(membershipRole) || isOwnerish(membershipRole, orgType)) {
    return true;
  }
  // Owner-side orgs (clinic, rental, reseller) may edit their facility profile
  // even when the membership role is a staff title rather than owner/customer.
  return isOwnerOrgType(orgType);
}

/**
 * Supplier organization names are organization-wide. Current owners, admins,
 * and company admins may change them. Other permitted profile editors may
 * save other fields when the name is unchanged.
 */
export function supplierOrgNameChangeAllowed(
  membershipRole: string | null | undefined,
  orgType: string | null | undefined,
  currentName: unknown,
  nextName: unknown,
  supplierPrincipal = false
): boolean {
  if (!isSupplierOrgType(orgType)) return true;
  const current = String(currentName ?? '').trim();
  const next = String(nextName ?? '').trim();
  if (next === current) return true;
  return (
    canManageAllOrgListings(membershipRole) ||
    (!!supplierPrincipal && supplierPrincipalRoleMayManage(membershipRole))
  );
}

export function omitUnchangedOrgName(
  payload: Record<string, unknown>,
  currentName: unknown
): void {
  if (!('name' in payload)) return;
  const current = String(currentName ?? '').trim();
  const next = String(payload.name ?? '').trim();
  if (next === current) delete payload.name;
}
