import assert from 'node:assert/strict';
import test from 'node:test';
import {
  listCurrentMembershipOrgIds,
  lookupCurrentOrgMembership,
  lookupCurrentOrgMembershipRole,
  MEMBERSHIP_LOOKUP_ERROR,
  membershipIncludesOrg,
} from './org-current-membership.ts';

function client(opts: {
  rows?: Array<{ user_id: string; organization_id: number; role?: string | null }>;
  error?: boolean;
}) {
  return {
    from(table: string) {
      const filters: Record<string, unknown> = {};
      const api = {
        select() {
          return api;
        },
        eq(col: string, val: unknown) {
          filters[col] = val;
          return api;
        },
        maybeSingle: async () => {
          if (opts.error) return { data: null, error: { message: 'db down' } };
          if (table !== 'organization_memberships') return { data: null, error: null };
          const found = (opts.rows || []).find(
            (row) =>
              String(row.user_id) === String(filters.user_id) &&
              String(row.organization_id) === String(filters.organization_id)
          );
          return { data: found || null, error: null };
        },
        then(onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) {
          if (opts.error) {
            return Promise.resolve({ data: null, error: { message: 'db down' } }).then(
              onFulfilled,
              onRejected
            );
          }
          const rows = (opts.rows || []).filter((row) => String(row.user_id) === String(filters.user_id));
          return Promise.resolve({ data: rows, error: null }).then(onFulfilled, onRejected);
        },
      };
      return api;
    },
  };
}

test('current membership ignores a stale profile pointer', async () => {
  const db = client({ rows: [{ user_id: 'user-1', organization_id: 9 }] });
  const stale = await lookupCurrentOrgMembership(db, 'user-1', 7);
  assert.deepEqual(stale, { ok: true, member: false });
  const current = await lookupCurrentOrgMembership(db, 'user-1', 9);
  assert.deepEqual(current, { ok: true, member: true });
});

test('membership lookup errors fail closed', async () => {
  const db = client({ error: true });
  const one = await lookupCurrentOrgMembership(db, 'user-1', 7);
  assert.equal(one.ok, false);
  if (!one.ok) {
    assert.equal(one.status, 503);
    assert.equal(one.error, MEMBERSHIP_LOOKUP_ERROR);
  }
  const list = await listCurrentMembershipOrgIds(db, 'user-1');
  assert.equal(list.ok, false);
  if (!list.ok) assert.equal(list.status, 503);
});

test('membershipIncludesOrg compares ids as strings', () => {
  assert.equal(membershipIncludesOrg(['7', 9], 7), true);
  assert.equal(membershipIncludesOrg([9], 7), false);
});

test('membership role comes from the current membership row, not a missing row', async () => {
  const db = client({
    rows: [{ user_id: 'user-1', organization_id: 9, role: 'fse' }],
  });
  const current = await lookupCurrentOrgMembershipRole(db, 'user-1', 9);
  assert.deepEqual(current, { ok: true, member: true, role: 'fse' });
  const stale = await lookupCurrentOrgMembershipRole(db, 'user-1', 7);
  assert.deepEqual(stale, { ok: true, member: false, role: null });
});

test('membership role lookup errors fail closed', async () => {
  const db = client({ error: true });
  const result = await lookupCurrentOrgMembershipRole(db, 'user-1', 7);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.status, 503);
    assert.equal(result.error, MEMBERSHIP_LOOKUP_ERROR);
  }
});
