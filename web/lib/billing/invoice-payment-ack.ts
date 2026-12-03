/**
 * Payment acknowledgement for an invoice that has just become fully paid.
 *
 * The send is off unless a server environment variable is exactly "allow",
 * and it stays off on every Netlify runtime (production, deploy preview,
 * branch deploy, and netlify dev). The browser cannot turn it on. This
 * module does not call Resend. The server send path is invoice-payment-ack-send.ts.
 *
 * paid_at, amount, and payment method are not decided here.
 */

import { money2 } from './apply-invoice-payment.ts';
import { isCheckPaymentMethod, recordedCheckNumberText } from './invoice-check-number.ts';
import { parseJsonField } from './save-helpers.ts';
import { normalizeInvoiceStatus } from './invoice-status-guard.ts';
import { formatOrgMoney, type OrgMoneyPrefs } from '../money-format.ts';
import { formatOrgDocumentDate } from '../org-timezone.ts';

/** Server-only switch. Absent everywhere in this repo and in Netlify config. */
export const PAYMENT_ACK_ALLOW_ENV = 'INVOICE_PAYMENT_ACK_SEND';
export const PAYMENT_ACK_ALLOW_VALUE = 'allow';

/** Netlify contexts that hold the production Resend key, plus any Netlify runtime. */
const BLOCKED_NETLIFY_CONTEXTS = new Set([
  'production',
  'deploy-preview',
  'branch-deploy',
  'preview',
]);

const REFUSED_ORG_IDS = new Set(['4', '153', '154', '2616', '5509', '5515', '5516', '5517', '5518']);
const REFUSED_INVOICE_IDS = new Set(['29']);
const REFUSED_INVOICE_NUMBERS = new Set(['lux-inv-20260928-01']);
const REFUSED_EMAILS = new Set(['lasmart613@yahoo.com']);

export type PaymentAckEnv = {
  CONTEXT?: string;
  NETLIFY_CONTEXT?: string;
  NETLIFY?: string;
  INVOICE_PAYMENT_ACK_SEND?: string;
  RESEND_API_KEY?: string;
  NOTIFY_FROM_EMAIL?: string;
  RESEND_FROM?: string;
};

export type PaymentAckGate =
  | { deliver: false; reason: 'netlify_context' | 'gate_off' }
  | { deliver: true };

/** Copy of the four server variables. Request body fields are not read. */
export function serverPaymentAckEnv(
  source: Record<string, string | undefined> | NodeJS.ProcessEnv | undefined
): PaymentAckEnv {
  const env = source || {};
  return {
    CONTEXT: env.CONTEXT,
    NETLIFY_CONTEXT: env.NETLIFY_CONTEXT,
    NETLIFY: env.NETLIFY,
    INVOICE_PAYMENT_ACK_SEND: env.INVOICE_PAYMENT_ACK_SEND,
    RESEND_API_KEY: env.RESEND_API_KEY,
    NOTIFY_FROM_EMAIL: env.NOTIFY_FROM_EMAIL,
    RESEND_FROM: env.RESEND_FROM,
  };
}

/**
 * True only outside Netlify, and only when INVOICE_PAYMENT_ACK_SEND is exactly
 * "allow". Production, deploy-preview, and branch-deploy never pass.
 */
export function paymentAckGate(env: PaymentAckEnv | undefined): PaymentAckGate {
  const source = env || {};
  const context = String(source.CONTEXT || source.NETLIFY_CONTEXT || '')
    .trim()
    .toLowerCase();
  if (BLOCKED_NETLIFY_CONTEXTS.has(context)) return { deliver: false, reason: 'netlify_context' };
  if (String(source.NETLIFY || '').trim().toLowerCase() === 'true') {
    return { deliver: false, reason: 'netlify_context' };
  }
  if (String(source.INVOICE_PAYMENT_ACK_SEND || '').trim() !== PAYMENT_ACK_ALLOW_VALUE) {
    return { deliver: false, reason: 'gate_off' };
  }
  return { deliver: true };
}

export function invoiceBalanceDue(total: unknown, amountPaid: unknown): number {
  return money2(Math.max(0, money2(Number(total) || 0) - money2(Number(amountPaid) || 0)));
}

export function invoiceIsFullyPaid(row: {
  status?: unknown;
  total?: unknown;
  amount_paid?: unknown;
}): boolean {
  if (normalizeInvoiceStatus(row.status) !== 'paid') return false;
  return invoiceBalanceDue(row.total, row.amount_paid) <= 0;
}

/** Live rows this prep must never acknowledge, even if a later host opens the gate. */
export function paymentAckRefused(row: {
  id?: unknown;
  organization_id?: unknown;
  invoice_number?: unknown;
  invoice_data?: unknown;
}, recipient?: string | null): boolean {
  if (REFUSED_ORG_IDS.has(String(row.organization_id ?? '').trim())) return true;
  if (REFUSED_INVOICE_IDS.has(String(row.id ?? '').trim())) return true;
  const data = parseJsonField(row.invoice_data);
  const number = String(row.invoice_number || data.invoice_number || data.invNumber || '')
    .trim()
    .toLowerCase();
  if (number && REFUSED_INVOICE_NUMBERS.has(number)) return true;
  const email = String(recipient || '').trim().toLowerCase();
  if (email && REFUSED_EMAILS.has(email)) return true;
  return false;
}

export type PaymentAckEligibility =
  | { send: false; reason: 'refused' | 'not_paid' | 'already_sent' | 'not_pending' }
  | { send: true };

