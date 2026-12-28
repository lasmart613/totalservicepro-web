/**
 * Behavioral tests for GET /api/marketplace/parts/[id]:
 * malformed ids are 400 before any DB read; valid missing ids stay 404;
 * valid listings still load; database errors stay on the server.
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { NextRequest } from 'next/server';
import { isMarketplaceListingId } from './listing-id.ts';

const VALID_ID = '3f2b8c1e-9a4d-4e2b-8f61-0c7d5a9e1b23';
const MISSING_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const PART_NUMBER_ID = 'PN-4400-TIP';

type MockMode = 'ok' | 'missing' | 'db-error';

const listingRow = {
  id: VALID_ID,
  title: 'Vbeam handpiece tip',
  description: 'Used tip',
  notes: 'bin B-12',
  status: 'active',
  condition: 'used',
  price: 125,
  price_type: 'fixed',
  manufacturer: 'Candela',
  model: 'Vbeam',
  serial_number: 'SN-SECRET',
  part_number: PART_NUMBER_ID,
  quantity: 2,
  listing_type: 'part',
  category: 'part',
  images: [],
  photos: [],
  details: { seller_name: 'Cedar Laser', stripe_price_id: 'price_secret' },
  created_at: '2026-01-01T00:00:00Z',
  organization_id: null,
  seller_id: '11111111-1111-4111-8111-111111111111',
  created_by: '11111111-1111-4111-8111-111111111111',
  currency: 'USD',
};

function json(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function withMockDb<T>(
  mode: MockMode,
  run: (hits: string[]) => Promise<T>
): Promise<T> {
  const hits: string[] = [];
  const server = http.createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    req.resume();
    req.on('end', () => {
      const url = String(req.url || '');
      if (!url.startsWith('/rest/v1/marketplace_listings')) {
        json(res, 200, []);
        return;
      }
      if (mode === 'db-error') {
        json(res, 500, {
          code: '42501',
          message: 'permission denied for table marketplace_listings',
          hint: 'raw-db-hint',
        });
        return;
      }
      const idMatch = /[?&]id=eq\.([^&]+)/.exec(url);
      const id = idMatch ? decodeURIComponent(idMatch[1]) : '';
      if (!isMarketplaceListingId(id)) {
        json(res, 400, {
          code: '22P02',
          message: `invalid input syntax for type uuid: "${id}"`,
        });
        return;
      }
      if (mode === 'missing' || id !== VALID_ID) {
        json(res, 200, []);
        return;
      }
      json(res, 200, listingRow);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const prev = {
    url: process.env.NEXT_PUBLIC_SUPABASE_URL,
    key: process.env.SUPABASE_SERVICE_ROLE_KEY,
    anon: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
  };
  process.env.NEXT_PUBLIC_SUPABASE_URL = `http://127.0.0.1:${port}`;
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key';
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'test-anon-key';

  try {
    return await run(hits);
  } finally {
    if (prev.url === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    else process.env.NEXT_PUBLIC_SUPABASE_URL = prev.url;
    if (prev.key === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = prev.key;
    if (prev.anon === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    else process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prev.anon;
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
}

async function getPart(id: string) {
  const { GET } = await import('../../app/api/marketplace/parts/[id]/route.ts');
  const req = new NextRequest(`https://repairplanet.net/api/marketplace/parts/${encodeURIComponent(id)}`);
  const res = await GET(req, { params: { id } });
  const body = (await res.json()) as Record<string, unknown>;
  return { status: res.status, body };
}

test('marketplace listing ids are hyphenated uuids; part numbers and slugs are not listing ids', () => {
  assert.equal(isMarketplaceListingId(VALID_ID), true);
  assert.equal(isMarketplaceListingId(VALID_ID.toUpperCase()), true);
  for (const bad of [
    'not-a-real-id',
    PART_NUMBER_ID,
    'luxor-photonix',
    '',
    '123',
    "1' or '1'='1",
    VALID_ID.replace(/-/g, ''),
    null,
    undefined,
  ]) {
    assert.equal(isMarketplaceListingId(bad), false, String(bad));
  }
});

test('GET with a missing id still returns 400', async () => {
  const { GET } = await import('../../app/api/marketplace/parts/[id]/route.ts');
  const req = new NextRequest('https://repairplanet.net/api/marketplace/parts/');
  const res = await GET(req, { params: { id: '' } });
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(res.status, 400);
  assert.equal(body.error, 'Missing id');
});

test('GET /api/marketplace/parts/not-a-real-id returns 400 and never reads the database', async () => {
  await withMockDb('ok', async (hits) => {
    const { status, body } = await getPart('not-a-real-id');
    assert.equal(status, 400);
    assert.equal(body.error, 'Invalid id');
    assert.equal(hits.length, 0, hits.join('\n'));
    assert.doesNotMatch(JSON.stringify(body), /invalid input syntax|22P02|uuid/i);
  });
});

test('GET rejects a part-number path id with 400 before any database read', async () => {
  await withMockDb('ok', async (hits) => {
    const { status, body } = await getPart(PART_NUMBER_ID);
    assert.equal(status, 400);
    assert.equal(body.error, 'Invalid id');
    assert.equal(hits.length, 0, hits.join('\n'));
  });
});

test('GET with a valid uuid that does not exist returns 404', async () => {
  await withMockDb('missing', async (hits) => {
    const { status, body } = await getPart(MISSING_ID);
    assert.equal(status, 404);
    assert.equal(body.error, 'Listing not found');
    assert.ok(hits.some((h) => h.includes('/rest/v1/marketplace_listings')), hits.join('\n'));
  });
});

test('GET with a valid listing id returns the public payload', async () => {
  await withMockDb('ok', async () => {
    const { status, body } = await getPart(VALID_ID);
    assert.equal(status, 200);
    const listing = body.listing as Record<string, unknown>;
    assert.equal(listing.id, VALID_ID);
    assert.equal(listing.title, 'Vbeam handpiece tip');
    assert.equal(listing.seller_name, 'Cedar Laser');
    assert.equal(listing.part_number, PART_NUMBER_ID);
    assert.equal(body.path, `/marketplace/parts/${VALID_ID}`);
    assert.equal(body.can_manage, false);
    assert.ok(!('serial_number' in listing) || listing.serial_number == null);
    assert.ok(!('notes' in listing));
    assert.doesNotMatch(JSON.stringify(body), /price_secret|stripe_price_id|SN-SECRET/);
  });
});

test('GET database errors are logged server-side and return a generic client message', async () => {
  const errors: unknown[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(
      args
        .map((arg) => (arg instanceof Error ? `${arg.name}: ${arg.message}` : String(arg)))
        .join(' ')
    );
  };
  try {
    await withMockDb('db-error', async () => {
      const { status, body } = await getPart(VALID_ID);
      assert.equal(status, 500);
      assert.equal(body.error, 'Server error');
      const client = JSON.stringify(body);
      assert.doesNotMatch(client, /permission denied|marketplace_listings|42501|raw-db-hint/i);
      const logged = JSON.stringify(errors);
      assert.match(logged, /marketplace\/parts GET/);
      assert.match(logged, /permission denied for table marketplace_listings/);
    });
  } finally {
    console.error = original;
  }
});
