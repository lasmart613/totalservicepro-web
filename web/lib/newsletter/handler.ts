/**
 * Laser Service Insider edge handlers.
 * subscribe: POST JSON, Turnstile, rate limit, double opt-in.
 * confirm: GET ?c=&u= confirms and sends the welcome mail once.
 * unsubscribe: GET shows a page; POST is the one-click (RFC 8058) action.
 * The HTTP success body for subscribe does not say whether the address
 * was already on the list.
 */

import { withOpsBcc } from '../mail/outgoing-mail.ts';
import {
  CONFIRM_TTL_MS,
  HONEYPOT_FIELD,
  MAX_BODY_CHARS,
  SUBSCRIBE_OK_MESSAGE,
  clientIp,
  confirmPair,
  corsHeaders,
  extraOrigins,
  originAllowed,
  parseSubscribe,
  randomToken,
  sha256Hex,
  unsubscribeToken,
  type Env,
} from './contract.ts';
import {
  DEFAULT_NEWSLETTER_FROM,
  DEFAULT_NEWSLETTER_REPLY_TO,
  POSTAL_ADDRESS,
  buildConfirmMail,
  buildWelcomeMail,
} from './mail.ts';

type Fetch = typeof fetch;

function json(status: number, body: Record<string, unknown>, cors: Record<string, string> | null): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...(cors ?? {}),
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    },
  });
}

function page(status: number, title: string, message: string): Response {
  const html =
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<meta name="referrer" content="no-referrer"><title>${title}</title></head>` +
    `<body style="margin:0;padding:32px 18px;background:#111827;color:#f3e8d8;font-family:Georgia,serif;">` +
    `<main style="max-width:32rem;margin:0 auto;">` +
    `<p style="color:#fbbf24;font-size:14px;letter-spacing:0.04em;">Laser Service Insider</p>` +
    `<h1 style="font-size:28px;font-weight:600;">${title}</h1>` +
    `<p style="line-height:1.5;">${message}</p>` +
    `<p style="margin-top:28px;font-size:13px;color:#9ca3af;">${POSTAL_ADDRESS}</p>` +
    `<p><a style="color:#fbbf24;" href="https://repairplanet.net/newsletter">repairplanet.net/newsletter</a></p>` +
    `</main></body></html>`;
  return new Response(html, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    },
  });
}

function unsubscribePage(token: string | null): Response {
  const action = token ? `?token=${encodeURIComponent(token)}` : '';
  const html =
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<meta name="referrer" content="no-referrer"><title>Unsubscribe</title></head>` +
    `<body style="margin:0;padding:32px 18px;background:#111827;color:#f3e8d8;font-family:Georgia,serif;">` +
    `<main style="max-width:32rem;margin:0 auto;">` +
    `<p style="color:#fbbf24;font-size:14px;">Laser Service Insider</p>` +
    `<h1 style="font-size:28px;font-weight:600;">Unsubscribe</h1>` +
    `<p style="line-height:1.5;">This stops the weekly Laser Service Insider email. It does not close a RepairPlanet account.</p>` +
    (token
      ? `<form method="POST" action="${action}"><button type="submit" style="margin-top:18px;background:#fbbf24;color:#111827;border:0;border-radius:8px;padding:10px 16px;font-weight:700;">Unsubscribe</button></form>`
      : `<p>This unsubscribe link is not valid.</p>`) +
    `<p style="margin-top:28px;font-size:13px;color:#9ca3af;">${POSTAL_ADDRESS}</p>` +
    `</main></body></html>`;
  return new Response(html, {
    status: token ? 200 : 400,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    },
  });
}

async function rpc(env: Env, fx: Fetch, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const url = env('SUPABASE_URL');
  const key = env('SUPABASE_SERVICE_ROLE_KEY');
  if (!url || !key) throw new Error('not configured');
  const response = await fx(`${url.replace(/\/$/, '')}/rest/v1/rpc/${name}`, {
    method: 'POST',
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(args),
  });
  if (!response.ok) throw new Error(`rpc ${name} ${response.status}`);
  const payload = (await response.json()) as unknown;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error(`rpc ${name} bad payload`);
  return payload as Record<string, unknown>;
}

