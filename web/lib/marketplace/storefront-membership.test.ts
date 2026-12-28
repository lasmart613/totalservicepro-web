import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MEMBERSHIP_LOOKUP_ERROR } from '../org-current-membership.ts';
import { decideStorefrontSellerAccess } from './storefront-server.ts';
import type { MarketplaceCaller } from './caller.ts';

const web = join(dirname(fileURLToPath(import.meta.url)), '../..');

const org = {
  id: 42,
  name: 'Cedar Parts',
  type: 'parts_supplier',
  is_premium: true,
  subscription_tier: 'premium',
};

function caller(overrides: Partial<MarketplaceCaller> = {}): MarketplaceCaller {
  return {
    userId: 'user-1',
    email: 'seller@cedar.test',
    orgId: 42,
    role: 'owner',
    orgType: 'parts_supplier',
    membershipOrgIds: [42],
    memberships: [{ organization_id: 42, role: 'owner' }],
    ...overrides,
  };
}

test('a current owner member can manage the storefront', () => {
  const decision = decideStorefrontSellerAccess({
    caller: caller(),
    membership: { ok: true, member: true, role: 'owner' },
    org,
    settings: true,
  });
  assert.equal(decision.ok, true);
  if (decision.ok) assert.equal(decision.caller.role, 'owner');
});

test('a current supplier founder can change storefront settings', () => {
  const decision = decideStorefrontSellerAccess({
    caller: caller({ role: 'parts_supplier', memberships: [{ organization_id: 42, role: 'parts_supplier' }] }),
    membership: { ok: true, member: true, role: 'parts_supplier' },
    org,
    settings: true,
    supplierPrincipal: true,
  });
  assert.equal(decision.ok, true);
});

test('a founder or claimant who rejoins as fse cannot change storefront settings', () => {
  const founder = decideStorefrontSellerAccess({
    caller: caller({
      userId: 'founder-1',
      role: 'fse',
      memberships: [{ organization_id: 42, role: 'fse' }],
      supplierPrincipalOrgIds: [42],
    }),
    membership: { ok: true, member: true, role: 'fse' },
    org,
    settings: true,
    supplierPrincipal: true,
  });
  assert.equal(founder.ok, false);
  if (!founder.ok) assert.equal(founder.status, 403);

  const claimant = decideStorefrontSellerAccess({
    caller: caller({
      userId: 'claim-1',
      role: 'fse',
      memberships: [{ organization_id: 42, role: 'fse' }],
      supplierPrincipalOrgIds: [42],
    }),
    membership: { ok: true, member: true, role: 'fse' },
    org,
    settings: true,
    supplierPrincipal: true,
  });
  assert.equal(claimant.ok, false);
  if (!claimant.ok) assert.equal(claimant.status, 403);
});

test('a current parts_supplier member cannot change organization-wide storefront settings', () => {
  const decision = decideStorefrontSellerAccess({
    caller: caller({ role: 'parts_supplier', memberships: [{ organization_id: 42, role: 'parts_supplier' }] }),
    membership: { ok: true, member: true, role: 'parts_supplier' },
    org,
    settings: true,
  });
  assert.equal(decision.ok, false);
  if (!decision.ok) {
    assert.equal(decision.status, 403);
    assert.match(decision.error, /owners and admins/);
  }
});

test('a current parts_supplier member can still pass the bulk upload gate', () => {
  const decision = decideStorefrontSellerAccess({
    caller: caller({ role: 'owner' }),
    membership: { ok: true, member: true, role: 'parts_supplier' },
    org,
    bulk: true,
  });
  assert.equal(decision.ok, true);
});

test('a former member with a stale profile org and owner role cannot manage the storefront', () => {
  const decision = decideStorefrontSellerAccess({
    caller: caller({ membershipOrgIds: [], memberships: [] }),
    membership: { ok: true, member: false, role: null },
    org,
  });
  assert.equal(decision.ok, false);
  if (!decision.ok) {
    assert.equal(decision.status, 403);
    assert.match(decision.error, /current member/);
  }
});

test('storefront role checks use the current membership role, not a stale profile role', () => {
  const allowed = decideStorefrontSellerAccess({
    caller: caller({ role: 'customer' }),
    membership: { ok: true, member: true, role: 'owner' },
    org,
    bulk: true,
  });
  assert.equal(allowed.ok, true);
  if (allowed.ok) assert.equal(allowed.caller.role, 'owner');

  const denied = decideStorefrontSellerAccess({
    caller: caller({ role: 'owner', orgType: 'laser_clinic' }),
    membership: { ok: true, member: true, role: 'customer' },
    org: { ...org, type: 'laser_clinic' },
    bulk: true,
  });
  assert.equal(denied.ok, false);
  if (!denied.ok) assert.equal(denied.status, 403);
});

test('membership lookup failures fail closed', () => {
  const decision = decideStorefrontSellerAccess({
    caller: caller(),
    membership: { ok: false, status: 503, error: MEMBERSHIP_LOOKUP_ERROR },
    org,
  });
  assert.equal(decision.ok, false);
  if (!decision.ok) {
    assert.equal(decision.status, 503);
    assert.equal(decision.error, MEMBERSHIP_LOOKUP_ERROR);
  }
});

test('storefront and upload routes require current membership before service-role work', () => {
  const helper = readFileSync(join(web, 'lib/marketplace/storefront-server.ts'), 'utf8');
  assert.match(helper, /lookupCurrentOrgMembershipRole/);
  assert.match(helper, /decideStorefrontSellerAccess/);
  const storefront = readFileSync(join(web, 'app/api/marketplace/storefront/route.ts'), 'utf8');
  assert.match(storefront, /requireCurrentOrgMembershipRole/);
  assert.match(storefront, /requireStorefrontSeller\(req, \{ settings: true \}\)/);
  assert.match(storefront, /canManageStorefrontSettings/);
  const page = readFileSync(join(web, 'app/marketplace/storefront/page.tsx'), 'utf8');
  assert.match(page, /canManageSettings/);
  assert.match(page, /Only current owners and admins can change the storefront/);
  const migration = readFileSync(join(web, 'supabase/migrations/20261228_000991_marketplace_current_membership.sql'), 'utf8');
  assert.match(migration, /organizations_guard_storefront_settings/);
  assert.match(migration, /marketplace_listing_is_org_admin/);
  assert.match(migration, /IN \('parts_supplier', 'supplier'\)/);
  assert.match(migration, /org_creator_access/);
  assert.match(migration, /org_unclaimed_new/);
  assert.match(migration, /organization type cannot be changed by the client/);
  const rollback = readFileSync(
    join(web, 'supabase/migrations/20261228_000991_marketplace_current_membership_rollback.sql'),
    'utf8'
  );
  assert.match(rollback, /DROP TRIGGER IF EXISTS organizations_guard_storefront_settings/);
  const uploads = readFileSync(join(web, 'app/api/marketplace/uploads/route.ts'), 'utf8');
  assert.match(uploads, /requireStorefrontSeller/);
  assert.match(uploads, /requireCurrentOrgMembershipRole/);
  assert.match(uploads, /canManageMarketplaceListing/);
  const parts = readFileSync(join(web, 'app/api/marketplace/parts/[id]/route.ts'), 'utf8');
  assert.match(parts, /requireCurrentOrgMembershipRole/);
  const checkout = readFileSync(join(web, 'app/api/marketplace/parts/[id]/checkout/route.ts'), 'utf8');
  assert.match(checkout, /requireCurrentOrgMembershipRole/);
});
