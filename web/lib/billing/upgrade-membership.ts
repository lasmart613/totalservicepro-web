/**
 * Plan upgrade Checkout, confirm, and sync require a current owner or admin
 * membership on the target organization. user_profiles.organization_id is
 * only a pointer and can be stale. A lookup error fails closed.
 */

import {
  lookupCurrentOrgMembership,
  lookupCurrentOrgMembershipRole,
  MEMBERSHIP_LOOKUP_ERROR,
  type MembershipClient,
} from '../org-current-membership.ts';
import { membershipRoleForOrgPowers } from '../org-role.ts';

export const ORG_UPGRADE_FORBIDDEN = 'Only an organization owner or admin can upgrade the plan.';

const UPGRADE_ADMIN_ROLES = new Set(['owner', 'admin', 'company_admin', 'parts_supplier', 'supplier']);

export type OrgUpgradeMembershipResult =
  | { ok: true }
  | { ok: false; status: 403 | 503; error: string };

export function isOrgUpgradeAdminRole(role?: string | null): boolean {
  const normalized = membershipRoleForOrgPowers(role);
  if (!normalized) return false;
  return UPGRADE_ADMIN_ROLES.has(normalized);
}

export async function requireCurrentOrgUpgradeAdmin(
  client: MembershipClient,
  userId: string,
  organizationId: unknown
): Promise<OrgUpgradeMembershipResult> {
  const membership = await lookupCurrentOrgMembership(client, userId, organizationId);
  if (!membership.ok) {
    return { ok: false, status: 503, error: membership.error || MEMBERSHIP_LOOKUP_ERROR };
  }
  if (!membership.member) {
    return { ok: false, status: 403, error: ORG_UPGRADE_FORBIDDEN };
  }

  const roleLookup = await lookupCurrentOrgMembershipRole(client, userId, organizationId);
  if (!roleLookup.ok) {
    return { ok: false, status: 503, error: roleLookup.error || MEMBERSHIP_LOOKUP_ERROR };
  }
  if (!roleLookup.member || !isOrgUpgradeAdminRole(roleLookup.role)) {
    return { ok: false, status: 403, error: ORG_UPGRADE_FORBIDDEN };
  }
  return { ok: true };
}