async function turnstileOk(env: Env, fx: Fetch, token: string, ip: string | null): Promise<'ok' | 'no-secret' | 'fail'> {
  const secret = env('TURNSTILE_SECRET_KEY') || '';
  if (!secret) return 'no-secret';
  if (!token || token.length > 2048) return 'fail';
  const form = new URLSearchParams({ secret, response: token });
  if (ip) form.set('remoteip', ip);
  try {
    const response = await fx('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return 'fail';
    const payload = (await response.json()) as { success?: unknown };
    return payload.success === true ? 'ok' : 'fail';
  } catch {
    return 'fail';
  }
}

function linkBase(env: Env): string {
  return (env('NEWSLETTER_PUBLIC_BASE') || 'https://yljztfajyvjzqikxdddf.supabase.co/functions/v1').replace(/\/$/, '');
}

function fromAddress(env: Env): string {
  return env('NEWSLETTER_FROM') || env('NOTIFY_FROM_EMAIL') || env('RESEND_FROM') || DEFAULT_NEWSLETTER_FROM;
}

async function sendMail(
  env: Env,
  fx: Fetch,
  message: Record<string, unknown>,
  idempotencyKey: string,
): Promise<boolean> {
  const apiKey = env('RESEND_API_KEY') || '';
  if (!apiKey) return false;
  const response = await fx('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': idempotencyKey,
    },
    body: JSON.stringify(withOpsBcc(message, { APP_MAIL_BCC: env('APP_MAIL_BCC') })),
  });
  if (!response.ok) console.error('newsletter mail', response.status);
  return response.ok;
}

function authHeaders(apiKey: string): Record<string, string> {
  return { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' };
}

/** Resend calls audiences "segments" now. RESEND_NEWSLETTER_AUDIENCE_ID is that segment id. */
async function addToAudience(env: Env, fx: Fetch, email: string, name: string | null): Promise<string | null> {
  const apiKey = env('RESEND_API_KEY') || '';
  const segment = env('RESEND_NEWSLETTER_AUDIENCE_ID') || '';
  if (!apiKey || !segment) return null;
  const headers = authHeaders(apiKey);
  const first = name ? name.split(/\s+/)[0].slice(0, 80) : undefined;
  let contactId: string | null = null;
  try {
    const created = await fx('https://api.resend.com/contacts', {
      method: 'POST',
      headers,
      body: JSON.stringify({ email, first_name: first, unsubscribed: false }),
    });
    if (created.ok) {
      const payload = (await created.json()) as { id?: unknown };
      if (typeof payload.id === 'string' && payload.id.length >= 8) contactId = payload.id;
    } else if (created.status !== 409) {
      console.error('newsletter contact', created.status);
    }
    const who = encodeURIComponent(email);
    const segmentUrl = `https://api.resend.com/contacts/${who}/segments/${encodeURIComponent(segment)}`;
    const added = await fx(segmentUrl, { method: 'POST', headers });
    if (!added.ok && added.status !== 409) {
      console.error('newsletter segment', added.status);
      return null;
    }
    await fx(`https://api.resend.com/contacts/${who}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ unsubscribed: false, first_name: first }),
    });
  } catch (err) {
    console.error('newsletter audience', err instanceof Error ? err.message : 'error');
  }
  return contactId;
}

async function removeFromAudience(env: Env, fx: Fetch, email: string): Promise<void> {
  const apiKey = env('RESEND_API_KEY') || '';
  const segment = env('RESEND_NEWSLETTER_AUDIENCE_ID') || '';
  if (!apiKey) return;
  const headers = authHeaders(apiKey);
  const who = encodeURIComponent(email);
  try {
    const updated = await fx(`https://api.resend.com/contacts/${who}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ unsubscribed: true }),
    });
    if (!updated.ok) console.error('newsletter unsubscribe contact', updated.status);
    if (segment) {
      const removed = await fx(`https://api.resend.com/contacts/${who}/segments/${encodeURIComponent(segment)}`, {
        method: 'DELETE',
        headers,
      });
      if (!removed.ok && removed.status !== 404) console.error('newsletter unsubscribe segment', removed.status);
    }
  } catch (err) {
    console.error('newsletter unsubscribe', err instanceof Error ? err.message : 'error');
  }
}

