import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { getSupabaseAdmin, hasServiceRole } from '@/lib/supabase/admin';
import { setActiveOrganization, upsertMembership } from '@/lib/org-membership-server';
import { loadFounderClaimState } from '@/lib/founder-claim';
import { checkFounderNewOrg } from '@/lib/founder-new-org';
import { refuseClaimOrgAutoCreate } from '@/lib/claim-signup-metadata';
import {
  organizationInsertFromPending,
  type PendingSignup,
} from '@/lib/pending-signup';
import { decideFounderLink, founderClaimAllowed } from '@/lib/tenant-lockdown';
import { COMPLIMENTARY_PREMIUM_GRANT_SIGNUP } from '@/lib/complimentary-premium';
import {
  clearSignupGrantOnOrg,
  complimentarySignupAlreadyUsed,
  grantSignupTrialIfEligible,
  isTrialGrantedAtMissing,
  loadFounderOrg,
  markTrialOnInsert,
  recordSignupGrantClaim,
  releaseSignupGrantClaim,
  stripSignupGrantFields,
  type FounderOrgRow,
} from '@/lib/signup-trial';
import { maybeSendOrgWelcomeSafe } from '@/lib/org-welcome-api';
import { welcomeContactFirstName } from '@/lib/org-welcome';

/**
 * POST /api/org/founder
 * Create the caller's organization and/or link their profile to an org
 * they created. Role is derived from organizations.type. Service role write.
 * Body.role is ignored.
 */

const EXTRA_PROFILE_ROLES = new Set([
  'fse',
  'engineer',
  'technician',
  'dispatcher',
  'scheduler',
  'billing_manager',
  'service_manager',
]);

type ProfileBody = {
  firstName?: string | null;
  lastName?: string | null;
  phone?: string | null;
  jobTitle?: string | null;
  bio?: string | null;
  onboardingCompleted?: boolean;
  additionalRoles?: string[] | null;
};

function safeAdditionalRoles(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  const roles = raw
    .map((item) => String(item || '').toLowerCase().trim())
    .filter((item) => EXTRA_PROFILE_ROLES.has(item));
  return roles.length ? roles : null;
}

type FounderUserClient = {
  auth: {
    getUser: () => Promise<{
      data: { user: { id: string; email?: string | null; user_metadata?: Record<string, unknown> | null } | null };
      error: { message?: string } | null;
    }>;
  };
};

/** Test seams (same pattern as /api/team/members/remove). */
export type FounderDeps = {
  createUserClient?: (url: string, anonKey: string, accessToken: string) => FounderUserClient;
  hasServiceRole?: () => boolean;
  getAdmin?: () => ReturnType<typeof getSupabaseAdmin>;
};

export async function POST(req: NextRequest) {
  return runOrgFounder(req);
}

