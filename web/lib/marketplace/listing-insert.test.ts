import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isListingPermissionError,
  listingInsertFallbackDecision,
  listingInsertRetryPayload,
} from './listing-insert.ts';

const web = join(dirname(fileURLToPath(import.meta.url)), '../..');

const orgPayload = {
  title: 'Handpiece',
  organization_id: 42,
  details: { sku: 'HP-1' },
  listing_type: 'part',
  photos: ['https://cdn.example.com/a.jpg'],
  quantity: 2,
  part_number: 'HP-1',
};

test('a permission rejection does not retry as a personal listing', () => {
  assert.equal(isListingPermissionError({ code: '42501', message: 'permission denied' }), true);
  const decision = listingInsertFallbackDecision(
    { code: '42501', message: 'new row violates row-level security policy' },
    orgPayload
  );
  assert.equal(decision.retry, false);
  if (!decision.retry) assert.match(decision.error, /row-level security|permission|listing/i);
});

test('a compatibility retry keeps the organization id', () => {
  const retry = listingInsertRetryPayload(orgPayload);
  assert.equal(retry.organization_id, 42);
  assert.equal('details' in retry, false);
  const decision = listingInsertFallbackDecision(
    { message: "Could not find the 'photos' column" },
    orgPayload
  );
  assert.equal(decision.retry, true);
  if (decision.retry) assert.equal(decision.payload.organization_id, 42);
});

test('an intentionally personal listing stays personal on retry', () => {
  const personal = { ...orgPayload, organization_id: null };
  const retry = listingInsertRetryPayload(personal);
  assert.equal(retry.organization_id, null);
});

test('the list page uses the membership-safe insert fallback', () => {
  const src = readFileSync(join(web, 'app/marketplace/list/page.tsx'), 'utf8');
  assert.match(src, /listingInsertFallbackDecision/);
  assert.doesNotMatch(src, /delete core\.organization_id/);
});
