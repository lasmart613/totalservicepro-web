/**
 * Create a one-time Stripe Checkout Session URL for an invoice balance.
 *
 * The platform secret creates the session. A connected, non-exempt seller
 * gets a destination charge. STRIPE_CONNECT_ENFORCE off (the default), an
 * exempt org, or missing Stripe columns keep the pre-Connect platform charge:
 * the same Checkout params, with no transfer_data, application fee, or
 * on_behalf_of.
 *
 * Production (repairplanet.net / Netlify CONTEXT=production) must use the
 * existing live RepairPlanet / TSP invoice secret — never a sandbox key.
 *
 * Netlify env names (values stay in the dashboard; never commit them):
 *   STRIPE_SECRET_KEY  (preferred)
 *   STRIPE_SECRET      (fallback alias)
 */

import {
  CONNECT_REQUIRED_CODE,
  destinationChargeFields,
  normalizeStripeAccountId,
  partnerReferralFromEnv,
  sellerConnectPrompt,
  type PayoutStatus,
  type StripeConnectPrompt,
} from './stripe-connect.ts';
import { classifyCheckoutExpire } from './void-invoice.ts';
import { checkoutCurrencyCode, minorUnitsMeetMinimum } from './stripe-currency.ts';
import { publicSiteOrigin } from '../site-origin.ts';

export const STRIPE_SECRET_ENV_NAMES = ['STRIPE_SECRET_KEY', 'STRIPE_SECRET'] as const;

export type StripeSecretEnvName = (typeof STRIPE_SECRET_ENV_NAMES)[number];

export type ResolvedStripeSecret = {
  secret: string | null;
  envName: StripeSecretEnvName | null;
  livemode: boolean | null;
};

/** Read env at runtime (bracket access avoids webpack inlining a build-time test key). */
function readEnv(name: string): string {
  return String(process.env[name] ?? '').trim();
}

/** true = sk_live_/rk_live_, false = sk_test_/rk_test_, null = unknown format. */
export function stripeSecretLivemode(secret: string): boolean | null {
  const key = String(secret || '').trim();
  if (/^(sk|rk)_live_/.test(key)) return true;
  if (/^(sk|rk)_test_/.test(key)) return false;
  return null;
}

/**
 * Production Checkout must be live. Deploy Preview / branch deploys may stay on test.
 */
export function stripeLiveRequired(): boolean {
  const ctx = readEnv('CONTEXT').toLowerCase() || readEnv('NETLIFY_CONTEXT').toLowerCase();
  if (ctx === 'deploy-preview' || ctx === 'branch-deploy' || ctx === 'dev') return false;
  if (ctx === 'production') return true;
  const url = readEnv('URL') || readEnv('DEPLOY_PRIME_URL') || readEnv('NEXT_PUBLIC_SITE_URL');
  return /repairplanet\.net/i.test(url);
}

/**
 * Resolve the RepairPlanet Stripe secret. If both env names are set and one is
 * live, prefer live so a leftover sk_test_ STRIPE_SECRET_KEY cannot override
 * the live invoice STRIPE_SECRET.
 */
export function resolveStripeSecret(): ResolvedStripeSecret {
  const found: ResolvedStripeSecret[] = [];
  for (const envName of STRIPE_SECRET_ENV_NAMES) {
    const secret = readEnv(envName);
    if (!secret) continue;
    found.push({ secret, envName, livemode: stripeSecretLivemode(secret) });
  }
  if (found.length === 0) {
    return { secret: null, envName: null, livemode: null };
  }
  const live = found.find((item) => item.livemode === true);
  return live || found[0];
}

/** Existing RepairPlanet / TSP Stripe secret — never invent a second account. */
export function getStripeSecret(): string | null {
  return resolveStripeSecret().secret;
}

export function stripeMissingSecretMessage(): string {
  return (
    'STRIPE_SECRET_KEY is not set on the server. Add the existing RepairPlanet ' +
    'invoice Stripe secret (STRIPE_SECRET_KEY, or alias STRIPE_SECRET) in Netlify.'
  );
}

export function stripeTestKeyOnProductionMessage(): string {
  return (
    'Production Stripe is in test/sandbox mode. Set Netlify STRIPE_SECRET_KEY ' +
    '(or STRIPE_SECRET) to the existing live RepairPlanet invoice secret ' +
    '(starts with sk_live_). Redeploy after changing it. Do not use sk_test_.'
  );
}

