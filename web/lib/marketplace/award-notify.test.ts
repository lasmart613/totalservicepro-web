import assert from 'node:assert/strict';
import test from 'node:test';
import { NextRequest } from 'next/server';
import { runAwardNotify, type AwardNotifyDeps } from '../../app/api/marketplace/award-notify/route.ts';

type Row = Record<string, unknown>;

function fakeAdmin(seed: Record<string, Row[]>) {
  const tables: Record<string, Row[]> = {
    bids: [],
    service_requests: [],
    notifications: [],
    ...seed,
  };
  const inserts: Row[] = [];
  function builder(table: string) {
    const filters: Array<(row: Row) => boolean> = [];
    let op: 'select' | 'insert' = 'select';
    let payload: Row | null = null;
    const rows = () => tables[table] || (tables[table] = []);
    const run = () => {
      if (op === 'insert') {
        const row = { ...(payload || {}) };
        rows().push(row);
        inserts.push(row);
        return { data: [row], error: null };
      }
      return { data: rows().filter((row) => filters.every((fn) => fn(row))), error: null };
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- minimal PostgREST builder fake
    const b: any = {
      select: () => b,
      eq: (column: string, value: unknown) => (filters.push((row) => String(row[column]) === String(value)), b),
      insert: (row: Row) => ((op = 'insert'), (payload = row), b),
      maybeSingle: async () => {
        const result = run();
        return { data: Array.isArray(result.data) ? (result.data[0] ?? null) : result.data, error: result.error };
      },
      then: (resolve: (value: unknown) => unknown, reject: (error: unknown) => unknown) =>
        Promise.resolve(run()).then(resolve, reject),
    };
    return b;
  }
  return { tables, inserts, admin: { from: (table: string) => builder(table) } };
}

function request(body: Record<string, unknown>, token = 'owner-token') {
  return new NextRequest('https://repairplanet.net/api/marketplace/award-notify', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function deps(admin: AwardNotifyDeps['admin'], userId = 'owner-1'): AwardNotifyDeps {
  return {
    hasServiceRole: () => true,
    getUser: async () => ({ id: userId }),
    admin,
  };
}

const awarded = {
  bids: [
    { id: 'bid-win', request_id: 'req-1', bidder_id: 'winner-1', status: 'accepted' },
    { id: 'bid-lose', request_id: 'req-1', bidder_id: 'loser-1', status: 'rejected' },
  ],
  service_requests: [
    {
      id: 'req-1',
      title: 'Laser repair',
      created_by: 'owner-1',
      posted_by: 'owner-1',
      status: 'awarded',
      awarded_bid_id: 'bid-win',
    },
  ],
};

test('award notify writes the accepted awarded bid and skips other bids', async () => {
  const db = fakeAdmin(awarded);
  const ok = await runAwardNotify(request({ requestId: 'req-1', bidId: 'bid-win' }), deps(db.admin));
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { ok: true, notified: 1 });
  assert.equal(db.inserts.length, 1);
  assert.equal(db.inserts[0].user_id, 'winner-1');
  assert.equal(db.inserts[0].type, 'bid_accepted');

  const other = fakeAdmin(awarded);
  const denied = await runAwardNotify(request({ requestId: 'req-1', bidId: 'bid-lose' }), deps(other.admin));
  assert.equal(denied.status, 409);
  assert.equal(other.inserts.length, 0);

  const pending = fakeAdmin({
    bids: [{ id: 'bid-win', request_id: 'req-1', bidder_id: 'winner-1', status: 'pending' }],
    service_requests: awarded.service_requests,
  });
  const notAccepted = await runAwardNotify(request({ requestId: 'req-1', bidId: 'bid-win' }), deps(pending.admin));
  assert.equal(notAccepted.status, 409);
  assert.equal(pending.inserts.length, 0);
});

test('an older awarded request can notify only its single accepted bid', async () => {
  const legacy = fakeAdmin({
    bids: [
      { id: 'bid-win', request_id: 'req-1', bidder_id: 'winner-1', status: 'accepted' },
      { id: 'bid-lose', request_id: 'req-1', bidder_id: 'loser-1', status: 'rejected' },
    ],
    service_requests: [
      {
        id: 'req-1',
        title: 'Laser repair',
        created_by: 'owner-1',
        posted_by: 'owner-1',
        status: 'awarded',
        awarded_bid_id: null,
      },
    ],
  });
  const ok = await runAwardNotify(request({ requestId: 'req-1', bidId: 'bid-win' }), deps(legacy.admin));
  assert.equal(ok.status, 200);
  assert.equal(legacy.inserts.length, 1);

  const ambiguous = fakeAdmin({
    bids: [
      { id: 'bid-win', request_id: 'req-1', bidder_id: 'winner-1', status: 'accepted' },
      { id: 'bid-other', request_id: 'req-1', bidder_id: 'other-1', status: 'accepted' },
    ],
    service_requests: [
      {
        id: 'req-1',
        title: 'Laser repair',
        created_by: 'owner-1',
        posted_by: 'owner-1',
        status: 'awarded',
      },
    ],
  });
  const denied = await runAwardNotify(request({ requestId: 'req-1', bidId: 'bid-win' }), deps(ambiguous.admin));
  assert.equal(denied.status, 409);
  assert.equal(ambiguous.inserts.length, 0);
});

test('award notify refuses a non-owner and writes nothing', async () => {
  const db = fakeAdmin(awarded);
  const denied = await runAwardNotify(
    request({ requestId: 'req-1', bidId: 'bid-win' }),
    deps(db.admin, 'intruder')
  );
  assert.equal(denied.status, 403);
  assert.equal(db.inserts.length, 0);
});
