/**
 * Org-type welcome email: bucket mapping, signed interest links, templates,
 * and the hard send gate. Sending itself lives in org-welcome-api.ts.
 *
 * PREP: ORG_WELCOME_EMAIL_ENABLED must be exactly 'true' to send. Unset or
 * any other value writes a dry_run row and sends nothing.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { directoryEmailKey, escHtml, stripBidi } from './directory-review.ts';
import { safeRedirectPath } from './safe-redirect.ts';
import { PRODUCTION_SITE_ORIGIN } from './site-origin.ts';

export const ORG_WELCOME_LINK_SECRET_MIN = 32;
export const ORG_WELCOME_TOKEN_TTL_SEC = 60 * 60 * 24 * 90;
export const ORG_WELCOME_EMAIL_FROM_DEFAULT = 'Medical Repair Network <contact@medicalrepairnetwork.com>';
export const ORG_WELCOME_INTEREST_PATH = '/welcome/interest';
export const ORG_WELCOME_FORBIDDEN_RECIPIENTS = ['larrysmart@gmail.com'];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FEATURE_KEY_RE = /^[a-z0-9-]{1,64}$/;
const GMAIL_FROM_RE = /@(gmail|googlemail)\.com\b/i;

export const ORG_WELCOME_BUCKETS = [
  'service_company',
  'parts_supplier',
  'customer',
  'laser_rental',
  'laser_reseller',
] as const;

export type OrgWelcomeBucket = (typeof ORG_WELCOME_BUCKETS)[number];

export type OrgWelcomeFeature = {
  key: string;
  label: string;
  path: string;
};

export type OrgWelcomeTokenPayload = {
  welcome_id: string;
  org_id: string;
  feature_key: string;
  exp: number;
};

type EnvLike = Record<string, string | undefined>;

function envOf(env?: EnvLike): EnvLike {
  return env ?? (process.env as EnvLike);
}

/** Map organizations.type (including legacy aliases) onto the five welcome buckets. */
export function mapOrgTypeToWelcomeBucket(orgType: unknown): OrgWelcomeBucket | null {
  const t = String(orgType || '')
    .toLowerCase()
    .trim();
  if (t === 'service_company' || t === 'service') return 'service_company';
  if (t === 'parts_supplier' || t === 'vendor' || t === 'supplier') return 'parts_supplier';
  if (t === 'customer' || t === 'laser_clinic') return 'customer';
  if (t === 'laser_rental') return 'laser_rental';
  if (t === 'laser_reseller') return 'laser_reseller';
  return null;
}

