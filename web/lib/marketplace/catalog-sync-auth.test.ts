import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { callerMaySyncPartCatalog } from './catalog-sync-auth.ts';

const web = join(dirname(fileURLToPath(import.meta.url)), '../..');
const listing = {
  seller_id: 'u-seller',
  created_by: 'u-seller',
  organization_id: 'org-s',
};

test('only the listing owner or a seller-org manager may sync the catalog', () => {
  assert.equal(callerMaySyncPartCatalog(listing, null), false);
  assert.equal(callerMaySyncPartCatalog(listing, { userId: 'u-buyer' }), false);
  assert.equal(
    callerMaySyncPartCatalog(listing, { userId: 'u-tech', orgId: 'org-s', role: 'fse' }),
    false
  );
  assert.equal(callerMaySyncPartCatalog(listing, { userId: 'u-seller' }), false);
  assert.equal(
    callerMaySyncPartCatalog(listing, { userId: 'u-seller', membershipOrgIds: ['org-s'] }),
    true
  );
  assert.equal(
    callerMaySyncPartCatalog(
      { seller_id: 'u-seller', created_by: 'u-seller', organization_id: null },
      { userId: 'u-seller' }
    ),
    true
  );
  assert.equal(
    callerMaySyncPartCatalog(listing, {
      userId: 'u-admin',
      orgId: 'org-s',
      role: 'fse',
      membershipOrgIds: ['org-s'],
      memberships: [{ organization_id: 'org-s', role: 'company_admin' }],
    }),
    true
  );
  assert.equal(
    callerMaySyncPartCatalog(listing, {
      userId: 'u-admin',
      orgId: 'org-s',
      role: 'company_admin',
      membershipOrgIds: ['org-s'],
    }),
    false
  );
});

test('syncOnly requires a manager; guest buyer checkout stays open', () => {
  const route = readFileSync(join(web, 'app/api/marketplace/parts/[id]/checkout/route.ts'), 'utf8');
  const post = route.slice(route.indexOf('export async function POST'));
  const sync = post.indexOf('if (body?.syncOnly)');
  const guest = post.indexOf('createPartCheckoutSession(');
  assert.ok(sync > 0 && guest > sync);
  const syncBlock = post.slice(sync, guest);
  assert.match(syncBlock, /getMarketplaceCaller/);
  assert.match(syncBlock, /requireCurrentOrgMembershipRole/);
  assert.match(syncBlock, /callerMaySyncPartCatalog/);
  assert.match(syncBlock, /status: 401/);
  assert.match(syncBlock, /status: 403/);
  const guestBlock = post.slice(guest);
  assert.doesNotMatch(guestBlock, /Sign in required/);
});

test('Stripe catalog description uses the public description, not private notes', () => {
  const src = readFileSync(join(web, 'lib/billing/stripe-marketplace.ts'), 'utf8');
  assert.match(src, /listing\.description \|\| title/);
  assert.doesNotMatch(src, /listing\.description \|\| listing\.notes/);
});
