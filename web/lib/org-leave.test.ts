import assert from 'node:assert/strict';
import test from 'node:test';
import { NextRequest } from 'next/server';
import { runOrgLeave } from '../app/api/org/leave/route.ts';
import { DEFAULT_STAFF_ROLE } from './org-membership.ts';
import { profileAfterLeave, profileRoleFromMembership } from './org-leave.ts';

type Membership = {
  user_id: string;
  organization_id: number;
  role: string;
  is_home: boolean;
};

type Profile = {
  id: string;
  organization_id: number | null;
  active_organization_id: number | null;
  role: string | null;
};

type Store = {
  memberships: Membership[];
  profiles: Profile[];
};

const USER = 'user-1';

function request(organizationId: number) {
  return new NextRequest('http://127.0.0.1/api/org/leave', {
    method: 'POST',
    headers: {
      authorization: 'Bearer session-token',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ organizationId }),
  });
}

function matches(row: Record<string, unknown>, filters: Record<string, unknown>) {
  return Object.entries(filters).every(([key, value]) => String(row[key]) === String(value));
}

function fakeAdmin(store: Store) {
  return {
    from(table: string) {
      const filters: Record<string, unknown> = {};
      let pendingUpdate: Record<string, unknown> | null = null;
      let pendingDelete = false;
      const rows = () => {
        if (table === 'organization_memberships') return store.memberships as unknown as Record<string, unknown>[];
        if (table === 'user_profiles') return store.profiles as unknown as Record<string, unknown>[];
        return [];
      };
      const api = {
        select() {
          return api;
        },
        eq(column: string, value: unknown) {
          filters[column] = value;
          return api;
        },
        maybeSingle: async () => {
          const hit = rows().find((row) => matches(row, filters)) || null;
          return { data: hit, error: null };
        },
        update(values: Record<string, unknown>) {
          pendingUpdate = values;
          return api;
        },
        delete() {
          pendingDelete = true;
          return api;
        },
        then(
          onFulfilled: (value: unknown) => unknown,
          onRejected?: (reason: unknown) => unknown
        ) {
          if (pendingDelete) {
            const kept = rows().filter((row) => !matches(row, filters));
            if (table === 'organization_memberships') store.memberships = kept as Membership[];
            return Promise.resolve({ data: null, error: null }).then(onFulfilled, onRejected);
          }
          if (pendingUpdate) {
            for (const row of rows()) {
              if (matches(row, filters)) Object.assign(row, pendingUpdate);
            }
            return Promise.resolve({ data: null, error: null }).then(onFulfilled, onRejected);
          }
          const data = rows().filter((row) => matches(row, filters));
          return Promise.resolve({ data, error: null }).then(onFulfilled, onRejected);
        },
      };
      return api;
    },
  };
}

async function leave(store: Store, organizationId: number) {
  const previous = {
    url: process.env.NEXT_PUBLIC_SUPABASE_URL,
    anon: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
  };
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://127.0.0.1:54321';
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-value';
  try {
    const response = await runOrgLeave(request(organizationId), {
      hasServiceRole: () => true,
      getAdmin: () => fakeAdmin(store),
      createUserClient: () => ({
        auth: {
          getUser: async () => ({ data: { user: { id: USER } } }),
        },
        rpc: async () => ({ data: null, error: { message: 'rpc should not run' } }),
      }),
    });
    const body = (await response.json()) as {
      ok?: boolean;
      organization_id?: number | null;
      role?: string | null;
      error?: string;
    };
    return { response, body, profile: store.profiles.find((row) => row.id === USER)! };
  } finally {
    if (previous.url === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    else process.env.NEXT_PUBLIC_SUPABASE_URL = previous.url;
    if (previous.anon === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    else process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = previous.anon;
  }
}

test('blank membership role maps to fse and never to platform admin', () => {
  assert.equal(profileRoleFromMembership(''), DEFAULT_STAFF_ROLE);
  assert.equal(profileRoleFromMembership('admin'), 'company_admin');
  assert.equal(profileRoleFromMembership('company_admin'), 'company_admin');
});

test('leaving the last org defaults the profile role and clears org pointers', async () => {
  const store: Store = {
    memberships: [{ user_id: USER, organization_id: 4, role: 'company_admin', is_home: true }],
    profiles: [
      {
        id: USER,
        organization_id: 4,
        active_organization_id: 4,
        role: 'company_admin',
      },
    ],
  };
  const { response, body, profile } = await leave(store, 4);
  assert.equal(response.status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.organization_id, null);
  assert.equal(body.role, DEFAULT_STAFF_ROLE);
  assert.equal(store.memberships.length, 0);
  assert.equal(profile.organization_id, null);
  assert.equal(profile.active_organization_id, null);
  assert.equal(profile.role, DEFAULT_STAFF_ROLE);
});

test('a platform admin keeps role admin after leaving the last org', async () => {
  const store: Store = {
    memberships: [{ user_id: USER, organization_id: 4, role: 'company_admin', is_home: true }],
    profiles: [
      {
        id: USER,
        organization_id: 4,
        active_organization_id: 4,
        role: 'admin',
      },
    ],
  };
  const { response, body, profile } = await leave(store, 4);
  assert.equal(response.status, 200);
  assert.equal(body.role, 'admin');
  assert.equal(store.memberships.length, 0);
  assert.equal(profile.organization_id, null);
  assert.equal(profile.active_organization_id, null);
  assert.equal(profile.role, 'admin');
});

test('leaving one of several orgs switches to the remaining membership role', async () => {
  const store: Store = {
    memberships: [
      { user_id: USER, organization_id: 4, role: 'company_admin', is_home: true },
      { user_id: USER, organization_id: 9, role: 'fse', is_home: false },
    ],
    profiles: [
      {
        id: USER,
        organization_id: 9,
        active_organization_id: 9,
        role: 'fse',
      },
    ],
  };
  const { response, body, profile } = await leave(store, 9);
  assert.equal(response.status, 200);
  assert.equal(body.organization_id, 4);
  assert.equal(body.role, 'company_admin');
  assert.deepEqual(
    store.memberships.map((row) => row.organization_id),
    [4]
  );
  assert.equal(profile.organization_id, 4);
  assert.equal(profile.active_organization_id, 4);
  assert.equal(profile.role, 'company_admin');
});

test('profileAfterLeave clears a shop role and keeps platform admin', () => {
  assert.deepEqual(profileAfterLeave({ profileRole: 'service_manager', next: null }), {
    organization_id: null,
    active_organization_id: null,
    role: DEFAULT_STAFF_ROLE,
  });
  assert.deepEqual(profileAfterLeave({ profileRole: 'admin', next: null }), {
    organization_id: null,
    active_organization_id: null,
    role: 'admin',
  });
  assert.deepEqual(
    profileAfterLeave({
      profileRole: 'fse',
      next: { organizationId: 4, role: 'company_admin' },
    }),
    {
      organization_id: 4,
      active_organization_id: 4,
      role: 'company_admin',
    }
  );
});
