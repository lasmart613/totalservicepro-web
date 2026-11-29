/**
 * CORS and source for POST /api/product-issues.
 *
 * Only an exact allowlist (plus deploy-preview hosts for the Medical Repair
 * Network Netlify site) receives Access-Control-Allow-Origin. The request
 * Origin is never copied through for any other host. Credentialed requests
 * are not allowed: no Access-Control-Allow-Credentials, and Allow-Headers is
 * Content-Type only.
 *
 * The stored source is derived from that Origin. A client `source` field is
 * accepted only when it is on the allowlist, and it cannot override Origin.
 */

export const PRODUCT_ISSUE_SOURCES = ['repairplanet', 'medicalrepairnetwork'] as const;
export type ProductIssueSource = (typeof PRODUCT_ISSUE_SOURCES)[number];
export const PRODUCT_ISSUE_SOURCE_DEFAULT: ProductIssueSource = 'repairplanet';

/** Exact browser origins. No trailing slash, path, port, or wildcard. */
export const PRODUCT_ISSUE_EXACT_ORIGINS = [
  'https://medicalrepairnetwork.com',
  'https://www.medicalrepairnetwork.com',
  'https://newsletter-preview--medicalrepairnetwork.netlify.app',
] as const;

export const PRODUCT_ISSUE_CORS_ALLOW_METHODS = 'POST, OPTIONS';
export const PRODUCT_ISSUE_CORS_ALLOW_HEADERS = 'Content-Type';

/**
 * https://<prefix>--medicalrepairnetwork.netlify.app
 * Prefix is one DNS label piece: 1–39 chars, alphanumeric ends, hyphens only
 * in the middle. The full left label (`prefix--medicalrepairnetwork`) stays
 * within 63 characters. Dots, userinfo, ports, paths, and extra suffixes fail.
 */
const PREVIEW_PREFIX = '[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?';
export const PRODUCT_ISSUE_PREVIEW_ORIGIN_RE = new RegExp(
  `^https://${PREVIEW_PREFIX}--medicalrepairnetwork\\.netlify\\.app$`
);

const EXACT_ORIGINS = new Set<string>(PRODUCT_ISSUE_EXACT_ORIGINS);

/** scheme://host[:port] only. Lowercased. Rejects paths, userinfo, and "null". */
const ORIGIN_RE = /^https?:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?$/;

export function normalizeProductIssueOrigin(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const origin = value.trim().toLowerCase();
  if (!origin || origin === 'null' || origin.length > 200) return null;
  if (!ORIGIN_RE.test(origin)) return null;
  return origin;
}

export function isAllowedProductIssueOrigin(value: unknown): boolean {
  const origin = normalizeProductIssueOrigin(value);
  if (!origin || !origin.startsWith('https://')) return false;
  if (EXACT_ORIGINS.has(origin)) return true;
  return PRODUCT_ISSUE_PREVIEW_ORIGIN_RE.test(origin);
}

/**
 * CORS headers for an allowlisted Origin, or null when the response must not
 * advertise cross-origin access (same-origin, missing Origin, or anyone else).
 * Vary is not decided here. Every product-issues response adds it separately.
 */
export function productIssueCorsHeaders(originHeader: unknown): Record<string, string> | null {
  const origin = normalizeProductIssueOrigin(originHeader);
  if (!origin || !isAllowedProductIssueOrigin(origin)) return null;
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': PRODUCT_ISSUE_CORS_ALLOW_METHODS,
    'Access-Control-Allow-Headers': PRODUCT_ISSUE_CORS_ALLOW_HEADERS,
    'Access-Control-Max-Age': '600',
  };
}

/**
 * Append Origin to a Vary list. Keeps tokens already there, including `*`,
 * and does not add Origin twice. A shared cache must not reuse a deny for
 * an allowlisted origin.
 */
