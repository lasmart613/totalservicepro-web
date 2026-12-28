import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  lookupSupplierPrincipal,
  supplierClaimantMayManage,
  supplierFounderMayManage,
  type SupplierPrincipalClient,
} from './supplier-principal.ts';

const web = join(dirname(fileURLToPath(import.meta.url)), '../..');

test('a current supplier founder may manage, a former founder may not', () => {
  const org = { id: 42, type: 'parts_supplier', created_by: 'founder-1', creator_shop_org_id: null };
  assert.equal(
    supplierFounderMayManage({
      userId: 'founder-1',
      member: true,
      role: 'parts_supplier',
      org,
      hasCustomerLink: false,
    }),
    true
  );
  assert.equal(
    supplierFounderMayManage({
      userId: 'founder-1',
      member: true,
      role: 'supplier',
      org,
      hasCustomerLink: false,
    }),
    true
  );
  assert.equal(
    supplierFounderMayManage({
      userId: 'founder-1',
      member: false,
      role: 'parts_supplier',
      org,
      hasCustomerLink: false,
    }),
    false
  );
  assert.equal(
    supplierFounderMayManage({
      userId: 'shop-1',
      member: true,
      role: 'parts_supplier',
      org: { ...org, created_by: 'shop-1', creator_shop_org_id: 9 },
      hasCustomerLink: false,
    }),
    false
  );
});

test('a founder or claimant who rejoins with a lower role does not keep principal rights', () => {
  const org = { id: 42, type: 'parts_supplier', created_by: 'founder-1', creator_shop_org_id: null };
  assert.equal(
    supplierFounderMayManage({
      userId: 'founder-1',
      member: true,
      role: 'fse',
      org,
      hasCustomerLink: false,
    }),
    false
  );
  assert.equal(
    supplierClaimantMayManage({
      userId: 'claim-1',
      member: true,
      role: 'fse',
      orgType: 'parts_supplier',
      consumedBy: 'claim-1',
      consumedAt: '2026-12-28T00:00:00Z',
    }),
    false
  );
});

test('a current directory claimant may manage a supplier organization', () => {
  assert.equal(
    supplierClaimantMayManage({
      userId: 'claim-1',
      member: true,
      role: 'parts_supplier',
      orgType: 'parts_supplier',
      consumedBy: 'claim-1',
      consumedAt: '2026-12-28T00:00:00Z',
    }),
    true
  );
  assert.equal(
    supplierClaimantMayManage({
      userId: 'claim-1',
      member: false,
      role: 'parts_supplier',
      orgType: 'parts_supplier',
      consumedBy: 'claim-1',
      consumedAt: '2026-12-28T00:00:00Z',
    }),
    false
  );
});

test('an uncompleted directory claim does not grant claimant permissions', () => {
  assert.equal(
    supplierClaimantMayManage({
      userId: 'claim-1',
      member: true,
      role: 'parts_supplier',
      orgType: 'parts_supplier',
      consumedBy: 'claim-1',
      consumedAt: null,
    }),
    false
  );
  assert.equal(
    supplierClaimantMayManage({
      userId: 'claim-1',
      member: true,
      role: 'parts_supplier',
      orgType: 'parts_supplier',
      consumedBy: 'claim-1',
    }),
    false
  );
});

type FakeRow = Record<string, unknown>;
type FakeTable = FakeRow[] | { error: string };

function fakePrincipalClient(tables: Record<string, FakeTable>): SupplierPrincipalClient {
  return {
    from(table: string) {
      const filters: Array<[string, unknown]> = [];
      const result = (limit?: number) => {
        const rows = tables[table];
        if (!Array.isArray(rows)) {
          return { data: null, error: { message: rows?.error || 'missing' } };
        }
        const matched = rows.filter((row) => filters.every(([column, value]) => String(row[column]) === String(value)));
        return { data: typeof limit === 'number' ? matched.slice(0, limit) : matched, error: null };
      };
      const query = {
        select() {
          return query;
        },
        eq(column: string, value: unknown) {
          filters.push([column, value]);
          return query;
        },
        async limit(count: number) {
          return result(count);
        },
        async maybeSingle() {
          const rows = tables[table];
          if (!Array.isArray(rows)) {
            return { data: null, error: { message: rows?.error || 'missing' } };
          }
          const matched = rows.filter((row) => filters.every(([column, value]) => String(row[column]) === String(value)));
          if (matched.length > 1) {
            return { data: null, error: { message: 'JSON object requested, multiple (or no) rows returned' } };
          }
          return { data: matched[0] ?? null, error: null };
        },
      };
      return query;
    },
  };
}

