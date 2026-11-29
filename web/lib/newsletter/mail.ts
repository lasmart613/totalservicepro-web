/**
 * PLACEHOLDER copy for the confirm and welcome messages.
 * Replace the subject and body before the first real send. The postal
 * address and the unsubscribe link stay.
 */

export const POSTAL_ADDRESS = 'Medical Repair Network, PO Box 218, Somis, CA 93066';
export const PLACEHOLDER_MARK = 'PLACEHOLDER COPY';

export const DEFAULT_NEWSLETTER_FROM = 'Laser Service Insider <contact@medicalrepairnetwork.com>';
export const DEFAULT_NEWSLETTER_REPLY_TO = 'contact@medicalrepairnetwork.com';

export type NewsletterMail = {
  subject: string;
  html: string;
  text: string;
  headers: Record<string, string>;
};

function esc(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function listHeaders(unsubscribeUrl: string): Record<string, string> {
  return {
    'List-Unsubscribe': `<${unsubscribeUrl}>`,
    'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
  };
}

function footerHtml(unsubscribeUrl: string): string {
  const href = esc(unsubscribeUrl);
  return (
    `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin-top:28px;">` +
    `<tr><td style="padding-top:16px;border-top:1px solid #d9d3c7;font-size:12px;line-height:1.5;color:#5c564c;">` +
    `<div>${esc(POSTAL_ADDRESS)}</div>` +
    `<div style="margin-top:8px;"><a href="${href}" style="color:#5c564c;">Unsubscribe</a></div>` +
    `</td></tr></table>`
  );
}

function footerText(unsubscribeUrl: string): string {
  return `${POSTAL_ADDRESS}\nUnsubscribe: ${unsubscribeUrl}`;
}

export function buildConfirmMail(opts: { confirmUrl: string; unsubscribeUrl: string; name: string | null }): NewsletterMail {
  const hello = opts.name ? `Hello ${opts.name},` : 'Hello,';
  const text =
    `${PLACEHOLDER_MARK} — replace this confirm email before the first real send.\n\n` +
    `${hello}\n\n` +
    `PLACEHOLDER: Confirm you want the free weekly Laser Service Insider email.\n\n` +
    `${opts.confirmUrl}\n\n` +
    `This link expires in 48 hours. If you did not ask for this, you can ignore it.\n\n` +
    footerText(opts.unsubscribeUrl);
  const html =
    `<!doctype html><html lang="en"><body style="margin:0;padding:24px;background:#f6f3ee;color:#1f1b16;font-family:Georgia,serif;">` +
    `<div style="max-width:560px;margin:0 auto;background:#fff;padding:28px;border:1px solid #e4ddd2;">` +
    `<p style="margin:0 0 12px;font-size:12px;letter-spacing:0.04em;color:#8a5a12;">${PLACEHOLDER_MARK}</p>` +
    `<p>${esc(hello)}</p>` +
    `<p>PLACEHOLDER: Confirm you want the free weekly Laser Service Insider email.</p>` +
    `<p><a href="${esc(opts.confirmUrl)}">Confirm subscription</a></p>` +
    `<p>This link expires in 48 hours. If you did not ask for this, you can ignore it.</p>` +
    footerHtml(opts.unsubscribeUrl) +
    `</div></body></html>`;
  return {
    subject: 'PLACEHOLDER: Confirm your Laser Service Insider email',
    html,
    text,
    headers: listHeaders(opts.unsubscribeUrl),
  };
}

export function buildWelcomeMail(opts: { unsubscribeUrl: string; name: string | null }): NewsletterMail {
  const hello = opts.name ? `Hello ${opts.name},` : 'Hello,';
  const text =
    `${PLACEHOLDER_MARK} — replace this welcome email before the first real send.\n\n` +
    `${hello}\n\n` +
    `PLACEHOLDER: You are on the list for Laser Service Insider, a free weekly note for laser and biomedical repair.\n\n` +
    footerText(opts.unsubscribeUrl);
  const html =
    `<!doctype html><html lang="en"><body style="margin:0;padding:24px;background:#f6f3ee;color:#1f1b16;font-family:Georgia,serif;">` +
    `<div style="max-width:560px;margin:0 auto;background:#fff;padding:28px;border:1px solid #e4ddd2;">` +
    `<p style="margin:0 0 12px;font-size:12px;letter-spacing:0.04em;color:#8a5a12;">${PLACEHOLDER_MARK}</p>` +
    `<p>${esc(hello)}</p>` +
    `<p>PLACEHOLDER: You are on the list for Laser Service Insider, a free weekly note for laser and biomedical repair.</p>` +
    footerHtml(opts.unsubscribeUrl) +
    `</div></body></html>`;
  return {
    subject: 'PLACEHOLDER: Welcome to Laser Service Insider',
    html,
    text,
    headers: listHeaders(opts.unsubscribeUrl),
  };
}
