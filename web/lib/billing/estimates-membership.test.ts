import assert from 'node:assert/strict';
import test from 'node:test';
import { NextRequest } from 'next/server';
import { runEstimatesList } from '../../app/api/billing/estimates/route.ts';
import { runEstimateGet, runEstimatePost } from '../../app/api/billing/estimates/[id]/route.ts';
import { callerRoleOnEstimateForMembership } from './approve-estimate-helpers.ts';
import { MEMBERSHIP_LOOKUP_ERROR } from '../org-current-membership.ts';

type Row = Record<string, unknown>;

const estimate = {
  id: 42,
  organization_id: 113,
  customer_organization_id: 9001,
  created_by: 'shop-user',
  customer_name: 'Northshore Clinic',
  estimate_number: 'EST-42',
  status: 'pending',
  total: 80,
  estimate_data: { custEmail: 'clinic@example.com' },
  created_at: '2026-08-23T00:00:00.000Z',
};

function queryClient(tables: Record<string, Row[]>, opts: { failMembership?: boolean } = {}) {
  const reads: string[] = [];
  const writes: string[] = [];
  const client = {
    reads,
    writes,
    from(table: string) {
      const filters: { col: string; val: unknown; op: 'eq' | 'filter' }[] = [];
      const api: Record<string, unknown> = {
        select() {
          return api;
        },
        eq(col: string, val: unknown) {
          filters.push({ col, val, op: 'eq' });
          return api;
        },
        filter(col: string, _op: string, val: unknown) {
          filters.push({ col, val, op: 'filter' });
          return api;
        },
        order() {
          return api;
        },
        limit() {
          return api;
        },
        maybeSingle: async () => {
          reads.push(table);
          if (opts.failMembership && table === 'organization_memberships') {
            return { data: null, error: { message: 'db down' } };
          }
          const found = (tables[table] || []).find((row) =>
            filters
              .filter((filter) => filter.op === 'eq')
              .every((filter) => row[filter.col] != null && String(row[filter.col]) === String(filter.val))
          );
          return { data: found || null, error: null };
        },
        then(onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) {
          reads.push(table);
          if (opts.failMembership && table === 'organization_memberships') {
            return Promise.resolve({ data: null, error: { message: 'db down' } }).then(onFulfilled, onRejected);
          }
          const rows = (tables[table] || []).filter((row) =>
            filters.every((filter) => {
              if (filter.op === 'eq') {
                return row[filter.col] != null && String(row[filter.col]) === String(filter.val);
              }
              const data = row.estimate_data as Record<string, unknown> | undefined;
              if (filter.col === 'estimate_data->>custEmail') {
                return String(data?.custEmail || '').toLowerCase() === String(filter.val).toLowerCase();
              }
              if (filter.col === 'estimate_data->>email') {
                return String(data?.email || '').toLowerCase() === String(filter.val).toLowerCase();
              }
              return false;
            })
          );
          return Promise.resolve({ data: rows, error: null }).then(onFulfilled, onRejected);
        },
        update() {
          writes.push(table);
          const upd: Record<string, unknown> = {
            eq() {
              return upd;
            },
            then(onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) {
              return Promise.resolve({ data: null, error: null }).then(onFulfilled, onRejected);
            },
          };
          return upd;
        },
        insert() {
          writes.push(table);
          return {
            select() {
              return this;
            },
            maybeSingle: async () => ({ data: { id: 1 }, error: null }),
          };
        },
      };
      return api;
    },
  };
  return client;
}

function getReq(url: string) {
  return new NextRequest(url, {
    method: 'GET',
    headers: { authorization: 'Bearer session-token' },
  });
}