export const ORG_WELCOME_FEATURES: Record<OrgWelcomeBucket, OrgWelcomeFeature[]> = {
  service_company: [
    { key: 'service-schedule', label: 'Service Schedule & Tickets', path: '/service-schedule' },
    { key: 'reports', label: 'Service Reports', path: '/reports' },
    { key: 'estimates', label: 'Estimates', path: '/estimates' },
    { key: 'invoices', label: 'Invoices', path: '/invoices' },
    { key: 'customers', label: 'Customers (CRM)', path: '/customers' },
    { key: 'find-clinics', label: 'Find Clinics', path: '/find-clinics' },
    { key: 'service-requests', label: 'Repair Jobs & Bids', path: '/service-requests' },
    { key: 'manuals', label: 'Service Manuals', path: '/manuals' },
    { key: 'purchase-orders', label: 'Parts & Purchase Orders', path: '/purchase-orders' },
  ],
  parts_supplier: [
    { key: 'parts', label: 'Parts Catalog', path: '/parts' },
    { key: 'marketplace-my-listings', label: 'My Marketplace Listings', path: '/marketplace/my-listings' },
    { key: 'marketplace-list', label: 'Post a Listing', path: '/marketplace/list' },
    { key: 'marketplace-wanted', label: 'Wanted Requests', path: '/marketplace/wanted' },
    { key: 'marketplace-storefront', label: 'Seller Storefront', path: '/marketplace/storefront' },
    { key: 'purchase-orders', label: 'Purchase Orders', path: '/purchase-orders' },
    { key: 'directory', label: 'TSP Directory Listing', path: '/directory' },
  ],
  customer: [
    { key: 'my-lasers', label: 'My Lasers', path: '/my-lasers' },
    { key: 'service-requests', label: 'Request Service', path: '/service-requests' },
    { key: 'estimates', label: 'Estimates & Bids', path: '/estimates' },
    { key: 'reports', label: 'Service History', path: '/reports' },
    { key: 'manuals', label: 'Operators Manuals', path: '/manuals' },
    { key: 'directory', label: 'Find a Service Company', path: '/directory' },
    { key: 'marketplace-parts', label: 'Parts Marketplace', path: '/marketplace/parts' },
  ],
  laser_rental: [
    { key: 'my-lasers', label: 'My Lasers (Fleet)', path: '/my-lasers' },
    { key: 'service-requests', label: 'Service Requests', path: '/service-requests' },
    { key: 'estimates', label: 'Estimates & Bids', path: '/estimates' },
    { key: 'accepted-bids', label: 'Accepted Bids', path: '/accepted-bids' },
    { key: 'reports', label: 'Service History', path: '/reports' },
    { key: 'manuals', label: 'Operators Manuals', path: '/manuals' },
    { key: 'directory', label: 'Find a Service Company', path: '/directory' },
  ],
  laser_reseller: [
    { key: 'my-lasers', label: 'My Lasers (Inventory)', path: '/my-lasers' },
    { key: 'marketplace-list', label: 'List a Used System', path: '/marketplace/list' },
    { key: 'marketplace-used-systems', label: 'Used Equipment Marketplace', path: '/marketplace/used-systems' },
    { key: 'service-requests', label: 'Service Requests', path: '/service-requests' },
    { key: 'reports', label: 'Service History', path: '/reports' },
    { key: 'marketplace-parts', label: 'Parts Marketplace', path: '/marketplace/parts' },
    { key: 'manuals', label: 'Operators Manuals', path: '/manuals' },
  ],
};

export function welcomeFeaturesForBucket(bucket: OrgWelcomeBucket): OrgWelcomeFeature[] {
  return ORG_WELCOME_FEATURES[bucket];
}

export function welcomeFeatureByKey(bucket: OrgWelcomeBucket, featureKey: unknown): OrgWelcomeFeature | null {
  const key = String(featureKey || '').trim();
  return ORG_WELCOME_FEATURES[bucket].find((f) => f.key === key) ?? null;
}

/** Destination path from the server-side allow-list only. Unknown keys return null. */
export function welcomeDestinationPath(bucket: OrgWelcomeBucket, featureKey: unknown): string | null {
  return welcomeFeatureByKey(bucket, featureKey)?.path ?? null;
}

export function isOrgWelcomeEnabled(env?: EnvLike): boolean {
  return envOf(env).ORG_WELCOME_EMAIL_ENABLED === 'true';
}

export function orgWelcomeLinkSecret(env?: EnvLike): string | null {
  const s = String(envOf(env).ORG_WELCOME_LINK_SECRET || '');
  return s.length >= ORG_WELCOME_LINK_SECRET_MIN ? s : null;
}

export function orgWelcomeFromAddress(env?: EnvLike): string {
  const source = envOf(env);
  const raw = String(source.ORG_WELCOME_EMAIL_FROM || source.NOTIFY_FROM_EMAIL || ORG_WELCOME_EMAIL_FROM_DEFAULT).trim();
  if (!raw || GMAIL_FROM_RE.test(raw)) return ORG_WELCOME_EMAIL_FROM_DEFAULT;
  return raw;
}

export function orgWelcomeTestRecipient(env?: EnvLike): string | null {
  const raw = String(envOf(env).ORG_WELCOME_EMAIL_TEST_RECIPIENT || '')
    .trim()
    .toLowerCase();
  if (!raw || !raw.includes('@')) return null;
  return raw;
}

/** First token of the first non-empty contact/profile/org name, or null. */
export function welcomeContactFirstName(...values: unknown[]): string | null {
  for (const value of values) {
    const raw = stripBidi(value).trim();
    if (!raw) continue;
    const first = raw.split(/\s+/)[0];
    if (first) return first;
  }
  return null;
}

