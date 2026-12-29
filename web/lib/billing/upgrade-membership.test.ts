import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NextRequest } from 'next/server';
import { POST as checkoutPost } from '../../app/api/billing/upgrade/checkout/route.ts';
import { POST as confirmPost } from '../../app/api/billing/upgrade/confirm/route.ts';
import { POST as syncPost } from '../../app/api/billing/upgrade/sync/route.ts';
import {
  isOrgUpgradeAdminRole,
  ORG_UPGRADE_FORBIDDEN,
  requireCurrentOrgUpgradeAdmin,
} from './upgrade-membership.ts';
import { MEMBERSHIP_LOOKUP_ERROR } from '../org-current-membership.ts';

const here = dirname(fileURLToPath(import.meta.url));
const ORG_ID = 42;

type MembershipRow = { user_id: string; organization_id: number; role?: string | null };
type FakeRow = Record<string, unknown>;

function membershipClient(opts: {
  rows?: MembershipRow[];
  error?: boolean;
  orgs?: FakeRow[];
  customerLinks?: FakeRow[];
  claims?: FakeRow[];
  principalError?: boolean;
}) {
  const tables: Record<string, FakeRow[]> = {
    organization_memberships: (opts.rows || []) as FakeRow[],
    organizations: opts.orgs || [],
    organization_customers: opts.customerLinks || [],
    directory_listing_invites: opts.claims || [],
  };
  return {
    from(table: string) {
      const filters: Array<[string, unknown]> = [];
      const matched = () =>
        (tables[table] || []).filter((row) =>
          filters.every(([column, value]) => String(row[column]) === String(value))
        );
      const failPrincipal = () =>
        opts.principalError &&
        (table === 'organizations' || table === 'organization_customers' || table === 'directory_listing_invites');
      const api = {
        select() {
          return api;
        },
        eq(col: string, val: unknown) {
          filters.push([col, val]);
          return api;
        },
        async limit(count: number) {
          if (opts.error && table === 'organization_memberships') {
            return { data: null, error: { message: 'db down' } };
          }
          if (failPrincipal()) return { data: null, error: { message: 'db down' } };
          return { data: matched().slice(0, count), error: null };
        },
        maybeSingle: async () => {
          if (opts.error && table === 'organization_memberships') {
            return { data: null, error: { message: 'db down' } };
          }
          if (failPrincipal()) return { data: null, error: { message: 'db down' } };
          if (table !== 'organization_memberships' && table !== 'organizations') {
            return { data: null, error: null };
          }
          const found = matched();
          return { data: found[0] || null, error: null };
        },
      };
      return api;
    },
  };
}

const founderOrg = {
  id: ORG_ID,
  type: 'parts_supplier',
  created_by: 'user-1',
  creator_shop_org_id: null,
};

test('upgrade admin roles are owner, admin, and company_admin', () => {
  assert.equal(isOrgUpgradeAdminRole('owner'), true);
  assert.equal(isOrgUpgradeAdminRole('admin'), true);
  assert.equal(isOrgUpgradeAdminRole('company_admin'), true);
  assert.equal(isOrgUpgradeAdminRole('parts_supplier'), false);
  assert.equal(isOrgUpgradeAdminRole('supplier'), false);
  assert.equal(isOrgUpgradeAdminRole('fse'), false);
  assert.equal(isOrgUpgradeAdminRole('technician'), false);
  assert.equal(isOrgUpgradeAdminRole('member'), false);
  assert.equal(isOrgUpgradeAdminRole('service_manager'), false);
  assert.equal(isOrgUpgradeAdminRole(null), false);
});

test('stale profile pointer is not upgrade membership', async () => {
  const db = membershipClient({
    rows: [{ user_id: 'user-1', organization_id: 9, role: 'owner' }],
  });
  const stale = await requireCurrentOrgUpgradeAdmin(db, 'user-1', 7);
  assert.equal(stale.ok, false);
  if (!stale.ok) {
    assert.equal(stale.status, 403);
    assert.equal(stale.error, ORG_UPGRADE_FORBIDDEN);
  }
});