function postReq(body: unknown) {
  return new NextRequest('https://repairplanet.net/api/billing/estimates/42', {
    method: 'POST',
    headers: { authorization: 'Bearer session-token', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('estimate role uses current membership or customer email, not a stale profile org', () => {
  assert.equal(
    callerRoleOnEstimateForMembership(estimate, { membershipOrgIds: [113] }),
    'shop'
  );
  assert.equal(
    callerRoleOnEstimateForMembership(estimate, { membershipOrgIds: [9001] }),
    'customer'
  );
  assert.equal(
    callerRoleOnEstimateForMembership(estimate, { membershipOrgIds: [], email: 'clinic@example.com' }),
    'customer'
  );
  assert.equal(
    callerRoleOnEstimateForMembership(estimate, { membershipOrgIds: [7], email: 'other@example.com' }),
    null
  );
});

test('current shop and clinic members can read an estimate', async () => {
  const admin = queryClient({
    service_estimates: [estimate],
    organizations: [{ id: 113, name: 'Shop', email: 'shop@example.com' }],
  });
  const shop = await runEstimateGet(
    getReq('https://repairplanet.net/api/billing/estimates/42'),
    { params: { id: '42' } },
    {
      user: { id: 'shop-user', email: 'tech@shop.test' },
      userClient: queryClient({
        organization_memberships: [{ user_id: 'shop-user', organization_id: 113 }],
      }) as never,
      adminClient: admin as never,
    }
  );
  assert.equal(shop.status, 200);
  assert.equal((await shop.json()).role, 'shop');

  const clinic = await runEstimateGet(
    getReq('https://repairplanet.net/api/billing/estimates/42'),
    { params: { id: '42' } },
    {
      user: { id: 'clinic-user', email: 'other@clinic.test' },
      userClient: queryClient({
        organization_memberships: [{ user_id: 'clinic-user', organization_id: 9001 }],
      }) as never,
      adminClient: admin as never,
    }
  );
  assert.equal(clinic.status, 200);
  assert.equal((await clinic.json()).role, 'customer');
});

test('customer email can read an estimate without a membership row', async () => {
  const res = await runEstimateGet(
    getReq('https://repairplanet.net/api/billing/estimates/42'),
    { params: { id: '42' } },
    {
      user: { id: 'clinic-user', email: 'clinic@example.com' },
      userClient: queryClient({ organization_memberships: [] }) as never,
      adminClient: queryClient({
        service_estimates: [estimate],
        organizations: [{ id: 113, name: 'Shop' }],
      }) as never,
    }
  );
  assert.equal(res.status, 200);
  assert.equal((await res.json()).role, 'customer');
});

test('stale profile membership cannot read or act on an estimate', async () => {
  const user = queryClient({
    user_profiles: [{ id: 'former', organization_id: 113 }],
    organization_memberships: [],
  });
  const admin = queryClient({ service_estimates: [estimate] });
  const read = await runEstimateGet(
    getReq('https://repairplanet.net/api/billing/estimates/42'),
    { params: { id: '42' } },
    {
      user: { id: 'former', email: 'former@shop.test' },
      userClient: user as never,
      adminClient: admin as never,
    }
  );
  assert.equal(read.status, 403);
  const act = await runEstimatePost(
    postReq({ action: 'reject' }),
    { params: { id: '42' } },
    {
      user: { id: 'former', email: 'former@shop.test' },
      userClient: user as never,
      adminClient: admin as never,
    }
  );
  assert.equal(act.status, 403);
  assert.equal(admin.writes.length, 0);
});

test('estimate membership lookup errors fail closed before a service-role load', async () => {
  const user = queryClient({ organization_memberships: [] }, { failMembership: true });
  const admin = queryClient({ service_estimates: [estimate] });
  const read = await runEstimateGet(
    getReq('https://repairplanet.net/api/billing/estimates/42'),
    { params: { id: '42' } },
    {
      user: { id: 'shop-user', email: 'tech@shop.test' },
      userClient: user as never,
      adminClient: admin as never,
    }
  );
  assert.equal(read.status, 503);
  assert.equal((await read.json()).error, MEMBERSHIP_LOOKUP_ERROR);
  assert.equal(admin.reads.includes('service_estimates'), false);

  const list = await runEstimatesList(getReq('https://repairplanet.net/api/billing/estimates'), {
    user: { id: 'clinic-user', email: 'clinic@example.com' },
    userClient: user as never,
    adminClient: admin as never,
  });
  assert.equal(list.status, 503);
  assert.equal(admin.reads.includes('service_estimates'), false);
});

test('clinic inbox lists estimates for a current customer membership or email', async () => {
  const admin = queryClient({
    service_estimates: [estimate],
    organizations: [{ id: 113, name: 'Shop' }],
  });
  const member = await runEstimatesList(getReq('https://repairplanet.net/api/billing/estimates'), {
    user: { id: 'clinic-user', email: 'other@clinic.test' },
    userClient: queryClient({
      user_profiles: [{ id: 'clinic-user', organization_id: 9001 }],
      organization_memberships: [{ user_id: 'clinic-user', organization_id: 9001 }],
    }) as never,
    adminClient: admin as never,
  });
  const memberJson = await member.json();
  assert.equal(member.status, 200);
  assert.equal(memberJson.estimates.length, 1);

  const staleAdmin = queryClient({
    service_estimates: [estimate],
    organizations: [{ id: 113, name: 'Shop' }],
  });
  const stale = await runEstimatesList(getReq('https://repairplanet.net/api/billing/estimates'), {
    user: { id: 'former', email: 'former@clinic.test' },
    userClient: queryClient({
      user_profiles: [{ id: 'former', organization_id: 9001 }],
      organization_memberships: [],
    }) as never,
    adminClient: staleAdmin as never,
  });
  const staleJson = await stale.json();
  assert.equal(stale.status, 200);
  assert.equal(staleJson.estimates.length, 0);
});