export function isForbiddenWelcomeRecipient(email: string | null | undefined, env?: EnvLike): boolean {
  const key = directoryEmailKey(email);
  if (!key || !key.includes('@')) return true;
  const extra = envOf(env).ORG_WELCOME_BLOCKED_RECIPIENTS || envOf(env).DIRECTORY_BLOCKED_RECIPIENTS;
  const blocked = [...ORG_WELCOME_FORBIDDEN_RECIPIENTS, ...String(extra || '').split(',')]
    .map((x) => x.trim())
    .filter(Boolean)
    .map(directoryEmailKey);
  return blocked.includes(key);
}

function welcomeSecret(env?: EnvLike): string | null {
  return orgWelcomeLinkSecret(env);
}

function signBody(secret: string, body: string): string {
  return createHmac('sha256', secret).update(`org-welcome\n${body}`).digest('base64url');
}

export function isWelcomeId(v: unknown): v is string {
  return typeof v === 'string' && UUID_RE.test(v);
}

export function signOrgWelcomeToken(
  p: { welcome_id: string; org_id: string | number; feature_key: string },
  nowSec = Math.floor(Date.now() / 1000),
  env?: EnvLike
): string {
  const secret = welcomeSecret(env);
  if (!secret) throw new Error('Welcome link signing is not configured');
  if (!isWelcomeId(p.welcome_id)) throw new Error('Invalid welcome id');
  if (!FEATURE_KEY_RE.test(p.feature_key)) throw new Error('Invalid feature key');
  const orgId = String(p.org_id).trim();
  if (!orgId) throw new Error('Invalid org id');
  const body: OrgWelcomeTokenPayload = {
    welcome_id: p.welcome_id.toLowerCase(),
    org_id: orgId,
    feature_key: p.feature_key,
    exp: nowSec + ORG_WELCOME_TOKEN_TTL_SEC,
  };
  const encoded = Buffer.from(JSON.stringify(body), 'utf8').toString('base64url');
  return `${encoded}.${signBody(secret, encoded)}`;
}

export function verifyOrgWelcomeToken(
  token: unknown,
  nowSec = Math.floor(Date.now() / 1000),
  env?: EnvLike
): OrgWelcomeTokenPayload | null {
  const secret = welcomeSecret(env);
  if (!secret || typeof token !== 'string' || token.length > 2000) return null;
  const [encoded, s, extra] = token.split('.');
  if (!encoded || !s || extra !== undefined) return null;
  const want = Buffer.from(signBody(secret, encoded));
  const got = Buffer.from(s);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  try {
    const p = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as OrgWelcomeTokenPayload;
    if (!p || !isWelcomeId(String(p.welcome_id)) || typeof p.org_id !== 'string' || !p.org_id.trim()) return null;
    if (typeof p.feature_key !== 'string' || !FEATURE_KEY_RE.test(p.feature_key)) return null;
    if (typeof p.exp !== 'number' || p.exp <= nowSec) return null;
    return {
      welcome_id: String(p.welcome_id).toLowerCase(),
      org_id: p.org_id.trim(),
      feature_key: p.feature_key,
      exp: p.exp,
    };
  } catch {
    return null;
  }
}

export function orgWelcomeInterestUrl(token: string, origin = PRODUCTION_SITE_ORIGIN): string {
  const base = String(origin || PRODUCTION_SITE_ORIGIN).replace(/\/$/, '');
  return `${base}${ORG_WELCOME_INTEREST_PATH}?t=${encodeURIComponent(token)}`;
}

function isNetlifyAppHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === 'netlify.app' || host.endsWith('.netlify.app');
}

/**
 * Canonical origin for welcome-interest redirects.
 * Uses NEXT_PUBLIC_SITE_URL only when it is a valid http(s) origin that is
 * not a *.netlify.app host. Otherwise falls back to https://repairplanet.net.
 * Never uses req.url, Host, or deploy-preview URLs.
 */
export function welcomeInterestCanonicalOrigin(env?: EnvLike): string {
  const raw = String(envOf(env).NEXT_PUBLIC_SITE_URL || '').trim();
  if (!raw) return PRODUCTION_SITE_ORIGIN;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return PRODUCTION_SITE_ORIGIN;
    if (url.username || url.password) return PRODUCTION_SITE_ORIGIN;
    if (!url.hostname || isNetlifyAppHost(url.hostname)) return PRODUCTION_SITE_ORIGIN;
    return url.origin;
  } catch {
    return PRODUCTION_SITE_ORIGIN;
  }
}

