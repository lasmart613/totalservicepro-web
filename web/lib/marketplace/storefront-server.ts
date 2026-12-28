/**
 * Server helpers for optional parts-seller storefronts.
 * Do not import from client components.
 */

import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { loadOrgPlanRow } from '../org-plan-load.ts';
import {
  lookupCurrentOrgMembershipRole,
  MEMBERSHIP_LOOKUP_ERROR,
  type CurrentMembershipRoleResult,
  type MembershipClient,
} from '../org-current-membership.ts';
import { getSupabaseAdmin, hasServiceRole } from '../supabase/admin.ts';
import { getMarketplaceCaller, type MarketplaceCaller } from './caller.ts';
import { lookupSupplierPrincipal } from './supplier-principal.ts';
import {
  canBulkUploadSupplierInventory,
  canEnableSupplierStorefront,
  canManageStorefrontSettings,
  canManageSupplierStorefront,
  clipStorefrontBio,
  isPublicStorefront,
  publicSellerView,
  isValidStorefrontSlug,
  slugifyStorefront,
  toPublicSellerCard,
  uniqueStorefrontSlug,
  type SellerStorefrontFields,
} from './storefront.ts';

export const STOREFRONT_ORG_SELECTS = [
  'id, name, type, logo_url, website, email, phone, city, state, is_premium, subscription_tier, plan, premium_until, premium_grant, storefront_enabled, storefront_slug, storefront_bio',
  'id, name, type, logo_url, website, email, phone, city, state, is_premium, subscription_tier, plan, premium_until, storefront_enabled, storefront_slug, storefront_bio',
  'id, name, type, logo_url, website, email, phone, city, state, is_premium, subscription_tier, plan, storefront_enabled, storefront_slug, storefront_bio',
  'id, name, type, logo_url, website, email, phone, city, state, is_premium, storefront_enabled, storefront_slug, storefront_bio',
  'id, name, type, logo_url, website, email, phone, city, state, is_premium',
] as const;

function missingColumn(message?: string): boolean {
  return /storefront_|subscription_tier|premium_until|premium_grant|\bplan\b|column|does not exist|schema cache/i.test(
    message || ''
  );
}

/**
 * The caller's OWN seller org (storefront management). Safe columns only:
 * STOREFRONT_ORG_SELECTS never includes notes, tax_id or Stripe ids.
 * For another org (a listing's seller) use loadPublicSellerOrg.
 */
export async function loadSellerOrg(orgId: string | number): Promise<SellerStorefrontFields | null> {
  if (!hasServiceRole()) return null;
  const admin = getSupabaseAdmin();
  for (const columns of STOREFRONT_ORG_SELECTS) {
    const { data, error } = await admin.from('organizations').select(columns).eq('id', orgId).maybeSingle();
    if (!error) {
      const plan = await loadOrgPlanRow(admin, orgId);
      return { ...(data as SellerStorefrontFields), ...(plan || {}) };
    }
    if (!missingColumn(error.message)) break;
  }
  return null;
}

export async function loadPublicStorefrontBySlug(slug: string): Promise<SellerStorefrontFields | null> {
  if (!hasServiceRole()) return null;
  const admin = getSupabaseAdmin();
  const normalized = String(slug || '')
    .trim()
    .toLowerCase();
  if (!isValidStorefrontSlug(normalized)) return null;
  for (const columns of STOREFRONT_ORG_SELECTS) {
    const { data, error } = await admin
      .from('organizations')
      .select(columns)
      .eq('storefront_slug', normalized)
      .eq('storefront_enabled', true)
      .maybeSingle();
    if (!error) return (data as SellerStorefrontFields) || null;
    if (!missingColumn(error.message)) break;
  }
  return null;
}

export async function loadEnabledStorefronts(): Promise<SellerStorefrontFields[]> {
  if (!hasServiceRole()) return [];
  const admin = getSupabaseAdmin();
  for (const columns of STOREFRONT_ORG_SELECTS) {
    const { data, error } = await admin
      .from('organizations')
      .select(columns)
      .eq('storefront_enabled', true)
      .order('name');
    if (!error) return (data || []) as SellerStorefrontFields[];
    if (!missingColumn(error.message)) break;
  }
  return [];
}

export async function resolveStorefrontSlug(
  desired: string | null | undefined,
  name: string | null | undefined,
  orgId: string | number
): Promise<string> {
  const wanted = isValidStorefrontSlug(desired) ? String(desired).trim().toLowerCase() : uniqueStorefrontSlug(name, orgId);
  const admin = getSupabaseAdmin();
  const { data } = await admin
    .from('organizations')
    .select('id, storefront_slug')
    .eq('storefront_slug', wanted)
    .maybeSingle();
  if (!data || String(data.id) === String(orgId)) return wanted;
  const fallback = `${slugifyStorefront(wanted).slice(0, 40)}-${orgId}`.toLowerCase();
  return isValidStorefrontSlug(fallback) ? fallback : `seller-${orgId}`;
}

export function callerWithMembershipRole(
  caller: MarketplaceCaller,
  organizationId: string | number,
  role: string | null
): MarketplaceCaller {
  const memberships = [
    ...(caller.memberships || []).filter((row) => String(row.organization_id) !== String(organizationId)),
    { organization_id: organizationId, role },
  ];
  const membershipOrgIds = [...(caller.membershipOrgIds || [])];
  if (!membershipOrgIds.some((id) => String(id) === String(organizationId))) {
    membershipOrgIds.push(organizationId);
  }
  return { ...caller, role, memberships, membershipOrgIds };
}

