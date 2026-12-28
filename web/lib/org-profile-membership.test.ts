import assert from 'node:assert/strict';
import test from 'node:test';
import { NextRequest } from 'next/server';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runOrgProfileSave } from '../app/api/org/profile/route.ts';
import { MEMBERSHIP_LOOKUP_ERROR } from './org-current-membership.ts';
import { orgProfileRoleMayEdit, supplierOrgNameChangeAllowed } from './org-profile-auth.ts';

type Row = Record<string, unknown>;

const web = join(dirname(fileURLToPath(import.meta.url)), '..');

function memoryAdmin(
  tables: Record<string, Row[]>,
  opts: { failMembership?: boolean } = {}
) {
  const writes: Array<{ table: string; payload: Row }> = [];
  const client = {
    writes,
    from(table: string) {
      const filters: { col: string; val: unknown }[] = [];
      let pendingUpdate: Row | null = null;
      const match = (row: Row) =>
        filters.every((filter) => row[filter.col] != null && String(row[filter.col]) === String(filter.val));
      const api: Record<string, unknown> = {
        select() {
          return api;
        },
        eq(col: string, val: unknown) {
          filters.push({ col, val });
          return api;
        },
        update(payload: Row) {
          pendingUpdate = payload;
          return api;
        },
        limit: async (count: number) => {
          if (opts.failMembership && table === 'organization_memberships') {
            return { data: null, error: { message: 'db down' } };
          }
          const found = (tables[table] || []).filter(match).slice(0, count);
          return { data: found, error: null };
        },
        maybeSingle: async () => {
          if (opts.failMembership && table === 'organization_memberships') {
            return { data: null, error: { message: 'db down' } };
          }
          const found = (tables[table] || []).find(match) || null;
          if (pendingUpdate && found) {
            writes.push({ table, payload: pendingUpdate });
            Object.assign(found, pendingUpdate);
            return { data: { ...found }, error: null };
          }
          return { data: found, error: null };
        },
      };
      return api;
    },
  };
  return client;
}

