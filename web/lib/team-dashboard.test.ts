import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  canAccessTeamDashboard,
  decideTeamDashboardAccess,
  isTeamDashboardRole,
  teamDashboardNavLink,
} from './team-dashboard-access.ts';
import {
  assembleTeamDashboard,
  membersFromMemberships,
  ticketDashboardBucket,
  weekEndSunday,
  weekStartMonday,
} from './team-dashboard.ts';
import { APP_VERSION } from './app-version.ts';

const here = dirname(fileURLToPath(import.meta.url));
const webDir = join(here, '..');

function read(rel: string): string {
  return readFileSync(join(webDir, rel), 'utf8');
}

test('APP_VERSION stays 0.5.0-beta', () => {
  assert.equal(APP_VERSION, '0.5.0-beta');
});

test('allowed membership roles open the team dashboard; other roles do not', () => {
  for (const role of ['owner', 'admin', 'company_admin', 'service_manager', 'dispatcher']) {
    assert.equal(isTeamDashboardRole(role), true, role);
    assert.equal(canAccessTeamDashboard({ membershipRole: role, orgType: 'service_company' }), true, role);
    assert.equal(teamDashboardNavLink({ membershipRole: role, orgType: 'service_company' })?.href, '/team/dashboard');
  }
  for (const role of ['fse', 'engineer', 'technician', 'scheduler', 'billing_manager', 'customer']) {
    assert.equal(isTeamDashboardRole(role), false, role);
    assert.equal(canAccessTeamDashboard({ membershipRole: role, orgType: 'service_company' }), false, role);
    assert.equal(teamDashboardNavLink({ membershipRole: role, orgType: 'service_company' }), null);
  }
});

test('platform admin is allowed only as the existing platform-admin check, not as a membership substitute for nav org type', () => {
  assert.equal(
    canAccessTeamDashboard({ membershipRole: 'fse', isPlatformAdmin: true, orgType: 'service_company' }),
    true
  );
  assert.equal(
    canAccessTeamDashboard({ membershipRole: 'company_admin', orgType: 'customer' }),
    false
  );
  assert.equal(teamDashboardNavLink({ membershipRole: 'dispatcher', lookupReady: false }), null);
});

test('access fails closed: 401, 404 for non-members, 403 for other roles', () => {
  const unsigned = decideTeamDashboardAccess({
    signedIn: false,
    membershipOk: true,
    member: true,
    membershipRole: 'company_admin',
    organizationId: 7,
    orgType: 'service_company',
  });
  assert.equal(unsigned.ok, false);
  if (!unsigned.ok) assert.equal(unsigned.status, 401);

  const lookupFail = decideTeamDashboardAccess({
    signedIn: true,
    membershipOk: false,
    member: false,
    organizationId: 7,
  });
  assert.equal(lookupFail.ok, false);
  if (!lookupFail.ok) assert.equal(lookupFail.status, 503);

  const noOrg = decideTeamDashboardAccess({
    signedIn: true,
    membershipOk: true,
    member: false,
    membershipRole: 'company_admin',
    organizationId: null,
  });
  assert.equal(noOrg.ok, false);
  if (!noOrg.ok) assert.equal(noOrg.status, 404);

  const nonMember = decideTeamDashboardAccess({
    signedIn: true,
    membershipOk: true,
    member: false,
    membershipRole: 'company_admin',
    isPlatformAdmin: true,
    organizationId: 7,
    orgType: 'service_company',
  });
  assert.equal(nonMember.ok, false);
  if (!nonMember.ok) assert.equal(nonMember.status, 404);

  const clinic = decideTeamDashboardAccess({
    signedIn: true,
    membershipOk: true,
    member: true,
    membershipRole: 'owner',
    organizationId: 7,
    orgType: 'customer',
  });
  assert.equal(clinic.ok, false);
  if (!clinic.ok) assert.equal(clinic.status, 404);

  for (const role of ['fse', 'billing_manager', 'scheduler', 'engineer', 'technician']) {
    const denied = decideTeamDashboardAccess({
      signedIn: true,
      membershipOk: true,
      member: true,
      membershipRole: role,
      organizationId: 7,
      orgType: 'service_company',
    });
    assert.equal(denied.ok, false, role);
    if (!denied.ok) assert.equal(denied.status, 403, role);
  }

  const profileWouldLie = decideTeamDashboardAccess({
    signedIn: true,
    membershipOk: true,
    member: true,
    membershipRole: 'fse',
    isPlatformAdmin: false,
    organizationId: 7,
    orgType: 'service_company',
  });
  assert.equal(profileWouldLie.ok, false);
  if (!profileWouldLie.ok) assert.equal(profileWouldLie.status, 403);

  for (const role of ['owner', 'admin', 'company_admin', 'service_manager', 'dispatcher']) {
    const allowed = decideTeamDashboardAccess({
      signedIn: true,
      membershipOk: true,
      member: true,
      membershipRole: role,
      organizationId: 7,
      orgType: 'service_company',
    });
    assert.equal(allowed.ok, true, role);
  }

  const platform = decideTeamDashboardAccess({
    signedIn: true,
    membershipOk: true,
    member: true,
    membershipRole: 'fse',
    isPlatformAdmin: true,
    organizationId: 7,
    orgType: 'service_company',
  });
  assert.equal(platform.ok, true);
});