/** Why Checkout cannot run. Null if the resolved secret is usable. */
export function stripeSecretProblem(): string | null {
  const resolved = resolveStripeSecret();
  if (!resolved.secret) return stripeMissingSecretMessage();
  if (stripeLiveRequired() && resolved.livemode === false) {
    return stripeTestKeyOnProductionMessage();
  }
  return null;
}

export function stripeSiteOrigin(): string {
  return publicSiteOrigin();
}

export type InvoicePayLinkInput = {
  amountCents: number;
  currency?: string;
  description: string;
  invoiceId?: string | number | null;
  invoiceNumber?: string | null;
  customerEmail?: string | null;
  companyName?: string | null;
  paymentKind?: 'deposit' | 'balance' | 'full';
  /** Connected account that receives a destination charge. Omit for a platform charge. */
  destinationAccountId?: string;
  payoutStatus?: PayoutStatus;
  applicationFeeCents?: number;
  organizationId?: string | number | null;
  /** Pre-Connect platform charge. Same Stripe params main sends today. */
  legacyPlatformCharge?: boolean;
  /** Same key for two replaces of one stored session, so Stripe returns one Checkout session. */
  idempotencyKey?: string | null;
};

export type InvoiceCheckoutOutcome =
  | { ok: true; url: string; sessionId: string; livemode: boolean | null }
  | {
      ok: false;
      code: string;
      message: string;
      prompt: StripeConnectPrompt | null;
    };

/** @deprecated Use InvoiceCheckoutOutcome. Kept so older imports still type-check. */
export type InvoicePayLinkResult = {
  url: string;
  sessionId: string;
  livemode: boolean | null;
};

/**
 * Pre-Connect platform charge. Field set matches main's
 * createInvoiceCheckoutSession: no transfer_data, application fee, or on_behalf_of.
 */
export function buildLegacyInvoiceCheckoutParams(
  input: InvoicePayLinkInput
): URLSearchParams | null {
  const currency = checkoutCurrencyCode(input.currency);
  if (!currency) return null;
  const amount = Math.round(Number(input.amountCents) || 0);
  if (!minorUnitsMeetMinimum(amount, currency)) return null;

  const site = stripeSiteOrigin();
  const desc =
    input.description ||
    `Invoice ${input.invoiceNumber || ''}`.trim() ||
    'Service invoice';

  const params = new URLSearchParams();
  params.set('mode', 'payment');
  params.set('success_url', `${site}/invoice-paid?session_id={CHECKOUT_SESSION_ID}`);
  params.set('cancel_url', `${site}/invoice-paid?canceled=1`);
  params.set('metadata[kind]', 'invoice_pay');
  params.set('metadata[charge_currency]', currency);
  params.set('metadata[charge_amount_minor]', String(amount));
  if (input.paymentKind) {
    params.set('metadata[payment_kind]', input.paymentKind);
    params.set('payment_intent_data[metadata][payment_kind]', input.paymentKind);
  }
  params.set('payment_intent_data[metadata][charge_currency]', currency);
  params.set('payment_intent_data[metadata][charge_amount_minor]', String(amount));
  params.set('line_items[0][quantity]', '1');
  params.set('line_items[0][price_data][currency]', currency);
  params.set('line_items[0][price_data][unit_amount]', String(amount));
  params.set('line_items[0][price_data][product_data][name]', desc.slice(0, 120));
  if (input.companyName) {
    params.set(
      'line_items[0][price_data][product_data][description]',
      `Payment to ${input.companyName}`.slice(0, 500)
    );
  }
  if (input.customerEmail) {
    params.set('customer_email', String(input.customerEmail).trim());
  }
  if (input.invoiceId != null) {
    params.set('metadata[invoice_id]', String(input.invoiceId));
  }
  if (input.invoiceNumber) {
    params.set('metadata[invoice_number]', String(input.invoiceNumber));
  }
  params.set('payment_intent_data[metadata][invoice_id]', String(input.invoiceId || ''));
  params.set('payment_intent_data[metadata][invoice_number]', String(input.invoiceNumber || ''));
  return params;
}

