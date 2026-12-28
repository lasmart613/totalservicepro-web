import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import { NextRequest } from 'next/server';
import { DOCUMENT_SENDS_PER_DOCUMENT_PER_HOUR, resetDocumentSendRateLimit } from './send-rate-limit.ts';
import { runSendInvoice } from '../../app/api/billing/send-invoice/route.ts';
import { DEFAULT_OPS_BCC_EMAIL } from '../mail/outgoing-mail.ts';

const CLINIC = 'clinic@cedar.test';
const SHOP = 'Cedar Laser Service';

const shopOrg = {
  id: 7,
  name: SHOP,
  email: 'shop@cedar.test',
  type: 'laser_service',
  address: '1 Main',
  city: 'Austin',
  state: 'TX',
  zip: '78701',
  phone: '512-555-0100',
};

const profile = {
  id: 'user-1',
  organization_id: 7,
  first_name: 'Ada',
  last_name: 'Lovelace',
};

function invoiceRow() {
  return {
    id: 42,
    organization_id: 7,
    customer_name: 'Cedar Clinic',
    invoice_number: 'INV-100',
    total: 120,
    amount_paid: 0,
    status: 'draft',
    invoice_data: {
      custEmail: CLINIC,
      line_items: [{ description: 'Handpiece service', qty: 1, unit_price: 120, ext: 120 }],
    },
  };
}

function withCurrentMemberships(tables: Record<string, Record<string, unknown>[]>) {
  if (tables.organization_memberships) return tables;
  return {
    ...tables,
    organization_memberships: (tables.user_profiles || [])
      .filter((row) => row.id && row.organization_id != null)
      .map((row) => ({ user_id: row.id, organization_id: row.organization_id })),
  };
}

function memoryClient(tables: Record<string, Record<string, unknown>[]>) {
  const data = withCurrentMemberships(tables);
  const updates: { table: string; patch: Record<string, unknown> }[] = [];
  const client = {
    updates,
    from(table: string) {
      const filters: { col: string; val: unknown }[] = [];
      const api = {
        select() {
          return api;
        },
        eq(col: string, val: unknown) {
          filters.push({ col, val });
          return api;
        },
        maybeSingle: async () => {
          const found = (data[table] || []).find((row) =>
            filters.every((f) => row[f.col] != null && String(row[f.col]) === String(f.val))
          );
          return { data: found || null, error: null };
        },
        limit: async () => {
          const rows = (data[table] || []).filter((row) =>
            filters.every((f) => row[f.col] != null && String(row[f.col]) === String(f.val))
          );
          return { data: rows, error: null };
        },
        upsert(next: Record<string, unknown>) {
          const rows = data[table] || (data[table] = []);
          const existing = rows.find((row) => String(row.invoice_id) === String(next.invoice_id));
          if (existing) Object.assign(existing, next);
          else rows.push({ ...next });
          return Promise.resolve({ error: null });
        },
        update(patch: Record<string, unknown>) {
          const match: { col: string; val: unknown }[] = [];
          const upd = {
            eq(col: string, val: unknown) {
              match.push({ col, val });
              return upd;
            },
            filter(col: string, _op: string, val: unknown) {
              match.push({ col, val });
              return upd;
            },
            select() {
              return upd;
            },
            then(onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) {
              const rows = tables[table] || [];
              const idFilter = match.find((item) => item.col === 'id');
              const row = rows.find((item) => idFilter == null || String(item.id) === String(idFilter.val));
              let ok = !!row;
              for (const item of match) {
                if (item.col === 'id') continue;
                if (item.col === 'updated_at' && row?.updated_at != null && String(row.updated_at) !== String(item.val)) {
                  ok = false;
                }
                if (item.col === 'organization_id' && String(row?.organization_id) !== String(item.val)) ok = false;
                if (item.col === 'invoice_data->>stripe_checkout_session_id') {
                  const current = String(
                    (row?.invoice_data as { stripe_checkout_session_id?: string } | undefined)?.stripe_checkout_session_id || ''
                  );
                  if (current !== String(item.val)) ok = false;
                }
              }
              if (ok && row && patch.invoice_data && typeof patch.invoice_data === 'object') {
                row.invoice_data = patch.invoice_data;
                if (patch.updated_at) row.updated_at = patch.updated_at;
              }
              if (ok) updates.push({ table, patch });
              return Promise.resolve({ data: ok && row ? [{ id: row.id }] : [], error: null }).then(
                onFulfilled,
                onRejected
              );
            },
          };
          return upd;
        },
      };
      return api;
    },
    auth: {
      getUser: async () => ({ data: { user: { id: 'user-1' } }, error: null }),
    },
  };
  return client;
}

function request(body: unknown) {
  return new NextRequest('https://repairplanet.net/api/billing/send-invoice', {
    method: 'POST',
    headers: {
      authorization: 'Bearer session-token',
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });
}

function checkoutSpy() {
  const calls: Record<string, unknown>[] = [];
  const createCheckout = async (input: Record<string, unknown>) => {
    calls.push(input);
    return {
      ok: true as const,
      url: 'https://checkout.stripe.com/c/pay/cs_test_session',
      sessionId: `session-${calls.length}`,
      livemode: null,
    };
  };
  return { calls, createCheckout };
}

async function withEnv<T>(
  env: { resend?: string | null; stripe?: string | null },
  run: () => Promise<T>
): Promise<T> {
  const previousResend = process.env.RESEND_API_KEY;
  const previousStripe = process.env.STRIPE_SECRET_KEY;
  if (env.resend === null) delete process.env.RESEND_API_KEY;
  else if (env.resend != null) process.env.RESEND_API_KEY = env.resend;
  if (env.stripe === null) delete process.env.STRIPE_SECRET_KEY;
  else if (env.stripe != null) process.env.STRIPE_SECRET_KEY = env.stripe;
  try {
    return await run();
  } finally {
    if (previousResend == null) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = previousResend;
    if (previousStripe == null) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = previousStripe;
  }
}

function installFetch(handler: (url: string, call: number) => Response | Promise<Response> | 'throw') {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async (url: unknown) => {
    const target = String(url);
    if (!target.includes('api.resend.com')) throw new Error(`unexpected fetch ${target}`);
    calls += 1;
    const outcome = await handler(target, calls);
    if (outcome === 'throw') throw new Error('provider threw');
    return outcome;
  }) as typeof fetch;
  return {
    restore() {
      globalThis.fetch = original;
    },
    get calls() {
      return calls;
    },
  };
}

