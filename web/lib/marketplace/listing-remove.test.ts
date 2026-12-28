import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listingRemovalOutcome } from './listing-remove.ts';

const web = join(dirname(fileURLToPath(import.meta.url)), '../..');

test('a rejected listing removal is an error', () => {
  const outcome = listingRemovalOutcome({ message: 'permission denied' }, null);
  assert.equal(outcome.ok, false);
  if (!outcome.ok) assert.equal(outcome.error, 'permission denied');
});

test('a removal that changes no row is an error', () => {
  const outcome = listingRemovalOutcome(null, []);
  assert.equal(outcome.ok, false);
  if (!outcome.ok) assert.match(outcome.error, /Could not remove listing/);
});

test('a removal that returns the listing row succeeds', () => {
  assert.deepEqual(listingRemovalOutcome(null, [{ id: 'listing-1' }]), { ok: true });
});

test('parts DELETE reports an error when no listing row changed', () => {
  const src = readFileSync(join(web, 'app/api/marketplace/parts/[id]/route.ts'), 'utf8');
  const del = src.slice(src.indexOf('export async function DELETE'));
  assert.match(del, /listingRemovalOutcome/);
  assert.match(del, /\.select\('id'\)/);
  assert.match(del, /status: 409/);
  assert.equal(listingRemovalOutcome(null, []).ok, false);
});

test('My Listings keeps the listing when removal fails', () => {
  const src = readFileSync(join(web, 'app/marketplace/my-listings/page.tsx'), 'utf8');
  assert.match(src, /listingRemovalOutcome/);
  assert.match(src, /\.select\('id'\)/);
  const remove = src.slice(src.indexOf('const removeListing'), src.indexOf('if (loading)'));
  assert.ok(remove.indexOf('listingRemovalOutcome') < remove.indexOf("toast.success('Listing removed from the marketplace')"));
  assert.ok(remove.indexOf('if (!outcome.ok) throw new Error(outcome.error)') < remove.indexOf('setListings'));
});
