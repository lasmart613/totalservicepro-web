import { NextRequest, NextResponse } from 'next/server';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import {
  createInvoiceCheckoutSession as defaultCreateInvoiceCheckoutSession,
  expireCheckoutSession as defaultExpireCheckoutSession,
  stripeSecretProblem,
  type InvoiceCheckoutOutcome,
  type InvoicePayLinkInput,
} from '@/lib/billing/stripe-pay';
import { decideSellerChargeRoute, CONNECT_REQUIRED_CODE } from '@/lib/billing/stripe-connect';
import { loadSellerPayoutAccount } from '@/lib/billing/stripe-connect-api';
import {
  invoiceCheckoutDescription,
  resolveInvoiceCollectable,
} from '@/lib/billing/invoice-collectable';
import { getSupabaseAdmin, hasServiceRole } from '@/lib/supabase/admin';
import { publicSiteOrigin, wrapCustomerFacingDocumentEmail } from '@/lib/customer-invite';
import { fetchDirectoryContactSources, pickCrmReachEmail } from '@/lib/customer-contacts';
import { getCompanyTheme } from '@/lib/company-theme';
import { loadOrgMoneyPrefs } from '@/lib/org-money';
import { resolveNumberingTimeZone } from '@/lib/org-timezone';
import { readEstimateDocumentLocale } from '@/lib/billing/estimate-action';
import { isVoidInvoiceStatus, VOIDED_INVOICE_MESSAGE, type CheckoutExpireClass } from '@/lib/billing/void-invoice';
import {
  releaseDocumentSendSlot,
  takeDocumentSendSlot,
  type HeldDocumentSendSlot,
} from '@/lib/billing/send-rate-limit';
import { stampLangOnEstimateLinks } from '@/lib/share';
import { postResendEmail } from '@/lib/mail/outgoing-mail';
import { ccBesidesRecipient, parseDocumentCc, rememberDocumentCc } from '@/lib/billing/document-cc';
import { loadInvoiceRow, saveInvoicePayLink } from '@/lib/billing/invoice-row-load';
import { allowedInvoicePaymentUrl } from '@/lib/billing/invoice-payment-url';
import {
  buildOwnedInvoiceMessage,
  documentAccountLinks,
  documentCustomerOrgId,
  documentOwnedByOrganization,
  loadOwnedDocument,
  loadSenderCompany,
  ownedDocumentSubject,
  ownedSendRequest,
  resendMessage,
  resolveOwnedRecipient,
  sanitizeMailResponse,
  senderCompanyFromOrg,
  storedCustomerEmail,
} from '@/lib/billing/owned-doc-mail';
import { invoiceChecksPayableName } from '@/lib/billing/invoice-payee';
import { lookupCurrentOrgMembership } from '@/lib/org-current-membership';
import {
  INVOICE_ALREADY_PAID,
  INVOICE_PAY_LINK_BUSY,
  INVOICE_PAY_LINK_UNVERIFIED,
  invoiceAlreadyPaid,
  openPayLink,
  checkoutSessionWasCredited,
  planInvoicePayLink,
  type CheckoutSessionSnapshot,
} from '@/lib/billing/invoice-pay-resend';
import {
  amountMeetsStripeMinimum,
  exactStripeMinorUnits,
  loadChargeCurrency,
  stripeMinimumMajor,
} from '@/lib/billing/stripe-currency';
import {
  INVOICE_PAYMENT_REVIEW_UNCHECKED,
  invoicePaymentReviewMessage,
  invoicePaymentReviewState,
} from '@/lib/billing/invoice-payment-review';
import {
  finishPendingInvoiceCheckoutCleanup,
  invoiceCheckoutCleanupTarget,
  markInvoiceCheckoutCleanupPending,
} from '@/lib/billing/invoice-review-checkout';
/** Same body for a missing invoice and an invoice owned by another shop. */
const INVOICE_NOT_FOUND = 'Invoice not found.';

