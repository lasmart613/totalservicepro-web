import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NextRequest } from 'next/server';
import { runOrgMemberships } from '../app/api/org/memberships/route.ts';
import { listMembershipsWithOrgs } from './org-membership-server.ts';

const here = dirname(fileURLToPath(import.meta.url));

function request() {
  return new NextRequest('http://127.0.0.1/api/org/memberships', {
    headers: { authorization: 'Bearer session-token' },
  });
}

test('memberships route returns only real rows and does not invent a profile fallback', async () => {
  const previous = {
    url: process.env.NEXT_PUBLIC_SUPABASE_URL,
    anon: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
  };
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://127.0.0.1:54321';
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-value';
  try {
    const response = await runOrgMemberships(request(), {
      hasServiceRole: () => true,
      listMemberships: async () => [],
      createUserClient: () => ({
        auth: {
          getUser: async () => ({ data: { user: { id: 'user-1', email: 'ada@shop.test' } } }),
        },
        from: () => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: { organization_id: 7, active_organization_id: 7, role: 'company_admin' },
                error: null,
              }),
            }),
          }),
        }),
      }),
      getAdmin: () => ({
        from() {
          const api = {
            select() {
              return api;
            },
            filter() {
              return api;
            },
            eq() {
              return api;
            },
            in() {
              return api;
            },
            order() {
              return api;
            },
            limit() {
              return api;
            },
            then(onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) {
              return Promise.resolve({ data: [], error: null }).then(onFulfilled, onRejected);
            },
          };
          return api;
        },
      }),
    });
    const body = (await response.json()) as {
      memberships?: Array<{ organizationId?: unknown; name?: string }>;
    };
    assert.equal(response.status, 200);
    assert.deepEqual(body.memberships, []);
    assert.equal(JSON.stringify(body).includes('Current company'), false);
  } finally {
    if (previous.url === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    else process.env.NEXT_PUBLIC_SUPABASE_URL = previous.url;
    if (previous.anon === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    else process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = previous.anon;
  }
});

test('memberships route fails closed when the membership query errors', async () => {
  const previous = {
    url: process.env.NEXT_PUBLIC_SUPABASE_URL,
    anon: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
  };
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://127.0.0.1:54321';
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-value';
  try {
    const response = await runOrgMemberships(request(), {
      hasServiceRole: () => true,
      listMemberships: async () => {
        throw new Error('Could not load organization memberships.');
      },
      getAdmin: () => ({
        from() {
          throw new Error('admin should not run after membership failure');
        },
      }),
      createUserClient: () => ({
        auth: {
          getUser: async () => ({ data: { user: { id: 'user-1', email: 'ada@shop.test' } } }),
        },
        from: () => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: { organization_id: 7, role: 'fse' },
                error: null,
              }),
            }),
          }),
        }),
      }),
    });
    const body = (await response.json()) as { error?: string; memberships?: unknown[] };
    assert.equal(response.status, 500);
    assert.equal(body.error, 'Could not load organization memberships.');
    assert.deepEqual(body.memberships, []);
  } finally {
    if (previous.url === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    else process.env.NEXT_PUBLIC_SUPABASE_URL = previous.url;
    if (previous.anon === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    else process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = previous.anon;
  }
});

test('listMembershipsWithOrgs throws instead of returning an empty list on error', async () => {
  const admin = {
    from() {
      const api = {
        select() {
          return api;
        },
        eq() {
          return api;
        },
        order() {
          return Promise.resolve({ data: null, error: { message: 'db down' } });
        },
      };
      return api;
    },
  };
  await assert.rejects(() => listMembershipsWithOrgs(admin as never, 'user-1'), /Could not load organization memberships/);
});

test('onboarding and founder flows write real organization_memberships rows', () => {
  const onboarding = readFileSync(join(here, '../app/onboarding/page.tsx'), 'utf8');
  const founder = readFileSync(join(here, '../app/api/org/founder/route.ts'), 'utf8');
  const pending = readFileSync(join(here, './pending-signup.ts'), 'utf8');
  const route = readFileSync(join(here, '../app/api/org/memberships/route.ts'), 'utf8');
  assert.match(onboarding, /ensureOrganizationMembership/);
  assert.match(founder, /upsertMembership/);
  assert.match(pending, /ensureOrganizationMembership/);
  assert.doesNotMatch(route, /Current company/);
  assert.doesNotMatch(route, /profile\?\.organization_id\) \{/);
});