export function productIssueVaryHeader(existing: string | null | undefined): string {
  const tokens = String(existing ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  if (tokens.some((token) => token === '*' || token.toLowerCase() === 'origin')) {
    return tokens.join(', ');
  }
  tokens.push('Origin');
  return tokens.join(', ');
}

/** Preflight. Disallowed origins get 204 with no Access-Control-Allow-Origin, and still Vary. */
export function productIssuePreflight(originHeader: unknown): {
  status: 204;
  headers: Record<string, string>;
} {
  const headers = { ...(productIssueCorsHeaders(originHeader) ?? {}) };
  headers.Vary = productIssueVaryHeader(headers.Vary);
  return { status: 204, headers };
}

function firstHeader(value: string | null | undefined): string {
  return String(value || '').split(',')[0].trim();
}

/**
 * Public origin of this request, for the same-origin check. Prefers the
 * proxy host so a platform-internal URL is not treated as the site origin.
 */
export function productIssueRequestOrigin(input: {
  forwardedHost?: string | null;
  host?: string | null;
  forwardedProto?: string | null;
  fallbackOrigin?: string | null;
}): string | null {
  const host = firstHeader(input.forwardedHost) || firstHeader(input.host);
  if (!host || /[\s/\\]/.test(host)) return normalizeProductIssueOrigin(input.fallbackOrigin);
  const forwarded = firstHeader(input.forwardedProto).toLowerCase();
  if (forwarded === 'http' || forwarded === 'https') {
    return normalizeProductIssueOrigin(`${forwarded}://${host}`);
  }
  const fallback = normalizeProductIssueOrigin(input.fallbackOrigin);
  if (fallback) {
    try {
      if (new URL(fallback).host.toLowerCase() === host.toLowerCase()) return fallback;
    } catch {
      /* ignore a malformed fallback */
    }
  }
  const proto = /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host) ? 'http' : 'https';
  return normalizeProductIssueOrigin(`${proto}://${host}`);
}

export function classifyProductIssueRequest(opts: {
  originHeader: unknown;
  requestOrigin: string | null;
}): {
  corsHeaders: Record<string, string> | null;
  crossOrigin: boolean;
  source: ProductIssueSource;
  sourceOrigin: string | null;
} {
  const origin = normalizeProductIssueOrigin(opts.originHeader);
  const self = normalizeProductIssueOrigin(opts.requestOrigin);
  const allowed = isAllowedProductIssueOrigin(origin);
  return {
    corsHeaders: productIssueCorsHeaders(origin),
    crossOrigin: origin != null && origin !== self,
    source: allowed ? 'medicalrepairnetwork' : PRODUCT_ISSUE_SOURCE_DEFAULT,
    sourceOrigin: allowed ? origin : null,
  };
}

/**
 * Optional JSON `source`. Blank is fine. Anything outside the allowlist is
 * rejected. The caller still records classifyProductIssueRequest().source.
 */
export function parseProductIssueSource(value: unknown): { ok: true } | { ok: false; error: string } {
  if (value == null || value === '') return { ok: true };
  if (typeof value !== 'string') return { ok: false, error: 'Source is not recognized.' };
  const raw = value.trim().toLowerCase();
  if (!raw) return { ok: true };
  if ((PRODUCT_ISSUE_SOURCES as readonly string[]).includes(raw)) return { ok: true };
  return { ok: false, error: 'Source is not recognized.' };
}

/** Origin wins. A valid client source cannot relabel the report. */
export function deriveProductIssueSource(
  originHeader: unknown,
  submittedSource?: unknown
): { ok: true; source: ProductIssueSource } | { ok: false; error: string } {
  const parsed = parseProductIssueSource(submittedSource);
  if (!parsed.ok) return parsed;
  const source = isAllowedProductIssueOrigin(originHeader)
    ? 'medicalrepairnetwork'
    : PRODUCT_ISSUE_SOURCE_DEFAULT;
  return { ok: true, source };
}

export function productIssueSourceDetail(
  source: string | null | undefined,
  origin: string | null | undefined
): string {
  const name = source === 'medicalrepairnetwork' ? 'medicalrepairnetwork' : PRODUCT_ISSUE_SOURCE_DEFAULT;
  if (name === 'medicalrepairnetwork' && origin && isAllowedProductIssueOrigin(origin)) {
    return `${name} (${normalizeProductIssueOrigin(origin)})`;
  }
  return name;
}

type DbError = { code?: string; message?: string; details?: string } | null | undefined;

/** True only when Postgres or PostgREST says the source column is not there yet. */
export function isMissingProductIssueSourceColumn(error: DbError): boolean {
  if (!error) return false;
  const message = `${error.message || ''} ${error.details || ''}`;
  const named =
    message.match(/Could not find the '([^']+)' column/i)?.[1] ||
    message.match(/column "([^"]+)"/i)?.[1] ||
    null;
  if (named) return named === 'source';
  const code = String(error.code || '');
  if (code !== '42703' && code !== 'PGRST204') return false;
  return /\bsource\b/i.test(message);
}