const TECH_1 = '11111111-1111-4111-8111-111111111111';
const TECH_2 = '22222222-2222-4222-8222-222222222222';
const DISP_1 = '33333333-3333-4333-8333-333333333333';
const GHOST = '44444444-4444-4444-8444-444444444444';

test('roster is organization_memberships only and ignores profile-only users', () => {
  const members = membersFromMemberships(
    [
      { user_id: TECH_1, role: 'fse' },
      { user_id: DISP_1, role: 'dispatcher' },
    ],
    [
      { id: TECH_1, first_name: 'Ada', last_name: 'Tech' },
      { id: GHOST, first_name: 'Profile', last_name: 'Only' },
      { id: DISP_1, first_name: 'Dee', last_name: 'Patch' },
    ]
  );
  assert.deepEqual(
    members.map((row) => row.userId),
    [TECH_1, DISP_1]
  );
  assert.equal(members.find((row) => row.userId === GHOST), undefined);
});

test('ticket buckets cover scheduled, in progress, completed, and overdue', () => {
  assert.equal(ticketDashboardBucket({ status: 'Scheduled', service_date: '2026-04-02' }, '2026-04-02'), 'scheduled');
  assert.equal(ticketDashboardBucket({ status: 'In Progress', service_date: '2026-04-02' }, '2026-04-02'), 'in_progress');
  assert.equal(ticketDashboardBucket({ status: 'On Site', service_date: '2026-04-02' }, '2026-04-02'), 'in_progress');
  assert.equal(ticketDashboardBucket({ status: 'Completed', service_date: '2026-04-01' }, '2026-04-02'), 'completed');
  assert.equal(ticketDashboardBucket({ status: 'Scheduled', service_date: '2026-04-01' }, '2026-04-02'), 'overdue');
  assert.equal(weekStartMonday('2026-04-02'), '2026-03-30');
  assert.equal(weekEndSunday('2026-04-02'), '2026-04-05');
});

test('aggregation builds summary tiles, unassigned work, workload, and current job', () => {
  const view = assembleTeamDashboard({
    organizationId: 7,
    today: '2026-04-02',
    rangeStart: '2026-03-30',
    rangeEnd: '2026-04-05',
    memberships: [
      { user_id: TECH_1, role: 'fse' },
      { user_id: TECH_2, role: 'fse' },
    ],
    profiles: [
      { id: TECH_1, first_name: 'Ada', last_name: 'Tech' },
      { id: TECH_2, first_name: 'Bea', last_name: 'Tech' },
      { id: GHOST, first_name: 'No', last_name: 'Member' },
    ],
    tickets: [
      {
        id: 1,
        ticket_number: 'RO-1',
        customer_name: 'Clinic A',
        status: 'In Progress',
        service_date: '2026-04-02',
        assigned_to: TECH_1,
        organization_id: 7,
      },
      {
        id: 2,
        ticket_number: 'RO-2',
        customer_name: 'Clinic B',
        status: 'Scheduled',
        service_date: '2026-04-03',
        assigned_to: TECH_1,
        organization_id: 7,
      },
      {
        id: 3,
        ticket_number: 'RO-3',
        customer_name: 'Clinic C',
        status: 'Scheduled',
        service_date: '2026-04-01',
        assigned_to: TECH_2,
        organization_id: 7,
      },
      {
        id: 4,
        ticket_number: 'RO-4',
        customer_name: 'Clinic D',
        status: 'Completed',
        service_date: '2026-04-02',
        assigned_to: TECH_2,
        organization_id: 7,
      },
      {
        id: 5,
        ticket_number: 'RO-5',
        customer_name: 'Clinic E',
        status: 'Awaiting Scheduling',
        service_date: null,
        assigned_to: null,
        organization_id: 7,
      },
      {
        id: 6,
        ticket_number: 'RO-6',
        customer_name: 'Other shop',
        status: 'Scheduled',
        service_date: '2026-04-02',
        assigned_to: TECH_1,
        organization_id: 99,
      },
      {
        id: 7,
        ticket_number: 'RO-7',
        customer_name: 'Ghost job',
        status: 'Scheduled',
        service_date: '2026-04-02',
        assigned_to: GHOST,
        organization_id: 7,
      },
    ],
    estimates: [
      { id: 1, status: 'draft', organization_id: 7 },
      { id: 2, status: 'pending', created_at: new Date().toISOString(), organization_id: 7 },
      { id: 3, status: 'invoiced', organization_id: 7 },
    ],
    invoices: [
      { id: 1, status: 'draft', organization_id: 7 },
      { id: 2, status: 'sent', organization_id: 7 },
      { id: 3, status: 'paid', organization_id: 7 },
      { id: 4, status: 'sent', organization_id: 99 },
    ],
  });

  assert.equal(view.summary.open, 5);
  assert.equal(view.summary.unassigned, 2);
  assert.equal(view.summary.inProgress, 1);
  assert.equal(view.summary.completedToday, 1);
  assert.equal(view.summary.overdue, 1);
  assert.equal(view.summary.estimatesAwaiting, 2);
  assert.equal(view.summary.invoicesAwaiting, 2);
  assert.equal(view.members.length, 2);
  assert.equal(view.members.some((row) => row.userId === GHOST), false);

  const ada = view.members.find((row) => row.userId === TECH_1);
  assert.ok(ada);
  assert.equal(ada?.todayJobs.length, 1);
  assert.equal(ada?.weekJobs.length, 2);
  assert.equal(ada?.currentOrNext?.ticketNumber, 'RO-1');
  assert.equal(ada?.workload, 2);

  const bea = view.members.find((row) => row.userId === TECH_2);
  assert.equal(bea?.currentOrNext?.ticketNumber, 'RO-3');
  assert.equal(view.unassigned.map((job) => job.ticketNumber).sort().join(','), 'RO-5,RO-7');
});

