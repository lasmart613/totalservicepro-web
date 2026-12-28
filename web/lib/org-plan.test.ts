import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FREE_MANUAL_SLOTS,
  PREMIUM_MANUAL_SLOTS,
  UNLIMITED_MANUAL_SLOTS,
  TEAM_MANUAL_SLOTS,
  complimentaryPremiumExpired,
  currentOrgPlan,
  currentOrgPlanLabel,
  manualSlotLimit,
  orgCanUpgrade,
  orgHasNamedPaidPlan,
  orgIsPaid,
  orgIsTopPaid,
  orgMayStartPaidPlan,
  shouldPreserveSessionForExistingOrg,
  upgradeChromeHrefForOrg,
  upgradeTargetForOrg,
} from './org-plan.ts';

test('null or missing org is not paid', () => {
  assert.equal(orgIsPaid(null), false);
  assert.equal(orgIsPaid(undefined), false);
  assert.equal(orgIsPaid({}), false);
});

test('is_premium true is paid', () => {
  assert.equal(orgIsPaid({ is_premium: true }), true);
  assert.equal(orgIsPaid({ is_premium: true, subscription_tier: 'pro' }), true);
  assert.equal(orgIsPaid({ is_premium: true, plan: 'free' }), true);
});

test('expired complimentary is Free unless a named paid plan remains', () => {
  const now = new Date('2026-09-14T00:00:00.000Z');
  const expired = { is_premium: true, premium_until: '2020-01-01T00:00:00.000Z' };
  assert.equal(complimentaryPremiumExpired(expired, now), true);
  assert.equal(orgIsPaid(expired, now), false);
  assert.equal(currentOrgPlan(expired), 'free');
  assert.equal(orgIsPaid({ ...expired, plan: 'premium' }, now), true);
  assert.equal(orgHasNamedPaidPlan({ plan: 'premium' }), true);
  assert.equal(
    orgIsPaid({ is_premium: true, premium_until: '2099-11-01T00:00:00.000Z' }, now),
    true
  );
});

test('is_premium without premium_until stays paid (legacy / live paid)', () => {
  const now = new Date('2026-09-14T00:00:00.000Z');
  assert.equal(orgIsPaid({ is_premium: true }, now), true);
  assert.equal(complimentaryPremiumExpired({ is_premium: true }, now), false);
});

test('is_premium false or null is not paid by itself', () => {
  assert.equal(orgIsPaid({ is_premium: false }), false);
  assert.equal(orgIsPaid({ is_premium: null }), false);
});

test('exact tier premium|team|enterprise is paid (any case)', () => {
  assert.equal(orgIsPaid({ subscription_tier: 'premium' }), true);
  assert.equal(orgIsPaid({ subscription_tier: 'TEAM' }), true);
  assert.equal(orgIsPaid({ subscription_tier: ' Enterprise ' }), true);
});

test('exact plan premium|team|enterprise is paid (any case)', () => {
  assert.equal(orgIsPaid({ plan: 'premium' }), true);
  assert.equal(orgIsPaid({ plan: 'team' }), true);
  assert.equal(orgIsPaid({ plan: 'ENTERPRISE' }), true);
});

test('pro and product-like names are not paid', () => {
  assert.equal(orgIsPaid({ subscription_tier: 'pro' }), false);
  assert.equal(orgIsPaid({ subscription_tier: 'professional' }), false);
  assert.equal(orgIsPaid({ subscription_tier: 'service_pro' }), false);
  assert.equal(orgIsPaid({ subscription_tier: 'total service pro' }), false);
  assert.equal(orgIsPaid({ plan: 'pro' }), false);
  assert.equal(orgIsPaid({ plan: 'free' }), false);
  assert.equal(orgIsPaid({ is_premium: false, subscription_tier: 'pro', plan: 'pro' }), false);
});

test('existing org ids must keep the session', () => {
  assert.equal(shouldPreserveSessionForExistingOrg(12), true);
  assert.equal(shouldPreserveSessionForExistingOrg('12'), true);
  assert.equal(shouldPreserveSessionForExistingOrg(' 88 '), true);
});

test('missing org does not preserve a session (public signup may clear it)', () => {
  assert.equal(shouldPreserveSessionForExistingOrg(null), false);
  assert.equal(shouldPreserveSessionForExistingOrg(undefined), false);
  assert.equal(shouldPreserveSessionForExistingOrg(''), false);
  assert.equal(shouldPreserveSessionForExistingOrg('   '), false);
});

