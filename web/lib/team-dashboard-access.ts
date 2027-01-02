/**
 * Who may open the service-company team dashboard.
 * Membership role in the current org, plus the existing platform-admin check.
 * user_profiles.role is never the org role.
 */

import { isServiceOrgType } from './org-types.ts';
import { membershipRoleForOrgPowers } from './org-role.ts';
import { normalizeRole, type RoleLike } from './roles.ts';

export const TEAM_DASHBOARD_PATH = '/team/dashboard';
export const TEAM_DASHBOARD_API = '/api/team/dashboard';

/** Owner, admin, company_admin, service_manager, dispatcher. Membership admin maps to company_admin. */
export const TEAM_DASHBOARD_ROLES = ['owner', 'admin', 'company_admin', 'service_manager', 'dispatcher'] as const;

export type TeamDashboardAccess =
  | { ok: true; organizationId: string | number }
  | { ok: false; status: 401 | 403 | 404 | 503; error: string };

export function isTeamDashboardRole(role?: RoleLike): boolean {
  const mapped = membershipRoleForOrgPowers(role) || normalizeRole(role);
  return (TEAM_DASHBOARD_ROLES as readonly string[]).includes(mapped);
}

export function canAccessTeamDashboard(input: {
  membershipRole?: RoleLike;
  isPlatformAdmin?: boolean;
  orgType?: string | null;
}): boolean {
  if (input.orgType && !isServiceOrgType(input.orgType)) return false;
  if (input.isPlatformAdmin === true) return true;
  return isTeamDashboardRole(input.membershipRole);
}

export function teamDashboardNavLink(input: {
  membershipRole?: RoleLike;
  isPlatformAdmin?: boolean;
  orgType?: string | null;
  lookupReady?: boolean;
}): { href: string; label: string } | null {
  if (input.lookupReady === false) return null;
  if (!canAccessTeamDashboard(input)) return null;
  return { href: TEAM_DASHBOARD_PATH, label: 'Team Dashboard' };
}

/**
 * Fail closed.
 * 401 unsigned, 404 no current org or not a member, 403 member with another role.
 * Platform admin still needs a membership in the current org.
 */
export function decideTeamDashboardAccess(input: {
  signedIn: boolean;
  membershipOk: boolean;
  member: boolean;
  membershipRole?: RoleLike;
  isPlatformAdmin?: boolean;
  organizationId?: string | number | null;
  orgType?: string | null;
}): TeamDashboardAccess {
  if (!input.signedIn) {
    return { ok: false, status: 401, error: 'Sign in required' };
  }
  if (!input.membershipOk) {
    return { ok: false, status: 503, error: 'Could not verify organization membership.' };
  }
  const organizationId =
    input.organizationId == null || String(input.organizationId).trim() === ''
      ? null
      : input.organizationId;
  if (organizationId == null || !input.member) {
    return { ok: false, status: 404, error: 'Not found' };
  }
  if (input.orgType && !isServiceOrgType(input.orgType)) {
    return { ok: false, status: 404, error: 'Not found' };
  }
  if (!canAccessTeamDashboard({
    membershipRole: input.membershipRole,
    isPlatformAdmin: input.isPlatformAdmin,
    orgType: input.orgType,
  })) {
    return { ok: false, status: 403, error: 'Team dashboard access required' };
  }
  return { ok: true, organizationId };
}