function request(body: Record<string, unknown>) {
  return new NextRequest('https://repairplanet.net/api/org/profile', {
    method: 'POST',
    headers: { authorization: 'Bearer session-token', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

const org = { id: 7, type: 'laser_service', name: 'Cedar Laser' };

test('empty membership role does not skip the company-profile gate', () => {
  assert.equal(orgProfileRoleMayEdit('', 'laser_service'), false);
  assert.equal(orgProfileRoleMayEdit(null, 'laser_service'), false);
  assert.equal(orgProfileRoleMayEdit('fse', 'laser_service'), false);
  assert.equal(orgProfileRoleMayEdit('company_admin', 'laser_service'), true);
  assert.equal(orgProfileRoleMayEdit('owner', 'customer'), true);
});

test('a current company admin can save the linked organization profile', async () => {
  const admin = memoryAdmin({
    user_profiles: [{ id: 'user-1', organization_id: 7, role: 'company_admin' }],
    organization_memberships: [{ user_id: 'user-1', organization_id: 7, role: 'company_admin' }],
    organizations: [{ ...org }],
  });
  const res = await runOrgProfileSave(request({ name: 'Cedar Laser West' }), {
    user: { id: 'user-1' },
    adminClient: admin as never,
    serviceRole: true,
  });
  const json = await res.json();
  assert.equal(res.status, 200, JSON.stringify(json));
  assert.equal(json.ok, true);
  assert.equal(admin.writes.length, 1);
  assert.equal(admin.writes[0].payload.name, 'Cedar Laser West');
});

test('a stale elevated profile role cannot save after the membership was demoted', async () => {
  const admin = memoryAdmin({
    user_profiles: [{ id: 'user-1', organization_id: 7, role: 'company_admin' }],
    organization_memberships: [{ user_id: 'user-1', organization_id: 7, role: 'fse' }],
    organizations: [{ ...org }],
  });
  const res = await runOrgProfileSave(request({ name: 'Hijacked' }), {
    user: { id: 'user-1' },
    adminClient: admin as never,
    serviceRole: true,
  });
  assert.equal(res.status, 403);
  assert.equal(admin.writes.length, 0);
});

test('an empty membership role cannot save a service-company profile', async () => {
  const admin = memoryAdmin({
    user_profiles: [{ id: 'user-1', organization_id: 7, role: null }],
    organization_memberships: [{ user_id: 'user-1', organization_id: 7, role: '' }],
    organizations: [{ ...org }],
  });
  const res = await runOrgProfileSave(request({ name: 'Hijacked' }), {
    user: { id: 'user-1' },
    adminClient: admin as never,
    serviceRole: true,
  });
  assert.equal(res.status, 403);
  assert.equal(admin.writes.length, 0);
});

test('a profile pointer without a current membership cannot save', async () => {
  const admin = memoryAdmin({
    user_profiles: [{ id: 'user-1', organization_id: 7, role: 'company_admin' }],
    organization_memberships: [],
    organizations: [{ ...org }],
  });
  const res = await runOrgProfileSave(request({ name: 'Hijacked' }), {
    user: { id: 'user-1' },
    adminClient: admin as never,
    serviceRole: true,
  });
  assert.equal(res.status, 403);
  assert.equal(admin.writes.length, 0);
});

test('org profile membership lookup errors fail closed', async () => {
  const admin = memoryAdmin(
    {
      user_profiles: [{ id: 'user-1', organization_id: 7, role: 'company_admin' }],
      organization_memberships: [{ user_id: 'user-1', organization_id: 7, role: 'company_admin' }],
      organizations: [{ ...org }],
    },
    { failMembership: true }
  );
  const res = await runOrgProfileSave(request({ name: 'Cedar Laser West' }), {
    user: { id: 'user-1' },
    adminClient: admin as never,
    serviceRole: true,
  });
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error, MEMBERSHIP_LOOKUP_ERROR);
  assert.equal(admin.writes.length, 0);
});

const supplierOrg = { id: 42, type: 'parts_supplier', name: 'Cedar Parts' };

test('supplier name changes are limited to current owners and admins', () => {
  assert.equal(supplierOrgNameChangeAllowed('owner', 'parts_supplier', 'Cedar Parts', 'Cedar West'), true);
  assert.equal(supplierOrgNameChangeAllowed('admin', 'vendor', 'Cedar Parts', 'Cedar West'), true);
  assert.equal(supplierOrgNameChangeAllowed('company_admin', 'parts_supplier', 'Cedar Parts', 'Cedar West'), true);
  assert.equal(supplierOrgNameChangeAllowed('parts_supplier', 'parts_supplier', 'Cedar Parts', 'Cedar West'), false);
  assert.equal(supplierOrgNameChangeAllowed('parts_supplier', 'parts_supplier', 'Cedar Parts', 'Cedar West', true), true);
  assert.equal(supplierOrgNameChangeAllowed('supplier', 'vendor', 'Cedar Parts', 'Cedar West', true), true);
  assert.equal(supplierOrgNameChangeAllowed('fse', 'parts_supplier', 'Cedar Parts', 'Cedar West', true), false);
  assert.equal(supplierOrgNameChangeAllowed('supplier', 'vendor', 'Cedar Parts', 'Cedar West'), false);
  assert.equal(supplierOrgNameChangeAllowed('service_manager', 'parts_supplier', 'Cedar Parts', 'Cedar West'), false);
  assert.equal(supplierOrgNameChangeAllowed('parts_supplier', 'parts_supplier', 'Cedar Parts', 'Cedar Parts'), true);
  assert.equal(supplierOrgNameChangeAllowed('service_manager', 'service_company', 'Shop Co', 'Shop West'), true);
});

test('a current supplier member cannot rename a supplier organization through the profile route', async () => {
  const admin = memoryAdmin({
    user_profiles: [{ id: 'user-1', organization_id: 42, role: 'owner' }],
    organization_memberships: [{ user_id: 'user-1', organization_id: 42, role: 'parts_supplier' }],
    organizations: [{ ...supplierOrg }],
  });
  const res = await runOrgProfileSave(request({ name: 'Hijacked Parts', phone: '555-0100' }), {
    user: { id: 'user-1' },
    adminClient: admin as never,
    serviceRole: true,
  });
  assert.equal(res.status, 403);
  assert.equal(admin.writes.length, 0);
});

test('a current supplier member can save other profile fields when the name is unchanged', async () => {
  const admin = memoryAdmin({
    user_profiles: [{ id: 'user-1', organization_id: 42, role: 'parts_supplier' }],
    organization_memberships: [{ user_id: 'user-1', organization_id: 42, role: 'parts_supplier' }],
    organizations: [{ ...supplierOrg }],
  });
  const res = await runOrgProfileSave(request({ name: 'Cedar Parts', phone: '555-0100' }), {
    user: { id: 'user-1' },
    adminClient: admin as never,
    serviceRole: true,
  });
  const json = await res.json();
  assert.equal(res.status, 200, JSON.stringify(json));
  assert.equal(admin.writes.length, 1);
  assert.equal(admin.writes[0].payload.phone, '555-0100');
  assert.equal('name' in admin.writes[0].payload, false);
});

test('a current supplier founder with role parts_supplier can rename the organization', async () => {
  const admin = memoryAdmin({
    user_profiles: [{ id: 'user-1', organization_id: 42, role: 'owner' }],
    organization_memberships: [{ user_id: 'user-1', organization_id: 42, role: 'parts_supplier' }],
    organizations: [{ ...supplierOrg, created_by: 'user-1', creator_shop_org_id: null }],
    organization_customers: [],
    directory_listing_invites: [],
  });
  const res = await runOrgProfileSave(request({ name: 'Founder Parts' }), {
    user: { id: 'user-1' },
    adminClient: admin as never,
    serviceRole: true,
  });
  const json = await res.json();
  assert.equal(res.status, 200, JSON.stringify(json));
  assert.equal(admin.writes[0].payload.name, 'Founder Parts');
});

test('a supplier founder who left and rejoined as fse cannot rename the organization', async () => {
  const admin = memoryAdmin({
    user_profiles: [{ id: 'user-1', organization_id: 42, role: 'parts_supplier' }],
    organization_memberships: [{ user_id: 'user-1', organization_id: 42, role: 'fse' }],
    organizations: [{ ...supplierOrg, created_by: 'user-1', creator_shop_org_id: null }],
    organization_customers: [],
    directory_listing_invites: [],
  });
  const res = await runOrgProfileSave(request({ name: 'Rejoined Founder' }), {
    user: { id: 'user-1' },
    adminClient: admin as never,
    serviceRole: true,
  });
  assert.equal(res.status, 403);
  assert.equal(admin.writes.length, 0);
});

test('a supplier claimant who left and rejoined as fse cannot rename the organization', async () => {
  const admin = memoryAdmin({
    user_profiles: [{ id: 'user-1', organization_id: 42, role: 'parts_supplier' }],
    organization_memberships: [{ user_id: 'user-1', organization_id: 42, role: 'fse' }],
    organizations: [{ ...supplierOrg, created_by: 'someone-else', creator_shop_org_id: null }],
    organization_customers: [],
    directory_listing_invites: [
      { organization_id: 42, consumed_by: 'user-1', consumed_at: '2026-12-28T00:00:00Z' },
    ],
  });
  const res = await runOrgProfileSave(request({ name: 'Rejoined Claimant' }), {
    user: { id: 'user-1' },
    adminClient: admin as never,
    serviceRole: true,
  });
  assert.equal(res.status, 403);
  assert.equal(admin.writes.length, 0);
});

test('a current supplier claimant with role parts_supplier can rename the organization', async () => {
  const admin = memoryAdmin({
    user_profiles: [{ id: 'user-1', organization_id: 42, role: 'fse' }],
    organization_memberships: [{ user_id: 'user-1', organization_id: 42, role: 'parts_supplier' }],
    organizations: [{ ...supplierOrg, created_by: 'someone-else', creator_shop_org_id: null }],
    organization_customers: [],
    directory_listing_invites: [
      { organization_id: 42, consumed_by: 'user-1', consumed_at: '2026-12-28T00:00:00Z' },
    ],
  });
  const res = await runOrgProfileSave(request({ name: 'Claimed Parts' }), {
    user: { id: 'user-1' },
    adminClient: admin as never,
    serviceRole: true,
  });
  const json = await res.json();
  assert.equal(res.status, 200, JSON.stringify(json));
  assert.equal(admin.writes[0].payload.name, 'Claimed Parts');
});

test('a former supplier founder cannot rename the organization', async () => {
  const admin = memoryAdmin({
    user_profiles: [{ id: 'user-1', organization_id: 42, role: 'parts_supplier' }],
    organization_memberships: [],
    organizations: [{ ...supplierOrg, created_by: 'user-1', creator_shop_org_id: null }],
  });
  const res = await runOrgProfileSave(request({ name: 'Former Founder' }), {
    user: { id: 'user-1' },
    adminClient: admin as never,
    serviceRole: true,
  });
  assert.equal(res.status, 403);
  assert.equal(admin.writes.length, 0);
});

test('a current supplier owner can rename a supplier organization', async () => {
  const admin = memoryAdmin({
    user_profiles: [{ id: 'user-1', organization_id: 42, role: 'parts_supplier' }],
    organization_memberships: [{ user_id: 'user-1', organization_id: 42, role: 'owner' }],
    organizations: [{ ...supplierOrg }],
  });
  const res = await runOrgProfileSave(request({ name: 'Cedar Parts West' }), {
    user: { id: 'user-1' },
    adminClient: admin as never,
    serviceRole: true,
  });
  const json = await res.json();
  assert.equal(res.status, 200, JSON.stringify(json));
  assert.equal(admin.writes[0].payload.name, 'Cedar Parts West');
});

test('a service manager can still rename a non-supplier organization', async () => {
  const admin = memoryAdmin({
    user_profiles: [{ id: 'user-1', organization_id: 7, role: 'service_manager' }],
    organization_memberships: [{ user_id: 'user-1', organization_id: 7, role: 'service_manager' }],
    organizations: [{ id: 7, type: 'service_company', name: 'Shop Co' }],
  });
  const res = await runOrgProfileSave(request({ name: 'Shop West' }), {
    user: { id: 'user-1' },
    adminClient: admin as never,
    serviceRole: true,
  });
  const json = await res.json();
  assert.equal(res.status, 200, JSON.stringify(json));
  assert.equal(admin.writes[0].payload.name, 'Shop West');
});

test('org profile route authorizes from membership role, not profile role', () => {
  const src = readFileSync(join(web, 'app/api/org/profile/route.ts'), 'utf8');
  assert.match(src, /lookupCurrentOrgMembershipRole/);
  assert.match(src, /orgProfileRoleMayEdit\(membershipRole/);
  assert.match(src, /supplierOrgNameChangeAllowed/);
  const storefront = readFileSync(join(web, 'app/api/marketplace/storefront/route.ts'), 'utf8');
  assert.match(storefront, /requireStorefrontSeller\(req, \{ settings: true \}\)/);
  assert.doesNotMatch(src, /canAccessCompanyProfile\(prof/);
  assert.doesNotMatch(src, /prof\?\.role &&/);
  const android = readFileSync(join(web, '../app/src/main/assets/company_profile.html'), 'utf8');
  assert.match(android, /tspPost\('\/api\/org\/profile'/);
});