export function decideStorefrontSellerAccess(input: {
  caller: MarketplaceCaller | null;
  membership: CurrentMembershipRoleResult | null;
  org: SellerStorefrontFields | null;
  bulk?: boolean;
  settings?: boolean;
  supplierPrincipal?: boolean;
}):
  | { ok: true; caller: MarketplaceCaller; role: string | null }
  | { ok: false; status: number; error: string; upgrade?: string } {
  if (!input.caller) return { ok: false, status: 401, error: 'Sign in required' };
  if (input.caller.orgId == null) {
    return { ok: false, status: 403, error: 'Your profile is not linked to an organization yet.' };
  }
  if (!input.membership) {
    return { ok: false, status: 503, error: MEMBERSHIP_LOOKUP_ERROR };
  }
  if (!input.membership.ok) {
    return { ok: false, status: input.membership.status, error: input.membership.error };
  }
  if (!input.membership.member) {
    return { ok: false, status: 403, error: 'You are not a current member of this organization.' };
  }
  if (!input.org) return { ok: false, status: 404, error: 'Organization not found' };
  const caller = callerWithMembershipRole(input.caller, input.caller.orgId, input.membership.role);
  if (input.settings) {
    if (!canManageStorefrontSettings(caller.role, !!input.supplierPrincipal)) {
      return {
        ok: false,
        status: 403,
        error: 'Only current owners and admins can change storefront settings.',
      };
    }
  } else if (!canManageSupplierStorefront(caller, input.org.type)) {
    return { ok: false, status: 403, error: 'Only parts-supplier team members can manage a storefront.' };
  }
  const eligible = input.bulk
    ? canBulkUploadSupplierInventory(caller.role, input.org.type, input.org)
    : canEnableSupplierStorefront(caller.role, input.org.type, input.org);
  if (!eligible) {
    return {
      ok: false,
      status: 403,
      error: input.bulk
        ? 'Bulk inventory upload is for Premium and Team parts suppliers.'
        : 'Supplier storefronts are a Premium / Team option. Upgrade on /plans?role=supplier.',
      upgrade: '/plans?role=supplier',
    };
  }
  return { ok: true, caller, role: input.membership.role };
}

export async function requireCurrentOrgMembershipRole(
  userId: string,
  organizationId: unknown,
  client?: MembershipClient
): Promise<CurrentMembershipRoleResult> {
  const admin = client ?? (hasServiceRole() ? getSupabaseAdmin() : null);
  if (!admin) return { ok: false, status: 503, error: MEMBERSHIP_LOOKUP_ERROR };
  return lookupCurrentOrgMembershipRole(admin, userId, organizationId);
}

export async function requireStorefrontSeller(
  req: NextRequest,
  opts: { bulk?: boolean; settings?: boolean } = {}
): Promise<
  | { ok: true; caller: MarketplaceCaller; org: SellerStorefrontFields; orgId: string | number }
  | { ok: false; response: NextResponse }
> {
  const caller = await getMarketplaceCaller(req);
  if (!caller) {
    return { ok: false, response: NextResponse.json({ error: 'Sign in required' }, { status: 401 }) };
  }
  if (!hasServiceRole()) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: 'Storefront unavailable. Add SUPABASE_SERVICE_ROLE_KEY on Netlify.' },
        { status: 503 }
      ),
    };
  }
  if (caller.orgId == null) {
    return {
      ok: false,
      response: NextResponse.json({ error: 'Your profile is not linked to an organization yet.' }, { status: 403 }),
    };
  }
  const membership = await requireCurrentOrgMembershipRole(caller.userId, caller.orgId);
  const org = membership.ok && membership.member ? await loadSellerOrg(caller.orgId) : null;
  const supplierPrincipal =
    membership.ok && membership.member
      ? await lookupSupplierPrincipal(getSupabaseAdmin(), caller.userId, caller.orgId, true)
      : false;
  const decision = decideStorefrontSellerAccess({
    caller,
    membership,
    org,
    bulk: opts.bulk,
    settings: opts.settings,
    supplierPrincipal,
  });
  if (!decision.ok) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: decision.error, ...(decision.upgrade ? { upgrade: decision.upgrade } : {}) },
        { status: decision.status }
      ),
    };
  }
  return { ok: true, caller: decision.caller, org: org as SellerStorefrontFields, orgId: caller.orgId };
}

/**
 * A listing's seller as seen by anyone: the storefront fields when the seller
 * has a public storefront, otherwise only { id, name, type }.
 */
export async function loadPublicSellerOrg(orgId: string | number): Promise<SellerStorefrontFields | null> {
  return publicSellerView(await loadSellerOrg(orgId));
}

export async function resolveListingStorefront(organizationId?: string | number | null) {
  if (organizationId == null) return null;
  const org = await loadPublicSellerOrg(organizationId);
  if (!org || !isPublicStorefront(org)) return null;
  const card = toPublicSellerCard(org);
  if (!card) return null;
  return { name: card.name, slug: card.slug, href: card.href, featured: card.featured };
}

export function normalizeStorefrontWrite(input: {
  enabled?: unknown;
  slug?: unknown;
  bio?: unknown;
  name?: unknown;
}): { storefront_enabled?: boolean; storefront_slug?: string | null; storefront_bio?: string | null; name?: string } {
  const out: {
    storefront_enabled?: boolean;
    storefront_slug?: string | null;
    storefront_bio?: string | null;
    name?: string;
  } = {};
  if (typeof input.enabled === 'boolean') out.storefront_enabled = input.enabled;
  if (input.slug !== undefined) {
    const slug = String(input.slug || '')
      .trim()
      .toLowerCase();
    out.storefront_slug = slug ? slugifyStorefront(slug) : null;
  }
  if (input.bio !== undefined) out.storefront_bio = clipStorefrontBio(input.bio) || null;
  if (input.name !== undefined) {
    const name = String(input.name || '').trim();
    if (name) out.name = name.slice(0, 120);
  }
  return out;
}
