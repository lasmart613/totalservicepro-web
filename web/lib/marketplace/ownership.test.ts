import assert from 'node:assert/strict';
import test from 'node:test';
import {
  actorBelongsToListingOrg,
  canManageAllOrgListings,
  canManageMarketplaceListing,
  canManageOrgListings,
  isListingOwner,
  isPublicListingStatus,
} from './ownership.ts';

const listing = {
  seller_id: 'seller-1',
  created_by: 'creator-1',
  organization_id: 42,
};

const personal = {
  seller_id: 'seller-1',
  created_by: 'creator-1',
  organization_id: null,
};

test('listing owner is seller_id or created_by', () => {
  assert.equal(isListingOwner(listing, 'seller-1'), true);
  assert.equal(isListingOwner(listing, 'creator-1'), true);
  assert.equal(isListingOwner(listing, 'stranger'), false);
  assert.equal(isListingOwner(listing, null), false);
});

test('removed listings are hidden from the public marketplace; sold can still show', () => {
  assert.equal(isPublicListingStatus('active'), true);
  assert.equal(isPublicListingStatus(null), true);
  assert.equal(isPublicListingStatus('sold'), true);
  assert.equal(isPublicListingStatus('removed'), false);
  assert.equal(isPublicListingStatus('draft'), false);
  assert.equal(isPublicListingStatus('inactive'), false);
});

test('storefront helper still treats supplier roles as org managers', () => {
  assert.equal(canManageOrgListings('company_admin', 'parts_supplier'), true);
  assert.equal(canManageOrgListings('admin', 'parts_supplier'), true);
  assert.equal(canManageOrgListings('parts_supplier', 'parts_supplier'), true);
  assert.equal(canManageOrgListings('fse', 'service_company'), false);
  assert.equal(canManageOrgListings('customer', 'laser_clinic'), false);
});

test('only current owners and admins manage every org listing', () => {
  assert.equal(canManageAllOrgListings('owner'), true);
  assert.equal(canManageAllOrgListings('company_admin'), true);
  assert.equal(canManageAllOrgListings('admin'), true);
  assert.equal(canManageAllOrgListings('parts_supplier'), false);
  assert.equal(canManageAllOrgListings('fse'), false);
});

test('strangers cannot manage another seller listing', () => {
  assert.equal(
    canManageMarketplaceListing(listing, {
      userId: 'stranger',
      orgId: 99,
      role: 'parts_supplier',
      orgType: 'parts_supplier',
      membershipOrgIds: [99],
    }),
    false
  );
});

test('a former member cannot manage an org listing they created', () => {
  assert.equal(
    canManageMarketplaceListing(listing, {
      userId: 'seller-1',
      orgId: 42,
      role: 'owner',
      membershipOrgIds: [],
    }),
    false
  );
});

test('a current member can manage a listing they created', () => {
  assert.equal(
    canManageMarketplaceListing(listing, {
      userId: 'seller-1',
      orgId: 42,
      role: 'fse',
      membershipOrgIds: [42],
    }),
    true
  );
});

test('a personal listing with no organization stays with its creator', () => {
  assert.equal(
    canManageMarketplaceListing(personal, {
      userId: 'seller-1',
      membershipOrgIds: [],
    }),
    true
  );
  assert.equal(
    canManageMarketplaceListing(personal, {
      userId: 'stranger',
      membershipOrgIds: [42],
    }),
    false
  );
});

test('current owners and admins can manage a teammate listing', () => {
  assert.equal(actorBelongsToListingOrg(listing, { membershipOrgIds: [42] }), true);
  assert.equal(
    canManageMarketplaceListing(listing, {
      userId: 'larry',
      orgId: 42,
      role: 'owner',
      membershipOrgIds: [42],
      memberships: [{ organization_id: 42, role: 'owner' }],
    }),
    true
  );
  assert.equal(
    canManageMarketplaceListing(listing, {
      userId: 'larry',
      orgId: 7,
      role: 'company_admin',
      membershipOrgIds: [42],
      memberships: [{ organization_id: 42, role: 'company_admin' }],
    }),
    true
  );
});

test('a stale profile admin role does not manage a teammate listing without the membership role', () => {
  assert.equal(
    canManageMarketplaceListing(listing, {
      userId: 'larry',
      orgId: 42,
      role: 'company_admin',
      membershipOrgIds: [42],
      memberships: [{ organization_id: 42, role: 'fse' }],
    }),
    false
  );
});

test('a current supplier founder can manage a teammate listing', () => {
  assert.equal(
    canManageMarketplaceListing(listing, {
      userId: 'founder-1',
      membershipOrgIds: [42],
      memberships: [{ organization_id: 42, role: 'parts_supplier' }],
      supplierPrincipalOrgIds: [42],
    }),
    true
  );
});

test('a founder or claimant who rejoins as fse cannot manage a teammate listing', () => {
  assert.equal(
    canManageMarketplaceListing(listing, {
      userId: 'founder-1',
      membershipOrgIds: [42],
      memberships: [{ organization_id: 42, role: 'fse' }],
      supplierPrincipalOrgIds: [42],
    }),
    false
  );
  assert.equal(
    canManageMarketplaceListing(listing, {
      userId: 'claim-1',
      membershipOrgIds: [42],
      memberships: [{ organization_id: 42, role: 'fse' }],
      supplierPrincipalOrgIds: [42],
    }),
    false
  );
});

test('a former supplier founder cannot manage a teammate listing', () => {
  assert.equal(
    canManageMarketplaceListing(listing, {
      userId: 'founder-1',
      membershipOrgIds: [],
      memberships: [],
      supplierPrincipalOrgIds: [42],
    }),
    false
  );
});

test('other current members cannot manage a teammate listing', () => {
  assert.equal(
    canManageMarketplaceListing(listing, {
      userId: 'luxor-teammate',
      orgId: 42,
      role: 'parts_supplier',
      orgType: 'parts_supplier',
      membershipOrgIds: [42],
      memberships: [{ organization_id: 42, role: 'parts_supplier' }],
    }),
    false
  );
  assert.equal(
    canManageMarketplaceListing(listing, {
      userId: 'fse-other-shop',
      orgId: 42,
      role: 'fse',
      membershipOrgIds: [42],
    }),
    false
  );
});
