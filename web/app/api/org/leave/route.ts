import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { getSupabaseAdmin, hasServiceRole } from '@/lib/supabase/admin';
import {
  deleteMembership,
  listMembershipsForUser,
} from '@/lib/org-membership-server';
import { nextActiveAfterLeave } from '@/lib/org-membership';
import { profileAfterLeave } from '@/lib/org-leave';

type LeaveAdmin = {
  from: (table: string) => any;
};

type LeaveUserClient = {
  auth: {
    getUser: () => Promise<{ data: { user: { id: string } | null } }>;
  };
  rpc: (
    name: string,
    args: Record<string, unknown>
  ) => Promise<{ data: unknown; error: { message?: string } | null }>;
};

const LEAVE_FAILED = 'Leave failed';

/**
 * POST /api/org/leave  { organizationId }
 * Drops a membership. Auth user is kept. Active org falls back to home / remaining.
 * No remaining membership clears the org pointers and sets the profile role to
 * null, unless the profile is platform admin.
 *
 * Profile is read first and written before the membership delete so a failed
 * profile read or write leaves the membership in place. A failed delete after
 * the profile write restores the previous profile row.
 */
export async function POST(req: NextRequest) {
  return runOrgLeave(req);
}

export async function runOrgLeave(
  req: NextRequest,
  deps: {
    createUserClient?: (url: string, anonKey: string, accessToken: string) => LeaveUserClient;
    hasServiceRole?: () => boolean;
    getAdmin?: () => LeaveAdmin;
    listMemberships?: typeof listMembershipsForUser;
    deleteMembership?: typeof deleteMembership;
  } = {}
) {
  try {
    const authHeader = req.headers.get('authorization') || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
    if (!token) {
      return NextResponse.json({ error: 'Not signed in' }, { status: 401 });
    }

    const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    if (!url || !anon) {
      return NextResponse.json({ error: 'Server misconfigured' }, { status: 500 });
    }

    const userClient = deps.createUserClient
      ? deps.createUserClient(url, anon, token)
      : createClient(url, anon, {
          global: { headers: { Authorization: `Bearer ${token}` } },
          auth: { autoRefreshToken: false, persistSession: false },
        });
    const {
      data: { user },
    } = await userClient.auth.getUser();
    if (!user) {
      return NextResponse.json({ error: 'Invalid session' }, { status: 401 });
    }

    const body = (await req.json().catch(() => ({}))) as { organizationId?: number | string };
    if (body.organizationId == null) {
      return NextResponse.json({ error: 'organizationId is required' }, { status: 400 });
    }

    if ((deps.hasServiceRole ?? hasServiceRole)()) {
      const admin = (deps.getAdmin ?? getSupabaseAdmin)();
      const { data: profile, error: profileError } = await admin
        .from('user_profiles')
        .select('organization_id, active_organization_id, role')
        .eq('id', user.id)
        .maybeSingle();
      if (profileError || !profile) {
        console.error('org leave profile lookup', profileError || 'missing profile');
        return NextResponse.json({ error: LEAVE_FAILED }, { status: 500 });
      }

      let memberships;
      try {
        memberships = await (deps.listMemberships ?? listMembershipsForUser)(admin as never, user.id);
      } catch (membershipError) {
        console.error('org leave memberships', membershipError);
        return NextResponse.json({ error: LEAVE_FAILED }, { status: 500 });
      }
      const leaving = memberships.find((m) => String(m.organizationId) === String(body.organizationId));
      if (!leaving) {
        return NextResponse.json({ error: 'You are not a member of that organization' }, { status: 400 });
      }

      const remaining = memberships.filter(
        (m) => String(m.organizationId) !== String(body.organizationId)
      );
      const next = nextActiveAfterLeave({
        leftOrgId: body.organizationId,
        wasActiveOrgId: profile.organization_id,
        remaining,
      });
      const patch = profileAfterLeave({
        profileRole: profile.role,
        next,
      });
      const previous = {
        organization_id: profile.organization_id ?? null,
        active_organization_id: profile.active_organization_id ?? null,
        role: profile.role ?? null,
      };

      const profileWrite = next
        ? {
            organization_id: patch.organization_id,
            active_organization_id: patch.active_organization_id,
            role: patch.role,
            updated_at: new Date().toISOString(),
          }
        : {
            organization_id: null,
            active_organization_id: null,
            role: patch.role,
            updated_at: new Date().toISOString(),
          };
      const { error: profileUpdateError } = await admin
        .from('user_profiles')
        .update(profileWrite)
        .eq('id', user.id);
      if (profileUpdateError) {
        console.error('org leave profile update', profileUpdateError);
        return NextResponse.json({ error: LEAVE_FAILED }, { status: 500 });
      }

      const removed = await (deps.deleteMembership ?? deleteMembership)(admin as never, {
        userId: user.id,
        organizationId: body.organizationId,
      });
      if (!removed.ok) {
        const { error: restoreError } = await admin
          .from('user_profiles')
          .update({
            organization_id: previous.organization_id,
            active_organization_id: previous.active_organization_id,
            role: previous.role,
            updated_at: new Date().toISOString(),
          })
          .eq('id', user.id);
        if (restoreError) {
          console.error('org leave profile restore', restoreError);
        }
        console.error('org leave membership delete', removed.error || 'Leave failed');
        return NextResponse.json({ error: LEAVE_FAILED }, { status: 500 });
      }

      return NextResponse.json({
        ok: true,
        leftOrganizationId: body.organizationId,
        organization_id: patch.organization_id,
        role: patch.role,
        accountKept: true,
      });
    }

    const { data, error } = await userClient.rpc('leave_organization', {
      p_organization_id: Number(body.organizationId),
    });
    if (error) {
      console.error('org leave rpc', error);
      return NextResponse.json({ error: LEAVE_FAILED }, { status: 500 });
    }
    return NextResponse.json({ ok: true, accountKept: true, ...(data || {}) });
  } catch (e: any) {
    console.error('org leave error', e);
    return NextResponse.json({ error: LEAVE_FAILED }, { status: 500 });
  }
}
