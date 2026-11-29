/**
 * Laser Service Insider: validation, CORS, and token helpers shared by the
 * edge functions and the Node tests. Web Crypto only.
 */

export const CONFIRM_TTL_MS = 48 * 60 * 60 * 1000;
/**
 * Every subscribe answer, including sends and errors, waits until this long
 * plus a shared jitter. The target is chosen once per request.
 */
export const SUBSCRIBE_PAD_MS = 450;
export const SUBSCRIBE_NOOP_JITTER_MS = 200;

/** 450 + rand(0..200) ms. One value is used for every answer on that request. */
export function subscribePadTarget(random: () => number = Math.random): number {
  const roll = Math.min(1, Math.max(0, random()));
  return SUBSCRIBE_PAD_MS + Math.round(roll * SUBSCRIBE_NOOP_JITTER_MS);
}
/**
 * Shared rate-limit key when the request has no client IP.
 * Supabase Edge Functions run on Deno. The gateway sets x-forwarded-for, and
 * the rightmost address is the hop the platform appended (a value the client
 * put in front of that is not trusted). cf-connecting-ip is used when
 * Cloudflare is in front of the function. If neither header has an IP
 * literal, every such request shares this bucket so the per-IP cap still applies.
 */
export const UNKNOWN_IP_HASH = '0'.repeat(64);
export const MAX_BODY_CHARS = 8_000;
export const HONEYPOT_FIELD = 'company_url';
export const SUBSCRIBE_OK_MESSAGE = 'Check your inbox to confirm your subscription.';
export const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
export const HASH_RE = /^[0-9a-f]{64}$/;
export const ROLES = ['clinic_owner', 'tech', 'biomed', 'other'] as const;
export type NewsletterRole = (typeof ROLES)[number];
export const SOURCE_SITES = ['repairplanet', 'medicalrepairnetwork'] as const;
export type NewsletterSource = (typeof SOURCE_SITES)[number];

export const DEFAULT_SUBSCRIBE_ORIGINS = [
  'https://repairplanet.net',
  'https://www.repairplanet.net',
  'https://totalservicepro.netlify.app',
  'https://medicalrepairnetwork.com',
  'https://www.medicalrepairnetwork.com',
];

/** Deploy previews and branch deploys of this Netlify site. */
export const NETLIFY_PREVIEW_ORIGIN = /^https:\/\/[a-z0-9-]+--totalservicepro\.netlify\.app$/;

const EMAIL_RE =
  /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const IPV4_RE = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;
const IPV6_RE = /^[0-9a-f:.]{2,64}$/;

export type Env = (key: string) => string | undefined;

export function randomToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export async function sha256Hex(value: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function extraOrigins(raw: string | undefined | null): string[] {
  return String(raw ?? '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, '').toLowerCase())
    .filter((s) => /^https:\/\/[a-z0-9.-]+(?::\d+)?$/.test(s));
}

export function originAllowed(origin: string | null, extras: string[]): boolean {
  if (!origin) return false;
  const value = origin.trim().replace(/\/+$/, '').toLowerCase();
  if (DEFAULT_SUBSCRIBE_ORIGINS.includes(value) || extras.includes(value)) return true;
  return NETLIFY_PREVIEW_ORIGIN.test(value);
}

export function corsHeaders(origin: string): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'content-type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

/**
 * Client IP for the rate-limit bucket.
 * Prefer cf-connecting-ip. Otherwise the rightmost x-forwarded-for address,
 * which is what the Supabase Edge gateway appends. Null when neither is an
 * IP literal; the caller then uses UNKNOWN_IP_HASH.
 */
export function clientIp(headers: Headers): string | null {
  const cf = (headers.get('cf-connecting-ip') || '').trim().toLowerCase();
  if (IPV4_RE.test(cf) || (IPV6_RE.test(cf) && cf.includes(':'))) return cf;
  const xff = headers.get('x-forwarded-for');
  if (!xff) return null;
  const last = xff.split(',').map((part) => part.trim().toLowerCase()).filter(Boolean).pop() || '';
  if (IPV4_RE.test(last) || (IPV6_RE.test(last) && last.includes(':'))) return last;
  return null;
}

const STRIP_RE = /[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

export function cleanName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.normalize('NFKC').replace(STRIP_RE, '').trim();
  if (!text) return null;
  return [...text].slice(0, 120).join('');
}

export function cleanEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.normalize('NFKC').replace(STRIP_RE, '').trim().toLowerCase();
  if (text.length < 6 || text.length > 254 || !EMAIL_RE.test(text)) return null;
  return text;
}

export function cleanRole(value: unknown): NewsletterRole | null {
  if (value == null || value === '') return null;
  if (typeof value !== 'string') return null;
  const text = value.trim().toLowerCase();
  return (ROLES as readonly string[]).includes(text) ? (text as NewsletterRole) : null;
}

export function cleanSource(value: unknown): NewsletterSource | null {
  if (typeof value !== 'string') return null;
  const text = value.trim().toLowerCase();
  return (SOURCE_SITES as readonly string[]).includes(text) ? (text as NewsletterSource) : null;
}

export type SubscribeInput = {
  email: string;
  name: string | null;
  role: NewsletterRole | null;
  sourceSite: NewsletterSource;
  turnstileToken: string;
  honeypot: boolean;
};

export function parseSubscribe(body: Record<string, unknown>): { ok: true; value: SubscribeInput } | { ok: false; field: string } {
  const email = cleanEmail(body.email);
  if (!email) return { ok: false, field: 'email' };
  const sourceSite = cleanSource(body.source_site);
  if (!sourceSite) return { ok: false, field: 'source_site' };
  if (body.role != null && body.role !== '' && cleanRole(body.role) == null) return { ok: false, field: 'role' };
  const token = typeof body.turnstileToken === 'string' ? body.turnstileToken.trim() : '';
  const honeypot = typeof body[HONEYPOT_FIELD] === 'string' && body[HONEYPOT_FIELD].trim() !== '';
  return {
    ok: true,
    value: {
      email,
      name: cleanName(body.name),
      role: cleanRole(body.role),
      sourceSite,
      turnstileToken: token,
      honeypot,
    },
  };
}

export function confirmPair(url: URL): { confirm: string; unsub: string } | null {
  const confirm = url.searchParams.get('c') || '';
  const unsub = url.searchParams.get('u') || '';
  if (!TOKEN_RE.test(confirm) || !TOKEN_RE.test(unsub) || confirm === unsub) return null;
  return { confirm, unsub };
}

export function unsubscribeToken(url: URL): string | null {
  const token = url.searchParams.get('token') || '';
  return TOKEN_RE.test(token) ? token : null;
}
