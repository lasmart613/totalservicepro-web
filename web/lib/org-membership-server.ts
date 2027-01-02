import type { SupabaseClient } from '@supabase/supabase-js';
import { emailsMatch } from '@/lib/email-match';
import { loadAuthEmailsByUserId } from '@/lib/team-profile';
import {
  decideInviteForExistingProfile,
  decideSwitch,
  invitationIsOpen,
  isFounderLockedRole,
  membershipRoleForInvite,
  normalizeOrgId,
  sameOrg,
  type MembershipSnapshot,
} from '@/lib/org-membership';
import {
  inviteSeatLimitMessage,
  orgSeatLimit,
  seatAddBlocked,
  seatLimitMessage,
  type OrgPlanFields,
} from '@/lib/org-plan';

export type MembershipRow = {
  user_id: string;
  organization_id: number;
  role: string;
  is_home: boolean;
  organizations?: { id: number; name: string | null; type: string | null } | null;
};

export async function listMembershipsForUser(
  admin: SupabaseClient,
  userId: string
): Promise<MembershipSnapshot[]> {
  const { data, error } = await admin
    .from('organization_memberships')
    .select('organization_id, role, is_home')
    .eq('user_id', userId);
  if (error) {
    // Table may not exist until the migration is applied — fall back to profile pointer.
    console.warn('listMembershipsForUser', error.message);
    return [];
  }
  return (data || []).map((row) => ({
    organizationId: row.organization_id,
    role: row.role || 'fse',
    isHome: !!row.is_home,
  }));
}

export async function listMembershipsWithOrgs(
  admin: SupabaseClient,
  userId: string
): Promise<MembershipRow[]> {
  const { data, error } = await admin
    .from('organization_memberships')
    .select('user_id, organization_id, role, is_home, organizations(id, name, type)')
    .eq('user_id', userId)
    .order('is_home', { ascending: false });
  if (error) {
    console.warn('listMembershipsWithOrgs', error.message);
    throw new Error('Could not load organization memberships.');
  }
  return (data || []) as MembershipRow[];
}

export type OrgSeatCheck =
  | { ok: true; used: number; limit: number }
  | { ok: false; status: 403 | 503; error: string; used?: number; limit?: number };

/**
 * Seat cap for a NEW member (Free/Premium 1, Team 10). A user who is already a
 * member always passes, so over-cap orgs keep everyone. Fails closed (503) when
 * the plan or member list cannot be read. Never removes anyone.
 */
export async function orgSeatCheck(
  admin: SupabaseClient,
  organizationId: number | string,
  userId?: string | null
): Promise<OrgSeatCheck> {
  const { data: org, error: orgErr } = await admin
    .from('organizations')
    .select('is_premium, subscription_tier, plan, premium_until, premium_grant')
    .eq('id', organizationId)
    .maybeSingle();
  if (orgErr) return { ok: false, status: 503, error: 'Could not check team seats. Try again.' };
  const { data: rows, error: memErr } = await admin
    .from('organization_memberships')
    .select('user_id')
    .eq('organization_id', organizationId);
  if (memErr) return { ok: false, status: 503, error: 'Could not check team seats. Try again.' };
  const members = (rows || []) as Array<{ user_id: string }>;
  const limit = orgSeatLimit((org as OrgPlanFields | null) ?? null);
  const used = members.length;
  if (userId && members.some((m) => m.user_id === userId)) return { ok: true, used, limit };
  if (seatAddBlocked(used, limit)) {
    return { ok: false, status: 403, error: seatLimitMessage(used, limit), used, limit };
  }
  return { ok: true, used, limit };
}

type OpenInviteRow = {
  email?: string | null;
  accepted?: boolean | null;
  expires_at?: string | null;
  created_at?: string | null;
};

