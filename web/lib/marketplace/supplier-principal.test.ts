import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { supplierClaimantMayManage, supplierFounderMayManage } from './supplier-principal.ts';

const web = join(dirname(fileURLToPath(import.meta.url)), '../..');

test('a current supplier founder may manage, a former founder may not', () => {
  const org = { id: 42, type: 'parts_supplier', created_by: 'founder-1', creator_shop_org_id: null };
  assert.equal(supplierFounderMayManage({ userId: 'founder-1', member: true, org, hasCustomerLink: false }), true);
  assert.equal(supplierFounderMayManage({ userId: 'founder-1', member: false, org, hasCustomerLink: false }), false);
  assert.equal(
    supplierFounderMayManage({
      userId: 'shop-1',
      member: true,
      org: { ...org, created_by: 'shop-1', creator_shop_org_id: 9 },
      hasCustomerLink: false,
    }),
    false
  );
});

test('a current directory claimant may manage a supplier organization', () => {
  assert.equal(
    supplierClaimantMayManage({ userId: 'claim-1', member: true, orgType: 'parts_supplier', consumedBy: 'claim-1' }),
    true
  );
  assert.equal(
    supplierClaimantMayManage({ userId: 'claim-1', member: false, orgType: 'parts_supplier', consumedBy: 'claim-1' }),
    false
  );
});

test('Android company profile omits an unchanged organization name', () => {
  const src = readFileSync(join(web, '../app/src/main/assets/company_profile.html'), 'utf8');
  assert.match(src, /delete updates\.name/);
});