export async function runOrgFounder(req: NextRequest, deps: FounderDeps = {}) {
  try {
    const authHeader = req.headers.get('authorization') || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
    if (!token) {
      return NextResponse.json({ error: 'Not signed in' }, { status: 401 });
    }

    const url = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
    const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY;
    if (!url || !anon) {
      return NextResponse.json({ error: 'Server misconfigured' }, { status: 500 });
    }
    if (!(deps.hasServiceRole ?? hasServiceRole)()) {
      return NextResponse.json(
        { error: 'Server cannot link organizations (missing service role).' },
        { status: 503 }
      );
    }

    const userClient = deps.createUserClient
      ? deps.createUserClient(url, anon, token)
      : (createClient(url, anon, {
          global: { headers: { Authorization: `Bearer ${token}` } },
          auth: { autoRefreshToken: false, persistSession: false },
        }) as unknown as FounderUserClient);
    const {
      data: { user },
      error: userErr,
    } = await userClient.auth.getUser();
    if (userErr || !user) {
      return NextResponse.json({ error: 'Invalid session' }, { status: 401 });
    }

    const body = (await req.json().catch(() => ({}))) as {
      organizationId?: number | string | null;
      pending?: PendingSignup | null;
      profile?: ProfileBody | null;
    };

    const admin = (deps.getAdmin ?? getSupabaseAdmin)();
    let orgId = body.organizationId ?? null;
    let orgType = '';
    let createdBy: string | null = null;
    let existingForGrant: FounderOrgRow | null = null;
    let createdInRequest: { id: number | string; createdAt: string | null } | null = null;
    let trialColumnRead = false;

    if (orgId == null || orgId === '') {
      let pending = body.pending;
      if (
        refuseClaimOrgAutoCreate(
          pending,
          (user.user_metadata || null) as Record<string, unknown> | null
        )
      ) {
        return NextResponse.json(
          { error: 'This clinic invite was not claimed. A new organization was not created.' },
          { status: 409 }
        );
      }
      if (!pending?.name || !pending.orgType) {
        return NextResponse.json(
          { error: 'Organization name and type are required.' },
          { status: 400 }
        );
      }
      // 000919 rev 3 (QA #309 H3): the service role skips RLS here, so the
      // route enforces the same rules before inserting: allow-listed type, and
      // no customer-side org founded by a current shop member.
      const newOrg = await checkFounderNewOrg(admin, { userId: user.id, orgType: pending.orgType });
      if (!newOrg.ok) {
        return NextResponse.json({ error: newOrg.error }, { status: newOrg.status });
      }
      // Created in this request: the one place a trial is granted outright.
      // trial_granted_at rides on the same insert as the grant.
      pending = { ...pending, orgType: newOrg.orgType };
      const row = markTrialOnInsert(organizationInsertFromPending(pending, user.id));
      // One complimentary signup grant per user. A second shop stays Free.
      if (
        row.premium_grant === COMPLIMENTARY_PREMIUM_GRANT_SIGNUP &&
        (await complimentarySignupAlreadyUsed(admin, user.id))
      ) {
        stripSignupGrantFields(row);
      }
      row.created_by = user.id;
      delete row.num_lasers;
      let { data, error } = await admin
        .from('organizations')
        .insert(row)
        .select('id, type, created_by, created_at')
        .maybeSingle();
      if (error && isTrialGrantedAtMissing(error.message) && 'trial_granted_at' in row) {
        // 000915 not applied yet. A new org gets its trial once by construction.
        delete row.trial_granted_at;
        ({ data, error } = await admin
          .from('organizations')
          .insert(row)
          .select('id, type, created_by, created_at')
          .maybeSingle());
      }
      if (error || data?.id == null) {
        return NextResponse.json(
          { error: error?.message || 'Could not create your organization.' },
          { status: 400 }
        );
      }
      orgId = data.id;
      orgType = String(data.type || pending.orgType);
      createdBy = String(data.created_by || user.id);
      createdInRequest = {
        id: data.id,
        createdAt: (data as { created_at?: string | null }).created_at ?? new Date().toISOString(),
      };
      if (row.premium_grant === COMPLIMENTARY_PREMIUM_GRANT_SIGNUP) {
        const claim = await recordSignupGrantClaim(admin, user.id, data.id);
        if (claim === 'duplicate' || claim === 'error') {
          stripSignupGrantFields(row);
          await clearSignupGrantOnOrg(admin, data.id);
        }
      }
    } else {
      const loaded = await loadFounderOrg(admin, orgId);
      const org = loaded.org;
      if (loaded.error || !org) {
        return NextResponse.json({ error: 'Organization not found.' }, { status: 404 });
      }
      orgType = String(org.type || '');
      createdBy = org.created_by ? String(org.created_by) : null;
      existingForGrant = org;
      trialColumnRead = loaded.trialColumnRead;
    }

    const decision = decideFounderLink({
      callerId: user.id,
      orgCreatedBy: createdBy,
      orgType,
    });
    if (!decision.ok) {
      return NextResponse.json({ error: decision.error }, { status: decision.status });
    }

    // Every path, new or existing: created_by alone doesn't make the caller
    // its founder (a removed tech is still created_by on the clinics they
    // added). Same rule as org_unclaimed_new in 000916, plus 000917/000919: a
    // customer org created by a shop user, stamped, or already served is never
    // claimable. A new org refused here (e.g. stamped by a race) is removed.
    {
      const claim = await loadFounderClaimState(admin, orgId as number | string, user.id);
      const allowed = founderClaimAllowed({
        ...claim,
        orgType,
        orgCreatedAt: createdInRequest
          ? createdInRequest.createdAt
          : (existingForGrant as { created_at?: string | null } | null)?.created_at ?? null,
      });
      if (!allowed.ok) {
        if (createdInRequest) {
          await admin
            .from('organizations')
            .delete()
            .eq('id', createdInRequest.id)
            .eq('created_by', user.id);
          await releaseSignupGrantClaim(admin, user.id, createdInRequest.id);
        }
        return NextResponse.json({ error: allowed.error }, { status: allowed.status });
      }
    }

    // Existing org: one trial ever (trial_granted_at), and only while the org
    // is new (24h). Expiry/removal clear the premium fields but never
    // trial_granted_at, so a visit can't re-grant. Unreadable column: no grant.
    if (existingForGrant) {
      await grantSignupTrialIfEligible(admin, {
        org: existingForGrant,
        callerId: user.id,
        trialColumnRead,
      });
    }

    const profile = body.profile || {};
    // Org pointer and home membership are one transaction in set_home_membership.
    // Writing organization_id here would let the profile trigger mark a second home
    // before that call, and a failed call could not undo it.
    const profileUpdate: Record<string, unknown> = {
      updated_at: new Date().toISOString(),
    };
    if (profile.firstName) profileUpdate.first_name = profile.firstName;
    if (profile.lastName) profileUpdate.last_name = profile.lastName;
    if (profile.phone !== undefined) profileUpdate.phone = profile.phone || null;
    if (profile.jobTitle) profileUpdate.job_title = profile.jobTitle;
    if (profile.bio !== undefined) profileUpdate.bio = profile.bio || null;
    if (profile.onboardingCompleted != null) {
      profileUpdate.onboarding_completed = profile.onboardingCompleted;
      if (profile.onboardingCompleted) {
        profileUpdate.onboarding_completed_at = new Date().toISOString();
      }
    }
    const extraRoles = safeAdditionalRoles(profile.additionalRoles);
    if (extraRoles) profileUpdate.additional_roles = extraRoles;
    if (user.email) profileUpdate.email = user.email.toLowerCase();

    let { data: profileRows, error: profileError } = await admin
      .from('user_profiles')
      .update(profileUpdate)
      .eq('id', user.id)
      .select('id');
    if (profileError && /additional_roles|onboarding_completed_at|column/i.test(profileError.message || '')) {
      delete profileUpdate.additional_roles;
      delete profileUpdate.onboarding_completed_at;
      ({ data: profileRows, error: profileError } = await admin
        .from('user_profiles')
        .update(profileUpdate)
        .eq('id', user.id)
        .select('id'));
    }
    if (profileError || !profileRows?.length) {
      const insertRow = { id: user.id, ...profileUpdate };
      const inserted = await admin
        .from('user_profiles')
        .upsert(insertRow, { onConflict: 'id' })
        .select('id');
      profileError = inserted.error;
    }
    if (profileError) {
      return NextResponse.json(
        { error: profileError.message || 'Could not link your profile.' },
        { status: 500 }
      );
    }

    if (orgId == null || orgId === '') {
      return NextResponse.json({ error: 'Organization not found.' }, { status: 500 });
    }
    const organizationId = orgId;

    const membership = await upsertMembership(admin, {
      userId: user.id,
      organizationId,
      role: decision.role,
      isHome: true,
      syncProfile: true,
    });
    if (!membership.ok) {
      return NextResponse.json(
        { error: membership.error || 'Could not save organization membership.' },
        { status: 500 }
      );
    }

    const active = await setActiveOrganization(admin, {
      userId: user.id,
      organizationId,
      role: decision.role,
    });
    if (!active.ok) {
      return NextResponse.json(
        { error: active.error || 'Could not activate the organization.' },
        { status: 500 }
      );
    }

    if (createdInRequest) {
      await maybeSendOrgWelcomeSafe({
        organizationId,
        orgType,
        recipientEmail: user.email,
        contactName: welcomeContactFirstName(
          profile.firstName,
          user.user_metadata && typeof user.user_metadata.first_name === 'string' ? user.user_metadata.first_name : null
        ),
        userId: user.id,
        trigger: 'founder',
        admin,
      });
    }

    return NextResponse.json({
      ok: true,
      organizationId,
      role: decision.role,
    });
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : 'Organization setup failed';
    console.error('org founder', e);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
