import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseAdmin, hasServiceRole } from '@/lib/supabase/admin';
import { applyBillingSubscriptionEvent } from '@/lib/billing/apply-org-downgrade';
import {
  applyPaidCheckoutSession,
  isCheckoutStatusRefusal,
  isUpgradeClaimRetryable,
} from '@/lib/billing/apply-org-upgrade';
import {
  isCheckoutPaymentEvent,
  isCheckoutSessionAsyncPaymentSucceeded,
  isInvoicePaymentFailed,
  isSubscriptionDeleted,
  isSubscriptionLifecycle,
  stripeWebhookObject,
  stripeWebhookSecrets,
  verifyStripeWebhookAgainstSecrets,
  type StripeWebhookEventLike,
} from '@/lib/billing/stripe-webhook';
import {
  listLiveSubscriptionsForCustomer,
  retrieveCheckoutSession,
  retrieveStripeSubscription,
  StripeSubscriptionError,
} from '@/lib/billing/stripe-subscription';
import {
  applyInvoiceCheckoutSession,
  invoiceCheckoutWebhookDecision,
  invoiceCheckoutWebhookResult,
} from '@/lib/billing/persist-invoice-payment';
import { applyPartCheckoutSession, partOrderRouteOutcome } from '@/lib/billing/apply-part-order';
import { webhookCheckoutAction } from '@/lib/billing/stripe-connect';
import { syncConnectedAccount } from '@/lib/billing/stripe-connect-api';

export const dynamic = 'force-dynamic';

/**
 * Stripe → org upgrade when success_url is missed, and back to Free when
 * the subscription is deleted or updated to canceled, unpaid, or
 * incomplete_expired. past_due stays Premium for 14 days (clock:
 * subscriptions.past_due_since, migration 000928), then downgrades the same
 * way as unpaid; netlify/functions/past-due-downgrade.mts is the hourly
 * backstop. invoice.payment_failed retrieves the subscription and downgrades
 * when it is already canceled, unpaid, or incomplete_expired, or past_due for
 * 14 days; otherwise it is logged and does not change the plan. Going back
 * to active or trialing restores Premium. checkout.session.completed applies
 * only while the subscription is active or trialing. A later cancel, or a
 * completed event that arrives after customer.subscription.deleted, does
 * not put Premium back.
 * Verifies the webhook signature. Idempotent. Never creates a user or org.
 *
 * Stripe Dashboard endpoint events:
 * - checkout.session.completed
 * - checkout.session.async_payment_succeeded
 *   Delayed payment methods can complete Checkout before funds settle.
 *   Invoice and part-order credit waits until this event reports paid.
 *   The webhook endpoint must later be subscribed to this event.
 *   This change does not update Stripe.
 * - customer.subscription.created
 * - customer.subscription.updated
 * - customer.subscription.deleted
 * - invoice.payment_failed
 * - account.updated (Connect endpoint, STRIPE_CONNECT_WEBHOOK_SECRET)
 */
type UpgradeWebhookDeps = {
  writer?: ReturnType<typeof getSupabaseAdmin>;
  retrieveSession?: typeof retrieveCheckoutSession;
};

export async function POST(req: NextRequest) {
  return runUpgradeWebhook(req);
}

