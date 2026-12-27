/**
 * Server send for a payment acknowledgement.
 *
 * postResendEmail is reached only after paymentAckGate returns deliver.
 * A closed gate does not claim the row and does not call the mailer.
 * The sent flag is written only after the provider accepts the message.
 */

import type { ResendFetch } from '../mail/outgoing-mail.ts';
import { postResendEmail } from '../mail/outgoing-mail.ts';
import type { OrgMoneyPrefs } from '../money-format.ts';
import {
  buildPaymentAckContent,
  paymentAckEligibility,
  paymentAckGate,
  paymentAckRefused,
  type PaymentAckEnv,
} from './invoice-payment-ack.ts';
import { resendMessage } from './owned-doc-mail.ts';

const DEFAULT_FROM = 'Total Service Pro <contact@medicalrepairnetwork.com>';

/**
 * global fetch would post to Resend with whatever API key the process has,
 * including the production key on a laptop, a preview, or production.
 * Only an injected sink that is not that global fetch may post. The HTTP
 * route does not pass one.
 */
export function paymentAckTransport(
  fetchImpl: ResendFetch | undefined
): { ok: true; fetchImpl: ResendFetch } | { ok: false; reason: 'no_transport' } {
  if (typeof fetchImpl !== 'function' || fetchImpl === globalThis.fetch) {
    return { ok: false, reason: 'no_transport' };
  }
  return { ok: true, fetchImpl };
}

export type PaymentAckSendResult = {
  emailSent: boolean;
  reason:
    | 'refused'
    | 'not_paid'
    | 'already_sent'
    | 'not_pending'
    | 'netlify_context'
    | 'gate_off'
    | 'no_transport'
    | 'no_recipient'
    | 'not_configured'
    | 'in_flight'
    | 'send_failed'
    | 'sent_unconfirmed'
    | 'sent';
};

export async function deliverInvoicePaymentAck(input: {
  row: {
    id?: unknown;
    organization_id?: unknown;
    invoice_number?: unknown;
    invoice_data?: unknown;
    status?: unknown;
    total?: unknown;
    amount_paid?: unknown;
    payment_method?: unknown;
    check_number?: unknown;
    paid_at?: unknown;
    payment_ack_pending_at?: unknown;
    payment_ack_sent_at?: unknown;
  };
  env: PaymentAckEnv;
  recipient: string | null;
  shopName?: string | null;
  timeZone?: string | null;
  moneyPrefs?: OrgMoneyPrefs | null;
  replyTo?: string | null;
  loadInvoiceHtml?: () => Promise<string | null>;
  fetchImpl?: ResendFetch;
  claim: () => Promise<boolean>;
  markSent: (providerId: string | null) => Promise<boolean>;
  releaseClaim: () => Promise<void>;
}): Promise<PaymentAckSendResult> {
  if (paymentAckRefused(input.row, input.recipient)) return { emailSent: false, reason: 'refused' };
  const eligible = paymentAckEligibility(input.row);
  if (!eligible.send) return { emailSent: false, reason: eligible.reason };
  const gate = paymentAckGate(input.env);
  if (!gate.deliver) return { emailSent: false, reason: gate.reason };
  const transport = paymentAckTransport(input.fetchImpl);
  if (!transport.ok) return { emailSent: false, reason: transport.reason };
  const recipient = String(input.recipient || '').trim();
  if (!recipient || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient)) {
    return { emailSent: false, reason: 'no_recipient' };
  }
  const apiKey = String(input.env.RESEND_API_KEY || '').trim();
  if (!apiKey) return { emailSent: false, reason: 'not_configured' };

  const won = await input.claim();
  if (!won) return { emailSent: false, reason: 'in_flight' };

  try {
    let invoiceHtml: string | null = null;
    if (input.loadInvoiceHtml) {
      try {
        invoiceHtml = await input.loadInvoiceHtml();
      } catch {
        invoiceHtml = null;
      }
    }
    const message = buildPaymentAckContent({
      row: input.row,
      shopName: input.shopName,
      timeZone: input.timeZone,
      moneyPrefs: input.moneyPrefs,
      invoiceHtml,
    });
    const from =
      String(input.env.NOTIFY_FROM_EMAIL || input.env.RESEND_FROM || DEFAULT_FROM).trim() || DEFAULT_FROM;
    const response = await postResendEmail({
      apiKey,
      env: input.env,
      fetchImpl: transport.fetchImpl,
      message: resendMessage({
        from,
        to: recipient,
        subject: message.subject,
        html: message.html,
        text: message.text,
        replyTo: input.replyTo,
      }),
    });
    const payload = (await response.json().catch(() => ({}))) as { id?: unknown };
    if (!response.ok) {
      await input.releaseClaim();
      return { emailSent: false, reason: 'send_failed' };
    }
    const providerId = payload.id == null ? null : String(payload.id);
    const stamped = await input.markSent(providerId);
    if (!stamped) return { emailSent: true, reason: 'sent_unconfirmed' };
    return { emailSent: true, reason: 'sent' };
  } catch {
    await input.releaseClaim();
    return { emailSent: false, reason: 'send_failed' };
  }
}