export async function handleSubscribe(req: Request, env: Env, fx: Fetch = fetch): Promise<Response> {
  const origin = req.headers.get('origin');
  const allowed = originAllowed(origin, extraOrigins(env('NEWSLETTER_ALLOWED_ORIGINS')));
  const cors = allowed && origin ? corsHeaders(origin) : null;
  if (!cors) return json(403, { ok: false, error: 'origin not allowed' }, null);
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (req.method !== 'POST') return json(405, { ok: false, error: 'method not allowed' }, cors);

  const declared = Number(req.headers.get('content-length') || '0');
  if (declared > MAX_BODY_CHARS) return json(413, { ok: false, error: 'Too much data.' }, cors);
  const raw = await req.text();
  if (raw.length > MAX_BODY_CHARS) return json(413, { ok: false, error: 'Too much data.' }, cors);
  let body: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('shape');
    body = parsed as Record<string, unknown>;
  } catch {
    return json(400, { ok: false, error: 'Invalid request.' }, cors);
  }

  const input = parseSubscribe(body);
  if (!input.ok) return json(400, { ok: false, error: 'Please check the form and try again.', field: input.field }, cors);

  const ip = clientIp(req.headers);
  const turnstile = await turnstileOk(env, fx, input.value.turnstileToken, ip);
  if (turnstile === 'no-secret') return json(503, { ok: false, error: 'Newsletter signup is not open yet.' }, cors);
  if (turnstile === 'fail') {
    return json(400, { ok: false, error: 'Please complete the verification check.', turnstile: true }, cors);
  }
  if (input.value.honeypot || body[HONEYPOT_FIELD]) {
    return json(200, { ok: true, message: SUBSCRIBE_OK_MESSAGE }, cors);
  }

  const confirm = randomToken();
  const unsub = randomToken();
  const confirmHash = await sha256Hex(confirm);
  const unsubHash = await sha256Hex(unsub);
  const ipHash = ip ? await sha256Hex(ip) : null;
  const ua = (req.headers.get('user-agent') || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 400);

  let result: Record<string, unknown>;
  try {
    result = await rpc(env, fx, 'newsletter_subscribe', {
      p_email: input.value.email,
      p_name: input.value.name,
      p_role: input.value.role,
      p_source_site: input.value.sourceSite,
      p_confirm_hash: confirmHash,
      p_unsubscribe_hash: unsubHash,
      p_confirm_expires_at: new Date(Date.now() + CONFIRM_TTL_MS).toISOString(),
      p_ip_hash: ipHash,
      p_consent_ip: ip,
      p_consent_user_agent: ua || null,
    });
  } catch (err) {
    console.error('newsletter subscribe', err instanceof Error ? err.message : 'error');
    return json(503, { ok: false, error: 'Newsletter signup is not available right now.' }, cors);
  }

  if (result.ok !== true) {
    if (result.reason === 'rate_limited') {
      return json(429, { ok: false, error: 'Please wait a few minutes and try again.' }, cors);
    }
    return json(400, { ok: false, error: 'Please check the form and try again.' }, cors);
  }

  if (result.action === 'confirm') {
    const base = linkBase(env);
    const confirmUrl = `${base}/newsletter-confirm?c=${encodeURIComponent(confirm)}&u=${encodeURIComponent(unsub)}`;
    const unsubscribeUrl = `${base}/newsletter-unsubscribe?token=${encodeURIComponent(unsub)}`;
    const mail = buildConfirmMail({ confirmUrl, unsubscribeUrl, name: input.value.name });
    const sent = await sendMail(
      env,
      fx,
      {
        from: fromAddress(env),
        to: [input.value.email],
        reply_to: env('NEWSLETTER_REPLY_TO') || DEFAULT_NEWSLETTER_REPLY_TO,
        ...mail,
      },
      `newsletter-confirm/${confirmHash}`,
    );
    if (!sent) return json(503, { ok: false, error: 'Could not send the confirmation email. Try again.' }, cors);
  }

  return json(200, { ok: true, message: SUBSCRIBE_OK_MESSAGE }, cors);
}