/**
 * Destination-charge Checkout fields. Returns null when there is no connected
 * account — callers must not POST those fields to Stripe.
 */
export function buildInvoiceCheckoutParams(input: InvoicePayLinkInput): URLSearchParams | null {
  const accountId = normalizeStripeAccountId(input.destinationAccountId);
  if (!accountId || !input.payoutStatus) return null;
  const currency = checkoutCurrencyCode(input.currency);
  if (!currency) return null;
  const amount = Math.round(Number(input.amountCents) || 0);
  if (!minorUnitsMeetMinimum(amount, currency)) return null;

  const site = stripeSiteOrigin();
  const desc =
    input.description ||
    `Invoice ${input.invoiceNumber || ''}`.trim() ||
    'Service invoice';
  const fee = Math.max(0, Math.round(Number(input.applicationFeeCents) || 0));
  const applicationFeeCents = fee > 0 && fee < amount ? fee : 0;

  const params = new URLSearchParams();
  params.set('mode', 'payment');
  params.set('success_url', `${site}/invoice-paid?session_id={CHECKOUT_SESSION_ID}`);
  params.set('cancel_url', `${site}/invoice-paid?canceled=1`);
  params.set('metadata[kind]', 'invoice_pay');
  params.set('metadata[charge_currency]', currency);
  params.set('metadata[charge_amount_minor]', String(amount));
  if (input.paymentKind) {
    params.set('metadata[payment_kind]', input.paymentKind);
    params.set('payment_intent_data[metadata][payment_kind]', input.paymentKind);
  }
  params.set('payment_intent_data[metadata][charge_currency]', currency);
  params.set('payment_intent_data[metadata][charge_amount_minor]', String(amount));
  params.set('line_items[0][quantity]', '1');
  params.set('line_items[0][price_data][currency]', currency);
  params.set('line_items[0][price_data][unit_amount]', String(amount));
  params.set('line_items[0][price_data][product_data][name]', desc.slice(0, 120));
  if (input.companyName) {
    params.set(
      'line_items[0][price_data][product_data][description]',
      `Payment to ${input.companyName}`.slice(0, 500)
    );
  }
  if (input.customerEmail) {
    params.set('customer_email', String(input.customerEmail).trim());
  }
  if (input.invoiceId != null) {
    params.set('metadata[invoice_id]', String(input.invoiceId));
    params.set('payment_intent_data[metadata][invoice_id]', String(input.invoiceId));
  }
  if (input.invoiceNumber) {
    params.set('metadata[invoice_number]', String(input.invoiceNumber));
  }
  params.set('payment_intent_data[metadata][invoice_number]', String(input.invoiceNumber || ''));
  if (input.organizationId != null && input.organizationId !== '') {
    params.set('metadata[seller_organization_id]', String(input.organizationId));
    params.set('payment_intent_data[metadata][seller_organization_id]', String(input.organizationId));
  }
  const routed = destinationChargeFields({
    accountId,
    applicationFeeCents,
    payoutStatus: input.payoutStatus,
  });
  for (const [key, value] of Object.entries(routed)) {
    params.set(key, String(value));
  }
  return params;
}

function connectRefusal(destinationAccountId: string): InvoiceCheckoutOutcome {
  const prompt = sellerConnectPrompt({
    partnerUrl: partnerReferralFromEnv(),
    hasAccount: Boolean(normalizeStripeAccountId(destinationAccountId)),
    chargesEnabled: false,
  });
  return { ok: false, code: CONNECT_REQUIRED_CODE, message: prompt.message, prompt };
}