test('member filter hides other members and the unassigned list', () => {
  const view = assembleTeamDashboard({
    organizationId: 7,
    today: '2026-04-02',
    memberId: TECH_1,
    memberships: [
      { user_id: TECH_1, role: 'fse' },
      { user_id: TECH_2, role: 'fse' },
    ],
    profiles: [
      { id: TECH_1, first_name: 'Ada' },
      { id: TECH_2, first_name: 'Bea' },
    ],
    tickets: [
      {
        id: 1,
        ticket_number: 'RO-1',
        status: 'Scheduled',
        service_date: '2026-04-02',
        assigned_to: TECH_1,
        organization_id: 7,
      },
      {
        id: 2,
        ticket_number: 'RO-2',
        status: 'Scheduled',
        service_date: '2026-04-02',
        assigned_to: null,
        organization_id: 7,
      },
    ],
  });
  assert.equal(view.members.length, 1);
  assert.equal(view.members[0]?.userId, TECH_1);
  assert.equal(view.unassigned.length, 0);
  assert.equal(view.summary.unassigned, 1);
});

test('blank names never put an email on the dashboard payload', () => {
  const leaked = 'hidden.dispatcher@shop.test';
  const view = assembleTeamDashboard({
    organizationId: 7,
    today: '2026-04-02',
    memberships: [{ user_id: DISP_1, role: 'dispatcher' }],
    profiles: [{ id: DISP_1, first_name: '', last_name: '  ', email: leaked } as { id: string; first_name: string; last_name: string }],
    tickets: [],
  });
  assert.equal(view.members[0]?.name, 'Dispatcher');
  const payload = JSON.stringify({
    ...view,
    roster: view.members.map((row) => ({ userId: row.userId, name: row.name, role: row.role })),
  });
  assert.equal(payload.includes(leaked), false);
  assert.equal(payload.includes('@'), false);
});

test('server route uses lookupCurrentOrgMembership and never user_profiles.role for org access', () => {
  const server = read('lib/team-dashboard-server.ts');
  const route = read('app/api/team/dashboard/route.ts');
  const access = read('lib/team-dashboard-access.ts');
  const page = read('app/team/dashboard/page.tsx');
  const header = read('components/Header.tsx');

  assert.match(server, /lookupCurrentOrgMembership/);
  assert.match(server, /lookupCurrentOrgMembershipRole/);
  assert.match(server, /reportingOrganizationId/);
  assert.match(server, /organization_memberships/);
  assert.match(server, /\.eq\('organization_id', organizationId\)/);
  assert.doesNotMatch(server, /user_profiles\.role/);
  assert.match(server, /\.select\('id, first_name, last_name'\)/);
  assert.doesNotMatch(server, /first_name, last_name, email/);
  assert.doesNotMatch(read('lib/team-dashboard.ts'), /profile\?\.email/);
  assert.match(server, /isPlatformAdmin: orgRole\.isPlatformAdmin/);
  assert.match(route, /status: result\.status/);
  assert.match(access, /status: 404/);
  assert.match(access, /status: 403/);
  assert.doesNotMatch(page, /user_profiles/);
  assert.match(header, /teamDashboardNavLink/);
  assert.match(header, /teamDashboardNav/);
});
