import type { SupabaseClient } from '@supabase/supabase-js';
import {
  isClaimSignupWithoutToken,
  readClaimToken,
  refuseClaimOrgAutoCreate,
} from '@/lib/claim-signup-metadata';
import { destAfterInviteClaim, inviteInPlay, postTeamClaim, teamClaimBody } from '@/lib/invite-claim';
import { postFounderOrganization } from '@/lib/org-founder-client';
import { applyComplimentarySignupFields } from '@/lib/complimentary-premium';
import { optionalContactError, optionalContactValues } from '@/lib/fax-address';
import { exactTextImatch, textsMatchCaseInsensitive } from '@/lib/email-match';

const KEY = 'tsp-pending-signup';

export type PendingSignupKind = 'company' | 'owner' | 'supplier';

export type PendingSignup = {
  kind: PendingSignupKind;
  name: string;
  firstName: string;
  lastName: string;
  email: string;
  phone?: string | null;
  fax?: string | null;
  address?: string | null;
  addressLine2?: string | null;
  city?: string | null;
  state?: string | null;
  website?: string | null;
  role: string;
  orgType: string;
  extra?: Record<string, any>;
};

function storage(): Storage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function savePendingSignup(p: PendingSignup) {
  try {
    const raw = JSON.stringify(p);
    const store = storage();
    if (store) store.setItem(KEY, raw);
    try {
      sessionStorage.setItem(KEY, raw);
    } catch {
      /* ignore */
    }
  } catch {
    /* ignore */
  }
}

export function loadPendingSignup(): PendingSignup | null {
  try {
    const store = storage();
    const raw = (store && store.getItem(KEY)) || sessionStorage.getItem(KEY);
    if (!raw) return null;
    return JSON.parse(raw) as PendingSignup;
  } catch {
    return null;
  }
}

export function clearPendingSignup() {
  try {
    storage()?.removeItem(KEY);
  } catch {
    /* ignore */
  }
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    /* ignore */
  }
}

export function destForKind(kind: PendingSignupKind, _hasLasers = false): string {
  if (kind === 'company') return '/onboarding';
  if (kind === 'owner') return '/my-lasers?justSetup=1';
  return '/?justSetup=1';
}

export type PendingEquipmentItem = {
  manufacturer: string;
  model: string;
  serial_number: string;
};

/** Core org row — never include dropped columns such as organizations.num_lasers.
 *  Do not send ticket_prefix on insert — live trg_org_ticket_prefix uniquifies when it is NULL.
 *  Sending a prefix skips that path. See set_org_ticket_prefix (char(3) only).
 */
export function organizationInsertFromPending(pending: PendingSignup, userId: string): Record<string, unknown> {
  const contactError = optionalContactError({ fax: pending.fax, address_line2: pending.addressLine2 });
  if (contactError) throw new Error(contactError);
  const contact = optionalContactValues({ fax: pending.fax, address_line2: pending.addressLine2 });
  const orgInsert: Record<string, unknown> = {
    name: pending.name,
    type: pending.orgType,
    address: pending.address || null,
    address_line2: contact.address_line2,
    city: pending.city || null,
    state: pending.state || null,
    phone: pending.phone || null,
    fax: contact.fax,
    website: pending.website || null,
    created_by: userId,
    // Repair companies get time-boxed complimentary Premium. Others stay Free.
    is_premium: false,
  };
  applyComplimentarySignupFields(orgInsert, pending.orgType);

  if (pending.kind === 'company') {
    orgInsert.services_offered = pending.extra?.services_offered || null;
    orgInsert.num_techs = pending.extra?.num_techs ?? null;
  }
  if (pending.kind === 'owner') {
    orgInsert.facility_type = pending.extra?.facility_type || facilityTypeForOwnerOrg(pending.orgType);
    orgInsert.preferred_services = pending.extra?.preferred_services || null;
    const count = pending.extra?.num_laser_systems ?? pending.extra?.num_lasers;
    if (count != null && Number.isFinite(Number(count))) {
      orgInsert.num_laser_systems = Number(count);
    }
  }
  if (pending.kind === 'supplier') {
    orgInsert.num_techs = pending.extra?.num_techs ?? null;
    orgInsert.tax_id = pending.extra?.tax_id || null;
    orgInsert.services_offered = pending.extra?.services_offered || null;
  }

  delete orgInsert.num_lasers;
  return orgInsert;
}