/**
 * Seat cap for a NEW invite. Counts accepted members plus unaccepted,
 * unexpired invites (same open rule as invitationIsOpen: a null expires_at
 * counts only when created_at is within 14 days).
 *
 * Resending an invite that is already open does not take another seat.
 * An open invite whose auth email already belongs to a member does not
 * count again. A missing org, a member/invite read that is not a list, or
 * an auth-email read that fails, fails closed. Nothing is deleted.
 */
export async function orgInviteSeatCheck(
  admin: SupabaseClient,
  organizationId: number | string,
  email?: string | null
): Promise<OrgSeatCheck> {
  const { data: org, error: orgErr } = await admin
    .from('organizations')
    .select('is_premium, subscription_tier, plan, premium_until, premium_grant')
    .eq('id', organizationId)
    .maybeSingle();
  if (orgErr || !org) return { ok: false, status: 503, error: 'Could not check team seats. Try again.' };

  const { data: memberRows, error: memErr } = await admin
    .from('organization_memberships')
    .select('user_id')
    .eq('organization_id', organizationId);
  if (memErr || !Array.isArray(memberRows)) {
    return { ok: false, status: 503, error: 'Could not check team seats. Try again.' };
  }

  const { data: inviteRows, error: invErr } = await admin
    .from('engineer_invitations')
    .select('email, accepted, expires_at, created_at')
    .eq('organization_id', organizationId);
  if (invErr || !Array.isArray(inviteRows)) {
    return { ok: false, status: 503, error: 'Could not check team seats. Try again.' };
  }

  const openInvites = (inviteRows as OpenInviteRow[]).filter((row) => invitationIsOpen(row));
  const memberIds = memberRows
    .map((row) => String((row as { user_id?: string | null }).user_id || '').trim())
    .filter(Boolean);
  let open = openInvites;
  if (memberIds.length > 0 && openInvites.length > 0) {
    const authEmails = await loadAuthEmailsByUserId(admin, memberIds);
    if (!authEmails) {
      return { ok: false, status: 503, error: 'Could not check team seats. Try again.' };
    }
    if (memberIds.some((id) => !authEmails.get(id))) {
      return { ok: false, status: 503, error: 'Could not check team seats. Try again.' };
    }
    open = openInvites.filter(
      (row) => !Array.from(authEmails.values()).some((memberEmail) => emailsMatch(row.email, memberEmail))
    );
  }
  const limit = orgSeatLimit(org as OrgPlanFields);
  const refreshing = !!email && open.some((row) => emailsMatch(row.email, email));
  const used = memberRows.length + open.length;
  if (!refreshing && seatAddBlocked(used, limit)) {
    return {
      ok: false,
      status: 403,
      error: inviteSeatLimitMessage(used, limit, open.length),
      used,
      limit,
    };
  }
  return { ok: true, used, limit };
}

/**
 * The seat trigger refuses with SQLSTATE 42501 and this text when the
 * TypeScript check passed and a concurrent add took the last seat.
 * A plain row-level denial uses 42501 too, and is left as-is.
 */
function isSeatCapDbError(error: { message?: string; code?: string } | null): boolean {
  const message = error?.message || '';
  if (/organization membership was not added/i.test(message)) return true;
  if (String(error?.code || '') !== '42501') return false;
  return !/row-level security|permission denied/i.test(message);
}

async function seatCapRaceResult(
  admin: SupabaseClient,
  organizationId: number | string,
  userId: string | null | undefined,
  error: { message?: string; code?: string } | null
): Promise<{ ok: false; error: string; seatLimited: boolean } | null> {
  if (!isSeatCapDbError(error)) return null;
  const again = await orgSeatCheck(admin, organizationId, userId);
  if (!again.ok) return { ok: false, error: again.error, seatLimited: true };
  return { ok: false, error: 'That seat was just taken. Try again.', seatLimited: false };
}