export async function runUpgradeWebhook(req: NextRequest, deps: UpgradeWebhookDeps = {}) {
  const secrets = stripeWebhookSecrets();
  if (secrets.length === 0) {
    return NextResponse.json(
      { error: 'STRIPE_WEBHOOK_SECRET is not set on the server.' },
      { status: 503 }
    );
  }
  if (!deps.writer && !hasServiceRole()) {
    return NextResponse.json(
      { error: 'Service role is required to apply a webhook upgrade.' },
      { status: 503 }
    );
  }

  const rawBody = await req.text();
  const header = req.headers.get('stripe-signature') || '';
  if (!verifyStripeWebhookAgainstSecrets(rawBody, header, secrets)) {
    return NextResponse.json({ error: 'Invalid Stripe signature' }, { status: 400 });
  }

  let event: StripeWebhookEventLike;
  try {
    event = JSON.parse(rawBody) as StripeWebhookEventLike;
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }

  const writer = deps.writer ?? getSupabaseAdmin();
  const retrieveSession = deps.retrieveSession ?? retrieveCheckoutSession;

  try {
    if (event.type === 'account.updated') {
      const synced = await syncConnectedAccount(writer, stripeWebhookObject(event));
      return NextResponse.json({ ok: true, kind: 'connect_account', ...synced });
    }

    if (isCheckoutPaymentEvent(event.type)) {
      const obj = stripeWebhookObject(event);
      const sessionId = obj && typeof obj.id === 'string' ? obj.id : '';
      if (!sessionId) return NextResponse.json({ ok: true, ignored: 'missing_session_id' });
      const session = await retrieveSession(sessionId);
      const delayedPayment = isCheckoutSessionAsyncPaymentSucceeded(event.type);
      const action = webhookCheckoutAction(session);
      if (action === 'part') {
        const part = await applyPartCheckoutSession({ writer, session });
        const outcome = partOrderRouteOutcome(part);
        return NextResponse.json(outcome.body, { status: outcome.httpStatus });
      }
      const invoicePay = await applyInvoiceCheckoutSession({ writer, session });
      const invoiceDecision = invoiceCheckoutWebhookDecision(invoicePay);
      if (invoiceDecision.action === 'applied' && invoicePay.ok) {
        return NextResponse.json({
          ok: true,
          applied: true,
          kind: 'invoice',
          invoiceId: invoicePay.applied.invoiceId,
          status: invoicePay.applied.status,
          alreadyApplied: invoicePay.applied.alreadyApplied,
          ...(invoicePay.applied.needsReconciliation ? { needsReconciliation: true } : {}),
        });
      }
      if (invoiceDecision.action === 'void') {
        return NextResponse.json({ ok: true, ignored: 'invoice_void' });
      }
      if (invoiceDecision.action === 'retry' && !invoicePay.ok) {
        return NextResponse.json({ error: invoicePay.reason }, { status: 500 });
      }
      if (invoiceDecision.action === 'ignore' && !invoicePay.ok) {
        const invoiceFailure = invoiceCheckoutWebhookResult(invoicePay.reason);
        if (invoiceFailure?.body.review) {
          console.error('[billing/upgrade/webhook] invoice checkout recorded for review', {
            sessionId,
            reason: invoicePay.reason,
          });
          return NextResponse.json(invoiceFailure.body, { status: 200 });
        }
        console.warn('[billing/upgrade/webhook] invoice checkout acknowledged without a retry', {
          sessionId,
          reason: invoicePay.reason,
        });
        return NextResponse.json({ ok: true, ignored: invoicePay.reason, kind: 'invoice' });
      }
      if (invoiceDecision.action !== 'not_invoice') {
        return NextResponse.json({ ok: true, ignored: invoicePay.ok ? 'invoice' : invoicePay.reason, kind: 'invoice' });
      }
      if (delayedPayment) {
        return NextResponse.json({ ok: true, ignored: 'async_payment_not_invoice_or_part' });
      }
      const result = await applyPaidCheckoutSession({
        writer,
        session,
      });
      if (!result.ok) {
        if (isUpgradeClaimRetryable(result.reason)) {
          console.error('[billing/upgrade/webhook] upgrade claim failed; Stripe should retry', {
            sessionId,
            reason: result.reason,
          });
          return NextResponse.json({ error: result.reason }, { status: 503 });
        }
        if (isCheckoutStatusRefusal(result.reason)) {
          console.warn(
            '[billing/upgrade/webhook] checkout.session.completed ignored; subscription is not active or trialing',
            { sessionId, reason: result.reason }
          );
          return NextResponse.json({ ok: true, applied: false, ignored: result.reason });
        }
        return NextResponse.json({ ok: true, ignored: result.reason });
      }
      return NextResponse.json({
        ok: true,
        applied: true,
        organizationId: result.applied.organizationId,
        plan: result.applied.plan,
      });
    }

    if (
      isSubscriptionLifecycle(event.type) ||
      isSubscriptionDeleted(event.type) ||
      isInvoicePaymentFailed(event.type)
    ) {
      const result = await applyBillingSubscriptionEvent({
        writer,
        event,
        retrieveSubscription: retrieveStripeSubscription,
        listLiveSubscriptions: listLiveSubscriptionsForCustomer,
      });
      return NextResponse.json(result.body, { status: result.httpStatus });
    }

    return NextResponse.json({ ok: true, ignored: event.type || 'unknown_event' });
  } catch (e: unknown) {
    const status = e instanceof StripeSubscriptionError ? e.status : 500;
    const message = e instanceof Error ? e.message : 'Webhook failed';
    console.error('[billing/upgrade/webhook]', e);
    return NextResponse.json({ error: message }, { status });
  }
}