export async function createInvoiceCheckoutSession(
  input: InvoicePayLinkInput
): Promise<InvoiceCheckoutOutcome> {
  const currency = checkoutCurrencyCode(input.currency);
  if (!currency) {
    return {
      ok: false,
      code: 'unsupported_currency',
      message: 'Invoice currency is missing or not supported, so no pay link was created.',
      prompt: null,
    };
  }
  const amount = Math.round(Number(input.amountCents) || 0);
  if (!minorUnitsMeetMinimum(amount, currency)) {
    return {
      ok: false,
      code: 'amount_too_small',
      message: `Amount due now is below the Stripe minimum for ${currency.toUpperCase()}, so no pay link was created.`,
      prompt: null,
    };
  }
  const params = input.legacyPlatformCharge
    ? buildLegacyInvoiceCheckoutParams(input)
    : buildInvoiceCheckoutParams(input);
  if (!params) return connectRefusal(input.destinationAccountId || '');

  const resolved = resolveStripeSecret();
  const secret = resolved.secret;
  if (!secret) {
    console.warn('createInvoiceCheckoutSession: STRIPE_SECRET_KEY not set');
    return { ok: false, code: 'stripe_unavailable', message: stripeMissingSecretMessage(), prompt: null };
  }
  if (stripeLiveRequired() && resolved.livemode === false) {
    console.error('createInvoiceCheckoutSession: refusing sk_test_ on production');
    return {
      ok: false,
      code: 'stripe_unavailable',
      message: stripeTestKeyOnProductionMessage(),
      prompt: null,
    };
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${secret}`,
    'Content-Type': 'application/x-www-form-urlencoded',
  };
  const idempotencyKey = String(input.idempotencyKey || '').trim();
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey.slice(0, 255);
  const res = await fetch('https://api.stripe.com/v1/checkout/sessions', {
    method: 'POST',
    headers,
    body: params.toString(),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.url) {
    console.error('Stripe checkout session failed', data);
    const message =
      data?.error?.message ||
      'Stripe Checkout session could not be created — check STRIPE_SECRET_KEY and the connected account.';
    return { ok: false, code: 'stripe_error', message, prompt: null };
  }
  const livemode = typeof data.livemode === 'boolean' ? data.livemode : resolved.livemode;
  if (stripeLiveRequired() && livemode === false) {
    console.error('createInvoiceCheckoutSession: Stripe returned a test session on production');
    return {
      ok: false,
      code: 'stripe_unavailable',
      message: stripeTestKeyOnProductionMessage(),
      prompt: null,
    };
  }
  return { ok: true, url: data.url as string, sessionId: data.id as string, livemode };
}

export type CheckoutExpireResult = {
  classification: 'expired' | 'already_expired' | 'completed' | 'failed';
  status: number;
};

/** Checkout Sessions expire after 24 hours. The list window covers that lifetime. */
export const INVOICE_CHECKOUT_LIST_WINDOW_SECONDS = 24 * 60 * 60;

/**
 * List Checkout Sessions on the same platform account that creates invoice
 * sessions. Uses GET /v1/checkout/sessions, not Search. The status filter is
 * omitted so a cursor stays valid after that session is expired or paid.
 */
export async function listOpenCheckoutSessions(input: {
  createdGte: number;
  startingAfter?: string | null;
}): Promise<{ data: Record<string, unknown>[]; hasMore: boolean }> {
  const secret = getStripeSecret();
  if (!secret) throw new Error('stripe_unavailable');
  const params = new URLSearchParams();
  params.set('limit', '100');
  params.set('created[gte]', String(Math.max(0, Math.floor(input.createdGte))));
  const after = String(input.startingAfter || '').trim();
  if (after) params.set('starting_after', after);
  const res = await fetch(`https://api.stripe.com/v1/checkout/sessions?${params.toString()}`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${secret}` },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const message =
      body && typeof body === 'object' && body.error && typeof body.error.message === 'string'
        ? body.error.message
        : `Stripe checkout session list failed (${res.status})`;
    throw new Error(message);
  }
  if (!body || typeof body !== 'object' || !Array.isArray(body.data) || typeof body.has_more !== 'boolean') {
    throw new Error('Stripe checkout session list returned an incomplete response');
  }
  return { data: body.data, hasMore: body.has_more };
}

/**
 * Expire an open Checkout Session. Does not create a charge or a refund.
 * A completed session is reported as completed so the caller can refuse to void.
 */
export async function expireCheckoutSession(sessionId: string): Promise<CheckoutExpireResult> {
  const id = String(sessionId || '').trim();
  if (!/^cs_/.test(id)) return { classification: 'failed', status: 0 };
  const secret = getStripeSecret();
  if (!secret) return { classification: 'failed', status: 0 };
  const res = await fetch(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(id)}/expire`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${secret}` },
  });
  const data = await res.json().catch(() => ({}));
  return { classification: classifyCheckoutExpire(res.status, data), status: res.status };
}