test('a current member who is not owner or admin cannot upgrade', async () => {
  for (const role of ['fse', 'technician', 'member']) {
    const db = membershipClient({
      rows: [{ user_id: 'user-1', organization_id: ORG_ID, role }],
    });
    const result = await requireCurrentOrgUpgradeAdmin(db, 'user-1', ORG_ID);
    assert.equal(result.ok, false, role);
    if (!result.ok) assert.equal(result.status, 403, role);
  }
});

test('owner, company_admin, and admin memberships may upgrade', async () => {
  for (const role of ['owner', 'company_admin', 'admin']) {
    const db = membershipClient({
      rows: [{ user_id: 'user-1', organization_id: ORG_ID, role }],
    });
    const result = await requireCurrentOrgUpgradeAdmin(db, 'user-1', ORG_ID);
    assert.equal(result.ok, true, role);
  }
});

test('a bare parts_supplier member who is not a principal cannot upgrade', async () => {
  for (const role of ['parts_supplier', 'supplier']) {
    const db = membershipClient({
      rows: [{ user_id: 'user-1', organization_id: ORG_ID, role }],
      orgs: [{ id: ORG_ID, type: 'parts_supplier', created_by: 'someone-else', creator_shop_org_id: null }],
      customerLinks: [],
      claims: [],
    });
    const result = await requireCurrentOrgUpgradeAdmin(db, 'user-1', ORG_ID);
    assert.equal(result.ok, false, role);
    if (!result.ok) {
      assert.equal(result.status, 403, role);
      assert.equal(result.error, ORG_UPGRADE_FORBIDDEN, role);
    }
  }
});

test('a supplier founder or claimant principal may upgrade', async () => {
  const founder = membershipClient({
    rows: [{ user_id: 'user-1', organization_id: ORG_ID, role: 'parts_supplier' }],
    orgs: [founderOrg],
    customerLinks: [],
    claims: [],
  });
  const founderResult = await requireCurrentOrgUpgradeAdmin(founder, 'user-1', ORG_ID);
  assert.equal(founderResult.ok, true);

  const claimant = membershipClient({
    rows: [{ user_id: 'user-1', organization_id: ORG_ID, role: 'supplier' }],
    orgs: [{ id: ORG_ID, type: 'parts_supplier', created_by: 'someone-else', creator_shop_org_id: null }],
    customerLinks: [],
    claims: [{ organization_id: ORG_ID, consumed_by: 'user-1', consumed_at: '2026-12-28T00:00:00Z' }],
  });
  const claimantResult = await requireCurrentOrgUpgradeAdmin(claimant, 'user-1', ORG_ID);
  assert.equal(claimantResult.ok, true);
});

test('supplier principal lookup errors fail closed', async () => {
  const db = membershipClient({
    rows: [{ user_id: 'user-1', organization_id: ORG_ID, role: 'parts_supplier' }],
    orgs: [founderOrg],
    principalError: true,
  });
  const result = await requireCurrentOrgUpgradeAdmin(db, 'user-1', ORG_ID);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.status, 503);
    assert.equal(result.error, MEMBERSHIP_LOOKUP_ERROR);
  }
});

test('upgrade membership lookup errors fail closed', async () => {
  const db = membershipClient({ error: true });
  const result = await requireCurrentOrgUpgradeAdmin(db, 'user-1', ORG_ID);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.status, 503);
    assert.equal(result.error, MEMBERSHIP_LOOKUP_ERROR);
  }
});

test('upgrade routes require current owner or admin membership after org id', () => {
  for (const rel of [
    '../../app/api/billing/upgrade/checkout/route.ts',
    '../../app/api/billing/upgrade/confirm/route.ts',
    '../../app/api/billing/upgrade/sync/route.ts',
  ]) {
    const src = readFileSync(join(here, rel), 'utf8');
    assert.match(src, /requireCurrentOrgUpgradeAdmin/);
    const orgAt = src.indexOf('if (!orgId)');
    const authAt = src.indexOf('await requireCurrentOrgUpgradeAdmin');
    assert.ok(orgAt > 0 && authAt > orgAt, rel);
  }
  const checkout = readFileSync(join(here, '../../app/api/billing/upgrade/checkout/route.ts'), 'utf8');
  assert.match(checkout, /if \(!org\)/);
  assert.match(checkout, /Could not load the organization plan/);
  const helper = readFileSync(join(here, 'upgrade-membership.ts'), 'utf8');
  assert.match(helper, /lookupSupplierPrincipal/);
});