/**
 * Send only a fully paid invoice that the database armed (pending) and that
 * has not already been acknowledged. A partial balance, an already-sent flag,
 * and a historical paid row (pending null) do not send.
 */
export function paymentAckEligibility(row: {
  id?: unknown;
  organization_id?: unknown;
  invoice_number?: unknown;
  invoice_data?: unknown;
  status?: unknown;
  total?: unknown;
  amount_paid?: unknown;
  payment_ack_pending_at?: unknown;
  payment_ack_sent_at?: unknown;
}): PaymentAckEligibility {
  if (paymentAckRefused(row)) return { send: false, reason: 'refused' };
  if (!invoiceIsFullyPaid(row)) return { send: false, reason: 'not_paid' };
  if (row.payment_ack_sent_at != null && String(row.payment_ack_sent_at).trim() !== '') {
    return { send: false, reason: 'already_sent' };
  }
  if (row.payment_ack_pending_at == null || String(row.payment_ack_pending_at).trim() === '') {
    return { send: false, reason: 'not_pending' };
  }
  return { send: true };
}

export function paymentAckSubject(invoiceNumber: string): string {
  const num = invoiceNumber.trim();
  if (num) return `Payment received for invoice ${num}`;
  return 'Payment received for your invoice';
}

export function paymentAckPlainText(input: {
  invoiceNumber: string;
  amountLabel: string;
  dateLabel: string;
  method: string;
  checkNumber: string | null;
  shopName: string;
}): string {
  const lines = [
    'We received your payment. Thank you.',
    '',
    `Invoice: ${input.invoiceNumber.trim() || '(not numbered)'}`,
    `Amount received: ${input.amountLabel}`,
    `Date received: ${input.dateLabel}`,
    `Method: ${input.method.trim() || '(not recorded)'}`,
  ];
  if (isCheckPaymentMethod(input.method)) {
    lines.push(`Check number: ${input.checkNumber?.trim() || '(not recorded)'}`);
  }
  lines.push('', 'This invoice is paid in full.', '', input.shopName.trim() || 'RepairPlanet');
  return lines.join('\n');
}

function esc(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Green PAID banner plus the same lines as the plain-text body. */
export function paymentAckStampHtml(text: string): string {
  const body = esc(text)
    .split('\n')
    .map((line) => (line ? `<div>${line}</div>` : '<div>&nbsp;</div>'))
    .join('');
  return (
    '<div style="border:2px solid #166534;background:#f0fdf4;color:#14532d;padding:12px 16px;margin:0 0 16px;font-family:sans-serif;">' +
    '<div style="font-size:18px;font-weight:800;letter-spacing:0.08em;">PAID</div>' +
    body +
    '</div>'
  );
}

export function paymentAckInvoiceNumber(row: {
  invoice_number?: unknown;
  invoice_data?: unknown;
}): string {
  const data = parseJsonField(row.invoice_data);
  return String(row.invoice_number || data.invoice_number || data.invNumber || '').trim();
}

export function paymentAckMethod(row: {
  payment_method?: unknown;
  invoice_data?: unknown;
}): string {
  const direct = String(row.payment_method || '').trim();
  if (direct) return direct;
  const data = parseJsonField(row.invoice_data);
  return String(data.last_payment_method || data.depositMethod || '').trim();
}

export function paymentAckDateLabel(
  row: { paid_at?: unknown; invoice_data?: unknown },
  timeZone?: string | null
): string {
  const paid = formatOrgDocumentDate(row.paid_at as string | null, timeZone);
  if (paid) return paid;
  const deposit = parseJsonField(row.invoice_data).depositDate;
  const fromDeposit = formatOrgDocumentDate(
    typeof deposit === 'string' ? deposit : null,
    timeZone
  );
  if (fromDeposit) return fromDeposit;
  return '(not recorded)';
}

export function buildPaymentAckContent(input: {
  row: {
    invoice_number?: unknown;
    invoice_data?: unknown;
    payment_method?: unknown;
    check_number?: unknown;
    amount_paid?: unknown;
    paid_at?: unknown;
    total?: unknown;
  };
  shopName?: string | null;
  timeZone?: string | null;
  moneyPrefs?: OrgMoneyPrefs | null;
  invoiceHtml?: string | null;
}): { subject: string; text: string; html: string } {
  const invoiceNumber = paymentAckInvoiceNumber(input.row);
  const method = paymentAckMethod(input.row);
  const text = paymentAckPlainText({
    invoiceNumber,
    amountLabel: formatOrgMoney(input.row.amount_paid, input.moneyPrefs),
    dateLabel: paymentAckDateLabel(input.row, input.timeZone),
    method,
    checkNumber: recordedCheckNumberText(method, input.row.check_number),
    shopName: String(input.shopName || ''),
  });
  const stamp = paymentAckStampHtml(text);
  const document = String(input.invoiceHtml || '').trim();
  const html = document ? `${stamp}${document}` : stamp;
  return { subject: paymentAckSubject(invoiceNumber), text, html };
}

/** Browser call. Sends only the invoice id. It cannot pass the allow flag. */
export async function requestInvoicePaymentAck(
  accessToken: string,
  invoiceId: string | number
): Promise<void> {
  const token = String(accessToken || '').trim();
  if (!token || invoiceId == null || String(invoiceId).trim() === '') return;
  await fetch('/api/billing/invoices/payment-ack', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ invoice_id: invoiceId }),
  });
}
