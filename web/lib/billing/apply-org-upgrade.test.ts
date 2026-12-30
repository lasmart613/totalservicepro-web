import assert from 'node:assert/strict';
import test from 'node:test';
import { applyPaidCheckoutSession, applyPaidSubscriptionRecord } from './apply-org-upgrade.ts';
import type { StripeObject } from './stripe-subscription.ts';

const ORG_ID = '42';
const OTHER_ORG = '99';

type Tables = {
  organizations: Record<string, unknown>[];
  stripe_customers: Record<string, unknown>[];
  subscriptions: Record<string, unknown>[];
  org_upgrade_checkout_sessions: Record<string, unknown>[];
};

function orgRow(id: string): Record<string, unknown> {
  return {
    id: Number(id),
    name: `Shop ${id}`,
    is_premium: false,
    plan: 'free',
    subscription_tier: 'free',
    premium_until: null,
    premium_grant: null,
    manual_slots: 5,
  };
}

function paidSession(overrides: Partial<StripeObject> = {}): StripeObject {
  return {
    id: 'cs_paid_1',
    mode: 'subscription',
    status: 'complete',
    payment_status: 'paid',
    customer: 'cus_paid',
    subscription: { id: 'sub_paid', status: 'active', customer: 'cus_paid' },
    client_reference_id: ORG_ID,
    amount_total: 999,
    currency: 'usd',
    metadata: {
      kind: 'org_plan',
      organization_id: ORG_ID,
      user_id: 'user-1',
      sku: 'premium_monthly',
      plan: 'premium',
    },
    line_items: {
      data: [{ price: { id: 'price_premium', recurring: { interval: 'month' } } }],
    },
    ...overrides,
  };
}

function memoryWriter(opts?: { missingClaimTable?: boolean; failOrgUpdateOnce?: boolean }) {
  const tables: Tables = {
    organizations: [orgRow(ORG_ID), orgRow(OTHER_ORG)],
    stripe_customers: [],
    subscriptions: [],
    org_upgrade_checkout_sessions: [],
  };
  let orgWrites = 0;
  let failOrgUpdate = Boolean(opts?.failOrgUpdateOnce);

  const writer = {
    from(table: string) {
      const filters: Record<string, unknown> = {};
      let op: 'select' | 'update' | 'insert' = 'select';
      let payload: Record<string, unknown> | null = null;
      const rowsFor = () => {
        if (table === 'organizations') return tables.organizations;
        if (table === 'stripe_customers') return tables.stripe_customers;
        if (table === 'subscriptions') return tables.subscriptions;
        if (table === 'org_upgrade_checkout_sessions') return tables.org_upgrade_checkout_sessions;
        return null;
      };
      const matches = (row: Record<string, unknown>) =>
        Object.entries(filters).every(([col, val]) => String(row[col] ?? '') === String(val ?? ''));
      const missing = () => ({
        data: null,
        error: {
          code: 'PGRST205',
          message: "Could not find the table 'public.org_upgrade_checkout_sessions' in the schema cache",
        },
      });
      const run = () => {
        if (opts?.missingClaimTable && table === 'org_upgrade_checkout_sessions') return missing();
        const rows = rowsFor();
        if (!rows) return { data: [], error: null };
        const hit = rows.filter(matches);
        if (op === 'update' && payload) {
          if (table === 'organizations' && failOrgUpdate) {
            failOrgUpdate = false;
            return { data: null, error: { message: 'transient organization write failed' } };
          }
          for (const row of hit) Object.assign(row, payload);
          if (table === 'organizations') orgWrites += hit.length;
          return { data: hit.map((row) => ({ ...row })), error: null };
        }
        if (op === 'insert' && payload) {
          if (
            table === 'org_upgrade_checkout_sessions' &&
            rows.some((row) => String(row.session_id) === String(payload?.session_id))
          ) {
            return {
              data: null,
              error: { code: '23505', message: 'duplicate key value violates unique constraint' },
            };
          }
          const copy = { ...payload };
          if (copy.id == null) copy.id = `${table}-${rows.length + 1}`;
          rows.push(copy);
          return { data: [copy], error: null };
        }
        return { data: hit.map((row) => ({ ...row })), error: null };
      };
      const api = {
        select() {
          return api;
        },
        update(next: Record<string, unknown>) {
          op = 'update';
          payload = next;
          return api;
        },
        insert(next: Record<string, unknown>) {
          op = 'insert';
          payload = next;
          return api;
        },
        eq(col: string, val: unknown) {
          filters[col] = val;
          return api;
        },
        maybeSingle: async () => {
          const result = run();
          if (result.error) return result;
          const data = Array.isArray(result.data) ? result.data[0] || null : result.data;
          return { data, error: null };
        },
        then(onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) {
          return Promise.resolve(run()).then(onFulfilled, onRejected);
        },
      };
      return api;
    },
  };

  return {
    writer,
    tables,
    orgWrites: () => orgWrites,
  };
}

