import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { getSupabaseAdmin, hasServiceRole } from '@/lib/supabase/admin';
import { isPendingTeamInvite } from '@/lib/org-membership';
import { listMemberUserIdsForOrg } from '@/lib/org-membership-server';
import { loadAuthEmailsByUserId } from '@/lib/team-profile';
import { rowFounderFlag } from '@/lib/team-remove';
import { isTeamInviteManager, rosterForCaller } from '@/lib/team-list-access';

/**
 * GET /api/team/list
 * Returns all user_profiles for the caller's organization (service role).
 * Client RLS often only allows reading your own profile row — this is the reliable roster.
 *
 * The caller needs a membership in that org. Member emails and invites (with
 * their emails) go only to invite managers (engineer_invitations RLS:
 * membership admin / company_admin / owner / service_manager, or platform
 * admin in that org).
 * Others get names and roles.
 */
type TeamListDeps = {
  hasServiceRole?: () => boolean;
  userClient?: any;
  admin?: any;
};

export async function GET(req: NextRequest) {
  return runTeamList(req);
}

export async function runTeamList(req: NextRequest, deps: TeamListDeps = {}) {
  try {
    if (!(deps.hasServiceRole ?? hasServiceRole)()) {
      return NextResponse.json(
        { error: 'Server missing SUPABASE_SERVICE_ROLE_KEY', members: [] },
        { status: 500 }
      );
    }

    const authHeader = req.headers.get('authorization') || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
    if (!token) {
      return NextResponse.json({ error: 'Not signed in', members: [] }, { status: 401 });
    }

    const url = process.env.NEXT_PUBLIC_SUPABASE_URL!;
    const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;
    const userClient =
      deps.userClient ??
      createClient(url, anon, {
        global: { headers: { Authorization: `Bearer ${token}` } },
        auth: { autoRefreshToken: false, persistSession: false },
      });

    const {
      data: { user },
    } = await userClient.auth.getUser();
    if (!user) {
      return NextResponse.json({ error: 'Invalid session', members: [] }, { status: 401 });
    }

    const { data: profile } = await userClient
      .from('user_profiles')
      .select('organization_id, role')
      .eq('id', user.id)
      .maybeSingle();

    if (!profile?.organization_id) {
      return NextResponse.json({ error: 'No organization', members: [] }, { status: 403 });
    }

    const orgId = profile.organization_id;
    const admin = deps.admin ?? getSupabaseAdmin();

    // A profile pointer can outlive a deleted membership: require the row.
    const { data: myMembership, error: membershipErr } = await admin
      .from('organization_memberships')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', orgId)
      .limit(1);
    if (membershipErr) {
      return NextResponse.json({ error: 'Could not verify membership.', members: [] }, { status: 503 });
    }
    const myRow = Array.isArray(myMembership) ? myMembership[0] : null;
    if (!myRow) {
      return NextResponse.json({ error: 'Not a member of this organization', members: [] }, { status: 403 });
    }
    const manager = isTeamInviteManager({
      member: true,
      membershipRole: myRow.role,
      isPlatformAdmin: String(profile.role ?? '').toLowerCase() === 'admin',
    });

    const teamSelectFull =
      'id, first_name, last_name, email, role, job_title, additional_roles, created_at, onboarding_completed, organization_id';
    const teamSelectSafe =
      'id, first_name, last_name, email, role, job_title, created_at, onboarding_completed, organization_id';

    const memberIds = await listMemberUserIdsForOrg(admin, orgId);

    let { data: members, error } = await admin
      .from('user_profiles')
      .select(teamSelectFull)
      .eq('organization_id', orgId)
      .order('first_name', { ascending: true, nullsFirst: false });

    // Older DBs may not have additional_roles yet
    if (error && /additional_roles|column/i.test(error.message || '')) {
      ({ data: members, error } = await admin
        .from('user_profiles')
        .select(teamSelectSafe)
        .eq('organization_id', orgId)
        .order('first_name', { ascending: true, nullsFirst: false }));
    }

    if (memberIds.length) {
      let extras: any[] | null = null;
      let extraErr = error;
      ({ data: extras, error: extraErr } = await admin
        .from('user_profiles')
        .select(error ? teamSelectSafe : teamSelectFull)
        .in('id', memberIds)
        .order('first_name', { ascending: true, nullsFirst: false }));
      if (extraErr && /additional_roles|column/i.test(extraErr.message || '')) {
        ({ data: extras } = await admin
          .from('user_profiles')
          .select(teamSelectSafe)
          .in('id', memberIds)
          .order('first_name', { ascending: true, nullsFirst: false }));
        extraErr = null as any;
      }
      if (!extraErr && extras) {
        const seen = new Set((members || []).map((m: any) => m.id));
        members = [...(members || [])];
        for (const row of extras) {
          if (!seen.has(row.id)) {
            seen.add(row.id);
            members.push(row);
          }
        }
      }
    }

    if (error) {
      return NextResponse.json({ error: error.message, members: [] }, { status: 400 });
    }

    const { data: orgRoles } = await admin
      .from('organization_memberships')
      .select('user_id, role, is_home')
      .eq('organization_id', orgId);
    const { data: orgRow } = await admin
      .from('organizations')
      .select('created_by')
      .eq('id', orgId)
      .maybeSingle();
    const organizationCreatedBy = orgRow?.created_by ? String(orgRow.created_by) : null;
    const roleByUser = new Map(
      (orgRoles || []).map((r: any) => [r.user_id, { role: r.role, is_home: r.is_home, is_founder: r.is_founder, founder: r.founder }])
    );
    const authEmails = await loadAuthEmailsByUserId(
      admin,
      (members || []).map((m: { id?: string | null }) => String(m.id || ''))
    );
    if (!authEmails) {
      return NextResponse.json(
        { error: 'Could not verify team member emails.', members: [] },
        { status: 503 }
      );
    }
    members = (members || []).map((m: any) => {
      const mem = roleByUser.get(m.id);
      const founder =
        rowFounderFlag(mem) ||
        rowFounderFlag(m) ||
        (organizationCreatedBy != null && String(m.id) === organizationCreatedBy);
      const authEmail = authEmails.get(String(m.id || '')) || null;
      const next = mem ? { ...m, role: mem.role, is_home: mem.is_home } : { ...m };
      next.email = authEmail;
      next.auth_email = authEmail;
      if (founder) next.is_founder = true;
      return next;
    });

    // All invites for this org (history + pending) — client RLS often hides these.
    // Invite managers only, like the engineer_invitations SELECT policy.
    let invites: any[] = [];
    if (manager) {
      const { data: allInvites } = await admin
        .from('engineer_invitations')
        .select('id, email, role, first_name, last_name, created_at, expires_at, accepted, accepted_at')
        .eq('organization_id', orgId)
        .order('created_at', { ascending: false })
        .limit(50);
      invites = allInvites || [];
    }

    // Pending is only an open, unaccepted invite. Accepted, expired, and
    // revoked rows stay on invite history. Someone already on the roster
    // with setup unfinished is a team member, not a pending invite.
    const pendingInvites = invites.filter((inv) => isPendingTeamInvite(inv));

    const roster = rosterForCaller(members || [], { manager, callerId: user.id });

    return NextResponse.json({
      ok: true,
      organization_id: orgId,
      organizationCreatedBy,
      canSeeEmails: manager,
      members: roster,
      pendingInvites,
      invites,
      count: roster.length,
      pendingCount: pendingInvites.length,
    });
  } catch (e: any) {
    console.error('team list error', e);
    return NextResponse.json(
      { error: e?.message || 'List failed', members: [] },
      { status: 500 }
    );
  }
}