export async function handleConfirm(req: Request, env: Env, fx: Fetch = fetch): Promise<Response> {
  if (req.method !== 'GET') return page(405, 'Not available', 'Open the confirmation link from the email.');
  const pair = confirmPair(new URL(req.url));
  if (!pair) return page(400, 'Link not valid', 'This confirmation link is not valid. Subscribe again from the newsletter page.');

  let result: Record<string, unknown>;
  try {
    result = await rpc(env, fx, 'newsletter_confirm', {
      p_confirm_hash: await sha256Hex(pair.confirm),
      p_unsubscribe_hash: await sha256Hex(pair.unsub),
    });
  } catch (err) {
    console.error('newsletter confirm', err instanceof Error ? err.message : 'error');
    return page(503, 'Try again', 'Confirmation is not available right now.');
  }

  if (result.ok !== true) {
    if (result.reason === 'expired') {
      return page(400, 'Link expired', 'This confirmation link has expired. Subscribe again and we will send a new one.');
    }
    if (result.reason === 'unsubscribed') {
      return page(400, 'Unsubscribed', 'This address is unsubscribed. Subscribe again from the newsletter page if you want the email.');
    }
    return page(400, 'Link not valid', 'This confirmation link is not valid. Subscribe again from the newsletter page.');
  }

  const email = typeof result.email === 'string' ? result.email : '';
  const name = typeof result.name === 'string' ? result.name : null;
  const id = typeof result.id === 'string' ? result.id : '';
  const already = result.already === true;
  let contactId = typeof result.resend_contact_id === 'string' ? result.resend_contact_id : '';

  if (email && !contactId) {
    const created = await addToAudience(env, fx, email, name);
    if (created && id) {
      contactId = created;
      try {
        await rpc(env, fx, 'newsletter_set_resend_contact', { p_id: id, p_contact_id: created });
      } catch (err) {
        console.error('newsletter contact id', err instanceof Error ? err.message : 'error');
      }
    }
  }

  if (!already && email) {
    const unsubscribeUrl = `${linkBase(env)}/newsletter-unsubscribe?token=${encodeURIComponent(pair.unsub)}`;
    const mail = buildWelcomeMail({ unsubscribeUrl, name });
    await sendMail(
      env,
      fx,
      {
        from: fromAddress(env),
        to: [email],
        reply_to: env('NEWSLETTER_REPLY_TO') || DEFAULT_NEWSLETTER_REPLY_TO,
        ...mail,
      },
      `newsletter-welcome/${id || (await sha256Hex(pair.confirm))}`,
    );
  }

  return page(200, 'You are confirmed', 'The weekly Laser Service Insider email will go to the address you confirmed.');
}

function isOneClick(raw: string): boolean {
  return /(?:^|[?&])List-Unsubscribe=One-Click(?:&|$)/i.test(raw.replace(/\+/g, ' '));
}

export async function handleUnsubscribe(req: Request, env: Env, fx: Fetch = fetch): Promise<Response> {
  const url = new URL(req.url);
  const token = unsubscribeToken(url);
  if (req.method === 'GET' || req.method === 'HEAD') {
    if (req.method === 'HEAD') return new Response(null, { status: token ? 200 : 400 });
    return unsubscribePage(token);
  }
  if (req.method !== 'POST') return page(405, 'Not available', 'Use the unsubscribe button.');
  if (!token) {
    return isOneClick(await req.text())
      ? new Response(null, { status: 400 })
      : page(400, 'Link not valid', 'This unsubscribe link is not valid.');
  }

  const raw = await req.text();
  if (raw.length > 2_000) {
    return new Response(null, { status: 413 });
  }
  const oneClick = isOneClick(raw);
  let result: Record<string, unknown>;
  try {
    result = await rpc(env, fx, 'newsletter_unsubscribe', {
      p_unsubscribe_hash: await sha256Hex(token),
    });
  } catch (err) {
    console.error('newsletter unsubscribe', err instanceof Error ? err.message : 'error');
    return oneClick ? new Response(null, { status: 503 }) : page(503, 'Try again', 'Unsubscribe is not available right now.');
  }
  if (result.ok !== true) {
    return oneClick ? new Response(null, { status: 400 }) : page(400, 'Link not valid', 'This unsubscribe link is not valid.');
  }
  if (typeof result.email === 'string') await removeFromAudience(env, fx, result.email);
  if (oneClick) return new Response(null, { status: 200 });
  return page(200, 'You are unsubscribed', 'You will not get further Laser Service Insider emails at that address.');
}