describe('send invoice', { concurrency: false }, () => {
  test('a missing Resend key returns 503 and does not create a Checkout session', async () => {
    resetDocumentSendRateLimit();
    const db = memoryClient({
      user_profiles: [profile],
      organizations: [shopOrg],
      service_invoices: [invoiceRow()],
    });
    const checkout = checkoutSpy();
    const fetchLog = installFetch(() => {
      throw new Error('resend should not be called');
    });
    try {
      await withEnv({ resend: null, stripe: 'unit-stripe' }, async () => {
        const res = await runSendInvoice(request({ invoice_id: 42, include_payment_link: true }), {
          userClient: db as never,
          adminClient: db as never,
          createCheckout: checkout.createCheckout as never,
        });
        const json = await res.json();
        assert.equal(res.status, 503);
        assert.equal(json.ok, false);
        assert.equal(json.emailSent, false);
        assert.equal(json.needsConfig, true);
        assert.match(json.error, /RESEND_API_KEY/);
        assert.equal(checkout.calls.length, 0);
        assert.equal(db.updates.length, 0);
        assert.equal(fetchLog.calls, 0);
      });
    } finally {
      fetchLog.restore();
    }
  });

  test('a provider failure after Checkout keeps the slot so the next sends hit 429', async () => {
    resetDocumentSendRateLimit();
    const db = memoryClient({
      user_profiles: [profile],
      organizations: [shopOrg],
      service_invoices: [invoiceRow()],
    });
    const checkout = checkoutSpy();
    const fetchLog = installFetch((_url, call) => {
      if (call < DOCUMENT_SENDS_PER_DOCUMENT_PER_HOUR) {
        return new Response(JSON.stringify({ message: 'provider down' }), {
          status: 502,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (call === DOCUMENT_SENDS_PER_DOCUMENT_PER_HOUR) return 'throw';
      return new Response(JSON.stringify({ id: 'msg-1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    try {
      await withEnv({ resend: 'resend-test', stripe: 'unit-stripe' }, async () => {
        for (let n = 0; n < DOCUMENT_SENDS_PER_DOCUMENT_PER_HOUR - 1; n++) {
          const res = await runSendInvoice(request({ invoice_id: 42 }), {
            userClient: db as never,
            adminClient: db as never,
            createCheckout: checkout.createCheckout as never,
          });
          assert.equal(res.status, 502, `provider failure ${n + 1}`);
        }
        const thrown = await runSendInvoice(request({ invoice_id: 42 }), {
          userClient: db as never,
          adminClient: db as never,
          createCheckout: checkout.createCheckout as never,
        });
        assert.equal(thrown.status, 500);
        assert.equal(checkout.calls.length, DOCUMENT_SENDS_PER_DOCUMENT_PER_HOUR);
        assert.equal(db.updates.length, DOCUMENT_SENDS_PER_DOCUMENT_PER_HOUR);

        for (let n = 0; n < 2; n++) {
          const blocked = await runSendInvoice(request({ invoice_id: 42 }), {
            userClient: db as never,
            adminClient: db as never,
            createCheckout: checkout.createCheckout as never,
          });
          const json = await blocked.json();
          assert.equal(blocked.status, 429, `send past the cap ${n + 1}`);
          assert.equal(json.rateLimited, true);
          assert.match(json.error, /5 emails per hour/);
        }
        assert.equal(checkout.calls.length, DOCUMENT_SENDS_PER_DOCUMENT_PER_HOUR);
        assert.equal(db.updates.length, DOCUMENT_SENDS_PER_DOCUMENT_PER_HOUR);
        assert.equal(fetchLog.calls, DOCUMENT_SENDS_PER_DOCUMENT_PER_HOUR);
      });
    } finally {
      fetchLog.restore();
    }
  });

  test('a failure before Checkout still releases the slot', async () => {
    resetDocumentSendRateLimit();
    const db = memoryClient({
      user_profiles: [profile],
      organizations: [shopOrg],
      service_invoices: [invoiceRow()],
    });
    const calls: Record<string, unknown>[] = [];
    let checkoutMode: 'fail' | 'throw' | 'ok' = 'fail';
    const createCheckout = async (input: Record<string, unknown>) => {
      calls.push(input);
      if (checkoutMode === 'throw') throw new Error('checkout threw');
      if (checkoutMode === 'fail') {
        return { ok: false as const, code: 'stripe_error', message: 'no session', prompt: null };
      }
      return {
        ok: true as const,
        url: 'https://checkout.stripe.com/c/pay/cs_test_session',
        sessionId: 'session-1',
        livemode: null,
      };
    };
    let mode: 'throw' | 'fail' | 'ok' = 'throw';
    const fetchLog = installFetch(() => {
      if (mode === 'throw') return 'throw';
      if (mode === 'fail') {
        return new Response(JSON.stringify({ message: 'provider down' }), {
          status: 502,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ id: 'msg-1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    try {
      await withEnv({ resend: 'resend-test', stripe: 'unit-stripe' }, async () => {
        const deps = {
          userClient: db as never,
          adminClient: db as never,
          createCheckout: createCheckout as never,
        };
        const thrown = await runSendInvoice(request({ invoice_id: 42, include_payment_link: false }), deps);
        assert.equal(thrown.status, 500);
        mode = 'fail';
        const failed = await runSendInvoice(request({ invoice_id: 42, include_payment_link: false }), deps);
        assert.equal(failed.status, 502);
        assert.equal(calls.length, 0);
        assert.equal(db.updates.length, 0);

        mode = 'fail';
        checkoutMode = 'fail';
        const noSession = await runSendInvoice(request({ invoice_id: 42, include_payment_link: true }), deps);
        assert.equal(noSession.status, 502);
        checkoutMode = 'throw';
        const checkoutThrew = await runSendInvoice(request({ invoice_id: 42, include_payment_link: true }), deps);
        assert.equal(checkoutThrew.status, 500);
        assert.equal(calls.length, 2);
        assert.equal(db.updates.length, 0);

        mode = 'ok';
        checkoutMode = 'ok';
        for (let n = 0; n < DOCUMENT_SENDS_PER_DOCUMENT_PER_HOUR; n++) {
          const res = await runSendInvoice(request({ invoice_id: 42, include_payment_link: false }), deps);
          assert.equal(res.status, 200, `retry ${n + 1}`);
        }
        const blocked = await runSendInvoice(request({ invoice_id: 42, include_payment_link: false }), deps);
        const json = await blocked.json();
        assert.equal(blocked.status, 429);
        assert.equal(json.rateLimited, true);
        assert.equal(calls.length, 2);
        assert.equal(db.updates.length, 0);
      });
    } finally {
      fetchLog.restore();
    }
  });

  test('checkout keeps the database slot and a failure before checkout releases it', async () => {
    resetDocumentSendRateLimit();
    const rows: { id: number; documentType: string }[] = [];
    const calls: string[] = [];
    let next = 1;
    const db = memoryClient({
      user_profiles: [profile],
      organizations: [shopOrg],
      service_invoices: [invoiceRow()],
    });
    const rpc = async (fn: string, args: Record<string, unknown>) => {
      calls.push(fn);
      if (fn === 'take_document_send_slot') {
        const same = rows.filter((row) => row.documentType === String(args.p_document_type));
        if (same.length >= DOCUMENT_SENDS_PER_DOCUMENT_PER_HOUR) {
          return {
            data: {
              ok: false,
              scope: 'document',
              message: 'This document has reached the limit of 5 emails per hour. Try again later.',
            },
            error: null,
          };
        }
        const id = next++;
        rows.push({ id, documentType: String(args.p_document_type) });
        return { data: { ok: true, id, stamp: id }, error: null };
      }
      if (fn === 'release_document_send_slot') {
        const id = Number(args.p_slot_id);
        const index = rows.findIndex((row) => row.id === id);
        if (index >= 0) rows.splice(index, 1);
        return { data: null, error: null };
      }
      return { data: null, error: { code: 'PGRST202', message: 'Could not find the function' } };
    };
    Object.assign(db, { rpc });
    const checkout = checkoutSpy();
    let providerStatus = 502;
    const fetchLog = installFetch(() => {
      return new Response(JSON.stringify(providerStatus === 200 ? { id: 'msg-1' } : { message: 'provider down' }), {
        status: providerStatus,
        headers: { 'content-type': 'application/json' },
      });
    });
    try {
      await withEnv({ resend: 'resend-test', stripe: 'unit-stripe' }, async () => {
        const deps = {
          userClient: db as never,
          adminClient: db as never,
          createCheckout: checkout.createCheckout as never,
        };
        for (let n = 0; n < DOCUMENT_SENDS_PER_DOCUMENT_PER_HOUR; n++) {
          const res = await runSendInvoice(request({ invoice_id: 42, include_payment_link: true }), deps);
          assert.equal(res.status, 502, `checkout kept ${n + 1}`);
        }
        assert.equal(rows.length, DOCUMENT_SENDS_PER_DOCUMENT_PER_HOUR);
        assert.equal(calls.filter((fn) => fn === 'release_document_send_slot').length, 0);
        assert.equal(checkout.calls.length, DOCUMENT_SENDS_PER_DOCUMENT_PER_HOUR);
        const blocked = await runSendInvoice(request({ invoice_id: 42, include_payment_link: true }), deps);
        const blockedJson = await blocked.json();
        assert.equal(blocked.status, 429);
        assert.equal(blockedJson.rateLimited, true);
        assert.equal(checkout.calls.length, DOCUMENT_SENDS_PER_DOCUMENT_PER_HOUR);
        assert.equal(fetchLog.calls, DOCUMENT_SENDS_PER_DOCUMENT_PER_HOUR);

        rows.splice(0, rows.length);
        calls.length = 0;
        providerStatus = 502;
        const released = await runSendInvoice(request({ invoice_id: 42, include_payment_link: false }), deps);
        assert.equal(released.status, 502);
        assert.equal(calls.filter((fn) => fn === 'release_document_send_slot').length, 1);
        assert.equal(rows.length, 0);
        providerStatus = 200;
        for (let n = 0; n < DOCUMENT_SENDS_PER_DOCUMENT_PER_HOUR; n++) {
          const res = await runSendInvoice(request({ invoice_id: 42, include_payment_link: false }), deps);
          assert.equal(res.status, 200, `released retry ${n + 1}`);
        }
        const capped = await runSendInvoice(request({ invoice_id: 42, include_payment_link: false }), deps);
        assert.equal(capped.status, 429);
      });
    } finally {
      fetchLog.restore();
    }
  });

  test('personal payee changes the check line and not the shop name or Stripe destination', async () => {
    resetDocumentSendRateLimit();
    const personal = invoiceRow();
    personal.invoice_data = {
      custEmail: CLINIC,
      line_items: [{ description: 'Handpiece service', qty: 1, unit_price: 120, ext: 120 }],
      payee_kind: 'personal',
      payee_name: 'Priya Shah',
    };
    const db = memoryClient({
      user_profiles: [profile],
      organizations: [shopOrg],
      service_invoices: [personal],
    });
    const checkout = checkoutSpy();
    const original = globalThis.fetch;
    const previousBcc = process.env.APP_MAIL_BCC;
    delete process.env.APP_MAIL_BCC;
    let mailed: {
      from?: string;
      to?: string[];
      cc?: string[];
      bcc?: string[];
      subject?: string;
      html?: string;
      reply_to?: string;
    } | null = null;
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      const target = String(url);
      if (!target.includes('api.resend.com')) throw new Error(`unexpected fetch ${target}`);
      mailed = JSON.parse(String(init?.body || '{}'));
      return new Response(JSON.stringify({ id: 'msg-personal' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      await withEnv({ resend: 'resend-test', stripe: 'unit-stripe' }, async () => {
        const res = await runSendInvoice(
          request({
            invoice_id: 42,
            include_payment_link: true,
            company_name: 'Forged Shop',
            html: '<p>Forged body</p>',
          }),
          {
            userClient: db as never,
            adminClient: db as never,
            createCheckout: checkout.createCheckout as never,
          }
        );
        const json = await res.json();
        assert.equal(res.status, 200);
        assert.equal(json.emailSent, true);
        assert.equal(checkout.calls.length, 1);
        assert.equal(checkout.calls[0].companyName, 'Priya Shah');
        assert.equal(checkout.calls[0].destinationAccountId, undefined);
        assert.equal(checkout.calls[0].legacyPlatformCharge, true);
        assert.equal(checkout.calls[0].currency, 'usd');
        assert.equal(checkout.calls[0].amountCents, 12000);
        assert.equal(checkout.calls[0].organizationId, undefined);
        assert.ok(mailed);
        assert.equal(mailed.subject, 'Invoice INV-100 from Cedar Laser Service');
        assert.match(mailed.from || '', /Total Service Pro|contact@medicalrepairnetwork.com/);
        assert.deepEqual(mailed.to, [CLINIC]);
        assert.equal(mailed.cc, undefined);
        assert.deepEqual(mailed.bcc, [DEFAULT_OPS_BCC_EMAIL]);
        assert.equal(mailed.reply_to, 'shop@cedar.test');
        const html = mailed.html || '';
        const header = html.slice(0, html.indexOf('Customer / Bill To'));
        const thanks = html.slice(html.lastIndexOf('<!--tsp-thanks-->'));
        assert.match(header, /Cedar Laser Service/);
        assert.doesNotMatch(header, /Priya Shah|Ada Lovelace/);
        assert.match(html, /Make checks payable to Priya Shah\./);
        assert.match(thanks, /Thank you for choosing Cedar Laser Service!/);
        assert.doesNotMatch(thanks, /Priya Shah|Ada Lovelace/);
        assert.match(html, /1 Main/);
        assert.match(html, /Prepared by/);
        assert.match(html, /Ada Lovelace/);
        assert.doesNotMatch(html, /Forged Shop|Forged body|Larry Smart/);
        assert.equal(db.updates.length, 1);
        const data = db.updates[0].patch.invoice_data as Record<string, unknown>;
        assert.equal(data.payee_kind, 'personal');
        assert.equal(data.payee_name, 'Priya Shah');
      });
    } finally {
      globalThis.fetch = original;
      if (previousBcc == null) delete process.env.APP_MAIL_BCC;
      else process.env.APP_MAIL_BCC = previousBcc;
    }
  });

  test('cc is sent and stored without changing the To recipient, status, amounts, or payee', async () => {
    resetDocumentSendRateLimit();
    const row = invoiceRow();
    row.invoice_data = {
      ...(row.invoice_data as Record<string, unknown>),
      payee_kind: 'personal',
      payee_name: 'Priya Shah',
    };
    const db = memoryClient({
      user_profiles: [profile],
      organizations: [shopOrg],
      service_invoices: [row],
    });
    const sent: Record<string, unknown>[] = [];
    const original = globalThis.fetch;
    const previousBcc = process.env.APP_MAIL_BCC;
    delete process.env.APP_MAIL_BCC;
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      if (!String(url).includes('api.resend.com')) throw new Error(`unexpected fetch ${String(url)}`);
      sent.push(JSON.parse(String(init?.body || '{}')) as Record<string, unknown>);
      return new Response(JSON.stringify({ id: 'msg-cc' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      await withEnv({ resend: 'resend-test', stripe: null }, async () => {
        const bad = await runSendInvoice(
          request({ invoice_id: 42, include_payment_link: false, cc: ['not-an-email', 'office@clinic.test'], to_email: 'attacker@evil.test' }),
          { userClient: db as never, adminClient: db as never }
        );
        const badJson = await bad.json();
        assert.equal(bad.status, 400);
        assert.match(badJson.error, /valid CC email/);
        assert.equal(sent.length, 0);
        assert.equal(db.updates.length, 0);

        const res = await runSendInvoice(
          request({
            invoice_id: 42,
            include_payment_link: false,
            cc: [' Office@Clinic.test ', CLINIC, 'boss@clinic.test', 'office@clinic.test'],
            to: 'attacker@evil.test',
            reply_to: 'attacker@evil.test',
          }),
          { userClient: db as never, adminClient: db as never }
        );
        const json = await res.json();
        assert.equal(res.status, 200);
        assert.equal(json.emailSent, true);
        assert.equal(json.to, CLINIC);
        assert.deepEqual(json.cc, ['Office@Clinic.test', 'boss@clinic.test']);
        assert.equal(JSON.stringify(json).includes(DEFAULT_OPS_BCC_EMAIL), false);
        assert.equal(sent.length, 1);
        const message = sent[0];
        assert.deepEqual(message.to, [CLINIC]);
        assert.deepEqual(message.cc, ['Office@Clinic.test', 'boss@clinic.test']);
        assert.deepEqual(message.bcc, [DEFAULT_OPS_BCC_EMAIL]);
        assert.equal(message.reply_to, 'shop@cedar.test');
        assert.equal(String(message.from).includes(DEFAULT_OPS_BCC_EMAIL), false);
        assert.equal(db.updates.length, 1);
        const patch = db.updates[0].patch;
        assert.deepEqual(Object.keys(patch), ['invoice_data']);
        const data = patch.invoice_data as Record<string, unknown>;
        assert.deepEqual(data.cc_emails, ['Office@Clinic.test', 'boss@clinic.test']);
        assert.equal(data.custEmail, CLINIC);
        assert.equal(data.payee_kind, 'personal');
        assert.equal(data.payee_name, 'Priya Shah');
        assert.equal(patch.status, undefined);
        assert.equal(patch.total, undefined);
        assert.equal(patch.amount_paid, undefined);
        assert.equal(patch.sent_at, undefined);
        assert.equal(patch.payee_kind, undefined);
        assert.equal(patch.payee_name, undefined);
      });
    } finally {
      globalThis.fetch = original;
      if (previousBcc == null) delete process.env.APP_MAIL_BCC;
      else process.env.APP_MAIL_BCC = previousBcc;
    }
  });

  test('a credited deposit gets a new Checkout session for the remaining balance', async () => {
    resetDocumentSendRateLimit();
    const row = invoiceRow();
    row.status = 'partially_paid';
    row.total = 1000;
    row.amount_paid = 300;
    row.stripe_session_id = 'cs_test_deposit';
    row.invoice_data = {
      ...(row.invoice_data as Record<string, unknown>),
      payment_url: 'https://checkout.stripe.com/c/pay/cs_test_deposit',
      stripe_checkout_session_id: 'cs_test_deposit',
      payment_amount: 300,
      deferredReleased: true,
    };
    const db = memoryClient({
      user_profiles: [profile],
      organizations: [shopOrg],
      service_invoices: [row],
    });
    const checkout = checkoutSpy();
    let expired = 0;
    const fetchLog = installFetch(() => {
      return new Response(JSON.stringify({ id: 'msg-balance' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    try {
      await withEnv({ resend: 'resend-test', stripe: 'unit-stripe' }, async () => {
        const res = await runSendInvoice(request({ invoice_id: 42, include_payment_link: true }), {
          userClient: db as never,
          adminClient: db as never,
          createCheckout: checkout.createCheckout as never,
          loadCheckout: async () => ({ status: 'complete', payment_status: 'paid', url: null, amount_total: 30000 }),
          expireCheckout: async () => {
            expired += 1;
            return 'completed';
          },
        });
        const json = await res.json();
        assert.equal(res.status, 200);
        assert.equal(json.emailSent, true);
        assert.equal(checkout.calls.length, 1);
        assert.equal(checkout.calls[0].amountCents, 70000);
        assert.equal(expired, 0);
        assert.equal(json.stripeSessionId, 'session-1');
      });
    } finally {
      fetchLog.restore();
    }
  });

  test('without a Stripe key an existing pay link is not resent', async () => {
    resetDocumentSendRateLimit();
    const row = invoiceRow();
    row.invoice_data = {
      ...(row.invoice_data as Record<string, unknown>),
      payment_url: 'https://checkout.stripe.com/c/pay/cs_test_open',
      stripe_checkout_session_id: 'cs_test_open',
      payment_amount: 120,
    };
    const db = memoryClient({
      user_profiles: [profile],
      organizations: [shopOrg],
      service_invoices: [row],
    });
    const checkout = checkoutSpy();
    const fetchLog = installFetch(() => {
      return new Response(JSON.stringify({ id: 'msg-nostripe' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    try {
      await withEnv({ resend: 'resend-test', stripe: null }, async () => {
        const res = await runSendInvoice(request({ invoice_id: 42, include_payment_link: true }), {
          userClient: db as never,
          adminClient: db as never,
          createCheckout: checkout.createCheckout as never,
          loadCheckout: async () => {
            throw new Error('stripe lookup');
          },
        });
        const json = await res.json();
        assert.equal(res.status, 200);
        assert.equal(json.emailSent, true);
        assert.equal(json.paymentUrl, null);
        assert.equal(json.stripeSessionId, null);
        assert.match(json.stripeSkippedReason, /could not be checked and was not resent/);
        assert.equal(checkout.calls.length, 0);
      });
    } finally {
      fetchLog.restore();
    }
  });

  test('resend after payment refuses a new Checkout session and still sends the invoice', async () => {
    resetDocumentSendRateLimit();
    const row = invoiceRow();
    row.status = 'paid';
    row.amount_paid = 0;
    const db = memoryClient({
      user_profiles: [profile],
      organizations: [shopOrg],
      service_invoices: [row],
    });
    const checkout = checkoutSpy();
    let stripeCalls = 0;
    const fetchLog = installFetch(() => {
      return new Response(JSON.stringify({ id: 'msg-paid' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    try {
      await withEnv({ resend: 'resend-test', stripe: 'unit-stripe' }, async () => {
        const res = await runSendInvoice(request({ invoice_id: 42, include_payment_link: true }), {
          userClient: db as never,
          adminClient: db as never,
          createCheckout: checkout.createCheckout as never,
          loadCheckout: async () => {
            stripeCalls += 1;
            throw new Error('lookup');
          },
          expireCheckout: async () => {
            stripeCalls += 1;
            return 'failed';
          },
        });
        const json = await res.json();
        assert.equal(res.status, 200);
        assert.equal(json.emailSent, true);
        assert.equal(json.paymentUrl, null);
        assert.equal(json.stripeSessionId, null);
        assert.match(json.stripeSkippedReason, /already paid/i);
        assert.equal(checkout.calls.length, 0);
        assert.equal(stripeCalls, 0);
        assert.equal(db.updates.length, 0);
      });
    } finally {
      fetchLog.restore();
    }
  });

  test('resend expires the open Checkout session and creates a replacement', async () => {
    resetDocumentSendRateLimit();
    const row = invoiceRow();
    row.invoice_data = {
      ...(row.invoice_data as Record<string, unknown>),
      payment_url: 'https://checkout.stripe.com/c/pay/cs_test_open',
      stripe_checkout_session_id: 'cs_test_open',
      stripe_checkout_session_ids: ['cs_test_webhook'],
      payment_amount: 120,
    };
    const db = memoryClient({
      user_profiles: [profile],
      organizations: [shopOrg],
      service_invoices: [row],
    });
    const checkout = checkoutSpy();
    const order: string[] = [];
    const fetchLog = installFetch(() => {
      return new Response(JSON.stringify({ id: 'msg-reuse' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    try {
      await withEnv({ resend: 'resend-test', stripe: 'unit-stripe' }, async () => {
        const res = await runSendInvoice(request({ invoice_id: 42, include_payment_link: true }), {
          userClient: db as never,
          adminClient: db as never,
          createCheckout: async (input) => {
            order.push('create');
            return checkout.createCheckout(input);
          },
          loadCheckout: async () => ({
            status: 'open',
            payment_status: 'unpaid',
            url: 'https://checkout.stripe.com/c/pay/cs_test_open',
            amount_total: 12000,
          }),
          expireCheckout: async () => {
            order.push('expire');
            return 'expired';
          },
        });
        const json = await res.json();
        assert.equal(res.status, 200);
        assert.equal(json.emailSent, true);
        assert.equal(json.stripeSessionId, 'session-1');
        assert.equal(json.paymentUrl, 'https://checkout.stripe.com/c/pay/cs_test_session');
        assert.deepEqual(order, ['expire', 'create']);
        assert.equal(checkout.calls[0].idempotencyKey, 'invoice-42-replace-cs_test_open');
        const stored = row.invoice_data as Record<string, unknown>;
        assert.equal(stored.stripe_checkout_session_id, 'session-1');
        assert.equal(stored.payment_url, 'https://checkout.stripe.com/c/pay/cs_test_session');
        assert.deepEqual(stored.replaced_checkout_session_ids, ['cs_test_open']);
        assert.deepEqual(stored.stripe_checkout_session_ids, ['cs_test_webhook']);
        assert.equal(db.updates.length, 1);
      });
    } finally {
      fetchLog.restore();
    }
  });

  test('resend does not create a session when the open Checkout session is already paid or cannot be expired', async () => {
    resetDocumentSendRateLimit();
    const paidRow = invoiceRow();
    paidRow.invoice_data = {
      ...(paidRow.invoice_data as Record<string, unknown>),
      payment_url: 'https://checkout.stripe.com/c/pay/cs_test_paid',
      stripe_checkout_session_id: 'cs_test_paid',
      payment_amount: 120,
    };
    const paidDb = memoryClient({
      user_profiles: [profile],
      organizations: [shopOrg],
      service_invoices: [paidRow],
    });
    const checkout = checkoutSpy();
    const fetchLog = installFetch(() => {
      return new Response(JSON.stringify({ id: 'msg-skip' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    try {
      await withEnv({ resend: 'resend-test', stripe: 'unit-stripe' }, async () => {
        const paid = await runSendInvoice(request({ invoice_id: 42, include_payment_link: true }), {
          userClient: paidDb as never,
          adminClient: paidDb as never,
          createCheckout: checkout.createCheckout as never,
          loadCheckout: async () => ({ status: 'complete', payment_status: 'paid', url: null, amount_total: 12000 }),
          expireCheckout: async () => {
            throw new Error('paid session must not be expired');
          },
        });
        const paidJson = await paid.json();
        assert.equal(paid.status, 200);
        assert.equal(paidJson.emailSent, true);
        assert.equal(paidJson.paymentUrl, null);
        assert.match(paidJson.stripeSkippedReason, /paid Checkout session/);
        assert.equal(checkout.calls.length, 0);

        const stuckRow = invoiceRow();
        stuckRow.id = 43;
        stuckRow.invoice_data = {
          ...(stuckRow.invoice_data as Record<string, unknown>),
          payment_url: 'https://checkout.stripe.com/c/pay/cs_test_stuck',
          stripe_checkout_session_id: 'cs_test_stuck',
          payment_amount: 120,
        };
        const stuckDb = memoryClient({
          user_profiles: [profile],
          organizations: [shopOrg],
          service_invoices: [stuckRow],
        });
        const stuck = await runSendInvoice(request({ invoice_id: 43, include_payment_link: true }), {
          userClient: stuckDb as never,
          adminClient: stuckDb as never,
          createCheckout: checkout.createCheckout as never,
          loadCheckout: async () => null,
          expireCheckout: async () => 'failed',
        });
        const stuckJson = await stuck.json();
        assert.equal(stuck.status, 200);
        assert.equal(stuckJson.paymentUrl, null);
        assert.match(stuckJson.stripeSkippedReason, /could not be replaced/);
        assert.equal(checkout.calls.length, 0);
        assert.equal(stuckDb.updates.length, 0);
      });
    } finally {
      fetchLog.restore();
    }
  });

  test('pay link uses the org currency in minor units and skips an unsupported currency', async () => {
    resetDocumentSendRateLimit();
    const qaOrg = { ...shopOrg, id: 2655, currency_code: 'EUR' };
    const qaProfile = { ...profile, organization_id: 2655 };
    const eurInvoice = { ...invoiceRow(), organization_id: 2655, total: 80 };
    const yenInvoice = { ...invoiceRow(), organization_id: 2655, total: 1500 };
    const badInvoice = { ...invoiceRow(), organization_id: 2655, total: 80 };

    async function send(currency: string, row: ReturnType<typeof invoiceRow>) {
      const db = memoryClient({
        user_profiles: [qaProfile],
        organizations: [{ ...qaOrg, currency_code: currency }],
        service_invoices: [row],
      });
      const checkout = checkoutSpy();
      const fetchLog = installFetch(() => {
        return new Response(JSON.stringify({ id: 'msg-currency' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      });
      try {
        const res = await withEnv({ resend: 'resend-test', stripe: 'unit-stripe' }, () =>
          runSendInvoice(request({ invoice_id: 42, include_payment_link: true }), {
            userClient: db as never,
            adminClient: db as never,
            createCheckout: checkout.createCheckout as never,
          })
        );
        const json = await res.json();
        return { status: res.status, json, calls: checkout.calls };
      } finally {
        fetchLog.restore();
      }
    }

    const eur = await send('EUR', eurInvoice);
    assert.equal(eur.status, 200);
    assert.equal(eur.calls.length, 1);
    assert.equal(eur.calls[0].currency, 'eur');
    assert.equal(eur.calls[0].amountCents, 8000);

    const yen = await send('JPY', yenInvoice);
    assert.equal(yen.status, 200);
    assert.equal(yen.calls.length, 1);
    assert.equal(yen.calls[0].currency, 'jpy');
    assert.equal(yen.calls[0].amountCents, 1500);

    const bad = await send('USDX', badInvoice);
    assert.equal(bad.status, 200);
    assert.equal(bad.calls.length, 0);
    assert.match(String(bad.json.stripeSkippedReason || ''), /not supported/);
  });

  test('a payout refusal does not expire the open Checkout session', async () => {
    resetDocumentSendRateLimit();
    const previousEnforce = process.env.STRIPE_CONNECT_ENFORCE;
    process.env.STRIPE_CONNECT_ENFORCE = '1';
    const row = invoiceRow();
    row.invoice_data = {
      ...(row.invoice_data as Record<string, unknown>),
      payment_url: 'https://checkout.stripe.com/c/pay/cs_test_open',
      stripe_checkout_session_id: 'cs_test_open',
      payment_amount: 120,
    };
    const db = memoryClient({
      user_profiles: [profile],
      organizations: [shopOrg],
      service_invoices: [row],
    });
    const checkout = checkoutSpy();
    let expired = 0;
    const fetchLog = installFetch(() => {
      return new Response(JSON.stringify({ id: 'msg-refuse' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    try {
      await withEnv({ resend: 'resend-test', stripe: 'unit-stripe' }, async () => {
        const res = await runSendInvoice(request({ invoice_id: 42, include_payment_link: true }), {
          userClient: db as never,
          adminClient: db as never,
          createCheckout: checkout.createCheckout as never,
          loadCheckout: async () => {
            throw new Error('must not load after a payout refusal');
          },
          expireCheckout: async () => {
            expired += 1;
            return 'expired';
          },
        });
        const json = await res.json();
        assert.equal(res.status, 200);
        assert.equal(json.emailSent, true);
        assert.equal(json.connectRequired, true);
        assert.equal(json.paymentUrl, 'https://checkout.stripe.com/c/pay/cs_test_open');
        assert.equal(expired, 0);
        assert.equal(checkout.calls.length, 0);
        assert.equal(
          (row.invoice_data as { stripe_checkout_session_id?: string }).stripe_checkout_session_id,
          'cs_test_open'
        );
      });
    } finally {
      fetchLog.restore();
      if (previousEnforce == null) delete process.env.STRIPE_CONNECT_ENFORCE;
      else process.env.STRIPE_CONNECT_ENFORCE = previousEnforce;
    }
  });

  test('create failure after expire clears the dead link and the email does not claim one', async () => {
    resetDocumentSendRateLimit();
    const row = invoiceRow();
    row.invoice_data = {
      ...(row.invoice_data as Record<string, unknown>),
      payment_url: 'https://checkout.stripe.com/c/pay/cs_test_open',
      stripe_checkout_session_id: 'cs_test_open',
      stripe_checkout_session_ids: ['cs_test_webhook'],
      payment_amount: 120,
    };
    const db = memoryClient({
      user_profiles: [profile],
      organizations: [shopOrg],
      service_invoices: [row],
    });
    const order: string[] = [];
    const original = globalThis.fetch;
    let mailed = '';
    globalThis.fetch = (async (url: unknown, init?: { body?: unknown }) => {
      if (!String(url).includes('api.resend.com')) throw new Error(`unexpected fetch ${url}`);
      mailed = String(init?.body || '');
      return new Response(JSON.stringify({ id: 'msg-nocreate' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      await withEnv({ resend: 'resend-test', stripe: 'unit-stripe' }, async () => {
        const res = await runSendInvoice(request({ invoice_id: 42, include_payment_link: true }), {
          userClient: db as never,
          adminClient: db as never,
          createCheckout: async () => {
            order.push('create');
            return { ok: false, code: 'stripe_error', message: 'Stripe is down', prompt: null };
          },
          loadCheckout: async () => ({
            status: 'open',
            payment_status: 'unpaid',
            url: 'https://checkout.stripe.com/c/pay/cs_test_open',
            amount_total: 12000,
          }),
          expireCheckout: async () => {
            order.push('expire');
            return 'expired';
          },
        });
        const json = await res.json();
        assert.equal(res.status, 200);
        assert.equal(json.emailSent, true);
        assert.equal(json.paymentUrl, null);
        assert.equal(json.stripeSessionId, null);
        assert.match(json.stripeSkippedReason, /Stripe is down/);
        assert.deepEqual(order, ['expire', 'create']);
        assert.equal(mailed.includes('checkout.stripe.com'), false);
        assert.equal(mailed.includes('/pay/invoice/'), false);
        const stored = row.invoice_data as Record<string, unknown>;
        assert.equal(stored.payment_url, '');
        assert.equal(stored.stripe_checkout_session_id, '');
        assert.deepEqual(stored.replaced_checkout_session_ids, ['cs_test_open']);
        assert.deepEqual(stored.stripe_checkout_session_ids, ['cs_test_webhook']);
      });
    } finally {
      globalThis.fetch = original;
    }
  });

  test('two resends keep one Checkout session and expire the orphan', async () => {
    resetDocumentSendRateLimit();
    const row = invoiceRow();
    row.invoice_data = {
      ...(row.invoice_data as Record<string, unknown>),
      payment_url: 'https://checkout.stripe.com/c/pay/cs_test_open',
      stripe_checkout_session_id: 'cs_test_open',
      payment_amount: 120,
    };
    const db = memoryClient({
      user_profiles: [profile],
      organizations: [shopOrg],
      service_invoices: [row],
    });
    const keys: string[] = [];
    const expired: string[] = [];
    let n = 0;
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: unknown) => {
      if (!String(url).includes('api.resend.com')) throw new Error(`unexpected fetch ${url}`);
      return new Response(JSON.stringify({ id: 'msg-race' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      await withEnv({ resend: 'resend-test', stripe: 'unit-stripe' }, async () => {
        const send = () =>
          runSendInvoice(request({ invoice_id: 42, include_payment_link: true }), {
            userClient: db as never,
            adminClient: db as never,
            createCheckout: async (input) => {
              keys.push(String(input.idempotencyKey || ''));
              n += 1;
              return {
                ok: true as const,
                url: `https://checkout.stripe.com/c/pay/cs_test_new_${n}`,
                sessionId: `cs_test_new_${n}`,
                livemode: null,
              };
            },
            loadCheckout: async () => ({
              status: 'open',
              payment_status: 'unpaid',
              url: 'https://checkout.stripe.com/c/pay/cs_test_open',
              amount_total: 12000,
            }),
            expireCheckout: async (sessionId) => {
              expired.push(sessionId);
              return sessionId === 'cs_test_open' ? 'expired' : 'expired';
            },
          });
        const [first, second] = await Promise.all([send(), send()]);
        const bodies = [await first.json(), await second.json()];
        assert.equal(bodies.every((body) => body.emailSent), true);
        assert.equal(keys.length, 2);
        assert.equal(keys[0], 'invoice-42-replace-cs_test_open');
        assert.equal(keys[1], keys[0]);
        const stored = String((row.invoice_data as { stripe_checkout_session_id?: string }).stripe_checkout_session_id);
        assert.match(stored, /^cs_test_new_/);
        const urls = bodies.map((body) => body.paymentUrl).filter(Boolean);
        assert.equal(urls.length, 1);
        assert.equal(urls[0], `https://checkout.stripe.com/c/pay/${stored}`);
        assert.equal(expired.includes(stored), false);
        assert.equal(expired.includes('cs_test_open'), true);
        assert.equal(expired.some((id) => id.startsWith('cs_test_new_') && id !== stored), true);
      });
    } finally {
      globalThis.fetch = original;
    }
  });

  test('an unresolved invalid-data payment blocks a new pay link after the invoice is repaired', async () => {
    resetDocumentSendRateLimit();
    const row = {
      ...invoiceRow(),
      status: 'sent',
      invoice_data: {
        custEmail: CLINIC,
        line_items: [{ description: 'Handpiece service', qty: 1, unit_price: 120, ext: 120 }],
      },
    };
    const db = memoryClient({
      user_profiles: [profile],
      organizations: [shopOrg],
      service_invoices: [row],
      service_invoice_stripe_payments: [
        { invoice_id: 42, session_id: 'cs_test_review', outcome: 'invoice_data_invalid', amount: 120 },
      ],
    });
    const checkout = checkoutSpy();
    const fetchLog = installFetch(() => {
      return new Response(JSON.stringify({ id: 'msg-review' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    try {
      await withEnv({ resend: 'resend-test', stripe: 'unit-stripe' }, async () => {
        const res = await runSendInvoice(request({ invoice_id: 42, include_payment_link: true }), {
          userClient: db as never,
          adminClient: db as never,
          createCheckout: checkout.createCheckout as never,
        });
        const json = await res.json();
        assert.equal(res.status, 200);
        assert.equal(json.emailSent, true);
        assert.equal(json.paymentUrl, null);
        assert.match(String(json.stripeSkippedReason), /payment that needs review/);
        assert.equal(checkout.calls.length, 0);
        assert.equal((row.invoice_data as { payment_url?: string }).payment_url, undefined);
      });
    } finally {
      fetchLog.restore();
    }
  });

  test('a Checkout session created while a review payment lands is expired and not returned', async () => {
    resetDocumentSendRateLimit();
    const payments: Record<string, unknown>[] = [];
    const db = memoryClient({
      user_profiles: [profile],
      organizations: [shopOrg],
      service_invoices: [invoiceRow()],
      service_invoice_stripe_payments: payments,
    });
    const expired: string[] = [];
    const fetchLog = installFetch(() => {
      return new Response(JSON.stringify({ id: 'msg-race-review' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    try {
      await withEnv({ resend: 'resend-test', stripe: 'unit-stripe' }, async () => {
        const res = await runSendInvoice(request({ invoice_id: 42, include_payment_link: true }), {
          userClient: db as never,
          adminClient: db as never,
          createCheckout: async () => {
            payments.push({
              invoice_id: 42,
              session_id: 'cs_test_review_race',
              outcome: 'invoice_data_invalid',
              amount: 120,
            });
            return {
              ok: true as const,
              url: 'https://checkout.stripe.com/c/pay/cs_test_race_new',
              sessionId: 'cs_test_race_new',
              livemode: null,
            };
          },
          expireCheckout: async (sessionId) => {
            expired.push(sessionId);
            return 'expired';
          },
        });
        const json = await res.json();
        assert.equal(res.status, 200);
        assert.equal(json.paymentUrl, null);
        assert.match(String(json.stripeSkippedReason), /payment that needs review/);
        assert.deepEqual(expired, ['cs_test_race_new']);
      });
    } finally {
      fetchLog.restore();
    }
  });

  test('a review that starts after the pay link is saved is expired and not emailed', async () => {
    resetDocumentSendRateLimit();
    const payments: Record<string, unknown>[] = [];
    const row = invoiceRow();
    const db = memoryClient({
      user_profiles: [profile],
      organizations: [shopOrg],
      service_invoices: [row],
      service_invoice_stripe_payments: payments,
    });
    const originalFrom = db.from.bind(db);
    let reviewReads = 0;
    db.from = ((table: string) => {
      const api = originalFrom(table);
      if (table !== 'service_invoice_stripe_payments') return api;
      const originalLimit = api.limit.bind(api);
      api.limit = async () => {
        reviewReads += 1;
        if (reviewReads >= 3) {
          payments.push({
            invoice_id: 42,
            session_id: 'cs_test_review_after_save',
            outcome: 'invoice_data_invalid',
            amount: 120,
          });
        }
        return originalLimit();
      };
      return api;
    }) as typeof db.from;
    const expired: string[] = [];
    const fetchLog = installFetch(() => {
      return new Response(JSON.stringify({ id: 'msg-after-save' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    try {
      await withEnv({ resend: 'resend-test', stripe: 'unit-stripe' }, async () => {
        const res = await runSendInvoice(request({ invoice_id: 42, include_payment_link: true }), {
          userClient: db as never,
          adminClient: db as never,
          createCheckout: async () => ({
            ok: true as const,
            url: 'https://checkout.stripe.com/c/pay/cs_test_saved_then_review',
            sessionId: 'cs_test_saved_then_review',
            livemode: null,
          }),
          expireCheckout: async (sessionId) => {
            expired.push(sessionId);
            return 'expired';
          },
        });
        const json = await res.json();
        assert.equal(res.status, 200);
        assert.equal(json.paymentUrl, null);
        assert.match(String(json.stripeSkippedReason), /payment that needs review/);
        assert.deepEqual(expired, ['cs_test_saved_then_review']);
        assert.equal(json.emailSent, true);
        assert.equal(fetchLog.calls, 1);
      });
    } finally {
      fetchLog.restore();
    }
  });

  test('a reused pay link is not returned when a review starts before send', async () => {
    resetDocumentSendRateLimit();
    const previousEnforce = process.env.STRIPE_CONNECT_ENFORCE;
    process.env.STRIPE_CONNECT_ENFORCE = '1';
    const payments: Record<string, unknown>[] = [];
    const row = invoiceRow();
    row.invoice_data = {
      ...(row.invoice_data as Record<string, unknown>),
      payment_url: 'https://checkout.stripe.com/c/pay/cs_test_reused',
      stripe_checkout_session_id: 'cs_test_reused',
      payment_amount: 120,
    };
    const db = memoryClient({
      user_profiles: [profile],
      organizations: [shopOrg],
      service_invoices: [row],
      service_invoice_stripe_payments: payments,
    });
    const originalFrom = db.from.bind(db);
    let reviewReads = 0;
    db.from = ((table: string) => {
      const api = originalFrom(table);
      if (table !== 'service_invoice_stripe_payments') return api;
      const originalLimit = api.limit.bind(api);
      api.limit = async () => {
        reviewReads += 1;
        if (reviewReads >= 2) {
          payments.push({
            invoice_id: 42,
            session_id: 'cs_test_review_reuse',
            outcome: 'invoice_data_invalid',
            amount: 120,
          });
        }
        return originalLimit();
      };
      return api;
    }) as typeof db.from;
    const expired: string[] = [];
    const fetchLog = installFetch(() => {
      return new Response(JSON.stringify({ id: 'msg-reuse-review' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    try {
      await withEnv({ resend: 'resend-test', stripe: 'unit-stripe' }, async () => {
        const res = await runSendInvoice(request({ invoice_id: 42, include_payment_link: true }), {
          userClient: db as never,
          adminClient: db as never,
          expireCheckout: async (sessionId) => {
            expired.push(sessionId);
            return 'expired';
          },
        });
        const json = await res.json();
        assert.equal(res.status, 200);
        assert.equal(json.paymentUrl, null);
        assert.match(String(json.stripeSkippedReason), /payment that needs review/);
        assert.deepEqual(expired, ['cs_test_reused']);
      });
    } finally {
      fetchLog.restore();
      if (previousEnforce == null) delete process.env.STRIPE_CONNECT_ENFORCE;
      else process.env.STRIPE_CONNECT_ENFORCE = previousEnforce;
    }
  });

  test('a pay link is not created when the payment review ledger cannot be checked', async () => {
    resetDocumentSendRateLimit();
    const db = memoryClient({
      user_profiles: [profile],
      organizations: [shopOrg],
      service_invoices: [invoiceRow()],
    });
    const checkout = checkoutSpy();
    const fetchLog = installFetch(() => {
      return new Response(JSON.stringify({ id: 'msg-unchecked' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    try {
      await withEnv({ resend: 'resend-test', stripe: 'unit-stripe' }, async () => {
        const res = await runSendInvoice(request({ invoice_id: 42, include_payment_link: true }), {
          userClient: db as never,
          adminClient: null,
          createCheckout: checkout.createCheckout as never,
        });
        const json = await res.json();
        assert.equal(res.status, 200);
        assert.equal(json.paymentUrl, null);
        assert.match(String(json.stripeSkippedReason), /could not be checked/);
        assert.equal(checkout.calls.length, 0);
      });
    } finally {
      fetchLog.restore();
    }
  });
});