/**
 * POST /api/billing/send-invoice
 * Body: { invoice_id, include_payment_link? }
 * Mail is sent only for an invoice the caller's organization owns.
 * The HTML and recipient come from that invoice. The body cannot supply them.
 * No customer-invite claim token is minted.
 */
type SendInvoiceDeps = {
  userClient?: SupabaseClient;
  adminClient?: SupabaseClient | null;
  createCheckout?: (input: InvoicePayLinkInput) => Promise<InvoiceCheckoutOutcome>;
  loadCheckout?: (sessionId: string) => Promise<CheckoutSessionSnapshot | null>;
  expireCheckout?: (sessionId: string) => Promise<CheckoutExpireClass>;
};

export async function POST(req: NextRequest) {
  return runSendInvoice(req);
}

export async function runSendInvoice(req: NextRequest, deps: SendInvoiceDeps = {}) {
  let heldSlot: HeldDocumentSendSlot | null = null;
  let limitClient: SupabaseClient | null = null;
  let checkoutSessionCreated = false;
  const createInvoiceCheckoutSession = deps.createCheckout ?? defaultCreateInvoiceCheckoutSession;
  try {
    const auth = req.headers.get('authorization') || '';
    const token = auth.replace(/^Bearer\s+/i, '').trim();
    if (!token) return respond({ error: 'Sign in required' }, 401);

    let supabase: SupabaseClient;
    if (deps.userClient) {
      supabase = deps.userClient;
    } else {
      const url = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
      const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY;
      if (!url || !anon) return respond({ error: 'Server misconfigured' }, 500);
      supabase = createClient(url, anon, {
        global: { headers: { Authorization: `Bearer ${token}` } },
        auth: { persistSession: false, autoRefreshToken: false },
      });
    }

    const admin: SupabaseClient | null =
      deps.adminClient !== undefined ? deps.adminClient : hasServiceRole() ? getSupabaseAdmin() : null;
    limitClient = admin;

    const {
      data: { user },
      error: userErr,
    } = await supabase.auth.getUser(token);
    if (userErr || !user) return respond({ error: 'Invalid session' }, 401);

    let callerOrgId: string | number | null = null;
    try {
      const { data: prof } = await supabase
        .from('user_profiles')
        .select('organization_id')
        .eq('id', user.id)
        .maybeSingle();
      callerOrgId = prof?.organization_id ?? null;
    } catch {
      callerOrgId = null;
    }

    const raw = await req.json().catch(() => ({}));
    const request = ownedSendRequest(raw, 'invoice_id');
    const ccParsed = parseDocumentCc(raw);
    const invoiceId = request.documentId;
    if (invoiceId == null) return respond({ error: 'Invoice id is required.' }, 400);

    if (callerOrgId == null || String(callerOrgId).trim() === '') {
      return respond({ error: INVOICE_NOT_FOUND }, 404);
    }
    const membership = await lookupCurrentOrgMembership(supabase, user.id, callerOrgId);
    if (!membership.ok) return respond({ error: membership.error }, membership.status);
    if (!membership.member) return respond({ error: INVOICE_NOT_FOUND }, 404);

    const loaded = await loadOwnedDocument({
      userClient: supabase,
      adminClient: admin,
      table: 'service_invoices',
      id: invoiceId,
      callerOrgId,
      readNarrow: async (client) => (await loadInvoiceRow(client, invoiceId)).row,
      notFoundError: INVOICE_NOT_FOUND,
      serviceRoleAllowed: true,
    });
    if (!loaded.ok || !documentOwnedByOrganization(loaded.row, callerOrgId)) {
      return respond({ error: INVOICE_NOT_FOUND }, 404);
    }
    const inv = loaded.row;

    let crm: { email: string; source: 'crm_org' | 'crm_contact' | 'form' | 'none' } | null = null;
    const custOrgId = documentCustomerOrgId(inv, 'invoice_data');
    if (custOrgId) {
      try {
        const sources = await fetchDirectoryContactSources(supabase, custOrgId);
        crm = pickCrmReachEmail({
          directoryContacts: sources.directoryContacts,
          contactRows: sources.contactRows,
          officeEmail: sources.officeEmail,
        });
      } catch {
        crm = null;
      }
    }
    const recipient = resolveOwnedRecipient({
      crm,
      storedEmail: storedCustomerEmail(inv, 'invoice'),
    });
    if (!recipient.email) {
      return respond(
        {
          error:
            'No valid customer email. Add an email on the customer profile (CRM company email or a contact), or on the invoice form.',
        },
        400
      );
    }
    if (!ccParsed.ok) return respond({ error: ccParsed.error }, 400);
    const ccForSend = ccBesidesRecipient(ccParsed.emails, recipient.email);

    const techName = await readTechName(supabase, user.id);
    const company =
      callerOrgId != null
        ? await loadSenderCompany(supabase, callerOrgId, techName)
        : senderCompanyFromOrg(null, techName);
    const theme = callerOrgId != null ? await getCompanyTheme(callerOrgId, supabase) : null;

    const collectable = resolveInvoiceCollectable({
      total: inv.total,
      amountPaid: inv.amount_paid,
      invoice_data: inv.invoice_data,
    });
    const payAmount = collectable.stripeAmount;
    const includePay = request.includePaymentLink;

    const resendKey = process.env.RESEND_API_KEY;
    if (!resendKey) {
      return respond(
        {
          ok: false,
          emailSent: false,
          error:
            'Email delivery is not configured (RESEND_API_KEY). Invoice was finalized; export PDF or set up Resend to send mail.',
          needsConfig: true,
        },
        503,
        [recipient.email]
      );
    }

    const sendLimit = await takeDocumentSendSlot({
      organizationId: callerOrgId,
      documentId: invoiceId,
      documentType: 'invoice',
      client: limitClient,
    });
    if (!sendLimit.ok) {
      if (sendLimit.scope === 'unavailable') {
        return respond({ error: sendLimit.message, emailSent: false }, 503);
      }
      return respond({ error: sendLimit.message, rateLimited: true }, 429);
    }
    heldSlot = {
      organizationId: callerOrgId,
      documentId: invoiceId,
      stamp: sendLimit.stamp,
      slotId: sendLimit.slotId,
      backend: sendLimit.backend,
    };

    let paymentUrl: string | null = null;
    let stripeSessionId: string | null = null;
    let stripeSkippedReason: string | null = null;
    let connectRequired = false;
    let stripeConnect: Record<string, unknown> | null = null;
    const stripeProblem = stripeSecretProblem();
    const invoiceOrgId = inv.organization_id;
    const sellerOrgId =
      typeof invoiceOrgId === 'string' || typeof invoiceOrgId === 'number' ? invoiceOrgId : callerOrgId;
    const charged = includePay ? await loadChargeCurrency(admin ?? supabase, sellerOrgId) : null;
    const chargeCurrency = charged && charged.ok ? charged.currency : null;
    const chargeMinor =
      chargeCurrency != null ? exactStripeMinorUnits(payAmount, chargeCurrency) : null;
    let reviewMessage = includePay
      ? invoicePaymentReviewMessage(await invoicePaymentReviewState(admin, invoiceId))
      : null;
    if (includePay && !reviewMessage && admin && invoiceId != null && inv) {
      const cleaned = await finishPendingInvoiceCheckoutCleanup(admin, invoiceCheckoutCleanupTarget(inv));
      if (!cleaned) reviewMessage = INVOICE_PAYMENT_REVIEW_UNCHECKED;
    }
    if (isVoidInvoiceStatus(inv.status)) {
      stripeSkippedReason = VOIDED_INVOICE_MESSAGE;
    } else if (includePay && reviewMessage) {
      stripeSkippedReason = reviewMessage;
    } else if (includePay && charged && !charged.ok) {
      stripeSkippedReason =
        charged.reason === 'unsupported_currency'
          ? 'This currency is not supported for a Stripe pay link.'
          : 'Invoice currency is unavailable, so no Stripe pay link was added.';
    } else if (includePay && chargeCurrency && chargeMinor == null) {
      stripeSkippedReason = `This invoice amount cannot be charged exactly in ${chargeCurrency.toUpperCase()}, so no pay link was added.`;
    } else if (
      includePay &&
      chargeCurrency &&
      chargeMinor != null &&
      !amountMeetsStripeMinimum(payAmount, chargeCurrency)
    ) {
      stripeSkippedReason =
        collectable.hasDeferredSplit && !collectable.deferredReleased && payAmount <= 0 && collectable.amountPaid > 0
          ? 'Deposit is paid. Remaining balance is due on completion — use Collect remaining balance to enable Stripe.'
          : `Amount due now is below the Stripe minimum of ${stripeMinimumMajor(chargeCurrency)} ${chargeCurrency.toUpperCase()}.`;
    } else if (includePay && chargeMinor != null && invoiceAlreadyPaid(inv)) {
      stripeSkippedReason = INVOICE_ALREADY_PAID;
    } else if (includePay && chargeMinor != null && stripeProblem) {
      stripeSkippedReason = openPayLink(inv.invoice_data) ? INVOICE_PAY_LINK_UNVERIFIED : stripeProblem;
    } else if (includePay && chargeMinor != null && chargeCurrency) {
      const amountCents = chargeMinor;
      const loaded = await loadSellerPayoutAccount(sellerOrgId, admin ?? supabase);
      const decision = decideSellerChargeRoute({
        organizationId: sellerOrgId,
        account: loaded.account,
        amountCents,
        schemaReady: loaded.schemaReady,
      });
      const prior = openPayLink(inv.invoice_data);
      if (decision.mode === 'refuse') {
        connectRequired = true;
        stripeConnect = decision.prompt;
        stripeSkippedReason = decision.message;
        if (prior) {
          paymentUrl = prior.url;
          stripeSessionId = prior.sessionId;
        }
        const reviewAfterReuse = invoicePaymentReviewMessage(await invoicePaymentReviewState(admin, invoiceId));
        if (reviewAfterReuse) {
          if (prior) {
            try {
              const expire =
                deps.expireCheckout ??
                (async (sessionId: string) => (await defaultExpireCheckoutSession(sessionId)).classification);
              const expired = await expire(prior.sessionId);
              if (expired === 'failed' && admin) await markInvoiceCheckoutCleanupPending(admin, String(invoiceId));
            } catch (e) {
              console.warn('[billing] could not expire a reused Checkout session during payment review', e);
              if (admin) await markInvoiceCheckoutCleanupPending(admin, String(invoiceId));
            }
          }
          paymentUrl = null;
          stripeSessionId = null;
          stripeSkippedReason = reviewAfterReuse;
        }
      } else {
        const plan = await planInvoicePayLink({
          invoice: inv,
          payAmount,
          chargeMinor,
          loadCheckout: deps.loadCheckout,
          expireCheckout: deps.expireCheckout,
          isSessionCredited: (sessionId) => checkoutSessionWasCredited(admin, inv, sessionId),
        });
        if (plan.action === 'skip') {
          stripeSkippedReason = plan.reason;
        } else {
          const writer = admin ?? supabase;
          const expireNewSession =
            deps.expireCheckout ??
            (async (sessionId: string) => (await defaultExpireCheckoutSession(sessionId)).classification);
          const pay = await createInvoiceCheckoutSession({
            amountCents,
            currency: chargeCurrency,
            description: invoiceCheckoutDescription(
              collectable,
              String(inv.invoice_number || `Invoice #${invoiceId}`)
            ),
            invoiceId,
            invoiceNumber: inv.invoice_number ? String(inv.invoice_number) : null,
            customerEmail: recipient.email,
            companyName: invoiceChecksPayableName(inv, company.company_name) || null,
            paymentKind: collectable.paymentKind,
            idempotencyKey: prior ? `invoice-${invoiceId}-replace-${prior.sessionId}` : undefined,
            ...(decision.mode === 'destination'
              ? {
                  destinationAccountId: decision.accountId,
                  payoutStatus: decision.payoutStatus,
                  applicationFeeCents: decision.applicationFeeCents,
                  organizationId: sellerOrgId,
                }
              : { legacyPlatformCharge: true as const }),
          });
          if (!pay.ok) {
            if (pay.code === CONNECT_REQUIRED_CODE) {
              connectRequired = true;
              stripeConnect = pay.prompt;
            }
            stripeSkippedReason = pay.message;
            if (plan.expiredSessionId && invoiceId && inv) {
              await saveInvoicePayLink(writer.from('service_invoices') as never, invoiceId, {
                paymentUrl: null,
                sessionId: null,
                expectedSessionId: plan.expiredSessionId,
                replacedSessionId: plan.expiredSessionId,
              });
            }
          } else {
            const checkoutUrl = allowedInvoicePaymentUrl(pay.url);
            const reviewAfterCreate = invoicePaymentReviewMessage(
              await invoicePaymentReviewState(admin, invoiceId)
            );
            if (reviewAfterCreate) {
              try {
                const expired = await expireNewSession(pay.sessionId);
                if (expired === 'failed' && admin) await markInvoiceCheckoutCleanupPending(admin, String(invoiceId));
              } catch (e) {
                console.warn('[billing] could not expire a Checkout session created during payment review', e);
                if (admin) await markInvoiceCheckoutCleanupPending(admin, String(invoiceId));
              }
              stripeSkippedReason = reviewAfterCreate;
            } else if (!checkoutUrl) {
              stripeSkippedReason = 'Stripe did not return a Checkout payment link.';
              try {
                await expireNewSession(pay.sessionId);
              } catch (e) {
                console.warn('[billing] could not expire the rejected Checkout session', e);
              }
            } else if (invoiceId && inv) {
              const saved = await saveInvoicePayLink(writer.from('service_invoices') as never, invoiceId, {
                paymentUrl: checkoutUrl,
                sessionId: pay.sessionId,
                paymentAmount: payAmount,
                paymentKind: collectable.paymentKind,
                paymentCurrency: chargeCurrency,
                paymentAmountMinor: chargeMinor,
                expectedSessionId: prior?.sessionId || null,
                replacedSessionId: prior?.sessionId || null,
              });
              if (saved.saved || saved.currentSessionId === pay.sessionId) {
                const reviewAfterSave = invoicePaymentReviewMessage(
                  await invoicePaymentReviewState(admin, invoiceId)
                );
                if (reviewAfterSave) {
                  try {
                    const expired = await expireNewSession(pay.sessionId);
                    if (expired === 'failed' && admin) {
                      await markInvoiceCheckoutCleanupPending(admin, String(invoiceId));
                    }
                  } catch (e) {
                    console.warn('[billing] could not expire a saved Checkout session during payment review', e);
                    if (admin) await markInvoiceCheckoutCleanupPending(admin, String(invoiceId));
                  }
                  stripeSkippedReason = reviewAfterSave;
                } else {
                  checkoutSessionCreated = true;
                  paymentUrl = checkoutUrl;
                  stripeSessionId = pay.sessionId;
                }
              } else {
                try {
                  await expireNewSession(pay.sessionId);
                } catch (e) {
                  console.warn('[billing] could not expire the orphan Checkout session', e);
                }
                stripeSkippedReason = INVOICE_PAY_LINK_BUSY;
              }
            }
          }
        }
      }
    }

    let mailLocale: string | null = request.locale;
    const sourceEstimateId = inv.estimate_id;
    if (sourceEstimateId != null && String(sourceEstimateId).trim() !== '') {
      try {
        const reader = admin ?? supabase;
        const stored = await readEstimateDocumentLocale(reader, sourceEstimateId);
        if (stored) mailLocale = stored;
      } catch (e) {
        console.warn('could not read estimate document locale', e);
      }
    }

    const subject = ownedDocumentSubject(
      'invoice',
      inv.invoice_number,
      company.company_name,
      mailLocale
    );
    const moneyPrefs = callerOrgId != null ? await loadOrgMoneyPrefs(supabase, callerOrgId) : null;
    const zone = await resolveNumberingTimeZone(supabase, callerOrgId, { allowBrowser: false });
    const sitePayUrl =
      paymentUrl && stripeSessionId && invoiceId != null
        ? `${publicSiteOrigin(req)}/pay/invoice/${encodeURIComponent(String(invoiceId))}?session=${encodeURIComponent(stripeSessionId)}`
        : paymentUrl;
    const html = buildOwnedInvoiceMessage({
      row: inv,
      company,
      theme,
      paymentUrl: sitePayUrl,
      moneyPrefs,
      locale: mailLocale,
      timeZone: zone.timeZone,
    });
    const { signupUrl, loginUrl } = documentAccountLinks(publicSiteOrigin(req));
    const wrapped = wrapCustomerFacingDocumentEmail({
      subject,
      documentHtml: html,
      signupUrl,
      loginUrl,
      companyName: String(inv.customer_name || '').trim(),
      theme,
      locale: mailLocale,
    });
    const mailedHtml = stampLangOnEstimateLinks(wrapped, mailLocale);

    const from =
      process.env.NOTIFY_FROM_EMAIL ||
      process.env.RESEND_FROM ||
      'Total Service Pro <contact@medicalrepairnetwork.com>';

    const rr = await postResendEmail({
      apiKey: resendKey,
      message: resendMessage({
        from,
        to: recipient.email,
        subject,
        html: mailedHtml,
        replyTo: company.email,
        cc: ccForSend,
      }),
    });

    const result = await rr.json().catch(() => ({}));
    if (!rr.ok) {
      console.error('Resend invoice send failed', result);
      if (heldSlot && !checkoutSessionCreated) {
        await releaseDocumentSendSlot({ ...heldSlot, documentType: 'invoice', client: limitClient });
        heldSlot = null;
      }
      const msg = result?.message || `Email provider error (${rr.status})`;
      const friendly =
        /verify a domain|own email address|testing emails|not verified/i.test(msg)
          ? `${msg} — Verify medicalrepairnetwork.com in Resend (DNS: resend._domainkey + send MX/TXT). Until verified, delivery may be limited to your Resend account email.`
          : msg;
      return respond(
        { ok: false, emailSent: false, error: friendly, paymentUrl, connectRequired, stripeConnect },
        502,
        [recipient.email]
      );
    }

    heldSlot = null;
    if (ccForSend.length) {
      await rememberDocumentCc({
        client: admin ?? supabase,
        table: 'service_invoices',
        id: invoiceId,
        dataKey: 'invoice_data',
        cc: ccForSend,
        organizationId: callerOrgId,
      });
    }
    return respond(
      {
        ok: true,
        emailSent: true,
        id: result?.id || null,
        to: recipient.email,
        ...(ccForSend.length ? { cc: ccForSend } : {}),
        emailSource: recipient.source,
        invoiceId,
        invoiceLoaded: true,
        paymentUrl,
        stripeSessionId,
        stripeSkippedReason: paymentUrl ? null : stripeSkippedReason,
        connectRequired,
        stripeConnect,
      },
      200,
      [recipient.email, ...ccForSend]
    );
  } catch (e: any) {
    if (heldSlot && !checkoutSessionCreated) {
      await releaseDocumentSendSlot({ ...heldSlot, documentType: 'invoice', client: limitClient });
    }
    console.error('send-invoice', e);
    return respond({ error: e?.message || 'Server error' }, 500);
  }
}

function respond(body: Record<string, unknown>, status = 200, allowedEmails: string[] = []) {
  return NextResponse.json(sanitizeMailResponse(body, allowedEmails), { status });
}

async function readTechName(supabase: SupabaseClient, userId: string): Promise<string> {
  try {
    const { data } = await supabase
      .from('user_profiles')
      .select('first_name, last_name')
      .eq('id', userId)
      .maybeSingle();
    return [data?.first_name, data?.last_name].filter(Boolean).join(' ');
  } catch {
    return '';
  }
}
