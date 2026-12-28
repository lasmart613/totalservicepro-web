/**
 * Who may save an organization profile through /api/org/profile.
 * Authorization uses the current organization_memberships role, not
 * user_profiles.role. An empty role does not skip the gate.
 */

import { canAccessCompanyProfile, isOwnerish } from './roles.ts';
import { isOwnerOrgType } from './org-types.ts';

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