export function facilityTypeForOwnerOrg(orgType?: string | null): string | null {
  const t = String(orgType || '').toLowerCase().trim();
  if (t === 'laser_rental') return 'Rental company';
  if (t === 'laser_reseller') return 'Reseller inventory';
  return null;
}

const OWNER_ORG_TYPES = new Set(['customer', 'laser_clinic', 'laser_rental', 'laser_reseller']);

/**
 * Rebuild the founder payload from auth user_metadata when localStorage is empty
 * (Gmail/Outlook open the confirm link in a new tab).
 */
export function pendingSignupFromMetadata(user: {
  email?: string | null;
  user_metadata?: Record<string, any> | null;
}): PendingSignup | null {
  const meta = user?.user_metadata || {};
  if (meta.invited_member) return null;
  // Failed claim leftovers and in-progress claim tokens must not become a new clinic.
  if (isClaimSignupWithoutToken(meta)) return null;

  const role = String(meta.role || '').toLowerCase().trim();
  const orgType = String(meta.organization_type || '').toLowerCase().trim();
  const name = String(meta.company || meta.facility || '').trim();
  const signupKind = String(meta.signup_kind || '').toLowerCase().trim();

  let kind: PendingSignupKind | null = null;
  if (
    signupKind === 'company' ||
    role === 'company_admin' ||
    role === 'admin' ||
    orgType === 'service_company'
  ) {
    kind = 'company';
  } else if (
    signupKind === 'owner' ||
    role === 'owner' ||
    role === 'customer' ||
    OWNER_ORG_TYPES.has(orgType)
  ) {
    kind = 'owner';
  } else if (
    signupKind === 'supplier' ||
    role === 'parts_supplier' ||
    role === 'supplier' ||
    orgType === 'parts_supplier'
  ) {
    kind = 'supplier';
  }

  if (!kind) return null;
  if (!name && !role && !orgType) return null;
  if (kind === 'owner' && readClaimToken(meta.claim_token)) return null;

  const resolvedOrgType =
    orgType ||
    (kind === 'company' ? 'service_company' : kind === 'owner' ? 'customer' : 'parts_supplier');
  const resolvedRole =
    role ||
    (kind === 'company' ? 'company_admin' : kind === 'owner' ? 'owner' : 'parts_supplier');

  return {
    kind,
    name: name || 'My Organization',
    firstName: String(meta.first_name || ''),
    lastName: String(meta.last_name || ''),
    email: String(user.email || ''),
    phone: meta.phone || null,
    address: meta.address || null,
    city: meta.city || null,
    state: meta.state || null,
    website: meta.website || null,
    role: resolvedRole,
    orgType: resolvedOrgType,
    extra: {
      job_title: meta.job_title || null,
      services_offered: meta.services_offered || null,
      facility_type: meta.facility_type || facilityTypeForOwnerOrg(resolvedOrgType),
      preferred_services: meta.preferred_services || null,
      num_laser_systems: meta.num_laser_systems ?? meta.num_lasers ?? null,
      claimToken: meta.claim_token || null,
    },
  };
}

export function resolvePendingSignup(user: {
  email?: string | null;
  user_metadata?: Record<string, any> | null;
}): PendingSignup | null {
  const stored = loadPendingSignup();
  const email = (user.email || '').toLowerCase();
  let pending: PendingSignup | null = null;
  if (stored && stored.email && stored.email.toLowerCase() === email) {
    pending = stored;
  } else if (stored) {
    // Leftover payload from another account in this browser — do not apply it.
    clearPendingSignup();
  }
  if (!pending) pending = pendingSignupFromMetadata(user);
  if (refuseClaimOrgAutoCreate(pending, user?.user_metadata)) {
    clearPendingSignup();
    return null;
  }
  return pending;
}