const founderOrg = {
  id: 42,
  type: 'parts_supplier',
  created_by: 'founder-1',
  creator_shop_org_id: null,
};

test('a current supplier founder is recognized when no customer link exists', async () => {
  const client = fakePrincipalClient({
    organization_memberships: [{ user_id: 'founder-1', organization_id: 42, role: 'parts_supplier' }],
    organizations: [founderOrg],
    organization_customers: [],
    directory_listing_invites: [],
  });
  assert.equal(await lookupSupplierPrincipal(client, 'founder-1', 42, true), true);
});

test('an organization_customers lookup error does not grant founder permissions', async () => {
  const client = fakePrincipalClient({
    organization_memberships: [{ user_id: 'founder-1', organization_id: 42, role: 'parts_supplier' }],
    organizations: [founderOrg],
    organization_customers: { error: 'organization_customers unavailable' },
    directory_listing_invites: [],
  });
  assert.equal(await lookupSupplierPrincipal(client, 'founder-1', 42, true), false);
});

test('multiple organization_customers links deny founder permissions', async () => {
  const client = fakePrincipalClient({
    organization_memberships: [{ user_id: 'founder-1', organization_id: 42, role: 'parts_supplier' }],
    organizations: [founderOrg],
    organization_customers: [
      { customer_organization_id: 42, service_organization_id: 1 },
      { customer_organization_id: 42, service_organization_id: 2 },
    ],
    directory_listing_invites: [],
  });
  assert.equal(await lookupSupplierPrincipal(client, 'founder-1', 42, true), false);
});

test('a completed directory claim grants claimant permissions', async () => {
  const client = fakePrincipalClient({
    organization_memberships: [{ user_id: 'claim-1', organization_id: 77, role: 'parts_supplier' }],
    organizations: [{ id: 77, type: 'parts_supplier', created_by: 'someone-else', creator_shop_org_id: null }],
    organization_customers: [],
    directory_listing_invites: [
      { organization_id: 77, consumed_by: 'claim-1', consumed_at: '2026-12-28T00:00:00Z' },
    ],
  });
  assert.equal(await lookupSupplierPrincipal(client, 'claim-1', 77, true), true);
});

test('an uncompleted directory claim does not grant claimant permissions', async () => {
  const client = fakePrincipalClient({
    organization_memberships: [{ user_id: 'claim-1', organization_id: 77, role: 'parts_supplier' }],
    organizations: [{ id: 77, type: 'parts_supplier', created_by: 'someone-else', creator_shop_org_id: null }],
    organization_customers: [],
    directory_listing_invites: [{ organization_id: 77, consumed_by: 'claim-1', consumed_at: null }],
  });
  assert.equal(await lookupSupplierPrincipal(client, 'claim-1', 77, true), false);
});

test('a founder who left and rejoined as fse is not a supplier principal', async () => {
  const client = fakePrincipalClient({
    organization_memberships: [{ user_id: 'founder-1', organization_id: 42, role: 'fse' }],
    organizations: [founderOrg],
    organization_customers: [],
    directory_listing_invites: [],
  });
  assert.equal(await lookupSupplierPrincipal(client, 'founder-1', 42, true), false);
});

test('a claimant who left and rejoined as fse is not a supplier principal', async () => {
  const client = fakePrincipalClient({
    organization_memberships: [{ user_id: 'claim-1', organization_id: 77, role: 'fse' }],
    organizations: [{ id: 77, type: 'parts_supplier', created_by: 'someone-else', creator_shop_org_id: null }],
    organization_customers: [],
    directory_listing_invites: [
      { organization_id: 77, consumed_by: 'claim-1', consumed_at: '2026-12-28T00:00:00Z' },
    ],
  });
  assert.equal(await lookupSupplierPrincipal(client, 'claim-1', 77, true), false);
});

test('Android company profile omits an unchanged organization name', () => {
  const src = readFileSync(join(web, '../app/src/main/assets/company_profile.html'), 'utf8');
  assert.match(src, /delete updates\.name/);
});
