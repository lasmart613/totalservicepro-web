/**
 * Shape pins for 20270102_001020_invite_select_membership.sql.
 * Behavior is proven on local Postgres by
 * web/supabase/tests/20270102_invite_select_membership.sql.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const mig = path.join(here, '../supabase/migrations/20270102_001020_invite_select_membership.sql');
const rollback = path.join(
  here,
  '../supabase/migrations/20270102_001020_invite_select_membership_rollback.sql'
);
const proof = path.join(here, '../supabase/tests/20270102_invite_select_membership.sql');
const prior = path.join(here, '../supabase/migrations/20261009_000906_rls_require_membership.sql');

const up = readFileSync(mig, 'utf8');
const down = readFileSync(rollback, 'utf8');
const before = readFileSync(prior, 'utf8');

test('001020 rewrites invite SELECT to membership role plus platform admin', () => {
  assert.match(up.trim(), /^SET LOCAL lock_timeout = '5s';/);
  assert.match(down.trim(), /^SET LOCAL lock_timeout = '5s';/);
  assert.match(before, /CREATE POLICY engineer_invitations_select/);
  assert.match(up, /DROP POLICY IF EXISTS engineer_invitations_select ON public\.engineer_invitations/);
  assert.match(up, /FROM public\.organization_memberships m/);
  assert.match(up, /lower\(m\.role\) = ANY \(ARRAY\['admin'::text, 'company_admin'::text, 'owner'::text, 'service_manager'::text\]\)/);
  assert.match(up, /lower\(btrim\(COALESCE\(p\.role, ''::text\)\)\) = 'admin'::text/);
  assert.match(up, /p\.organization_id = engineer_invitations\.organization_id/);
  assert.match(up, /is_active_org_member\(engineer_invitations\.organization_id\)/);
  assert.doesNotMatch(
    up,
    /lower\(COALESCE\(p\.role, ''::text\)\) = ANY \(ARRAY\['admin'::text, 'company_admin'::text, 'owner'::text, 'service_manager'::text\]\)/
  );
  assert.match(up, /FOR SELECT/);
  assert.match(up, /TO authenticated/);
  assert.match(down, /CREATE POLICY engineer_invitations_select/);
  assert.match(down, /p\.organization_id = engineer_invitations\.organization_id/);
  assert.match(down, /is_active_org_member\(engineer_invitations\.organization_id\)/);
  assert.match(
    down,
    /ARRAY\['admin'::text, 'company_admin'::text, 'owner'::text, 'service_manager'::text\]/
  );
});

test('local postgres: elevated profile cannot read invites; owner, admin membership, and platform admin can', (t) => {
  const probe = spawnSync('sudo', ['-u', 'postgres', 'psql', '-d', 'postgres', '-c', 'SELECT 1'], {
    encoding: 'utf8',
  });
  if (probe.status !== 0) {
    t.skip('no local postgres');
    return;
  }

  const name = 'invite_select_membership_proof';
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
    assert.match(ran.stdout, /PASS invite_select_membership/);
  } finally {
    spawnSync(
      'sudo',
      ['-u', 'postgres', 'psql', '-d', 'postgres', '-c', `DROP DATABASE IF EXISTS ${name};`],
      { encoding: 'utf8' }
    );
  }
});