function pendingMatchesSession(
  userId: string,
  pending: PendingSignup,
  sessionUser: { id?: string; email?: string | null } | null
): boolean {
  if (!sessionUser?.id || sessionUser.id !== userId) return false;
  const pendingEmail = (pending.email || '').toLowerCase().trim();
  const sessionEmail = (sessionUser.email || '').toLowerCase().trim();
  return !!pendingEmail && pendingEmail === sessionEmail;
}

export async function findCreatedOrganization(
  supabase: SupabaseClient,
  userId: string,
  name: string
): Promise<string | number | null> {
  const trimmed = (name || '').trim();
  if (!trimmed) return null;
  const { data } = await supabase
    .from('organizations')
    .select('id, name')
    .eq('created_by', userId)
    .filter('name', 'imatch', exactTextImatch(trimmed))
    .order('id', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (!data || !textsMatchCaseInsensitive(data.name, trimmed)) return null;
  return data.id ?? null;
}

async function linkFounderProfile(
  supabase: SupabaseClient,
  userId: string,
  orgId: string | number,
  pending: PendingSignup
): Promise<void> {
  const founderComplete = pending.kind !== 'company';
  const {
    data: { session },
  } = await supabase.auth.getSession();
  if (!session?.access_token) {
    throw new Error('Sign in required to finish organization setup.');
  }
  const linked = await postFounderOrganization(session.access_token, {
    organizationId: orgId,
    profile: {
      firstName: pending.firstName,
      lastName: pending.lastName,
      phone: pending.phone || null,
      jobTitle: pending.extra?.job_title || null,
      bio: pending.extra?.bio || null,
      onboardingCompleted: founderComplete,
    },
  });
  if (!linked.ok || linked.organizationId == null) {
    throw new Error(linked.error || 'Organization created but profile link failed.');
  }

  const { data: check } = await supabase
    .from('user_profiles')
    .select('organization_id')
    .eq('id', userId)
    .maybeSingle();
  if (!check?.organization_id) {
    throw new Error('Organization created but could not link your account. Open Onboarding to finish.');
  }

  await ensureOrganizationMembership(supabase, {
    user_id: userId,
    organization_id: orgId,
    role: pending.role || 'company_admin',
    is_home: true,
  });
}

/**
 * Home membership for an org this user created. Writes go through
 * POST /api/org/founder (service role). The client does not INSERT
 * organization_memberships and does not set role from the caller.
 */
export async function ensureOrganizationMembership(
  supabase: SupabaseClient,
  row: {
    user_id: string;
    organization_id: string | number;
    role: string;
    is_home: boolean;
  }
): Promise<void> {
  try {
    const {
      data: { session },
    } = await supabase.auth.getSession();
    if (!session?.access_token) {
      console.warn('organization_memberships insert skipped: not signed in');
      return;
    }
    const linked = await postFounderOrganization(session.access_token, {
      organizationId: row.organization_id,
    });
    if (!linked.ok) {
      console.warn('organization_memberships insert', linked.error);
    }
  } catch (err) {
    console.warn('organization_memberships insert', err);
  }
}

/**
 * Create org + link founder profile from a pending signup payload.
 * Does not return success until user_profiles.organization_id is actually set.
 */
export async function applyPendingSignup(
  supabase: SupabaseClient,
  userId: string,
  pending: PendingSignup
): Promise<{ orgId: string | number | null; dest: string; blockedClaim?: boolean }> {
  const {
    data: { user: sessionUser },
  } = await supabase.auth.getUser();
  if (!pendingMatchesSession(userId, pending, sessionUser)) {
    clearPendingSignup();
    throw new Error('Signup details do not match the signed-in account. Sign out and try again.');
  }

  try {
    const { data: { session } } = await supabase.auth.getSession();
    // Email claim always runs. A clinic claimToken on the pending payload is not a gate.
    if (session?.access_token) {
      const claim = await postTeamClaim(session.access_token, teamClaimBody());
      if (inviteInPlay(claim)) {
        clearPendingSignup();
        return {
          orgId: claim.organization_id ?? null,
          dest: destAfterInviteClaim(claim, '/onboarding/member'),
        };
      }
    }
  } catch {
    /* no invite or claim failed — continue founder org create */
  }

  if (refuseClaimOrgAutoCreate(pending, sessionUser?.user_metadata)) {
    clearPendingSignup();
    return { orgId: null, dest: '/onboarding', blockedClaim: true };
  }

  const { data: existing } = await supabase
    .from('user_profiles')
    .select('organization_id, role')
    .eq('id', userId)
    .maybeSingle();

  if (existing?.organization_id) {
    const { data: linkedOrg } = await supabase
      .from('organizations')
      .select('id, created_by')
      .eq('id', existing.organization_id)
      .maybeSingle();
    const ownOrg = linkedOrg && String(linkedOrg.created_by) === String(userId);
    // Never rewrite role onto an org this user did not create (stolen / invite / other account).
    if (ownOrg && pending.kind !== 'company' && existing.role !== pending.role) {
      const prior = String(existing.role || '').toLowerCase();
      if (!prior || prior === 'fse' || prior === 'pending' || prior === 'engineer') {
        await linkFounderProfile(supabase, userId, existing.organization_id, pending);
      }
    }
    if (ownOrg) {
      await insertPendingOwnerEquipment(supabase, existing.organization_id, pending);
    }
    clearPendingSignup();
    return { orgId: existing.organization_id, dest: destForKind(pending.kind) };
  }

  const orphan = await findCreatedOrganization(supabase, userId, pending.name);
  let orgId = orphan;
  if (!orgId) {
    const {
      data: { session },
    } = await supabase.auth.getSession();
    if (!session?.access_token) {
      throw new Error('Sign in required to finish organization setup.');
    }
    const created = await postFounderOrganization(session.access_token, {
      pending: pending as unknown as Record<string, unknown>,
      profile: {
        firstName: pending.firstName,
        lastName: pending.lastName,
        phone: pending.phone || null,
        jobTitle: pending.extra?.job_title || null,
        bio: pending.extra?.bio || null,
        onboardingCompleted: pending.kind !== 'company',
      },
    });
    if (!created.ok || created.organizationId == null) {
      throw new Error(created.error || 'Could not create your organization. Try again or sign in to finish setup.');
    }
    orgId = created.organizationId;
  } else {
    await linkFounderProfile(supabase, userId, orgId, pending);
  }
  await insertPendingOwnerEquipment(supabase, orgId, pending);

  clearPendingSignup();
  return { orgId, dest: destForKind(pending.kind) };
}

async function insertPendingOwnerEquipment(
  supabase: SupabaseClient,
  orgId: string | number,
  pending: PendingSignup
): Promise<void> {
  if (pending.kind !== 'owner') return;
  const items = Array.isArray(pending.extra?.equipment) ? pending.extra.equipment : [];
  for (const raw of items) {
    const manufacturer = String(raw?.manufacturer || '').trim() || 'Unknown';
    const model = String(raw?.model || raw?.modelKey || '').trim();
    const serial = String(raw?.serial_number || raw?.serialNumber || '').trim() || 'TBD';
    if (!model) continue;
    const payload = {
      customer_organization_id: orgId,
      manufacturer,
      model,
      serial_number: serial,
    };
    const { error } = await supabase.from('equipment').insert(payload);
    if (error) {
      const r2 = await supabase.from('equipment').insert(payload);
      if (r2.error) {
        console.error('Signup equipment insert failed', r2.error);
      }
    }
  }
}