/**
 * Absolute welcome-interest redirect. Destination paths stay on the
 * same-origin allow-list; off-site or unsafe values fall back to /hub.
 */
export function welcomeInterestAbsoluteUrl(path: unknown, env?: EnvLike): string {
  const origin = welcomeInterestCanonicalOrigin(env);
  const safe = safeRedirectPath(typeof path === 'string' ? path : '', origin, '/hub');
  return new URL(safe, origin).toString();
}

const BUCKET_COPY: Record<
  OrgWelcomeBucket,
  { subject: string; heading: string; intro: string; tsp: string }
> = {
  service_company: {
    subject: 'Welcome to Medical Repair Network — tools for your service company',
    heading: 'Welcome to Medical Repair Network',
    intro: 'Your service company is ready. Click an item below to get started or learn more.',
    tsp: 'Your Medical Repair Network account includes Total Service Pro to manage service schedules, reports, estimates, invoices, and customer operations.',
  },
  parts_supplier: {
    subject: 'Welcome to Medical Repair Network — tools for parts suppliers',
    heading: 'Welcome to Medical Repair Network',
    intro: 'Your parts supplier account is ready. Click an item below to get started or learn more.',
    tsp: 'Your Medical Repair Network account includes Total Service Pro alongside the parts marketplace and supplier tools to manage listings, requests, and storefront operations.',
  },
  customer: {
    subject: 'Welcome to Medical Repair Network — tools for clinic owners',
    heading: 'Welcome to Medical Repair Network',
    intro: 'Your clinic account is ready. Click an item below to get started or learn more.',
    tsp: 'Your Medical Repair Network account includes Total Service Pro to track your lasers, service history, repair requests, and equipment operations.',
  },
  laser_rental: {
    subject: 'Welcome to Medical Repair Network — tools for laser rental fleets',
    heading: 'Welcome to Medical Repair Network',
    intro: 'Your rental fleet account is ready. Click an item below to get started or learn more.',
    tsp: 'Your Medical Repair Network account includes Total Service Pro to manage rental fleet equipment, service schedules, and marketplace listings.',
  },
  laser_reseller: {
    subject: 'Welcome to Medical Repair Network — tools for laser resellers',
    heading: 'Welcome to Medical Repair Network',
    intro: 'Your reseller account is ready. Click an item below to get started or learn more.',
    tsp: 'Your Medical Repair Network account includes Total Service Pro to manage inventory, service history, and marketplace listings.',
  },
};

export const ORG_WELCOME_LOGO_URL = 'https://repairplanet.net/apple-icon.png';
export const ORG_WELCOME_LOGO_ALT = 'Medical Repair Network — RepairPlanet';

function buttonHtml(label: string, href: string): string {
  const safeLabel = escHtml(label);
  const safeHref = escHtml(href);
  return (
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 10px 0">` +
    `<tr><td align="left" bgcolor="#e8c547" style="border-radius:8px">` +
    `<a href="${safeHref}" style="display:inline-block;background:#e8c547;color:#111827;padding:12px 18px;border-radius:8px;text-decoration:none;font-weight:bold;font-family:Arial,sans-serif;font-size:15px">${safeLabel}</a>` +
    `</td></tr></table>`
  );
}

function brandedHeaderHtml(): string {
  return (
    `<tr><td bgcolor="#111827" style="background:#111827;padding:16px 20px 0 20px">` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">` +
    `<tr>` +
    `<td width="52" valign="middle" style="padding:0 12px 16px 0">` +
    `<img src="${ORG_WELCOME_LOGO_URL}" width="44" height="44" alt="${escHtml(ORG_WELCOME_LOGO_ALT)}" style="display:block;border:0;border-radius:10px;">` +
    `</td>` +
    `<td valign="middle" style="padding:0 0 16px 0;font-family:Arial,sans-serif">` +
    `<div style="color:#2DD4BF;font-size:11px;font-weight:bold;letter-spacing:1px;text-transform:uppercase;line-height:1.3">MEDICAL REPAIR NETWORK</div>` +
    `<div style="color:#ffffff;font-size:20px;font-weight:bold;line-height:1.3">RepairPlanet</div>` +
    `<div style="color:#e8c547;font-size:13px;line-height:1.3">Total Service Pro</div>` +
    `</td></tr></table>` +
    `</td></tr>` +
    `<tr><td bgcolor="#e8c547" height="3" style="background:#e8c547;height:3px;font-size:0;line-height:0">&nbsp;</td></tr>`
  );
}