export async function claimTeamInviteSeat(
  admin: SupabaseClient,
  input: {
    userId: string;
    organizationId: number | string;
    role?: string | null;
    isHome?: boolean;
    syncProfile?: boolean;
    leaveOrganizationId?: number | string | null;
    inviteId?: number | string | null;
  }
): Promise<{ ok: true } | { ok: false; error: string; seatLimited?: boolean }> {
  const organizationId = Number(input.organizationId);
  const leave =
    input.leaveOrganizationId == null || input.leaveOrganizationId === ''
      ? null
      : Number(input.leaveOrganizationId);
  const inviteId = input.inviteId == null || input.inviteId === '' ? null : Number(input.inviteId);
  const { error } = await admin.rpc('claim_team_invite_seat', {
    p_user_id: input.userId,
    p_organization_id: organizationId,
    p_role: input.role ?? null,
    p_is_home: input.isHome === true,
    p_sync_profile: input.syncProfile === true,
    p_leave_organization_id: leave,
    p_invite_id: inviteId,
  });
  if (!error) return { ok: true };
  const raced = await seatCapRaceResult(admin, organizationId, input.userId, error);
  if (raced) return raced;
  return { ok: false, error: error.message };
}

export async function upsertMembership(
  admin: SupabaseClient,
  input: {
    userId: string;
    organizationId: number | string;
    role?: string | null;
    isHome?: boolean;
    /** With isHome, also point user_profiles at this org in the same transaction. */
    syncProfile?: boolean;
  }
): Promise<{ ok: boolean; error?: string; seatLimited?: boolean }> {
  const role = membershipRoleForInvite(input.role);
  if (input.isHome) {
    const organizationId = Number(input.organizationId);
    if (!Number.isFinite(organizationId)) {
      return { ok: false, error: 'Organization is required.' };
    }
    const { error } = await admin.rpc('set_home_membership', {
      p_user_id: input.userId,
      p_organization_id: organizationId,
      p_role: role,
      p_sync_profile: input.syncProfile === true,
    });
    if (error) {
      const raced = await seatCapRaceResult(admin, organizationId, input.userId, error);
      if (raced) return raced;
      return { ok: false, error: error.message };
    }
    return { ok: true };
  }

  const { data: existing } = await admin
    .from('organization_memberships')
    .select('user_id, organization_id, role, is_home')
    .eq('user_id', input.userId)
    .eq('organization_id', input.organizationId)
    .maybeSingle();

  if (existing) {
    if (existing.is_home || isFounderLockedRole(existing.role)) {
      return { ok: true };
    }
    const { error } = await admin
      .from('organization_memberships')
      .update({ role, updated_at: new Date().toISOString() })
      .eq('user_id', input.userId)
      .eq('organization_id', input.organizationId);
    if (error) return { ok: false, error: error.message };
    return { ok: true };
  }

  // Seat cap on every NEW membership. Over-cap orgs keep their members.
  const seats = await orgSeatCheck(admin, input.organizationId, input.userId);
  if (!seats.ok) return { ok: false, error: seats.error, seatLimited: true };

  const { error } = await admin.from('organization_memberships').insert({
    user_id: input.userId,
    organization_id: input.organizationId,
    role,
    is_home: !!input.isHome,
  });
  if (error) {
    const raced = await seatCapRaceResult(admin, input.organizationId, input.userId, error);
    if (raced) return raced;
    return { ok: false, error: error.message };
  }
  return { ok: true };
}

export async function setActiveOrganization(
  admin: SupabaseClient,
  input: { userId: string; organizationId: number | string; role: string }
): Promise<{ ok: boolean; error?: string }> {
  const { error } = await admin
    .from('user_profiles')
    .update({
      organization_id: input.organizationId,
      active_organization_id: input.organizationId,
      role: input.role,
      updated_at: new Date().toISOString(),
    })
    .eq('id', input.userId);
  if (error) return { ok: false, error: error.message };
  return { ok: true };
}