test('free and "pro" still see Upgrade to /plans', () => {
  assert.equal(upgradeTargetForOrg({}), 'plans');
  assert.equal(upgradeTargetForOrg({ is_premium: false, plan: 'pro' }), 'plans');
  assert.equal(upgradeChromeHrefForOrg({}), '/plans');
  assert.equal(orgCanUpgrade({ plan: 'free' }), true);
  assert.equal(orgMayStartPaidPlan({ plan: 'free' }, 'premium'), true);
  assert.equal(orgMayStartPaidPlan({ plan: 'free' }, 'team'), true);
  assert.equal(orgMayStartPaidPlan(null, 'premium'), false);
  assert.equal(orgMayStartPaidPlan(undefined, 'team'), false);
});

test('Free and Premium Upgrade chrome always go to /plans, never Checkout', () => {
  assert.equal(upgradeChromeHrefForOrg({ is_premium: false }), '/plans');
  assert.equal(upgradeChromeHrefForOrg({ plan: 'premium' }), '/plans');
  assert.equal(upgradeChromeHrefForOrg({ is_premium: true }), '/plans');
  assert.equal(upgradeChromeHrefForOrg({ plan: 'team' }), null);
  assert.equal(upgradeChromeHrefForOrg({ subscription_tier: 'enterprise' }), null);
});

test('Premium / is_premium mid-tier still sees Upgrade to Team', () => {
  assert.equal(upgradeTargetForOrg({ plan: 'premium' }), 'team');
  assert.equal(upgradeTargetForOrg({ subscription_tier: 'PREMIUM' }), 'team');
  assert.equal(upgradeTargetForOrg({ is_premium: true }), 'team');
  assert.equal(upgradeTargetForOrg({ is_premium: true, plan: 'pro' }), 'team');
  assert.equal(orgIsTopPaid({ plan: 'premium' }), false);
  assert.equal(orgCanUpgrade({ plan: 'premium' }), true);
  assert.equal(orgMayStartPaidPlan({ plan: 'premium' }, 'team'), true);
  assert.equal(orgMayStartPaidPlan({ plan: 'premium' }, 'premium'), false);
  assert.equal(orgMayStartPaidPlan({ is_premium: true }, 'team'), true);
});

test('Team and Enterprise hide Upgrade and cannot start checkout', () => {
  assert.equal(upgradeTargetForOrg({ plan: 'team' }), null);
  assert.equal(upgradeTargetForOrg({ subscription_tier: 'ENTERPRISE' }), null);
  assert.equal(orgIsTopPaid({ plan: 'team' }), true);
  assert.equal(orgCanUpgrade({ is_premium: true, plan: 'team' }), false);
  assert.equal(orgMayStartPaidPlan({ plan: 'team' }, 'team'), false);
  assert.equal(orgMayStartPaidPlan({ plan: 'enterprise' }, 'premium'), false);
});

test('current plan label is Free / Premium / Team from paid helper', () => {
  assert.equal(currentOrgPlan(null), 'free');
  assert.equal(currentOrgPlanLabel({ is_premium: false, plan: 'pro' }), 'Free');
  assert.equal(currentOrgPlan({ is_premium: true }), 'premium');
  assert.equal(currentOrgPlanLabel({ is_premium: true, plan: 'pro' }), 'Premium');
  assert.equal(currentOrgPlan({ subscription_tier: 'PREMIUM' }), 'premium');
  assert.equal(currentOrgPlanLabel({ plan: 'team' }), 'Team');
  assert.equal(currentOrgPlan({ plan: 'enterprise' }), 'enterprise');
  assert.equal(currentOrgPlan({ is_premium: true, plan: 'team' }), 'team');
});

test('Premium is 15 service manuals; Team is unlimited; pro is not paid', () => {
  assert.equal(PREMIUM_MANUAL_SLOTS, 15);
  assert.equal(FREE_MANUAL_SLOTS, 10);
  // Free: stale stored 5 is raised to 10; a higher grant (e.g. 7 → still 10, 12 → 12) is never cut.
  assert.equal(manualSlotLimit({ is_premium: false, manual_slots: 5 }), 10);
  assert.equal(manualSlotLimit({ is_premium: false, manual_slots: 7 }), 10);
  assert.equal(manualSlotLimit({ is_premium: false, manual_slots: 12 }), 12);
  assert.equal(manualSlotLimit(null), 10);
  assert.equal(manualSlotLimit({ plan: 'premium' }), 15);
  assert.equal(manualSlotLimit({ is_premium: true }), 15);
  assert.equal(manualSlotLimit({ is_premium: true, manual_slots: 999 }), 15);
  assert.equal(manualSlotLimit({ plan: 'pro', manual_slots: null }), FREE_MANUAL_SLOTS);
  assert.equal(manualSlotLimit({ plan: 'team' }), TEAM_MANUAL_SLOTS);
  assert.equal(manualSlotLimit({ subscription_tier: 'enterprise' }), UNLIMITED_MANUAL_SLOTS);
  assert.equal(manualSlotLimit({ is_premium: false }), FREE_MANUAL_SLOTS);
});