function brandedFooterHtml(): string {
  return (
    `<tr><td bgcolor="#f9fafb" style="background:#f9fafb;border-top:1px solid #e5e7eb;padding:16px 24px;font-family:Arial,sans-serif">` +
    `<p style="margin:0 0 8px 0;font-size:12px;color:#4b5563">` +
    `<a href="https://medicalrepairnetwork.com" style="color:#111827;text-decoration:none;font-weight:bold">Medical Repair Network</a>` +
    ` · ` +
    `<a href="https://repairplanet.net" style="color:#111827;text-decoration:none;font-weight:bold">RepairPlanet</a>` +
    `</p>` +
    `<p style="margin:0;font-size:12px;color:#6b7280">These links expire in 90 days. If you did not create this account, you can ignore this email.</p>` +
    `</td></tr>`
  );
}

export function buildOrgWelcomeEmail(opts: {
  bucket: OrgWelcomeBucket;
  companyName?: string | null;
  contactName?: string | null;
  links: Array<{ key: string; label: string; href: string }>;
}): { subject: string; html: string; text: string } {
  const copy = BUCKET_COPY[opts.bucket];
  const company = stripBidi(opts.companyName).trim() || 'your organization';
  const contact = opts.contactName == null ? '' : stripBidi(opts.contactName).trim();
  const greetHtml = contact ? `Hi ${escHtml(contact)},` : `Hello ${escHtml(company)} team,`;
  const greetText = contact ? `Hi ${contact},` : `Hello ${company} team,`;
  const buttons = opts.links.map((l) => buttonHtml(l.label, l.href)).join('');
  const html =
    `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<title>${escHtml(copy.subject)}</title></head>` +
    `<body style="margin:0;padding:0;background:#f3f4f6">` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f3f4f6">` +
    `<tr><td align="center" style="padding:24px 12px">` +
    `<table role="presentation" width="560" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;width:100%;background:#ffffff;border-radius:12px;overflow:hidden">` +
    brandedHeaderHtml() +
    `<tr><td style="padding:28px 24px;font-family:Arial,sans-serif;color:#1f2937;font-size:16px;line-height:1.5;background:#ffffff">` +
    `<p style="margin:0 0 12px 0">${greetHtml}</p>` +
    `<h1 style="margin:0 0 12px 0;font-size:22px;line-height:1.3;color:#111827">${escHtml(copy.heading)}</h1>` +
    `<p style="margin:0 0 8px 0"><strong>${escHtml(company)}</strong> is set up on Medical Repair Network.</p>` +
    `<p style="margin:0 0 12px 0">${escHtml(copy.tsp)}</p>` +
    `<p style="margin:0 0 20px 0">${escHtml(copy.intro)}</p>` +
    buttons +
    `</td></tr>` +
    brandedFooterHtml() +
    `</table></td></tr></table></body></html>`;
  const textLines = [
    greetText,
    '',
    `${company} is set up on Medical Repair Network.`,
    copy.tsp,
    copy.intro,
    '',
    ...opts.links.map((l) => `${l.label}: ${l.href}`),
    '',
    'These links expire in 90 days. If you did not create this account, you can ignore this email.',
    '',
  ];
  return { subject: copy.subject, html, text: textLines.join('\n') };
}

export function welcomeEmailContainsReplyInvite(html: string, text: string): boolean {
  return /reply to this email/i.test(`${html}\n${text}`);
}

export const ORG_WELCOME_OWNER_ROLES = new Set([
  'owner',
  'company_admin',
  'admin',
  'parts_supplier',
  'supplier',
  'customer',
]);