const ENV_KEYS = [
  'STRIPE_SECRET_KEY',
  'NEXT_PUBLIC_SUPABASE_URL',
  'SUPABASE_URL',
  'NEXT_PUBLIC_SUPABASE_ANON_KEY',
  'SUPABASE_ANON_KEY',
  'SUPABASE_SERVICE_ROLE_KEY',
] as const;

function useEnv() {
  const previous: Record<string, string | undefined> = {};
  for (const key of ENV_KEYS) previous[key] = process.env[key];
  process.env.STRIPE_SECRET_KEY = 'sk_test_fake_not_a_real_key';
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://supabase.test';
  process.env.SUPABASE_URL = 'http://supabase.test';
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test';
  process.env.SUPABASE_ANON_KEY = 'anon-test';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-test';
  return () => {
    for (const key of ENV_KEYS) {
      const value = previous[key];
      if (value == null) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function installUpgradeFetch(opts: {
  profileOrg: number;
  memberships: MembershipRow[];
  org?: Record<string, unknown> | null;
  membershipError?: boolean;
  customerLinks?: Record<string, unknown>[];
  claims?: Record<string, unknown>[];
  principalError?: boolean;
  allowStripe?: boolean;
}) {
  const previous = globalThis.fetch;
  const stripeCalls: string[] = [];
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(href);
    const method = String(init?.method || 'GET').toUpperCase();
    if (url.hostname === 'api.stripe.com') {
      stripeCalls.push(`${method} ${url.pathname}`);
      if (opts.allowStripe) {
        return jsonResponse({ error: { message: 'stripe mock' } }, 402);
      }
      throw new Error(`stripe should not run: ${url.pathname}`);
    }
    if (url.hostname === 'supabase.test' && url.pathname === '/auth/v1/user') {
      return jsonResponse({ id: 'user-1', email: 'tech@example.com', aud: 'authenticated', role: 'authenticated' });
    }
    if (url.hostname === 'supabase.test' && url.pathname.startsWith('/rest/v1/')) {
      const table = url.pathname.split('/')[3];
      const headers = new Headers(init?.headers);
      const wantsObject = String(headers.get('accept') || '').includes('vnd.pgrst.object+json');
      if (table === 'user_profiles') {
        const row = { id: 'user-1', organization_id: opts.profileOrg };
        return jsonResponse(wantsObject ? row : [row]);
      }
      if (table === 'organization_memberships') {
        if (opts.membershipError) {
          return jsonResponse({ message: 'db down' }, 500);
        }
        const orgEq = url.searchParams.get('organization_id');
        const userEq = url.searchParams.get('user_id');
        const hit = opts.memberships.filter((row) => {
          if (userEq && userEq.startsWith('eq.') && String(row.user_id) !== userEq.slice(3)) return false;
          if (orgEq && orgEq.startsWith('eq.') && String(row.organization_id) !== orgEq.slice(3)) return false;
          return true;
        });
        if (wantsObject) return jsonResponse(hit[0] ?? null);
        return jsonResponse(hit);
      }
      if (table === 'organizations') {
        if (opts.principalError) return jsonResponse({ message: 'db down' }, 500);
        const row =
          opts.org === undefined
            ? {
                id: opts.profileOrg,
                is_premium: false,
                plan: 'free',
                type: 'parts_supplier',
                created_by: 'user-1',
                creator_shop_org_id: null,
              }
            : opts.org;
        if (wantsObject) return jsonResponse(row);
        return jsonResponse(row ? [row] : []);
      }
      if (table === 'organization_customers') {
        if (opts.principalError) return jsonResponse({ message: 'db down' }, 500);
        return jsonResponse(opts.customerLinks || []);
      }
      if (table === 'directory_listing_invites') {
        if (opts.principalError) return jsonResponse({ message: 'db down' }, 500);
        const orgEq = url.searchParams.get('organization_id');
        const consumedEq = url.searchParams.get('consumed_by');
        const hit = (opts.claims || []).filter((row) => {
          if (orgEq && orgEq.startsWith('eq.') && String(row.organization_id) !== orgEq.slice(3)) return false;
          if (consumedEq && consumedEq.startsWith('eq.') && String(row.consumed_by) !== consumedEq.slice(3)) return false;
          return true;
        });
        return jsonResponse(hit);
      }
      if (table === 'stripe_customers') {
        return jsonResponse(wantsObject ? null : []);
      }
      throw new Error(`unexpected table ${table}`);
    }
    throw new Error(`unexpected fetch ${method} ${href}`);
  };
  return {
    stripeCalls,
    restore() {
      globalThis.fetch = previous;
    },
  };
}

function checkoutRequest() {
  return new NextRequest('http://localhost/api/billing/upgrade/checkout', {
    method: 'POST',
    headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
    body: JSON.stringify({ sku: 'premium_monthly' }),
  });
}

function confirmRequest() {
  return new NextRequest('http://localhost/api/billing/upgrade/confirm', {
    method: 'POST',
    headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
    body: JSON.stringify({ session_id: 'cs_test_old' }),
  });
}

function syncRequest() {
  return new NextRequest('http://localhost/api/billing/upgrade/sync', {
    method: 'POST',
    headers: { authorization: 'Bearer test-token' },
  });
}

test('upgrade routes refuse a stale profile org pointer before Stripe', async () => {
  const restoreEnv = useEnv();
  const net = installUpgradeFetch({
    profileOrg: 7,
    memberships: [{ user_id: 'user-1', organization_id: 9, role: 'owner' }],
  });
  try {
    for (const call of [checkoutPost, confirmPost, syncPost]) {
      const req = call === checkoutPost ? checkoutRequest() : call === confirmPost ? confirmRequest() : syncRequest();
      const res = await call(req);
      const body = (await res.json()) as { error?: string };
      assert.equal(res.status, 403, JSON.stringify(body));
      assert.equal(body.error, ORG_UPGRADE_FORBIDDEN);
    }
    assert.deepEqual(net.stripeCalls, []);
  } finally {
    net.restore();
    restoreEnv();
  }
});

test('upgrade routes refuse a non-admin member before Stripe', async () => {
  const restoreEnv = useEnv();
  const net = installUpgradeFetch({
    profileOrg: ORG_ID,
    memberships: [{ user_id: 'user-1', organization_id: ORG_ID, role: 'fse' }],
  });
  try {
    for (const call of [checkoutPost, confirmPost, syncPost]) {
      const req = call === checkoutPost ? checkoutRequest() : call === confirmPost ? confirmRequest() : syncRequest();
      const res = await call(req);
      assert.equal(res.status, 403);
    }
    assert.deepEqual(net.stripeCalls, []);
  } finally {
    net.restore();
    restoreEnv();
  }
});

test('upgrade routes refuse a bare parts_supplier member before Stripe', async () => {
  const restoreEnv = useEnv();
  const net = installUpgradeFetch({
    profileOrg: ORG_ID,
    memberships: [{ user_id: 'user-1', organization_id: ORG_ID, role: 'parts_supplier' }],
    org: {
      id: ORG_ID,
      is_premium: false,
      plan: 'free',
      type: 'parts_supplier',
      created_by: 'someone-else',
      creator_shop_org_id: null,
    },
    customerLinks: [],
    claims: [],
  });
  try {
    for (const call of [checkoutPost, confirmPost, syncPost]) {
      const req = call === checkoutPost ? checkoutRequest() : call === confirmPost ? confirmRequest() : syncRequest();
      const res = await call(req);
      const body = (await res.json()) as { error?: string };
      assert.equal(res.status, 403, JSON.stringify(body));
      assert.equal(body.error, ORG_UPGRADE_FORBIDDEN);
    }
    assert.deepEqual(net.stripeCalls, []);
  } finally {
    net.restore();
    restoreEnv();
  }
});

test('upgrade routes allow a supplier founder principal past membership', async () => {
  const restoreEnv = useEnv();
  const net = installUpgradeFetch({
    profileOrg: ORG_ID,
    memberships: [{ user_id: 'user-1', organization_id: ORG_ID, role: 'parts_supplier' }],
    org: {
      id: ORG_ID,
      is_premium: false,
      plan: 'free',
      type: 'parts_supplier',
      created_by: 'user-1',
      creator_shop_org_id: null,
    },
    customerLinks: [],
    claims: [],
    allowStripe: true,
  });
  try {
    for (const call of [checkoutPost, confirmPost, syncPost]) {
      const req = call === checkoutPost ? checkoutRequest() : call === confirmPost ? confirmRequest() : syncRequest();
      const res = await call(req);
      assert.notEqual(res.status, 403);
      assert.notEqual(res.status, 503);
    }
    assert.ok(net.stripeCalls.length > 0);
  } finally {
    net.restore();
    restoreEnv();
  }
});

test('upgrade routes allow a supplier claimant principal past membership', async () => {
  const restoreEnv = useEnv();
  const net = installUpgradeFetch({
    profileOrg: ORG_ID,
    memberships: [{ user_id: 'user-1', organization_id: ORG_ID, role: 'parts_supplier' }],
    org: {
      id: ORG_ID,
      is_premium: false,
      plan: 'free',
      type: 'parts_supplier',
      created_by: 'someone-else',
      creator_shop_org_id: null,
    },
    customerLinks: [],
    claims: [{ organization_id: ORG_ID, consumed_by: 'user-1', consumed_at: '2026-12-28T00:00:00Z' }],
    allowStripe: true,
  });
  try {
    for (const call of [checkoutPost, confirmPost, syncPost]) {
      const req = call === checkoutPost ? checkoutRequest() : call === confirmPost ? confirmRequest() : syncRequest();
      const res = await call(req);
      assert.notEqual(res.status, 403);
      assert.notEqual(res.status, 503);
    }
    assert.ok(net.stripeCalls.length > 0);
  } finally {
    net.restore();
    restoreEnv();
  }
});

test('upgrade routes fail closed when supplier principal lookup errors', async () => {
  const restoreEnv = useEnv();
  const net = installUpgradeFetch({
    profileOrg: ORG_ID,
    memberships: [{ user_id: 'user-1', organization_id: ORG_ID, role: 'parts_supplier' }],
    principalError: true,
  });
  try {
    for (const call of [checkoutPost, confirmPost, syncPost]) {
      const req = call === checkoutPost ? checkoutRequest() : call === confirmPost ? confirmRequest() : syncRequest();
      const res = await call(req);
      const body = (await res.json()) as { error?: string };
      assert.equal(res.status, 503, JSON.stringify(body));
      assert.equal(body.error, MEMBERSHIP_LOOKUP_ERROR);
    }
    assert.deepEqual(net.stripeCalls, []);
  } finally {
    net.restore();
    restoreEnv();
  }
});

test('upgrade routes fail closed when membership lookup errors', async () => {
  const restoreEnv = useEnv();
  const net = installUpgradeFetch({
    profileOrg: ORG_ID,
    memberships: [{ user_id: 'user-1', organization_id: ORG_ID, role: 'owner' }],
    membershipError: true,
  });
  try {
    for (const call of [checkoutPost, confirmPost, syncPost]) {
      const req = call === checkoutPost ? checkoutRequest() : call === confirmPost ? confirmRequest() : syncRequest();
      const res = await call(req);
      const body = (await res.json()) as { error?: string };
      assert.equal(res.status, 503, JSON.stringify(body));
      assert.equal(body.error, MEMBERSHIP_LOOKUP_ERROR);
    }
    assert.deepEqual(net.stripeCalls, []);
  } finally {
    net.restore();
    restoreEnv();
  }
});

test('checkout does not start when the organization row is missing', async () => {
  const restoreEnv = useEnv();
  const net = installUpgradeFetch({
    profileOrg: ORG_ID,
    memberships: [{ user_id: 'user-1', organization_id: ORG_ID, role: 'owner' }],
    org: null,
  });
  try {
    const res = await checkoutPost(checkoutRequest());
    const body = (await res.json()) as { error?: string };
    assert.equal(res.status, 409, JSON.stringify(body));
    assert.deepEqual(net.stripeCalls, []);
  } finally {
    net.restore();
    restoreEnv();
  }
});
