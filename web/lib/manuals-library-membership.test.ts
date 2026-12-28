import assert from 'node:assert/strict';
import test from 'node:test';
import { NextRequest } from 'next/server';
import { runAddLibraryManual } from '../app/api/manuals/library/route.ts';
import { MEMBERSHIP_LOOKUP_ERROR } from './org-current-membership.ts';

type Row = Record<string, unknown>;

function memoryClient(
  tables: Record<string, Row[]>,
  opts: { failMembership?: boolean } = {}
) {
  const writes: string[] = [];
  const reads: string[] = [];
  const client = {
    writes,
    reads,
    from(table: string) {
      const filters: { col: string; val: unknown }[] = [];
      const api: Record<string, unknown> = {
        select() {
          return api;
        },
        eq(col: string, val: unknown) {
          filters.push({ col, val });
          return api;
        },
        maybeSingle: async () => {
          reads.push(table);
          if (opts.failMembership && table === 'organization_memberships') {
            return { data: null, error: { message: 'db down' } };
          }
          const found = (tables[table] || []).find((row) =>
            filters.every((filter) => row[filter.col] != null && String(row[filter.col]) === String(filter.val))
          );
          return { data: found || null, error: null };
        },
        then(onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) {
          reads.push(table);
          const rows = (tables[table] || []).filter((row) =>
            filters.every((filter) => row[filter.col] != null && String(row[filter.col]) === String(filter.val))
          );
          return Promise.resolve({ data: rows, error: null }).then(onFulfilled, onRejected);
        },
        insert(row: Row) {
          writes.push(table);
          (tables[table] ||= []).push(row);
          return Promise.resolve({ error: null });
        },
      };
      return api;
    },
    rpc: async () => ({ data: 0, error: null }),
  };
  return client;
}

function request() {
  return new NextRequest('https://repairplanet.net/api/manuals/library', {
    method: 'POST',
    headers: { authorization: 'Bearer session-token', 'content-type': 'application/json' },
    body: JSON.stringify({ manual_id: 5 }),
  });
}

const profile = {
  id: 'user-1',
  role: 'company_admin',
  organization_id: 7,
  organizations: { type: 'laser_service' },
};

const catalog = {
  id: 5,
  title: 'Service manual',
  published: true,
  doc_kind: 'service',
};

test('a current member can add a manual to the org library', async () => {
  const user = memoryClient({
    user_profiles: [profile],
    organization_memberships: [{ user_id: 'user-1', organization_id: 7 }],
    manuals: [catalog],
  });
  const admin = memoryClient({
    organizations: [{ id: 7, is_premium: true, subscription_tier: 'premium' }],
    organization_manuals: [],
    user_manuals: [],
  });
  const res = await runAddLibraryManual(request(), {
    user: { id: 'user-1' },
    userClient: user as never,
    adminClient: admin as never,
  });
  const json = await res.json();
  assert.equal(res.status, 200, JSON.stringify(json));
  assert.equal(json.ok, true);
  assert.equal(admin.writes.includes('organization_manuals'), true);
});

test('a stale profile org cannot count slots or insert a manual', async () => {
  const user = memoryClient({
    user_profiles: [profile],
    organization_memberships: [],
    manuals: [catalog],
  });
  const admin = memoryClient({
    organizations: [{ id: 7, is_premium: true, subscription_tier: 'premium' }],
    organization_manuals: [],
    user_manuals: [],
  });
  const res = await runAddLibraryManual(request(), {
    user: { id: 'user-1' },
    userClient: user as never,
    adminClient: admin as never,
  });
  assert.equal(res.status, 403);
  assert.equal(admin.reads.includes('organization_manuals'), false);
  assert.equal(admin.writes.length, 0);
});

test('manual library membership lookup errors fail closed', async () => {
  const user = memoryClient(
    {
      user_profiles: [profile],
      organization_memberships: [{ user_id: 'user-1', organization_id: 7 }],
      manuals: [catalog],
    },
    { failMembership: true }
  );
  const admin = memoryClient({
    organizations: [{ id: 7, is_premium: true }],
    organization_manuals: [],
  });
  const res = await runAddLibraryManual(request(), {
    user: { id: 'user-1' },
    userClient: user as never,
    adminClient: admin as never,
  });
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error, MEMBERSHIP_LOOKUP_ERROR);
  assert.equal(admin.reads.includes('organization_manuals'), false);
  assert.equal(admin.writes.length, 0);
});
