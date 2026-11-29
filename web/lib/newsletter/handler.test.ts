import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { sha256Hex } from './contract.ts';
import { handleConfirm, handleSubscribe, handleUnsubscribe } from './handler.ts';
import { POSTAL_ADDRESS, RESEND_UNSUBSCRIBE_PLACEHOLDER } from './mail.ts';
import { SUBSCRIBE_PAD_MS, UNKNOWN_IP_HASH, subscribePadTarget } from './contract.ts';
import { WELCOME_HTML, WELCOME_TEXT } from './welcome-template.ts';

const ORIGIN = 'https://repairplanet.net';
const EMAIL = 'ada@example.com';

type Call = { url: string; method: string; body: unknown; headers: Record<string, string> };

function env(extra: Record<string, string> = {}) {
  const values: Record<string, string> = {
    SUPABASE_URL: 'http://supa.test',
    SUPABASE_SERVICE_ROLE_KEY: 'service',
    TURNSTILE_SECRET_KEY: 'turnstile-secret',
    RESEND_API_KEY: 'resend-test',
    RESEND_NEWSLETTER_AUDIENCE_ID: 'aud_test_segment',
    APP_MAIL_BCC: 'off',
    ...extra,
  };
  return (key: string) => values[key];
}

function stub(reply: (call: Call) => unknown, calls: Call[] = []) {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method || 'GET';
    const headers = Object.fromEntries(
      Object.entries((init?.headers || {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), String(v)]),
    );
    let body: unknown = null;
    if (typeof init?.body === 'string') {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    } else if (init?.body instanceof URLSearchParams) {
      body = Object.fromEntries(init.body);
    }
    const call = { url, method, body, headers };
    calls.push(call);
    const result = reply(call);
    if (result === 'throw') throw new Error('network down');
    if (result instanceof Response) return result;
    const status = typeof result === 'object' && result && 'status' in result ? Number((result as { status: number }).status) : 200;
    const payload = typeof result === 'object' && result && 'json' in result ? (result as { json: unknown }).json : result;
    return new Response(payload == null ? '' : JSON.stringify(payload), { status });
  }) as typeof fetch;
}