test('a Premium org whose stored manual_slots is 5 still gets 15, including from get-manual-url', () => {
  // Org 2655 shape: paid Premium, stale manual_slots left at the free default.
  const premiumStale = {
    is_premium: true,
    subscription_tier: 'premium',
    plan: 'premium',
    manual_slots: 5,
  };
  assert.equal(manualSlotLimit(premiumStale), PREMIUM_MANUAL_SLOTS);
  assert.equal(manualSlotLimit({ subscription_tier: 'premium', manual_slots: 5 }), 15);
  assert.equal(manualSlotLimit({ subscription_tier: 'pro' }), FREE_MANUAL_SLOTS);
  assert.equal(manualSlotLimit({ subscription_tier: 'Pro', manual_slots: null }), FREE_MANUAL_SLOTS);
  assert.equal(manualSlotLimit({ plan: 'team', manual_slots: 5 }), TEAM_MANUAL_SLOTS);

  const edge = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '../../supabase/functions/get-manual-url/index.ts'),
    'utf8',
  );
  assert.match(edge, /import \{[^}]*\bmanualSlotLimit\b[^}]*\} from "\.\.\/\.\.\/\.\.\/web\/lib\/org-plan\.ts"/);
  assert.match(edge, /manualSlotLimit\(orgRes\.error \? null : orgRes\.data\)/);
  assert.match(edge, /is_premium, subscription_tier, plan, manual_slots, premium_until/);
  assert.doesNotMatch(edge, /let slotLimit = 5/);
  assert.doesNotMatch(edge, /premium\|team\|enterprise\|pro/);
});


// ---------- grandfathering: over-cap libraries keep every manual ----------
import { readFileSync as __read } from 'node:fs';
import { fileURLToPath as __path } from 'node:url';
import { libraryAddBlocked, libraryFullMessage, MANUAL_UPGRADE_PATH } from './org-plan.ts';
const __src = (rel: string) => __read(__path(new URL(rel, import.meta.url)), 'utf8');

test('over-cap add: 12 of 10 blocks new adds with the upgrade nudge; unlimited never blocks', () => {
  assert.equal(libraryAddBlocked(9, 10), false);
  assert.equal(libraryAddBlocked(10, 10), true);
  assert.equal(libraryAddBlocked(12, 10), true);
  assert.equal(libraryAddBlocked(5000, 999), false);
  assert.equal(libraryFullMessage(12, 10, true), "You're using 12 of 10 free slots — upgrade to add more.");
  assert.equal(MANUAL_UPGRADE_PATH, '/plans');
});

test('server add guards use libraryAddBlocked and return the upgrade link', () => {
  const edge = __src('../../supabase/functions/get-manual-url/index.ts');
  assert.match(edge, /libraryAddBlocked\(usedSlots \+ slotsHeld, slotLimit\) && !reAddHeld/);
  assert.match(edge, /upgrade_url: MANUAL_UPGRADE_PATH/);
  const route = __src('../app/api/manuals/library/route.ts');
  assert.match(route, /!free && libraryAddBlocked\(usedNow, limit\) && !reAddHeld/);
  assert.match(route, /library_full: true/);
  const page = __src('../app/manuals/page.tsx');
  assert.match(page, /data-testid="library-full-nudge"/);
  assert.match(page, /\(\{slotsUsed\}\/\{isUnlimitedManualSlots\(slotLimit\) \? '∞' : slotLimit\}\)/);
});

test('over-cap open: the cap is only checked for manuals not already owned', () => {
  const edge = __src('../../supabase/functions/get-manual-url/index.ts');
  const ownedAt = edge.indexOf('if (!owned.has(manualId))');
  const capAt = edge.indexOf('libraryAddBlocked(usedSlots + slotsHeld, slotLimit)');
  assert.ok(ownedAt > 0 && capAt > ownedAt, 'cap check sits inside the not-owned branch');
});

test('downgrade paths never delete library rows', () => {
  for (const rel of [
    '../app/api/billing/upgrade/webhook/route.ts',
    './billing/apply-org-downgrade.ts',
    './billing/upgrade-session.ts',
    './complimentary-premium.ts',
  ]) {
    let text = '';
    try { text = __src(rel); } catch { continue; }
    assert.doesNotMatch(text, /from\(['"]organization_manuals['"]\)\s*\.delete|manual_library_remove/, rel);
  }
});

test('Team is capped at 50 manuals; over-cap Team orgs keep manuals but block new adds', () => {
  assert.equal(TEAM_MANUAL_SLOTS, 50);
  assert.equal(manualSlotLimit({ subscription_tier: 'team', is_premium: true }), 50);
  assert.equal(manualSlotLimit({ subscription_tier: 'enterprise' }), UNLIMITED_MANUAL_SLOTS);
  assert.equal(libraryAddBlocked(49, 50), false);
  assert.equal(libraryAddBlocked(50, 50), true);
  assert.equal(libraryAddBlocked(73, 50), true);
});
