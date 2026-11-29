/**
 * Every outgoing Resend message goes through this module.
 *
 * APP_MAIL_BCC adds a blind copy for development and ops. Unset uses
 * DEFAULT_OPS_BCC_EMAIL. Set the variable to another address to change it,
 * or to empty, off, false, 0, none, or disabled to stop the copy.
 * The address is only added as bcc. It is never written into to or cc.
 *
 * Do not log the message body or the API key from here.
 */

export const DEFAULT_OPS_BCC_EMAIL = 'FieldServiceTotalService@gmail.com';

const MAILBOX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DISABLED = /^(0|off|false|none|disabled)$/i;

type EnvLike = {
  APP_MAIL_BCC?: string | undefined;
  [key: string]: string | undefined;
};

export type ResendFetch = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  }
) => Promise<Response>;

function processEnv(): EnvLike | undefined {
  const proc = (globalThis as { process?: { env?: EnvLike } }).process;
  return proc?.env;
}

function mailboxList(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(mailboxList);
  const text = String(value ?? '').trim();
  if (!text) return [];
  return text.split(/[,;\s]+/).map((part) => part.trim()).filter(Boolean);
}

function bareMailbox(value: string): string {
  const wrapped = value.match(/<([^>]+)>/);
  return (wrapped ? wrapped[1] : value).trim().toLowerCase();
}

/** Ops blind-copy address, or null when the copy is turned off. */
export function opsBccAddress(env?: EnvLike): string | null {
  const source = env ?? processEnv();
  const raw = source?.APP_MAIL_BCC;
  if (raw == null) return DEFAULT_OPS_BCC_EMAIL;
  const trimmed = String(raw).trim();
  if (!trimmed || DISABLED.test(trimmed)) return null;
  if (!MAILBOX.test(trimmed)) return null;
  return trimmed;
}

/**
 * Copy of a Resend payload with the ops address on bcc when it is not
 * already a recipient. to, cc, from, and reply_to are left as given.
 */
export function withOpsBcc<T extends Record<string, unknown>>(message: T, env?: EnvLike): T {
  const bcc = opsBccAddress(env);
  if (!bcc) return message;
  const already = new Set(
    [...mailboxList(message.to), ...mailboxList(message.cc), ...mailboxList(message.bcc)].map(bareMailbox)
  );
  if (already.has(bcc.toLowerCase())) return message;
  const prior = mailboxList(message.bcc);
  return { ...message, bcc: [...prior, bcc] };
}

const RESEND_API = 'https://api.resend.com';

function resendHeaders(apiKey: string, idempotencyKey?: string): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
  };
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  return headers;
}

/** POST one message to Resend. The ops bcc is applied here. */
export async function postResendEmail(opts: {
  apiKey: string;
  message: Record<string, unknown>;
  fetchImpl?: ResendFetch;
  signal?: AbortSignal;
  env?: EnvLike;
  /** Same key and payload returns the original Resend response for 24 hours. */
  idempotencyKey?: string;
}): Promise<Response> {
  const fetchImpl = opts.fetchImpl ?? (globalThis.fetch as ResendFetch);
  const message = withOpsBcc(opts.message, opts.env);
  return fetchImpl(`${RESEND_API}/emails`, {
    method: 'POST',
    headers: resendHeaders(opts.apiKey, opts.idempotencyKey),
    body: JSON.stringify(message),
    signal: opts.signal,
  });
}

/**
 * Create or refresh a contact and add it to a segment (Resend's replacement
 * for an audience). ok is false when the segment add does not succeed.
 */
export async function addResendContactToSegment(opts: {
  apiKey: string;
  email: string;
  segmentId: string;
  firstName?: string | null;
  fetchImpl?: ResendFetch;
}): Promise<{ ok: boolean; contactId: string | null }> {
  const fetchImpl = opts.fetchImpl ?? (globalThis.fetch as ResendFetch);
  const headers = resendHeaders(opts.apiKey);
  const first = opts.firstName ? opts.firstName.split(/\s+/)[0].slice(0, 80) : undefined;
  const who = encodeURIComponent(opts.email);
  let contactId: string | null = null;
  try {
    const created = await fetchImpl(`${RESEND_API}/contacts`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ email: opts.email, first_name: first, unsubscribed: false }),
    });
    if (created.ok) {
      const payload = (await created.json()) as { id?: unknown };
      if (typeof payload.id === 'string' && payload.id.length >= 8) contactId = payload.id;
    } else if (created.status !== 409) {
      console.error('resend contact', created.status);
    }
    const added = await fetchImpl(`${RESEND_API}/contacts/${who}/segments/${encodeURIComponent(opts.segmentId)}`, {
      method: 'POST',
      headers,
    });
    if (!added.ok && added.status !== 409) {
      console.error('resend segment', added.status);
      return { ok: false, contactId };
    }
    await fetchImpl(`${RESEND_API}/contacts/${who}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ unsubscribed: false, first_name: first }),
    });
    return { ok: true, contactId };
  } catch (err) {
    console.error('resend audience', err instanceof Error ? err.message : 'error');
    return { ok: false, contactId };
  }
}

/** Mark a contact unsubscribed and remove it from the newsletter segment. */
export async function unsubscribeResendContact(opts: {
  apiKey: string;
  email: string;
  segmentId?: string | null;
  fetchImpl?: ResendFetch;
}): Promise<void> {
  const fetchImpl = opts.fetchImpl ?? (globalThis.fetch as ResendFetch);
  const headers = resendHeaders(opts.apiKey);
  const who = encodeURIComponent(opts.email);
  try {
    const updated = await fetchImpl(`${RESEND_API}/contacts/${who}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ unsubscribed: true }),
    });
    if (!updated.ok) console.error('resend unsubscribe contact', updated.status);
    if (opts.segmentId) {
      const removed = await fetchImpl(`${RESEND_API}/contacts/${who}/segments/${encodeURIComponent(opts.segmentId)}`, {
        method: 'DELETE',
        headers,
      });
      if (!removed.ok && removed.status !== 404) console.error('resend unsubscribe segment', removed.status);
    }
  } catch (err) {
    console.error('resend unsubscribe', err instanceof Error ? err.message : 'error');
  }
}
