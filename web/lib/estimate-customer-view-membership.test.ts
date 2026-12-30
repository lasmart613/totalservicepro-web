/**
 * Shape pins for 20261230_001017_estimate_customer_view_membership.sql.
 * Behavior is proven on local Postgres by
 * web/supabase/tests/20261230_estimate_customer_view_membership.sql.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const mig = path.join(here, '../supabase/migrations/20261230_001017_estimate_customer_view_membership.sql');
const rollback = path.join(
  here,
  '../supabase/migrations/20261230_001017_estimate_customer_view_membership_rollback.sql'
);
const proof = path.join(here, '../supabase/tests/20261230_estimate_customer_view_membership.sql');
const prior = path.join(here, '../supabase/migrations/20260823_000001_estimate_approve_unscheduled_ticket.sql');
const membership = path.join(here, '../supabase/migrations/20261009_000906_rls_require_membership.sql');

const up = readFileSync(mig, 'utf8');
const down = readFileSync(rollback, 'utf8');
const before = readFileSync(prior, 'utf8');
const m906 = readFileSync(membership, 'utf8');

test('001017 rewrites the customer estimate policy and keeps the profile-org match', () => {
  assert.match(up.trim(), /^SET LOCAL lock_timeout = '5s';/);
  assert.match(down.trim(), /^SET LOCAL lock_timeout = '5s';/);
  assert.match(before, /CREATE POLICY "Customers can view their estimates"/);
  assert.doesNotMatch(m906, /Customers can view their estimates/);
  assert.match(up, /DROP POLICY IF EXISTS "Customers can view their estimates"/);
  assert.match(
    up,
    /customer_organization_id IN \(\s*SELECT organization_id FROM public\.user_profiles WHERE id = auth\.uid\(\)\s*\)\s*AND public\.is_active_org_member\(customer_organization_id\)/
  );
  assert.match(up, /FOR SELECT TO authenticated/);
  assert.doesNotMatch(up, /REVOKE SELECT \(customer_action_token\)/);
  assert.match(down, /CREATE POLICY "Customers can view their estimates"/);
  assert.doesNotMatch(down, /is_active_org_member/);
  assert.match(
    down,
    /customer_organization_id IN \(\s*SELECT organization_id FROM public\.user_profiles WHERE id = auth\.uid\(\)\s*\)/
  );
});

test('local postgres: stale profile cannot read; active member can', (t) => {
  const probe = spawnSync('sudo', ['-u', 'postgres', 'psql', '-d', 'postgres', '-c', 'SELECT 1'], {
    encoding: 'utf8',
  });
  if (probe.status !== 0) {
    t.skip('no local postgres');
    return;
  }

  const name = 'estimate_customer_view_proof';
  const drop = spawnSync(
    'sudo',
    ['-u', 'postgres', 'psql', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c', `DROP DATABASE IF EXISTS ${name};`],
    { encoding: 'utf8' }
  );
  assert.equal(drop.status, 0, drop.stderr);
  const setup = spawnSync(
    'sudo',
    ['-u', 'postgres', 'psql', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c', `CREATE DATABASE ${name};`],
    { encoding: 'utf8' }
  );
  assert.equal(setup.status, 0, setup.stderr);
  try {
    const ran = spawnSync(
      'sudo',
      ['-u', 'postgres', 'psql', '-d', name, '-v', 'ON_ERROR_STOP=1', '-f', proof],
      { encoding: 'utf8' }
    );
    assert.equal(ran.status, 0, `${ran.stdout}\n${ran.stderr}`);
    assert.match(ran.stdout, /PASS estimate_customer_view_membership/);
  } finally {
    spawnSync(
      'sudo',
      ['-u', 'postgres', 'psql', '-d', 'postgres', '-c', `DROP DATABASE IF EXISTS ${name};`],
      { encoding: 'utf8' }
    );
  }
});
