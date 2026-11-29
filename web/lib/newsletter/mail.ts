/**
 * Laser Service Insider mail.
 * The welcome body is the confirmed copy in welcome-template.ts.
 * Issue 1 lives in docs/newsletter/ and is not sent from here.
 */

import { WELCOME_HTML, WELCOME_TEXT } from './welcome-template.ts';

export const POSTAL_ADDRESS = 'Medical Repair Network, PO Box 218, Somis, CA 93066';
export const RESEND_UNSUBSCRIBE_PLACEHOLDER = '{{{RESEND_UNSUBSCRIBE_URL}}}';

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

/** Transactional sends use our one-click URL. Broadcast issues keep the Resend variable. */
export function applyUnsubscribeUrl(source: string, unsubscribeUrl: string, html: boolean): string {
  const href = html ? esc(unsubscribeUrl) : unsubscribeUrl;
  return source.split(RESEND_UNSUBSCRIBE_PLACEHOLDER).join(href);
}

export function buildConfirmMail(opts: { confirmUrl: string; unsubscribeUrl: string; name: string | null }): NewsletterMail {
  const hello = opts.name ? `Hello ${opts.name},` : 'Hello,';
  const confirmHref = esc(opts.confirmUrl);
  const unsubHref = esc(opts.unsubscribeUrl);
  const text =
    `${hello}\n\n` +
    `Confirm you want Laser Service Insider, the free weekly email for clinic owners and field techs.\n\n` +
    `${opts.confirmUrl}\n\n` +
    `This link expires in 48 hours. If you did not ask for this, you can ignore it.\n\n` +
    `You're getting this because you asked to join Laser Service Insider.\n` +
    `Unsubscribe: ${opts.unsubscribeUrl}\n` +
    POSTAL_ADDRESS;
  const html =
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Confirm your Laser Service Insider email</title></head>` +
    `<body style="margin:0;padding:0;background:#f4f4f4;">` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f4f4f4;"><tr><td align="center" style="padding:20px 10px;">` +
    `<table role="presentation" width="640" cellpadding="0" cellspacing="0" border="0" style="max-width:640px;width:100%;background:#ffffff;"><tr><td style="padding:24px;">` +
    `<h1 style="font-family:Arial,Helvetica,sans-serif;font-size:24px;color:#111111;margin:0 0 8px 0;">Confirm your Laser Service Insider email</h1>` +
    `<p style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#222222;margin:0 0 12px 0;">${esc(hello)}</p>` +
    `<p style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#222222;margin:0 0 12px 0;">Confirm you want Laser Service Insider, the free weekly email for clinic owners and field techs.</p>` +
    `<p style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#222222;margin:0 0 12px 0;"><a style="color:#0b4f8a;text-decoration:underline;" href="${confirmHref}">Confirm subscription</a></p>` +
    `<p style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#222222;margin:0 0 12px 0;">This link expires in 48 hours. If you did not ask for this, you can ignore it.</p>` +
    `<hr style="border:0;border-top:1px solid #dddddd;margin:20px 0;" />` +
    `<p style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#222222;margin:0 0 12px 0;"><em>You're getting this because you asked to join Laser Service Insider.</em> ` +
    `<a style="color:#0b4f8a;text-decoration:underline;" href="${unsubHref}">Unsubscribe</a><br>` +
    `${esc(POSTAL_ADDRESS)}</p>` +
    `</td></tr></table></td></tr></table></body></html>`;
  return {
    subject: 'Confirm your Laser Service Insider email',
    html,
    text,
    headers: listHeaders(opts.unsubscribeUrl),
  };
}

export function buildWelcomeMail(opts: { unsubscribeUrl: string; name: string | null }): NewsletterMail {
  void opts.name;
  const html = applyUnsubscribeUrl(WELCOME_HTML, opts.unsubscribeUrl, true);
  const text = applyUnsubscribeUrl(WELCOME_TEXT, opts.unsubscribeUrl, false);
  return {
    subject: 'Welcome to Laser Service Insider',
    html,
    text,
    headers: listHeaders(opts.unsubscribeUrl),
  };
}
