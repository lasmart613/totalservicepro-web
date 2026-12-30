/**
 * Apply a real paid Stripe Checkout session (or active subscription) to
 * the existing organization. Idempotent. Never creates a second account.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { getPlanOffer } from './plan-catalog.ts';
import { claimOrgUpgradeCheckoutSession } from './claim-org-upgrade-session.ts';
import { persistPaidOrgUpgrade } from './persist-org-upgrade.ts';
import {
  buildUpgradeReceipt,
  checkoutSessionApplyGate,
  evaluateUpgradeSession,
  parsePaidSubscriptionRecord,
  parsePaidUpgradeSession,
  subscriptionClaimKey,
  subscriptionGrantsPremium,
  type StripeCheckoutLike,
  type StripeSubscriptionLike,
  type UpgradeSessionOwner,
} from './upgrade-session.ts';
import {
  cancelStripeSubscription,
  stripeCustomerIdFromSession,
  stripeSubscriptionIdFromSession,
  subscriptionStatusFromSession,
  type StripeObject,
} from './stripe-subscription.ts';

export type AppliedOrgUpgrade = {
  organizationId: string;
  plan: string;
  sku: string | null;
  org: Record<string, unknown>;
  receipt: ReturnType<typeof buildUpgradeReceipt>;
};

export function isCheckoutStatusRefusal(reason: string | null | undefined): boolean {
  return reason === 'missing_subscription_status' || reason === 'subscription_not_live';
}

export function isUpgradeClaimRetryable(reason: string | null | undefined): boolean {
  return reason === 'upgrade_claim_unavailable' || reason === 'upgrade_claim_failed';
}

async function claimUpgradeKeys(input: {
  writer: SupabaseClient;
  keys: string[];
  organizationId: string;
  userId?: string | null;
}): Promise<{ ok: true } | { ok: false; reason: string }> {
  for (const key of input.keys) {
    const claim = await claimOrgUpgradeCheckoutSession({
      writer: input.writer,
      sessionId: key,
      organizationId: input.organizationId,
      userId: input.userId,
    });
    if (!claim.ok) return claim;
  }
  return { ok: true };
}

export function checkoutStatusRefusalMessage(reason: string): string {
  if (reason === 'missing_subscription_status') {
    return 'Subscription status is missing. The organization was not upgraded.';
  }
  return 'Subscription is not active. The organization was not upgraded.';
}

/** Null when this status may be written. Missing and unknown statuses are refused. */
export function checkoutStatusRefusal(
  status: string | null | undefined
): { ok: false; reason: 'missing_subscription_status' | 'subscription_not_live' } | null {
  const value = typeof status === 'string' ? status.trim() : '';
  if (!value) return { ok: false, reason: 'missing_subscription_status' };
  if (!subscriptionGrantsPremium(value)) return { ok: false, reason: 'subscription_not_live' };
  return null;
}

async function maybeCancelPrior(
  plan: string,
  priorSubscriptionId: string | null,
  subscriptionId: string | null
): Promise<void> {
  if (plan !== 'team' || !priorSubscriptionId || !subscriptionId) return;
  if (priorSubscriptionId === subscriptionId) return;
  try {
    await cancelStripeSubscription(priorSubscriptionId);
  } catch (cancelErr) {
    console.warn('[billing] prior subscription cancel skipped', cancelErr);
  }
}

