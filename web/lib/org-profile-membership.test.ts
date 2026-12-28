import assert from 'node:assert/strict';
import test from 'node:test';
import { NextRequest } from 'next/server';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runOrgProfileSave } from '../app/api/org/profile/route.ts';
import { MEMBERSHIP_LOOKUP_ERROR } from './org-current-membership.ts';
import { orgProfileRoleMayEdit } from './org-profile-auth.ts';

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

test('org profile route authorizes from membership role, not profile role', () => {
  const src = readFileSync(join(web, 'app/api/org/profile/route.ts'), 'utf8');
  assert.match(src, /lookupCurrentOrgMembershipRole/);
  assert.match(src, /orgProfileRoleMayEdit\(membershipRole/);
  assert.doesNotMatch(src, /canAccessCompanyProfile\(prof/);
  assert.doesNotMatch(src, /prof\?\.role &&/);
  const android = readFileSync(join(web, '../app/src/main/assets/company_profile.html'), 'utf8');
  assert.match(android, /tspPost\('\/api\/org\/profile'/);
});
