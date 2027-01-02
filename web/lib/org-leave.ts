/**
 * Profile pointers and role after POST /api/org/leave.
 *
 * Signup leaves user_profiles.role null until invite metadata or a shop
 * membership sets it. Null passes user_profiles_role_check. fse is a shop
 * role (isPro), so it is not used when no membership remains.
 * A blank remaining membership role still maps to fse
 * (profile_role_from_membership). Platform admin is user_profiles.role =
 * 'admin' and is left unchanged.
 */

import {
  DEFAULT_STAFF_ROLE,
  normalizeRole,
  type MembershipSnapshot,
} from './org-membership.ts';

export type ProfileAfterLeave = {
  organization_id: number | string | null;
  active_organization_id: number | string | null;
  role: string | null;
};

/** Same mapping as public.profile_role_from_membership. Never returns platform admin. */
export function profileRoleFromMembership(role?: string | null): string {
  const trimmed = String(role ?? '').trim();
  if (normalizeRole(trimmed) === 'admin') return 'company_admin';
  if (!trimmed) return DEFAULT_STAFF_ROLE;
  return trimmed;
}

export function isPlatformAdminProfileRole(role?: string | null): boolean {
  return normalizeRole(role) === 'admin';
}

/**
 * Next profile row after a membership is dropped.
 * Remaining membership: active org and that membership's profile role.
 * None left: clear both org pointers and set role null, unless the profile
 * is platform admin.
 */
export function profileAfterLeave(input: {
  profileRole?: string | null;
  next: Pick<MembershipSnapshot, 'organizationId' | 'role'> | null;
}): ProfileAfterLeave {
  const platformAdmin = isPlatformAdminProfileRole(input.profileRole);
  if (!input.next) {
    return {
      organization_id: null,
      active_organization_id: null,
      role: platformAdmin ? 'admin' : null,
    };
  }
  return {
    organization_id: input.next.organizationId,
    active_organization_id: input.next.organizationId,
    role: platformAdmin ? 'admin' : profileRoleFromMembership(input.next.role),
  };
}