const owner = { userId: 'user-1', organizationId: ORG_ID };

test('an org-less Checkout session is refused', async () => {
  const db = memoryWriter();
  const result = await applyPaidCheckoutSession({
    writer: db.writer as never,
    session: paidSession({
      client_reference_id: null,
      metadata: { kind: 'org_plan', user_id: 'user-1', sku: 'premium_monthly', plan: 'premium' },
    }),
    expectedOwner: owner,
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, 'org_mismatch');
  assert.equal(db.tables.organizations[0].is_premium, false);
  assert.equal(db.orgWrites(), 0);
});

test('a Checkout session for another org is refused', async () => {
  const db = memoryWriter();
  const result = await applyPaidCheckoutSession({
    writer: db.writer as never,
    session: paidSession({
      client_reference_id: OTHER_ORG,
      metadata: {
        kind: 'org_plan',
        organization_id: OTHER_ORG,
        user_id: 'user-1',
        sku: 'premium_monthly',
        plan: 'premium',
      },
    }),
    expectedOwner: owner,
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, 'org_mismatch');
  assert.equal(db.tables.organizations[0].is_premium, false);
  assert.equal(db.tables.organizations[1].is_premium, false);
  assert.equal(db.orgWrites(), 0);
});

test('a Checkout session with the wrong kind is refused', async () => {
  const db = memoryWriter();
  const result = await applyPaidCheckoutSession({
    writer: db.writer as never,
    session: paidSession({
      metadata: {
        kind: 'invoice',
        organization_id: ORG_ID,
        user_id: 'user-1',
        sku: 'premium_monthly',
        plan: 'premium',
      },
    }),
    expectedOwner: owner,
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, 'wrong_kind');
  assert.equal(db.tables.organizations[0].is_premium, false);
  assert.equal(db.orgWrites(), 0);
});

test('a matching org_plan Checkout session is applied', async () => {
  const db = memoryWriter();
  const result = await applyPaidCheckoutSession({
    writer: db.writer as never,
    session: paidSession(),
    expectedOwner: owner,
    userEmail: 'tech@example.com',
  });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.applied.organizationId, ORG_ID);
    assert.equal(result.applied.plan, 'premium');
  }
  assert.equal(db.tables.organizations[0].is_premium, true);
  assert.equal(db.tables.organizations[0].plan, 'premium');
  assert.equal(db.tables.org_upgrade_checkout_sessions.length, 2);
  assert.deepEqual(
    db.tables.org_upgrade_checkout_sessions.map((row) => row.session_id).sort(),
    ['cs_paid_1', 'sub:sub_paid']
  );
});

test('persist failure after the claim is finished by a same-org retry', async () => {
  const db = memoryWriter({ failOrgUpdateOnce: true });
  await assert.rejects(
    () =>
      applyPaidCheckoutSession({
        writer: db.writer as never,
        session: paidSession(),
        expectedOwner: owner,
        userEmail: 'tech@example.com',
      }),
    /organization plan|transient organization write failed/
  );
  assert.equal(db.tables.org_upgrade_checkout_sessions.length, 2);
  assert.equal(db.tables.organizations[0].plan, 'free');
  assert.equal(db.tables.organizations[0].is_premium, false);

  const retry = await applyPaidCheckoutSession({
    writer: db.writer as never,
    session: paidSession(),
    expectedOwner: owner,
    userEmail: 'tech@example.com',
  });
  assert.equal(retry.ok, true);
  if (retry.ok) assert.equal(retry.applied.plan, 'premium');
  assert.equal(db.tables.organizations[0].is_premium, true);
  assert.equal(db.tables.organizations[0].plan, 'premium');
  assert.equal(db.tables.org_upgrade_checkout_sessions.length, 2);
  assert.equal(db.tables.subscriptions.length, 1);
});

test('a same-org retry after a successful apply is a harmless no-op success', async () => {
  const db = memoryWriter();
  const first = await applyPaidCheckoutSession({
    writer: db.writer as never,
    session: paidSession(),
    expectedOwner: owner,
    userEmail: 'tech@example.com',
  });
  assert.equal(first.ok, true);
  assert.equal(db.tables.organizations[0].plan, 'premium');
  assert.equal(db.tables.subscriptions.length, 1);
  assert.equal(db.tables.stripe_customers.length, 1);

  const replay = await applyPaidCheckoutSession({
    writer: db.writer as never,
    session: paidSession(),
    expectedOwner: owner,
    userEmail: 'tech@example.com',
  });
  assert.equal(replay.ok, true);
  if (replay.ok) {
    assert.equal(replay.applied.organizationId, ORG_ID);
    assert.equal(replay.applied.plan, 'premium');
  }
  assert.equal(db.tables.organizations[0].is_premium, true);
  assert.equal(db.tables.organizations[0].plan, 'premium');
  assert.equal(db.tables.org_upgrade_checkout_sessions.length, 2);
  assert.equal(db.tables.subscriptions.length, 1);
  assert.equal(db.tables.stripe_customers.length, 1);
});

test('a Checkout session claimed by a different org is refused', async () => {
  const db = memoryWriter();
  const first = await applyPaidCheckoutSession({
    writer: db.writer as never,
    session: paidSession(),
    expectedOwner: owner,
    userEmail: 'tech@example.com',
  });
  assert.equal(first.ok, true);

  const other = await applyPaidCheckoutSession({
    writer: db.writer as never,
    session: paidSession({
      client_reference_id: OTHER_ORG,
      metadata: {
        kind: 'org_plan',
        organization_id: OTHER_ORG,
        user_id: 'user-1',
        sku: 'premium_monthly',
        plan: 'premium',
      },
    }),
    expectedOwner: { userId: 'user-1', organizationId: OTHER_ORG },
  });
  assert.equal(other.ok, false);
  if (!other.ok) assert.equal(other.reason, 'session_already_applied');
  assert.equal(db.tables.organizations[1].is_premium, false);
  assert.equal(db.tables.organizations[1].plan, 'free');
  assert.equal(db.tables.org_upgrade_checkout_sessions.length, 2);
});

function paidSubscription(overrides: Partial<StripeObject> = {}): StripeObject {
  return {
    id: 'sub_paid',
    status: 'active',
    customer: 'cus_paid',
    metadata: {
      kind: 'org_plan',
      organization_id: ORG_ID,
      user_id: 'user-1',
      sku: 'premium_monthly',
      plan: 'premium',
    },
    items: {
      data: [{ price: { id: 'price_premium', recurring: { interval: 'month' } } }],
    },
    ...overrides,
  };
}

test('a subscription fallback with no org is refused', async () => {
  const db = memoryWriter();
  const result = await applyPaidSubscriptionRecord({
    writer: db.writer as never,
    subscription: paidSubscription({
      metadata: { kind: 'org_plan', user_id: 'user-1', sku: 'premium_monthly', plan: 'premium' },
    }),
    expectedOwner: owner,
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, 'org_mismatch');
  assert.equal(db.tables.organizations[0].is_premium, false);
  assert.equal(db.orgWrites(), 0);
});

test('a subscription fallback for another org is refused', async () => {
  const db = memoryWriter();
  const result = await applyPaidSubscriptionRecord({
    writer: db.writer as never,
    subscription: paidSubscription({
      metadata: {
        kind: 'org_plan',
        organization_id: OTHER_ORG,
        user_id: 'user-1',
        sku: 'premium_monthly',
        plan: 'premium',
      },
    }),
    expectedOwner: owner,
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, 'org_mismatch');
  assert.equal(db.tables.organizations[0].is_premium, false);
  assert.equal(db.tables.organizations[1].is_premium, false);
  assert.equal(db.orgWrites(), 0);
});

test('a subscription fallback replayed into a second org is refused', async () => {
  const db = memoryWriter();
  const first = await applyPaidSubscriptionRecord({
    writer: db.writer as never,
    subscription: paidSubscription(),
    expectedOwner: owner,
    userEmail: 'tech@example.com',
  });
  assert.equal(first.ok, true);
  assert.equal(db.tables.organizations[0].plan, 'premium');
  assert.equal(db.tables.org_upgrade_checkout_sessions[0]?.session_id, 'sub:sub_paid');

  const replay = await applyPaidSubscriptionRecord({
    writer: db.writer as never,
    subscription: paidSubscription({
      metadata: {
        kind: 'org_plan',
        organization_id: OTHER_ORG,
        user_id: 'user-1',
        sku: 'premium_monthly',
        plan: 'premium',
      },
    }),
    expectedOwner: { userId: 'user-1', organizationId: OTHER_ORG },
  });
  assert.equal(replay.ok, false);
  if (!replay.ok) assert.equal(replay.reason, 'session_already_applied');
  assert.equal(db.tables.organizations[1].is_premium, false);
  assert.equal(db.tables.organizations[1].plan, 'free');
});

test('a subscription fallback fails closed when the claim table is missing', async () => {
  const db = memoryWriter({ missingClaimTable: true });
  const result = await applyPaidSubscriptionRecord({
    writer: db.writer as never,
    subscription: paidSubscription(),
    expectedOwner: owner,
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, 'upgrade_claim_unavailable');
  assert.equal(db.tables.organizations[0].is_premium, false);
  assert.equal(db.orgWrites(), 0);
});

test('a missing upgrade session table fails closed', async () => {
  const db = memoryWriter({ missingClaimTable: true });
  const result = await applyPaidCheckoutSession({
    writer: db.writer as never,
    session: paidSession(),
    expectedOwner: owner,
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, 'upgrade_claim_unavailable');
  assert.equal(db.tables.organizations[0].is_premium, false);
  assert.equal(db.orgWrites(), 0);
});
