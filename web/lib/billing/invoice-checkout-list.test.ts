import assert from 'node:assert/strict';
import test from 'node:test';
import { listOpenCheckoutSessions } from './stripe-pay.ts';

test('open Checkout discovery uses the paginated Checkout Sessions list endpoint', async () => {
  const previous = process.env.STRIPE_SECRET_KEY;
  process.env.STRIPE_SECRET_KEY = 'sk_test_invoice_list';
  const original = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = (async (url: unknown) => {
    urls.push(String(url));
    return new Response(JSON.stringify({ data: [], has_more: false }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  try {
    const listed = await listOpenCheckoutSessions({ createdGte: 1_700_000_000 });
    assert.equal(listed.hasMore, false);
    assert.equal(urls.length, 1);
    const parsed = new URL(urls[0] || '');
    assert.equal(parsed.origin + parsed.pathname, 'https://api.stripe.com/v1/checkout/sessions');
    assert.equal(parsed.searchParams.get('status'), null);
    assert.equal(parsed.searchParams.get('created[gte]'), '1700000000');
    assert.equal(parsed.searchParams.get('limit'), '100');
    assert.equal(parsed.pathname.includes('/search'), false);
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ object: 'list' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;
    await assert.rejects(() => listOpenCheckoutSessions({ createdGte: 1_700_000_000 }), /incomplete/);
  } finally {
    globalThis.fetch = original;
    if (previous == null) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = previous;
  }
});