function post(body: unknown, origin: string | null = ORIGIN, headers: Record<string, string> = {}) {
  const h: Record<string, string> = { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.9', ...headers };
  if (origin) h.origin = origin;
  return new Request('https://fn.test/newsletter-subscribe', {
    method: 'POST',
    headers: h,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

const FORM = { email: 'Ada@Example.com', name: 'Ada Lovelace', role: 'tech', source_site: 'repairplanet', turnstileToken: 'tok' };

function rpcName(url: string): string {
  return url.split('/rpc/')[1] || '';
}

test('subscribe rejects an origin that is not on the allowlist', async () => {
  const calls: Call[] = [];
  const response = await handleSubscribe(post(FORM, 'https://evil.example'), env(), stub(() => ({ success: true }), calls));
  assert.equal(response.status, 403);
  assert.equal(response.headers.get('access-control-allow-origin'), null);
  assert.equal(calls.length, 0);
});

test('subscribe allows repairplanet, medicalrepairnetwork, and Netlify previews', async () => {
  for (const origin of [
    'https://www.repairplanet.net',
    'https://medicalrepairnetwork.com',
    'https://www.medicalrepairnetwork.com',
    'https://deploy-preview-12--totalservicepro.netlify.app',
  ]) {
    const response = await handleSubscribe(
      post({ ...FORM, turnstileToken: '' }, origin),
      env(),
      stub((call) => (call.url.includes('turnstile') ? { success: true } : { ok: true, action: 'noop' })),
    );
    assert.equal(response.headers.get('access-control-allow-origin'), origin, origin);
    assert.notEqual(response.status, 403, origin);
  }
});

test('Turnstile failure, network error, and a missing secret never touch the database', async () => {
  const calls: Call[] = [];
  const failed = await handleSubscribe(post(FORM), env(), stub(() => ({ success: false }), calls));
  assert.equal(failed.status, 400);
  assert.equal((await failed.json()).turnstile, true);
  assert.equal(calls.some((call) => call.url.includes('/rpc/')), false);

  calls.length = 0;
  const down = await handleSubscribe(post(FORM), env(), stub(() => 'throw', calls));
  assert.equal(down.status, 400);
  assert.equal((await down.json()).turnstile, true);

  calls.length = 0;
  const closed = await handleSubscribe(post(FORM), env({ TURNSTILE_SECRET_KEY: '' }), stub(() => ({ success: true }), calls));
  assert.equal(closed.status, 503);
  assert.equal(calls.length, 0);
});

test('a rate limit is 429 and does not send mail', async () => {
  const calls: Call[] = [];
  const response = await handleSubscribe(
    post(FORM),
    env(),
    stub((call) => {
      if (call.url.includes('turnstile')) return { success: true };
      if (call.url.includes('/rpc/')) return { ok: false, reason: 'rate_limited' };
      return { id: 'should-not-send' };
    }, calls),
  );
  assert.equal(response.status, 429);
  assert.equal(calls.some((call) => call.url.includes('api.resend.com')), false);
});

test('a new signup and an already-confirmed signup return the same body', async () => {
  const seen: Record<string, unknown>[] = [];
  async function run(action: 'confirm' | 'noop') {
    const calls: Call[] = [];
    const response = await handleSubscribe(
      post(FORM),
      env(),
      stub((call) => {
        if (call.url.includes('turnstile')) return { success: true };
        if (rpcName(call.url) === 'newsletter_subscribe') return { ok: true, action };
        return { id: 'em_1' };
      }, calls),
    );
    seen.push({ status: response.status, body: await response.json(), mailed: calls.some((call) => call.url.includes('/emails')) });
    return calls;
  }
  const created = await run('confirm');
  const existing = await run('noop');
  assert.deepEqual(seen[0].body, seen[1].body);
  assert.equal(seen[0].status, 200);
  assert.equal(seen[0].mailed, true);
  assert.equal(seen[1].mailed, false);
  const mail = created.find((call) => call.url.includes('/emails'));
  const message = mail?.body as {
    subject: string;
    html: string;
    text: string;
    headers: Record<string, string>;
    to: string[];
    reply_to: string;
  };
  assert.equal(message.to[0], EMAIL);
  assert.equal(message.reply_to, 'contact@medicalrepairnetwork.com');
  assert.equal(message.subject, 'Confirm your Laser Service Insider email');
  assert.doesNotMatch(message.html, /PLACEHOLDER|{{{RESEND_UNSUBSCRIBE_URL}}}/);
  assert.match(message.html, new RegExp(POSTAL_ADDRESS.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(message.text, new RegExp(POSTAL_ADDRESS.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(message.headers['List-Unsubscribe'], /^<https:\/\/.+\/newsletter-unsubscribe\?token=/);
  assert.equal(message.headers['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');
  assert.equal(mail?.headers['idempotency-key']?.startsWith('newsletter-confirm/'), true);
  const rpc = created.find((call) => rpcName(call.url) === 'newsletter_subscribe');
  const args = rpc?.body as { p_email: string; p_confirm_hash: string; p_ip_hash: string; p_consent_ip: string };
  assert.equal(args.p_email, EMAIL);
  assert.equal(args.p_consent_ip, '203.0.113.9');
  assert.equal(args.p_ip_hash, await sha256Hex('203.0.113.9'));
  const confirmUrl = message.html.match(/https:\/\/[^"]+newsletter-confirm[^"]+/)?.[0];
  assert.ok(confirmUrl);
  const parsed = new URL(confirmUrl.replace(/&amp;/g, '&'));
  assert.equal(args.p_confirm_hash, await sha256Hex(parsed.searchParams.get('c') || ''));
});

test('confirm rejects an expired token and does not mail or touch Resend contacts', async () => {
  const calls: Call[] = [];
  const token = 'a'.repeat(43);
  const response = await handleConfirm(
    new Request(`https://fn.test/newsletter-confirm?c=${token}&u=${'b'.repeat(43)}`),
    env(),
    stub((call) => {
      if (rpcName(call.url) === 'newsletter_confirm') return { ok: false, reason: 'expired' };
      return { id: 'nope' };
    }, calls),
  );
  assert.equal(response.status, 400);
  assert.match(await response.text(), /expired/i);
  assert.equal(calls.some((call) => call.url.includes('api.resend.com')), false);
});

test('the first confirm sends one welcome and the second confirm does not', async () => {
  const tokenC = 'c'.repeat(43);
  const tokenU = 'd'.repeat(43);
  const request = () => new Request(`https://fn.test/newsletter-confirm?c=${tokenC}&u=${tokenU}`);
  let phase: 'first' | 'second' = 'first';
  const calls: Call[] = [];
  const fx = stub((call) => {
    if (rpcName(call.url) === 'newsletter_confirm') {
      return phase === 'first'
        ? { ok: true, already: false, id: '11111111-1111-1111-1111-111111111111', email: EMAIL, name: 'Ada', resend_contact_id: null, welcome_sent_at: null, audience_synced: false }
        : { ok: true, already: true, id: '11111111-1111-1111-1111-111111111111', email: EMAIL, name: 'Ada', resend_contact_id: 'contact_1', welcome_sent_at: '2026-11-29T00:00:00Z', audience_synced: true };
    }
    if (rpcName(call.url) === 'newsletter_set_resend_contact') return { ok: true };
    if (call.url === 'https://api.resend.com/contacts') return { id: 'contact_1' };
    return { id: 'ok' };
  }, calls);

  const first = await handleConfirm(request(), env(), fx);
  assert.equal(first.status, 200);
  const firstHtml = await first.text();
  assert.match(firstHtml, /confirmed/i);
  assert.equal(firstHtml.includes(EMAIL), false);
  const welcome = calls.filter((call) => call.url.includes('/emails'));
  assert.equal(welcome.length, 1);
  const message = welcome[0].body as {
    html: string;
    text: string;
    headers: Record<string, string>;
    subject: string;
    reply_to: string;
  };
  assert.equal(message.subject, 'Welcome to Laser Service Insider');
  assert.equal(message.reply_to, 'contact@medicalrepairnetwork.com');
  assert.match(message.html, /Thanks for confirming/);
  assert.match(message.html, /Fault fix of the week/);
  assert.match(message.html, new RegExp(POSTAL_ADDRESS.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(message.html.includes(RESEND_UNSUBSCRIBE_PLACEHOLDER), false);
  assert.match(message.text, /Larry Smart, Medical Repair Network/);
  assert.match(message.text, new RegExp(POSTAL_ADDRESS.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  const unsub = message.headers['List-Unsubscribe'].slice(1, -1);
  assert.match(message.html, new RegExp(unsub.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(message.headers['List-Unsubscribe'], /newsletter-unsubscribe\?token=/);
  assert.equal(message.headers['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');
  assert.equal(calls.some((call) => call.url.includes('/segments/aud_test_segment') && call.method === 'POST'), true);

  phase = 'second';
  const before = calls.filter((call) => call.url.includes('/emails')).length;
  const second = await handleConfirm(request(), env(), fx);
  assert.equal(second.status, 200);
  assert.match(await second.text(), /confirmed/i);
  assert.equal(calls.filter((call) => call.url.includes('/emails')).length, before);
});

test('GET unsubscribe does not change the row; one-click POST does, and a repeat stays idempotent', async () => {
  const token = 'e'.repeat(43);
  const calls: Call[] = [];
  let unsubscribed = false;
  const fx = stub((call) => {
    if (rpcName(call.url) === 'newsletter_unsubscribe') {
      const already = unsubscribed;
      unsubscribed = true;
      return { ok: true, already, email: EMAIL, id: '22222222-2222-2222-2222-222222222222' };
    }
    return { id: 'ok' };
  }, calls);

  const viewing = await handleUnsubscribe(new Request(`https://fn.test/newsletter-unsubscribe?token=${token}`), env(), fx);
  assert.equal(viewing.status, 200);
  assert.match(await viewing.text(), /<form method="POST"/);
  assert.equal(calls.some((call) => call.url.includes('/rpc/')), false);

  const oneClick = await handleUnsubscribe(
    new Request(`https://fn.test/newsletter-unsubscribe?token=${token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'List-Unsubscribe=One-Click',
    }),
    env(),
    fx,
  );
  assert.equal(oneClick.status, 200);
  assert.equal(await oneClick.text(), '');
  const patch = calls.find((call) => call.method === 'PATCH' && call.url.includes('/contacts/'));
  assert.deepEqual(patch?.body, { unsubscribed: true });
  assert.equal(
    calls.some((call) => call.method === 'DELETE' && call.url.includes('/segments/aud_test_segment')),
    true,
  );

  const again = await handleUnsubscribe(
    new Request(`https://fn.test/newsletter-unsubscribe?token=${token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'List-Unsubscribe=One-Click',
    }),
    env(),
    fx,
  );
  assert.equal(again.status, 200);
  assert.equal(calls.filter((call) => rpcName(call.url) === 'newsletter_unsubscribe').length, 2);
});

test('a failed confirm mail and an already-confirmed signup return the same 200', async () => {
  const sleeps: number[] = [];
  const deps = {
    now: () => 5_000,
    sleep: async (ms: number) => { sleeps.push(ms); },
    random: () => 0,
  };
  async function run(action: 'confirm' | 'noop', mailStatus: number) {
    const response = await handleSubscribe(
      post(FORM),
      env(),
      stub((call) => {
        if (call.url.includes('turnstile')) return { success: true };
        if (call.url.includes('/emails')) return { status: mailStatus, json: {} };
        if (rpcName(call.url) === 'newsletter_subscribe') return { ok: true, action };
        return { id: 'em' };
      }),
      deps,
    );
    return { status: response.status, body: await response.json() };
  }
  const failed = await run('confirm', 500);
  const existing = await run('noop', 200);
  assert.equal(failed.status, 200);
  assert.equal(existing.status, 200);
  assert.deepEqual(failed.body, existing.body);
  assert.deepEqual(failed.body, { ok: true, message: 'Check your inbox to confirm your subscription.' });
  assert.deepEqual(sleeps, [SUBSCRIBE_PAD_MS, SUBSCRIBE_PAD_MS]);
});

test('a thrown confirm send still returns the generic 200 after the pad', async () => {
  const sleeps: number[] = [];
  const response = await handleSubscribe(
    post(FORM),
    env(),
    stub((call) => {
      if (call.url.includes('turnstile')) return { success: true };
      if (call.url.includes('/emails')) return 'throw';
      if (rpcName(call.url) === 'newsletter_subscribe') return { ok: true, action: 'confirm' };
      return { id: 'em' };
    }),
    { now: () => 5_000, sleep: async (ms: number) => { sleeps.push(ms); }, random: () => 0 },
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, message: 'Check your inbox to confirm your subscription.' });
  assert.deepEqual(sleeps, [SUBSCRIBE_PAD_MS]);
});

test('confirm and noop wait for the same pad target', async () => {
  const random = () => 0.5;
  const expected = subscribePadTarget(random);
  const sleeps: number[] = [];
  const deps = { now: () => 0, sleep: async (ms: number) => { sleeps.push(ms); }, random };
  async function run(action: 'confirm' | 'noop') {
    const response = await handleSubscribe(
      post(FORM),
      env(),
      stub((call) => {
        if (call.url.includes('turnstile')) return { success: true };
        if (call.url.includes('/emails')) return { id: 'em' };
        if (rpcName(call.url) === 'newsletter_subscribe') return { ok: true, action };
        return { id: 'em' };
      }),
      deps,
    );
    assert.equal(response.status, 200);
  }
  await run('confirm');
  await run('noop');
  assert.equal(expected, SUBSCRIBE_PAD_MS + 100);
  assert.deepEqual(sleeps, [expected, expected]);
});

test('a request with no client IP uses the shared unknown bucket', async () => {
  const calls: Call[] = [];
  const response = await handleSubscribe(
    post(FORM, ORIGIN, { 'cf-connecting-ip': '', 'x-forwarded-for': 'not-an-ip' }),
    env(),
    stub((call) => {
      if (call.url.includes('turnstile')) return { success: true };
      if (rpcName(call.url) === 'newsletter_subscribe') return { ok: true, action: 'noop' };
      return { id: 'em' };
    }, calls),
    { now: () => 0, sleep: async () => {} },
  );
  assert.equal(response.status, 200);
  const args = calls.find((call) => rpcName(call.url) === 'newsletter_subscribe')?.body as { p_ip_hash: string; p_consent_ip: string | null };
  assert.equal(args.p_ip_hash, UNKNOWN_IP_HASH);
  assert.equal(args.p_consent_ip, null);
});

test('a confirm whose welcome mail failed sends the welcome again on the next click', async () => {
  const tokenC = 'f'.repeat(43);
  const tokenU = 'g'.repeat(43);
  const request = () => new Request(`https://fn.test/newsletter-confirm?c=${tokenC}&u=${tokenU}`);
  let mailAttempts = 0;
  const calls: Call[] = [];
  const fx = stub((call) => {
    if (rpcName(call.url) === 'newsletter_confirm') {
      return {
        ok: true,
        already: mailAttempts > 0,
        id: '33333333-3333-3333-3333-333333333333',
        email: EMAIL,
        name: 'Ada',
        welcome_sent_at: null,
        audience_synced: true,
      };
    }
    if (call.url.includes('/emails')) {
      mailAttempts += 1;
      return mailAttempts === 1 ? { status: 500, json: {} } : { id: 'em_ok' };
    }
    return { ok: true };
  }, calls);
  await handleConfirm(request(), env(), fx);
  await handleConfirm(request(), env(), fx);
  const welcomes = calls.filter((call) => call.url.includes('/emails'));
  assert.equal(welcomes.length, 2);
  assert.equal(
    welcomes[0].headers['idempotency-key'],
    `newsletter-welcome/33333333-3333-3333-3333-333333333333/${await sha256Hex(tokenC)}`,
  );
  assert.equal(calls.filter((call) => rpcName(call.url) === 'newsletter_mark_welcome_sent').length, 1);
});

test('welcome copy matches the docs and issue 1 stays a preview with the Resend variable', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '../../..');
  const docs = join(root, 'docs/newsletter');
  assert.equal(readFileSync(join(docs, 'welcome.html'), 'utf8'), WELCOME_HTML);
  assert.equal(readFileSync(join(docs, 'welcome.md'), 'utf8'), WELCOME_TEXT);
  assert.equal(readFileSync(join(root, 'web/lib/newsletter/templates/welcome.html'), 'utf8'), WELCOME_HTML);
  const issueHtml = readFileSync(join(docs, 'issue-001.html'), 'utf8');
  const issueMd = readFileSync(join(docs, 'issue-001.md'), 'utf8');
  assert.match(issueHtml, /{{{RESEND_UNSUBSCRIBE_URL}}}/);
  assert.match(issueMd, /{{{RESEND_UNSUBSCRIBE_URL}}}/);
  assert.match(issueHtml, new RegExp(POSTAL_ADDRESS.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(issueMd, new RegExp(POSTAL_ADDRESS.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  const handler = readFileSync(join(root, 'web/lib/newsletter/handler.ts'), 'utf8');
  assert.equal(handler.includes('issue-001'), false);
  assert.equal(handler.includes('buildWelcomeMail'), true);
});
