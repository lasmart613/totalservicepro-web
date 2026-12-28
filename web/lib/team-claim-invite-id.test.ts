import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NextRequest } from 'next/server';
import { runTeamClaim } from '../app/api/team/claim/route.ts';
import { teamInviteLoginUrl } from './team-invite.ts';
import { destAfterInviteClaim, inviteInPlay, parseTeamInviteId } from './invite-claim.ts';

const here = dirname(fileURLToPath(import.meta.url));
const EMAIL = 'invitee@example.com';
const FUTURE = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

type Invite = {
  id: number;
  email: string;
  organization_id: number;
  role: string;
  accepted: boolean;
  expires_at: string;
  created_at: string;
};

function invite(id: number, org: number, created: string): Invite {
  return {
    id,
    email: EMAIL,
    organization_id: org,
    role: 'fse',
    accepted: false,
    expires_at: FUTURE,
    created_at: created,
  };
}

function claimAdmin(invites: Invite[]) {
  const accepted: number[] = [];
  const admin = {
    accepted,
    from(table: string) {
      const filters: Record<string, unknown> = {};
      const api = {
        select() {
          return api;
        },
        eq(column: string, value: unknown) {
          filters[column] = value;
          return api;
        },
        filter() {
          return api;
        },
        order() {
          return api;
        },
        limit() {
          return api;
        },
        insert() {
          return api;
        },
        update() {
          return api;
        },
        upsert() {
          return api;
        },
        maybeSingle: async () => {
          if (table === 'engineer_invitations') {
            const row = invites.find((item) => String(item.id) === String(filters.id)) || null;
            return { data: row, error: null };
          }
          if (table === 'user_profiles') {
            return { data: { organization_id: null, role: null, onboarding_completed: false }, error: null };
          }
          if (table === 'organizations') {
            return {
              data: {
                id: filters.id,
                created_at: '2020-01-01T00:00:00.000Z',
                created_by: 'other',
                is_premium: true,
                subscription_tier: 'team',
                plan: 'team',
              },
              error: null,
            };
          }
          return { data: null, error: null };
        },
        then(onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) {
          if (table === 'engineer_invitations') {
            const rows = invites.filter((item) => filters.accepted !== false || item.accepted === false);
            return Promise.resolve({ data: rows, error: null }).then(onFulfilled, onRejected);
          }
          if (table === 'organization_memberships') {
            return Promise.resolve({ data: [], error: null }).then(onFulfilled, onRejected);
          }
          return Promise.resolve({ data: [], error: null }).then(onFulfilled, onRejected);
        },
        catch(onRejected: (reason: unknown) => unknown) {
          return Promise.resolve({ data: [], error: null }).catch(onRejected);
        },
      };
      return api;
    },
    rpc(fn: string, args: Record<string, unknown>) {
      if (fn === 'claim_team_invite_seat' && args.p_invite_id != null) {
        accepted.push(Number(args.p_invite_id));
      }
      return Promise.resolve({ data: null, error: null });
    },
  };
  return admin;
}

async function postClaim(body: Record<string, unknown>, invites: Invite[]) {
  const previous = {
    url: process.env.NEXT_PUBLIC_SUPABASE_URL,
    anon: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
  };
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://127.0.0.1:54321';
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-value';
  const admin = claimAdmin(invites);
  try {
    const response = await runTeamClaim(
      new NextRequest('http://127.0.0.1/api/team/claim', {
        method: 'POST',
        headers: { authorization: 'Bearer session-token', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
      {
        hasServiceRole: () => true,
        getAdmin: () => admin as never,
        createUserClient: () => ({
          auth: {
            getUser: async () => ({
              data: {
                user: {
                  id: 'auth-1',
                  email: EMAIL,
                  email_confirmed_at: '2026-10-01T00:00:00.000Z',
                  user_metadata: {},
                },
              },
              error: null,
            }),
          },
          from: () => ({
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: { organization_id: null, role: null, onboarding_completed: false },
                  error: null,
                }),
              }),
            }),
          }),
        }),
      }
    );
    return { response, body: (await response.json()) as Record<string, unknown>, admin };
  } finally {
    if (previous.url === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    else process.env.NEXT_PUBLIC_SUPABASE_URL = previous.url;
    if (previous.anon === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    else process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = previous.anon;
  }
}

test('invite login links carry inviteId', () => {
  assert.equal(teamInviteLoginUrl('https://repairplanet.net', 17), 'https://repairplanet.net/login?inviteId=17');
  const inviteRoute = readFileSync(join(here, '../app/api/team/invite/route.ts'), 'utf8');
  assert.match(inviteRoute, /teamInviteLoginUrl\(base, inviteId\)/);
  const login = readFileSync(join(here, '../app/login/page.tsx'), 'utf8');
  assert.match(login, /teamInviteIdFromSearch/);
  assert.match(login, /teamClaimBody\(inviteId\)/);
  const onboarding = readFileSync(join(here, '../app/onboarding/page.tsx'), 'utf8');
  assert.match(onboarding, /teamClaimBody/);
  const client = readFileSync(join(here, './supabase/client.ts'), 'utf8');
  assert.match(client, /teamClaimBody\(\)/);
});

test('auto-claim accepts when exactly one open invite exists', async () => {
  const only = invite(11, 9, '2026-10-08T00:00:00.000Z');
  const result = await postClaim({}, [only]);
  assert.equal(result.response.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.claimed, true);
  assert.deepEqual(result.admin.accepted, [11]);
});

test('auto-claim does not take the newest row when several open invites exist', async () => {
  const older = invite(11, 9, '2026-10-07T00:00:00.000Z');
  const newer = invite(12, 8, '2026-10-08T00:00:00.000Z');
  const result = await postClaim({}, [newer, older]);
  assert.equal(result.response.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.claimed, false);
  assert.equal(result.body.pendingInvite, true);
  assert.deepEqual(result.admin.accepted, []);
  assert.equal(inviteInPlay(result.body as never), true);
  assert.equal(destAfterInviteClaim(result.body as never, '/onboarding'), '/onboarding/member');
  assert.equal(destAfterInviteClaim(result.body as never, '/onboarding/member'), '/onboarding/member');
});

test('explicit inviteId still claims that invite when several are open', async () => {
  const older = invite(11, 9, '2026-10-07T00:00:00.000Z');
  const newer = invite(12, 8, '2026-10-08T00:00:00.000Z');
  const result = await postClaim({ inviteId: 11 }, [newer, older]);
  assert.equal(result.response.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.claimed, true);
  assert.deepEqual(result.admin.accepted, [11]);
});

test('parseTeamInviteId accepts only positive integers', () => {
  assert.equal(parseTeamInviteId('42'), 42);
  assert.equal(parseTeamInviteId('0'), null);
  assert.equal(parseTeamInviteId('abc'), null);
});