export async function applyPaidCheckoutSession(input: {
  writer: SupabaseClient;
  session: StripeCheckoutLike & StripeObject;
  expectedOwner?: UpgradeSessionOwner | null;
  userEmail?: string | null;
}): Promise<{ ok: true; applied: AppliedOrgUpgrade } | { ok: false; reason: string }> {
  const parsed = input.expectedOwner
    ? evaluateUpgradeSession(input.session, input.expectedOwner)
    : parsePaidUpgradeSession(input.session);
  if (!parsed.ok) return parsed;

  const gate = checkoutSessionApplyGate(
    input.session,
    input.expectedOwner?.organizationId || null
  );
  if (!gate.ok) return gate;

  const organizationId = gate.organizationId;
  const userId =
    ('userId' in parsed && parsed.userId) || input.expectedOwner?.userId || null;
  if (!organizationId) return { ok: false, reason: 'missing_org' };

  const stripeStatus = subscriptionStatusFromSession(input.session);
  const refused = checkoutStatusRefusal(stripeStatus);
  if (!stripeStatus || refused) return refused ?? { ok: false, reason: 'missing_subscription_status' };

  const sessionId = String(input.session.id || '').trim();
  const customerId = stripeCustomerIdFromSession(input.session);
  const subscriptionId = stripeSubscriptionIdFromSession(input.session);
  const claimKeys = [sessionId];
  const subKey = subscriptionClaimKey(subscriptionId);
  if (subKey) claimKeys.push(subKey);
  const claim = await claimUpgradeKeys({
    writer: input.writer,
    keys: claimKeys,
    organizationId,
    userId,
  });
  if (!claim.ok) return claim;
  // A same-org claim still persists. The first apply may have recorded the
  // session and then failed before the plan write, so a retry must finish it.
  const { org, priorSubscriptionId } = await persistPaidOrgUpgrade({
    writer: input.writer,
    organizationId,
    userId,
    userEmail: input.userEmail || null,
    plan: parsed.plan,
    sku: parsed.sku,
    customerId,
    subscriptionId,
    stripeStatus,
    stripeRecord: input.session,
  });
  await maybeCancelPrior(parsed.plan, priorSubscriptionId, subscriptionId);

  const offer = parsed.sku ? getPlanOffer(parsed.sku) : null;
  const fallbackAmountLabel = offer
    ? `${offer.displayAmount} ${offer.displayPeriod}`.replace(/\s+/g, ' ').trim()
    : null;
  const receipt = buildUpgradeReceipt({
    plan: parsed.plan,
    sku: parsed.sku || parsed.plan,
    session: input.session,
    fallbackAmountLabel,
  });

  return {
    ok: true,
    applied: {
      organizationId,
      plan: parsed.plan,
      sku: parsed.sku,
      org,
      receipt,
    },
  };
}

export async function applyPaidSubscriptionRecord(input: {
  writer: SupabaseClient;
  subscription: StripeSubscriptionLike & StripeObject;
  expectedOwner?: UpgradeSessionOwner | null;
  userEmail?: string | null;
}): Promise<{ ok: true; applied: AppliedOrgUpgrade } | { ok: false; reason: string }> {
  const parsed = parsePaidSubscriptionRecord(input.subscription);
  if (!parsed.ok) return parsed;
  const organizationId = parsed.organizationId;
  if (!organizationId) return { ok: false, reason: 'org_mismatch' };
  if (input.expectedOwner) {
    const expectedOrg = String(input.expectedOwner.organizationId || '').trim();
    const expectedUser = String(input.expectedOwner.userId || '').trim();
    if (organizationId !== expectedOrg) return { ok: false, reason: 'org_mismatch' };
    if (!parsed.userId || parsed.userId !== expectedUser) {
      return { ok: false, reason: 'user_mismatch' };
    }
  }
  const userId = parsed.userId || input.expectedOwner?.userId || null;

  const customer = input.subscription.customer;
  const customerId =
    typeof customer === 'string' && customer.startsWith('cus_')
      ? customer
      : customer && typeof customer === 'object' && typeof customer.id === 'string'
        ? customer.id
        : null;
  const subscriptionId =
    typeof input.subscription.id === 'string' && input.subscription.id.startsWith('sub_')
      ? input.subscription.id
      : null;
  const claimKey = subscriptionClaimKey(subscriptionId);
  if (!claimKey) return { ok: false, reason: 'missing_subscription_id' };
  const claim = await claimUpgradeKeys({
    writer: input.writer,
    keys: [claimKey],
    organizationId,
    userId,
  });
  if (!claim.ok) return claim;

  const { org, priorSubscriptionId } = await persistPaidOrgUpgrade({
    writer: input.writer,
    organizationId,
    userId,
    userEmail: input.userEmail || null,
    plan: parsed.plan,
    sku: parsed.sku,
    customerId,
    subscriptionId,
    stripeStatus: typeof input.subscription.status === 'string' ? input.subscription.status : null,
    stripeRecord: input.subscription,
  });
  await maybeCancelPrior(parsed.plan, priorSubscriptionId, subscriptionId);

  const receipt = buildUpgradeReceipt({
    plan: parsed.plan,
    sku: parsed.sku || parsed.plan,
    session: null,
  });
  return {
    ok: true,
    applied: {
      organizationId,
      plan: parsed.plan,
      sku: parsed.sku,
      org,
      receipt,
    },
  };
}