export async function deleteMembership(
  admin: SupabaseClient,
  input: { userId: string; organizationId: number | string }
): Promise<{ ok: boolean; error?: string }> {
  const { error } = await admin
    .from('organization_memberships')
    .delete()
    .eq('user_id', input.userId)
    .eq('organization_id', input.organizationId);
  if (error) return { ok: false, error: error.message };
  return { ok: true };
}

export async function listMemberUserIdsForOrg(
  admin: SupabaseClient,
  orgId: number | string
): Promise<string[] | null> {
  const { data, error } = await admin
    .from('organization_memberships')
    .select('user_id')
    .eq('organization_id', orgId);
  if (error) {
    console.warn('listMemberUserIdsForOrg', error.message);
    return null;
  }
  return (data || []).map((row) => row.user_id).filter(Boolean);
}

export async function applyInviteToExistingUser(
  admin: SupabaseClient,
  input: {
    userId: string;
    email: string;
    inviteOrgId: number | string;
    inviteRole?: string | null;
    profileOrgId?: number | string | null;
    profileRole?: string | null;
    firstName?: string | null;
    lastName?: string | null;
    jobTitle?: string | null;
  }
): Promise<{ ok: boolean; linked?: boolean; moonlight?: boolean; message?: string; error?: string }> {
  const memberships = await listMembershipsForUser(admin, input.userId);
  const decision = decideInviteForExistingProfile({
    inviteOrgId: input.inviteOrgId,
    inviteRole: input.inviteRole,
    profileOrgId: input.profileOrgId,
    profileRole: input.profileRole,
    membershipOrgIds: memberships.map((m) => m.organizationId),
  });

  if (decision.action === 'already_on_team' || decision.action === 'already_member') {
    return { ok: true, linked: true, moonlight: false, message: decision.message };
  }

  const seats = await orgSeatCheck(admin, input.inviteOrgId, input.userId);
  if (!seats.ok) return { ok: false, error: seats.error };

  const isHome = decision.action === 'attach_first_org' ? decision.isHome : false;
  const added = await upsertMembership(admin, {
    userId: input.userId,
    organizationId: input.inviteOrgId,
    role: decision.role,
    isHome,
    syncProfile: isHome,
  });
  if (!added.ok) return { ok: false, error: added.error };

  if (decision.action === 'attach_first_org') {
    const profileUpdate: Record<string, unknown> = {
      organization_id: input.inviteOrgId,
      active_organization_id: input.inviteOrgId,
      role: decision.role,
    };
    if (input.firstName) profileUpdate.first_name = input.firstName;
    if (input.lastName) profileUpdate.last_name = input.lastName;
    if (input.jobTitle) profileUpdate.job_title = input.jobTitle;
    const { error } = await admin.from('user_profiles').update(profileUpdate).eq('id', input.userId);
    if (error) return { ok: false, error: error.message };
    return {
      ok: true,
      linked: true,
      moonlight: false,
      message: `${input.email} already has a profile — linked to your organization.`,
    };
  }

  return {
    ok: true,
    linked: true,
    moonlight: true,
    message: `${input.email} already has a company. Added as ${decision.role} on this shop without changing their home organization.`,
  };
}

export async function switchUserOrganization(
  admin: SupabaseClient,
  input: { userId: string; targetOrgId: number | string }
): Promise<{ ok: boolean; organizationId?: number | string; role?: string; error?: string }> {
  const memberships = await listMembershipsForUser(admin, input.userId);
  const decision = decideSwitch({ targetOrgId: input.targetOrgId, memberships });
  if (!decision.ok) return { ok: false, error: decision.error };
  const applied = await setActiveOrganization(admin, {
    userId: input.userId,
    organizationId: decision.organizationId,
    role: decision.role,
  });
  if (!applied.ok) return { ok: false, error: applied.error };
  return { ok: true, organizationId: decision.organizationId, role: decision.role };
}

export { sameOrg, normalizeOrgId };
