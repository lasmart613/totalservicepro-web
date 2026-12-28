/**
 * Who may edit / unpublish a marketplace listing.
 * Current members only. Owners and admins manage every listing of their org.
 * Other current members manage only listings they created.
 * A listing with no organization stays with its seller or creator.
 */

import { sameOrg } from '../org-membership.ts';
import { isAdmin, isSupplier, normalizeRole, type OrgTypeLike, type RoleLike } from '../roles.ts';
import { supplierPrincipalRoleMayManage } from './supplier-principal.ts';

export type ListingOwnershipFields = {
  seller_id?: string | null;
  created_by?: string | null;
  organization_id?: string | number | null;
};

export type ListingMembership = {
  organization_id?: string | number | null;
  role?: RoleLike;
};

export type ListingActor = {
  userId?: string | null;
  orgId?: string | number | null;
  role?: RoleLike;
  orgType?: OrgTypeLike;
  membershipOrgIds?: Array<string | number | null | undefined>;
  memberships?: ListingMembership[];
  supplierPrincipalOrgIds?: Array<string | number | null | undefined>;
};

/** Statuses that stay off the public marketplace (sold can still show as sold-out). */
const HIDDEN_PUBLIC_STATUS = new Set(['removed', 'expired', 'inactive', 'closed', 'draft']);

export function isPublicListingStatus(status?: string | null): boolean {
  const s = String(status ?? '')
    .trim()
    .toLowerCase();
  if (!s) return true;
  return !HIDDEN_PUBLIC_STATUS.has(s);
}

export function isListingOwner(listing: ListingOwnershipFields | null | undefined, userId?: string | null): boolean {
  if (!listing || !userId) return false;
  return listing.seller_id === userId || listing.created_by === userId;
}

/**
 * Roles that may manage a supplier storefront and, historically, org listings.
 * Listing manage rights now use canManageAllOrgListings. Storefront keeps this.
 */
export function canManageOrgListings(role?: RoleLike, orgType?: OrgTypeLike): boolean {
  const r = normalizeRole(role);
  if (isAdmin(role)) return true;
  if (r === 'owner' || r === 'parts_supplier' || r === 'supplier') return true;
  if (isSupplier(role, orgType)) return true;
  return false;
}

/** Proposed default: current owners and admins manage every listing of the org. */
export function canManageAllOrgListings(role?: RoleLike): boolean {
  const r = normalizeRole(role);
  return r === 'owner' || r === 'admin' || r === 'company_admin';
}

export function actorIsCurrentOrgMember(
  listing: ListingOwnershipFields | null | undefined,
  actor: ListingActor
): boolean {
  if (!listing || listing.organization_id == null) return false;
  if ((actor.memberships || []).some((row) => sameOrg(row.organization_id, listing.organization_id))) {
    return true;
  }
  return (actor.membershipOrgIds || []).some((id) => sameOrg(id, listing.organization_id));
}

export function actorBelongsToListingOrg(
  listing: ListingOwnershipFields | null | undefined,
  actor: ListingActor
): boolean {
  return actorIsCurrentOrgMember(listing, actor);
}

export function actorListingOrgRole(
  listing: ListingOwnershipFields | null | undefined,
  actor: ListingActor
): string {
  if (!listing || listing.organization_id == null) return '';
  const match = (actor.memberships || []).find((row) => sameOrg(row.organization_id, listing.organization_id));
  if (match) return normalizeRole(match.role);
  return '';
}

export function canManageMarketplaceListing(
  listing: ListingOwnershipFields | null | undefined,
  actor: ListingActor
): boolean {
  if (!listing || !actor.userId) return false;
  if (listing.organization_id == null) return isListingOwner(listing, actor.userId);
  if (!actorIsCurrentOrgMember(listing, actor)) return false;
  if (isListingOwner(listing, actor.userId)) return true;
  if (
    actorIsSupplierPrincipal(listing.organization_id, actor) &&
    supplierPrincipalRoleMayManage(actorListingOrgRole(listing, actor))
  ) {
    return true;
  }
  return canManageAllOrgListings(actorListingOrgRole(listing, actor));
}

export function actorIsSupplierPrincipal(
  organizationId: string | number | null | undefined,
  actor: ListingActor
): boolean {
  if (organizationId == null) return false;
  return (actor.supplierPrincipalOrgIds || []).some((id) => sameOrg(id, organizationId));
}
