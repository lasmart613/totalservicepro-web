import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NextRequest, NextResponse } from 'next/server';
import {
  ORG_WELCOME_BUCKETS,
  ORG_WELCOME_EMAIL_FROM_DEFAULT,
  ORG_WELCOME_FEATURES,
  ORG_WELCOME_TOKEN_TTL_SEC,
  buildOrgWelcomeEmail,
  isOrgWelcomeEnabled,
  mapOrgTypeToWelcomeBucket,
  orgWelcomeFromAddress,
  welcomeContactFirstName,
  orgWelcomeInterestUrl,
  signOrgWelcomeToken,
  verifyOrgWelcomeToken,
  welcomeDestinationPath,
  welcomeEmailContainsReplyInvite,
  welcomeFeaturesForBucket,
  welcomeInterestAbsoluteUrl,
  welcomeInterestCanonicalOrigin,
} from './org-welcome.ts';
import {
  maybeSendOrgWelcome,
  readWelcomeInterest,
  runGodWelcomeInterests,
  runOrgWelcomeTrigger,
  runWelcomeInterestPost,
} from './org-welcome-api.ts';

const here = dirname(fileURLToPath(import.meta.url));
const SECRET = 'welcome-link-secret-'.padEnd(48, 'w');
const WELCOME_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

process.env.ORG_WELCOME_LINK_SECRET = SECRET;

type Row = Record<string, unknown>;

function fakeAdmin(
  seed: Record<string, Row[]> = {},
  options: {
    failTables?: string[];
    authUsers?: Row[];
    authError?: boolean;
  } = {}
) {
  const t: Record<string, Row[]> = {
    organizations: [{ id: 77, name: 'Kilo Laser', type: 'service_company', email: 'owner@kilo.test', created_by: 'user-1' }],
    organization_memberships: [{ user_id: 'user-1', organization_id: 77, role: 'company_admin' }],
    org_welcome_emails: [],
    org_feature_interests: [],
    user_profiles: [],
    ...seed,
  };
  const authUsers = [...(options.authUsers || []), ...(t.user_profiles || [])];
  const failTables = new Set(options.failTables || []);
  function builder(table: string) {
    const filters: Array<(r: Row) => boolean> = [];
    let op: 'select' | 'insert' | 'update' = 'select';
    let payload: Row | null = null;
    let lim = Infinity;
    const rows = () => t[table] || (t[table] = []);
    const run = () => {
      if (failTables.has(table) && op === 'select') {
        return { data: null, error: { message: `${table} lookup failed` } };
      }
      if (op === 'insert') {
        const row: Row = {
          id: payload?.id ?? `${table}-${rows().length + 1}-aaaa-4bbb-8ccc-ddddeeeeffff`.slice(0, 36),
          created_at: new Date().toISOString(),
          confirmed_at: new Date().toISOString(),
          ...payload,
        };
        if (table === 'org_welcome_emails') {
          row.id = payload?.id ?? WELCOME_ID;
          if (rows().some((r) => String(r.organization_id) === String(row.organization_id))) {
            return { data: null, error: { code: '23505', message: 'duplicate key' } };
          }
        }
        rows().push(row);
        return { data: [row], error: null };
      }
      const hit = rows().filter((r) => filters.every((f) => f(r)));
      if (op === 'update') {
        hit.forEach((r) => Object.assign(r, payload));
        return { data: hit, error: null };
      }
      return { data: hit.slice(0, lim), error: null };
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- minimal PostgREST builder fake
    const b: any = {
      select: () => b,
      eq: (c: string, v: unknown) => (filters.push((r) => String(r[c]) === String(v)), b),
      filter: (c: string, opName: string, v: unknown) => {
        if (opName === 'imatch') {
          const re = new RegExp(String(v), 'i');
          filters.push((r) => re.test(String(r[c] ?? '')));
        } else {
          filters.push((r) => String(r[c]) === String(v));
        }
        return b;
      },
      in: (c: string, vals: unknown[]) => (
        filters.push((r) => vals.map(String).includes(String(r[c]))), b
      ),
      order: () => b,
      limit: (n: number) => ((lim = n), b),
      insert: (row: Row) => ((op = 'insert'), (payload = row), b),
      update: (row: Row) => ((op = 'update'), (payload = row), b),
      maybeSingle: async () => {
        const r = run();
        return { data: Array.isArray(r.data) ? (r.data[0] ?? null) : r.data, error: r.error };
      },
      then: (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => Promise.resolve(run()).then(res, rej),
    };
    return b;
  }
  return {
    t,
    admin: {
      from: (table: string) => builder(table),
      auth: {
        admin: {
          async getUserById(id: string) {
            if (options.authError) return { data: { user: null }, error: { message: 'auth lookup failed', status: 500 } };
            const user = authUsers.find((row) => String(row.id) === String(id)) || null;
            if (!user) return { data: { user: null }, error: { message: 'User not found', status: 404 } };
            return { data: { user: { id: String(user.id), email: user.email ?? null } }, error: null };
          },
          async getUserByEmail(email: string) {
            if (options.authError) return { data: { user: null }, error: { message: 'auth lookup failed', status: 500 } };
            const want = String(email || '')
              .trim()
              .toLowerCase();
            const user =
              authUsers.find(
                (row) =>
                  String(row.email || '')
                    .trim()
                    .toLowerCase() === want
              ) || null;
            if (!user) return { data: { user: null }, error: null };
            return { data: { user: { id: String(user.id), email: user.email ?? null } }, error: null };
          },
        },
      },
    },
  };
}

test('contact greeting uses the first name and otherwise falls back later', () => {
  assert.equal(welcomeContactFirstName('Alex Rivera', 'Org Contact'), 'Alex');
  assert.equal(welcomeContactFirstName('', '  Pat  '), 'Pat');
  assert.equal(welcomeContactFirstName(null, undefined, ''), null);
});

test('org types map onto the five welcome buckets, including legacy aliases', () => {
  assert.equal(mapOrgTypeToWelcomeBucket('service_company'), 'service_company');
  assert.equal(mapOrgTypeToWelcomeBucket('service'), 'service_company');
  assert.equal(mapOrgTypeToWelcomeBucket('parts_supplier'), 'parts_supplier');
  assert.equal(mapOrgTypeToWelcomeBucket('vendor'), 'parts_supplier');
  assert.equal(mapOrgTypeToWelcomeBucket('supplier'), 'parts_supplier');
  assert.equal(mapOrgTypeToWelcomeBucket('customer'), 'customer');
  assert.equal(mapOrgTypeToWelcomeBucket('laser_clinic'), 'customer');
  assert.equal(mapOrgTypeToWelcomeBucket('laser_rental'), 'laser_rental');
  assert.equal(mapOrgTypeToWelcomeBucket('laser_reseller'), 'laser_reseller');
  assert.equal(mapOrgTypeToWelcomeBucket('unknown'), null);
});

test('HMAC tokens verify, expire after 90 days, and reject tampering', () => {
  const now = 1_700_000_000;
  const token = signOrgWelcomeToken(
    { welcome_id: WELCOME_ID, org_id: 77, feature_key: 'reports' },
    now,
    { ORG_WELCOME_LINK_SECRET: SECRET }
  );
  const ok = verifyOrgWelcomeToken(token, now + 10, { ORG_WELCOME_LINK_SECRET: SECRET });
  assert.equal(ok?.welcome_id, WELCOME_ID);
  assert.equal(ok?.org_id, '77');
  assert.equal(ok?.feature_key, 'reports');
  assert.equal(ok?.exp, now + ORG_WELCOME_TOKEN_TTL_SEC);
  assert.equal(verifyOrgWelcomeToken(token, now + ORG_WELCOME_TOKEN_TTL_SEC, { ORG_WELCOME_LINK_SECRET: SECRET }), null);
  const [body, sig] = token.split('.');
  const tampered = `${body}x.${sig}`;
  assert.equal(verifyOrgWelcomeToken(tampered, now + 10, { ORG_WELCOME_LINK_SECRET: SECRET }), null);
  const flipped = `${body}.${sig.slice(0, -2)}aa`;
  assert.equal(verifyOrgWelcomeToken(flipped, now + 10, { ORG_WELCOME_LINK_SECRET: SECRET }), null);
  assert.equal(verifyOrgWelcomeToken(token, now + 10, { ORG_WELCOME_LINK_SECRET: 'short' }), null);
});

test('destination paths come only from the server allow-list', () => {
  assert.equal(welcomeDestinationPath('service_company', 'reports'), '/reports');
  assert.equal(welcomeDestinationPath('service_company', 'https://evil.example'), null);
  assert.equal(welcomeDestinationPath('customer', 'marketplace-used-systems'), null);
  assert.equal(welcomeDestinationPath('laser_reseller', 'marketplace-used-systems'), '/marketplace/used-systems');
  for (const bucket of ORG_WELCOME_BUCKETS) {
    for (const feature of welcomeFeaturesForBucket(bucket)) {
      assert.equal(feature.path.startsWith('/'), true, feature.path);
      assert.equal(feature.path.includes('://'), false, feature.path);
      assert.equal(welcomeDestinationPath(bucket, feature.key), feature.path);
    }
  }
});

test('hard send gate defaults OFF and writes dry_run without sending', async () => {
  const db = fakeAdmin();
  const mails: unknown[] = [];
  const result = await maybeSendOrgWelcome({
    organizationId: 77,
    orgType: 'service_company',
    recipientEmail: 'owner@kilo.test',
    trigger: 'founder',
    admin: db.admin,
    env: { ORG_WELCOME_LINK_SECRET: SECRET },
    sendEmail: async (m) => {
      mails.push(m);
      return { ok: true, id: 're_1' };
    },
  });
  assert.equal(isOrgWelcomeEnabled({}), false);
  assert.equal(result.status, 'dry_run');
  assert.equal(mails.length, 0);
  assert.equal(db.t.org_welcome_emails.length, 1);
  assert.equal(db.t.org_welcome_emails[0].status, 'dry_run');
});

test('dry_run does not lock the org out: enabling send upgrades the row, then sent stays idempotent', async () => {
  const db = fakeAdmin();
  const mails: unknown[] = [];
  const dry = await maybeSendOrgWelcome({
    organizationId: 77,
    orgType: 'service_company',
    recipientEmail: 'owner@kilo.test',
    companyName: 'Kilo Laser',
    contactName: 'Alex Rivera',
    trigger: 'founder',
    admin: db.admin,
    env: { ORG_WELCOME_LINK_SECRET: SECRET },
    sendEmail: async (m) => {
      mails.push(m);
      return { ok: true, id: 're_dry' };
    },
  });
  assert.equal(dry.status, 'dry_run');
  assert.equal(mails.length, 0);
  const againOff = await maybeSendOrgWelcome({
    organizationId: 77,
    orgType: 'service_company',
    recipientEmail: 'owner@kilo.test',
    trigger: 'org_welcome',
    admin: db.admin,
    env: { ORG_WELCOME_LINK_SECRET: SECRET },
    sendEmail: async (m) => {
      mails.push(m);
      return { ok: true };
    },
  });
  assert.equal(againOff.skip_reason, 'already_recorded');
  assert.equal(db.t.org_welcome_emails.length, 1);
  assert.equal(db.t.org_welcome_emails[0].status, 'dry_run');
  assert.equal(mails.length, 0);

  const enabled = {
    ORG_WELCOME_EMAIL_ENABLED: 'true',
    ORG_WELCOME_LINK_SECRET: SECRET,
    RESEND_API_KEY: 're_test',
  };
  const upgraded = await maybeSendOrgWelcome({
    organizationId: 77,
    orgType: 'service_company',
    recipientEmail: 'owner@kilo.test',
    companyName: 'Kilo Laser',
    contactName: 'Alex Rivera',
    trigger: 'org_welcome',
    admin: db.admin,
    env: enabled,
    sendEmail: async (m) => {
      mails.push(m);
      return { ok: true, id: 're_live' };
    },
  });
  assert.equal(upgraded.status, 'sent');
  assert.equal(mails.length, 1);
  assert.equal(db.t.org_welcome_emails.length, 1);
  assert.equal(db.t.org_welcome_emails[0].status, 'sent');
  assert.equal(db.t.org_welcome_emails[0].resend_id, 're_live');
  assert.equal(db.t.org_welcome_emails[0].skip_reason, null);
  assert.match(String((mails[0] as { html: string }).html), /Hi Alex,/);

  const afterSent = await maybeSendOrgWelcome({
    organizationId: 77,
    orgType: 'service_company',
    recipientEmail: 'owner@kilo.test',
    trigger: 'directory_claim',
    admin: db.admin,
    env: enabled,
    sendEmail: async (m) => {
      mails.push(m);
      return { ok: true, id: 're_dup' };
    },
  });
  assert.equal(afterSent.skip_reason, 'already_recorded');
  assert.equal(mails.length, 1);
  assert.equal(db.t.org_welcome_emails[0].status, 'sent');
});

test('enabled send fails closed when the link secret is missing or short', async () => {
  const db = fakeAdmin();
  const mails: unknown[] = [];
  const result = await maybeSendOrgWelcome({
    organizationId: 77,
    orgType: 'service_company',
    recipientEmail: 'owner@kilo.test',
    trigger: 'founder',
    admin: db.admin,
    env: { ORG_WELCOME_EMAIL_ENABLED: 'true', ORG_WELCOME_LINK_SECRET: 'too-short', RESEND_API_KEY: 're_test' },
    sendEmail: async (m) => {
      mails.push(m);
      return { ok: true };
    },
  });
  assert.equal(result.status, 'skipped');
  assert.equal(result.skip_reason, 'missing_secret');
  assert.equal(mails.length, 0);
});

test('test recipient override routes the send and duplicate org is idempotent', async () => {
  const db = fakeAdmin();
  const mails: Array<{ to: string[]; from: string; html: string; text: string }> = [];
  const env = {
    ORG_WELCOME_EMAIL_ENABLED: 'true',
    ORG_WELCOME_LINK_SECRET: SECRET,
    RESEND_API_KEY: 're_test',
    ORG_WELCOME_EMAIL_TEST_RECIPIENT: 'review@example.test',
  };
  const first = await maybeSendOrgWelcome({
    organizationId: 77,
    orgType: 'service',
    recipientEmail: 'owner@kilo.test',
    companyName: 'Kilo Laser',
    trigger: 'founder',
    admin: db.admin,
    env,
    sendEmail: async (m) => {
      mails.push(m);
      return { ok: true, id: 're_99' };
    },
  });
  assert.equal(first.status, 'sent');
  assert.equal(mails.length, 1);
  assert.deepEqual(mails[0].to, ['review@example.test']);
  assert.equal(mails[0].from, ORG_WELCOME_EMAIL_FROM_DEFAULT);
  assert.match(mails[0].html, /https:\/\/repairplanet\.net\/welcome\/interest\?t=/);
  const second = await maybeSendOrgWelcome({
    organizationId: 77,
    orgType: 'service_company',
    recipientEmail: 'owner@kilo.test',
    trigger: 'org_welcome',
    admin: db.admin,
    env,
    sendEmail: async (m) => {
      mails.push(m);
      return { ok: true };
    },
  });
  assert.equal(second.skip_reason, 'already_recorded');
  assert.equal(mails.length, 1);
});

test('blocked ORG_WELCOME_EMAIL_TEST_RECIPIENT is skipped and never sends', async () => {
  const db = fakeAdmin();
  const mails: unknown[] = [];
  const result = await maybeSendOrgWelcome({
    organizationId: 77,
    orgType: 'service_company',
    recipientEmail: 'owner@kilo.test',
    trigger: 'founder',
    admin: db.admin,
    env: {
      ORG_WELCOME_EMAIL_ENABLED: 'true',
      ORG_WELCOME_LINK_SECRET: SECRET,
      RESEND_API_KEY: 're_test',
      ORG_WELCOME_EMAIL_TEST_RECIPIENT: 'LarrySmart+review@gmail.com',
    },
    sendEmail: async (m) => {
      mails.push(m);
      return { ok: true, id: 're_blocked_test' };
    },
  });
  assert.equal(result.status, 'skipped');
  assert.equal(result.skip_reason, 'blocked_recipient');
  assert.equal(mails.length, 0);

  const googlemail = fakeAdmin();
  const googlemailResult = await maybeSendOrgWelcome({
    organizationId: 77,
    recipientEmail: 'owner@kilo.test',
    trigger: 'founder',
    admin: googlemail.admin,
    env: {
      ORG_WELCOME_EMAIL_ENABLED: 'true',
      ORG_WELCOME_LINK_SECRET: SECRET,
      RESEND_API_KEY: 're_test',
      ORG_WELCOME_EMAIL_TEST_RECIPIENT: 'larry.smart@googlemail.com',
    },
    sendEmail: async (m) => {
      mails.push(m);
      return { ok: true };
    },
  });
  assert.equal(googlemailResult.skip_reason, 'blocked_recipient');
  assert.equal(mails.length, 0);
});

test('concurrent enabled upgrades of one dry_run row send exactly once', async () => {
  const db = fakeAdmin({
    org_welcome_emails: [
      {
        id: WELCOME_ID,
        organization_id: 77,
        org_type: 'service_company',
        recipient_email: 'owner@kilo.test',
        trigger: 'founder',
        status: 'dry_run',
        skip_reason: 'send_disabled',
      },
    ],
  });
  const mails: unknown[] = [];
  const enabled = {
    ORG_WELCOME_EMAIL_ENABLED: 'true',
    ORG_WELCOME_LINK_SECRET: SECRET,
    RESEND_API_KEY: 're_test',
  };
  const send = (id: string) =>
    maybeSendOrgWelcome({
      organizationId: 77,
      orgType: 'service_company',
      recipientEmail: 'owner@kilo.test',
      companyName: 'Kilo Laser',
      trigger: 'org_welcome',
      admin: db.admin,
      env: enabled,
      sendEmail: async (m) => {
        mails.push(m);
        return { ok: true, id };
      },
    });
  const [a, b] = await Promise.all([send('re_a'), send('re_b')]);
  const statuses = [a, b].map((r) => r.status === 'sent' ? 'sent' : r.skip_reason);
  assert.equal(mails.length, 1);
  assert.equal(statuses.filter((s) => s === 'sent').length, 1);
  assert.equal(statuses.filter((s) => s === 'already_recorded').length, 1);
  assert.equal(db.t.org_welcome_emails.length, 1);
  assert.equal(db.t.org_welcome_emails[0].status, 'sent');
});

test('blocked recipient and missing Resend key skip without sending', async () => {
  const blocked = fakeAdmin({
    organizations: [
      { id: 77, name: 'Kilo Laser', type: 'service_company', email: 'Larry.Smart@gmail.com', created_by: 'user-1' },
    ],
  });
  const mails: unknown[] = [];
  const blockedResult = await maybeSendOrgWelcome({
    organizationId: 77,
    recipientEmail: 'Larry.Smart@gmail.com',
    trigger: 'founder',
    admin: blocked.admin,
    env: { ORG_WELCOME_EMAIL_ENABLED: 'true', ORG_WELCOME_LINK_SECRET: SECRET, RESEND_API_KEY: 're_test' },
    sendEmail: async (m) => {
      mails.push(m);
      return { ok: true };
    },
  });
  assert.equal(blockedResult.skip_reason, 'blocked_recipient');
  const missing = fakeAdmin();
  const missingResult = await maybeSendOrgWelcome({
    organizationId: 77,
    recipientEmail: 'owner@kilo.test',
    trigger: 'founder',
    admin: missing.admin,
    env: { ORG_WELCOME_EMAIL_ENABLED: 'true', ORG_WELCOME_LINK_SECRET: SECRET },
  });
  assert.equal(missingResult.skip_reason, 'missing_resend');
  assert.equal(mails.length, 0);
});

test('from address never uses Gmail', () => {
  assert.equal(orgWelcomeFromAddress({}), ORG_WELCOME_EMAIL_FROM_DEFAULT);
  assert.equal(
    orgWelcomeFromAddress({ ORG_WELCOME_EMAIL_FROM: 'Ops <ops@gmail.com>' }),
    ORG_WELCOME_EMAIL_FROM_DEFAULT
  );
  assert.equal(
    orgWelcomeFromAddress({ NOTIFY_FROM_EMAIL: 'Medical Repair Network <contact@medicalrepairnetwork.com>' }),
    'Medical Repair Network <contact@medicalrepairnetwork.com>'
  );
});

test('all five HTML templates include the expected buttons and never invite a reply', () => {
  const expected: Record<string, string[]> = {
    service_company: [
      'Service Schedule & Tickets',
      'Service Reports',
      'Estimates',
      'Invoices',
      'Customers (CRM)',
      'Find Clinics',
      'Repair Jobs & Bids',
      'Service Manuals',
      'Parts & Purchase Orders',
    ],
    parts_supplier: [
      'Parts Catalog',
      'My Marketplace Listings',
      'Post a Listing',
      'Wanted Requests',
      'Seller Storefront',
      'Purchase Orders',
      'TSP Directory Listing',
    ],
    customer: [
      'My Lasers',
      'Request Service',
      'Estimates & Bids',
      'Service History',
      'Operators Manuals',
      'Find a Service Company',
      'Parts Marketplace',
    ],
    laser_rental: [
      'My Lasers (Fleet)',
      'Service Requests',
      'Estimates & Bids',
      'Accepted Bids',
      'Service History',
      'Operators Manuals',
      'Find a Service Company',
    ],
    laser_reseller: [
      'My Lasers (Inventory)',
      'List a Used System',
      'Used Equipment Marketplace',
      'Service Requests',
      'Service History',
      'Parts Marketplace',
      'Operators Manuals',
    ],
  };
  for (const bucket of ORG_WELCOME_BUCKETS) {
    const links = ORG_WELCOME_FEATURES[bucket].map((f) => ({
      key: f.key,
      label: f.label,
      href: orgWelcomeInterestUrl('tok-' + f.key),
    }));
    const mail = buildOrgWelcomeEmail({ bucket, companyName: 'Sample Co', contactName: 'Pat', links });
    assert.equal(welcomeEmailContainsReplyInvite(mail.html, mail.text), false, bucket);
    assert.doesNotMatch(mail.html + mail.text, /Just reply to this email if you have a question/i);
    assert.doesNotMatch(mail.html + mail.text, /reply to this email/i);
    assert.equal(mail.html.includes('Click an item below to get started or learn more.'), true, `${bucket} html cta`);
    assert.equal(mail.text.includes('Click an item below to get started or learn more.'), true, `${bucket} text cta`);
    assert.doesNotMatch(mail.html + mail.text, /records which features/i);
    assert.doesNotMatch(mail.html + mail.text, /Pick a tool below/i);
    assert.doesNotMatch(mail.html + mail.text, /records which features you want/i);
    assert.doesNotMatch(mail.html + mail.text, /button records/i);
    assert.doesNotMatch(mail.html + mail.text, /which features you want to use first/i);
    assert.equal(mail.html.includes('https://repairplanet.net/apple-icon.png'), true, `${bucket} logo url`);
    assert.equal(mail.html.includes('width="44"'), true, `${bucket} logo width`);
    assert.equal(mail.html.includes('height="44"'), true, `${bucket} logo height`);
    assert.equal(mail.html.includes('alt="Medical Repair Network — RepairPlanet"'), true, `${bucket} logo alt`);
    assert.equal(mail.html.includes('Medical Repair Network'), true, `${bucket} mrn brand`);
    assert.equal(mail.html.includes('RepairPlanet'), true, `${bucket} repairplanet brand`);
    assert.equal(mail.html.includes('Total Service Pro'), true, `${bucket} html tsp`);
    assert.equal(mail.text.includes('Total Service Pro'), true, `${bucket} text tsp`);
    assert.equal(mail.html.includes('https://repairplanet.net'), true, `${bucket} repairplanet link`);
    assert.equal(mail.html.includes('https://medicalrepairnetwork.com'), true, `${bucket} mrn link`);
    assert.doesNotMatch(mail.html, /<svg/i);
    assert.doesNotMatch(mail.html, /<style/i);
    for (const label of expected[bucket]) {
      const escaped = label.replace(/&/g, '&amp;');
      assert.equal(mail.html.includes(escaped), true, `${bucket} html ${label}`);
      assert.equal(mail.text.includes(label), true, `${bucket} text ${label}`);
    }
    for (const feature of ORG_WELCOME_FEATURES[bucket]) {
      assert.match(mail.html, /\/welcome\/interest\?t=/);
      assert.equal(mail.html.includes(feature.label.replace(/&/g, '&amp;')), true);
    }
  }
});

test('GET interest validation writes nothing; POST logs the click and redirects to the allow-list path', async () => {
  const db = fakeAdmin({
    org_welcome_emails: [
      {
        id: WELCOME_ID,
        organization_id: 77,
        org_type: 'service_company',
        recipient_email: 'owner@kilo.test',
        trigger: 'founder',
        status: 'dry_run',
      },
    ],
  });
  const token = signOrgWelcomeToken(
    { welcome_id: WELCOME_ID, org_id: 77, feature_key: 'invoices' },
    undefined,
    { ORG_WELCOME_LINK_SECRET: SECRET }
  );
  const view = await readWelcomeInterest(token, { admin: db.admin, hasServiceRole: () => true, env: { ORG_WELCOME_LINK_SECRET: SECRET } });
  assert.equal(view.ok, true);
  if (view.ok) {
    assert.equal(view.destPath, '/invoices');
    assert.equal(view.featureLabel, 'Invoices');
  }
  assert.equal(db.t.org_feature_interests.length, 0);

  const post = await runWelcomeInterestPost(
    new NextRequest('https://repairplanet.net/api/welcome/interest', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'TestAgent' },
      body: JSON.stringify({ t: token }),
    }),
    { admin: db.admin, hasServiceRole: () => true, env: { ORG_WELCOME_LINK_SECRET: SECRET } }
  );
  assert.equal(post.status, 303);
  assert.equal(post.headers.get('location'), 'https://repairplanet.net/invoices');
  assert.equal(db.t.org_feature_interests.length, 1);
  assert.equal(db.t.org_feature_interests[0].feature_key, 'invoices');

  const bad = await runWelcomeInterestPost(
    new NextRequest('https://repairplanet.net/api/welcome/interest', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ t: 'nope' }),
    }),
    { admin: db.admin, hasServiceRole: () => true, env: { ORG_WELCOME_LINK_SECRET: SECRET } }
  );
  assert.equal(bad.status, 303);
  assert.equal(bad.headers.get('location'), 'https://repairplanet.net/login');
  assert.equal(db.t.org_feature_interests.length, 1);
});

test('POST interest 303 stays on repairplanet.net when req.url is a Netlify deploy host', async () => {
  const db = fakeAdmin({
    org_welcome_emails: [
      {
        id: WELCOME_ID,
        organization_id: 77,
        org_type: 'service_company',
        recipient_email: 'owner@kilo.test',
        trigger: 'founder',
        status: 'dry_run',
      },
    ],
  });
  const token = signOrgWelcomeToken(
    { welcome_id: WELCOME_ID, org_id: 77, feature_key: 'invoices' },
    undefined,
    { ORG_WELCOME_LINK_SECRET: SECRET }
  );
  const netlifyPostUrl =
    'https://6b2d8a86e60b1e1c432022ec--totalservicepro.netlify.app/api/welcome/interest?redirect=https://evil.example&next=/login&dest=https://evil.example';
  const env = { ORG_WELCOME_LINK_SECRET: SECRET };

  const valid = await runWelcomeInterestPost(
    new NextRequest(netlifyPostUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'TestAgent' },
      body: JSON.stringify({ t: token, redirect: 'https://evil.example', next: '/login', dest: 'https://evil.example' }),
    }),
    { admin: db.admin, hasServiceRole: () => true, env }
  );
  assert.equal(valid.status, 303);
  const validLocation = valid.headers.get('location') || '';
  assert.equal(validLocation, 'https://repairplanet.net/invoices');
  assert.equal(new URL(validLocation).origin, 'https://repairplanet.net');
  assert.doesNotMatch(validLocation, /netlify\.app/i);
  assert.equal(db.t.org_feature_interests.length, 1);

  const invalid = await runWelcomeInterestPost(
    new NextRequest(netlifyPostUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ t: 'nope', redirect: 'https://evil.example', next: '/hub', dest: '/invoices' }),
    }),
    { admin: db.admin, hasServiceRole: () => true, env }
  );
  assert.equal(invalid.status, 303);
  const invalidLocation = invalid.headers.get('location') || '';
  assert.equal(invalidLocation, 'https://repairplanet.net/login');
  assert.equal(new URL(invalidLocation).origin, 'https://repairplanet.net');
  assert.doesNotMatch(invalidLocation, /netlify\.app/i);
  assert.equal(db.t.org_feature_interests.length, 1);

  const signedInInvalid = await runWelcomeInterestPost(
    new NextRequest(netlifyPostUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer unused' },
      body: JSON.stringify({ t: 'nope' }),
    }),
    { admin: db.admin, hasServiceRole: () => true, env }
  );
  assert.equal(signedInInvalid.status, 303);
  assert.equal(signedInInvalid.headers.get('location'), 'https://repairplanet.net/hub');
  assert.doesNotMatch(signedInInvalid.headers.get('location') || '', /netlify\.app/i);
});

test('welcome interest redirects use NEXT_PUBLIC_SITE_URL only when it is a non-netlify http(s) origin', () => {
  assert.equal(welcomeInterestCanonicalOrigin({}), 'https://repairplanet.net');
  assert.equal(
    welcomeInterestCanonicalOrigin({ NEXT_PUBLIC_SITE_URL: 'https://repairplanet.net/' }),
    'https://repairplanet.net'
  );
  assert.equal(
    welcomeInterestCanonicalOrigin({
      NEXT_PUBLIC_SITE_URL: 'https://6b2d8a86e60b1e1c432022ec--totalservicepro.netlify.app',
    }),
    'https://repairplanet.net'
  );
  assert.equal(
    welcomeInterestCanonicalOrigin({ NEXT_PUBLIC_SITE_URL: 'https://deploy-preview-425--totalservicepro.netlify.app' }),
    'https://repairplanet.net'
  );
  assert.equal(welcomeInterestCanonicalOrigin({ NEXT_PUBLIC_SITE_URL: 'javascript:alert(1)' }), 'https://repairplanet.net');
  assert.equal(welcomeInterestCanonicalOrigin({ NEXT_PUBLIC_SITE_URL: 'not a url' }), 'https://repairplanet.net');
  assert.equal(
    welcomeInterestCanonicalOrigin({ NEXT_PUBLIC_SITE_URL: 'https://preview.example.test' }),
    'https://preview.example.test'
  );
  assert.equal(welcomeInterestAbsoluteUrl('/invoices', {}), 'https://repairplanet.net/invoices');
  assert.equal(welcomeInterestAbsoluteUrl('https://evil.example', {}), 'https://repairplanet.net/hub');
  assert.equal(welcomeInterestAbsoluteUrl('//evil.example', {}), 'https://repairplanet.net/hub');
  assert.equal(
    welcomeInterestAbsoluteUrl('/login', {
      NEXT_PUBLIC_SITE_URL: 'https://6b2d8a86e60b1e1c432022ec--totalservicepro.netlify.app',
    }),
    'https://repairplanet.net/login'
  );
});

test('open-redirect feature keys never leave the allow-list', async () => {
  const db = fakeAdmin({
    org_welcome_emails: [
      { id: WELCOME_ID, organization_id: 77, org_type: 'customer', recipient_email: 'c@x.test', trigger: 'clinic_claim', status: 'sent' },
    ],
  });
  const token = signOrgWelcomeToken(
    { welcome_id: WELCOME_ID, org_id: 77, feature_key: 'reports' },
    undefined,
    { ORG_WELCOME_LINK_SECRET: SECRET }
  );
  const view = await readWelcomeInterest(token, { admin: db.admin, hasServiceRole: () => true });
  assert.equal(view.ok, true);
  if (view.ok) assert.equal(view.destPath, '/reports');
});

test('owner welcome trigger refuses non-owners', async () => {
  const db = fakeAdmin();
  const denied = await runOrgWelcomeTrigger(
    new NextRequest('https://repairplanet.net/api/org/welcome', {
      method: 'POST',
      headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      body: JSON.stringify({ organizationId: 77 }),
    }),
    {
      admin: db.admin,
      hasServiceRole: () => true,
      getUser: async () => ({ id: 'intruder', email: 'x@x.test' }),
    }
  );
  assert.equal(denied.status, 403);
  assert.equal(db.t.org_welcome_emails.length, 0);
});

test('created_by without current membership cannot trigger the welcome email', async () => {
  const db = fakeAdmin({
    organization_memberships: [],
    organizations: [{ id: 77, name: 'Kilo Laser', type: 'service_company', email: 'owner@kilo.test', created_by: 'user-1' }],
  });
  const denied = await runOrgWelcomeTrigger(
    new NextRequest('https://repairplanet.net/api/org/welcome', {
      method: 'POST',
      headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      body: JSON.stringify({ organizationId: 77 }),
    }),
    {
      admin: db.admin,
      hasServiceRole: () => true,
      getUser: async () => ({ id: 'user-1', email: 'later-owner@kilo.test' }),
    }
  );
  assert.equal(denied.status, 403);
  assert.equal(db.t.org_welcome_emails.length, 0);
});

test('a current owner member can still trigger welcome during onboarding', async () => {
  const db = fakeAdmin();
  const ok = await runOrgWelcomeTrigger(
    new NextRequest('https://repairplanet.net/api/org/welcome', {
      method: 'POST',
      headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      body: JSON.stringify({ organizationId: 77 }),
    }),
    {
      admin: db.admin,
      hasServiceRole: () => true,
      getUser: async () => ({ id: 'user-1', email: 'founder@kilo.test' }),
    }
  );
  assert.equal(ok.status, 200);
  assert.equal(db.t.org_welcome_emails.length, 1);
  assert.equal(db.t.org_welcome_emails[0].recipient_email, 'owner@kilo.test');
  assert.equal(db.t.org_welcome_emails[0].status, 'dry_run');
});

test('a later owner cannot replace the first recorded welcome recipient', async () => {
  const db = fakeAdmin({
    organization_memberships: [
      { user_id: 'user-1', organization_id: 77, role: 'company_admin' },
      { user_id: 'user-2', organization_id: 77, role: 'owner' },
    ],
    org_welcome_emails: [
      {
        id: WELCOME_ID,
        organization_id: 77,
        org_type: 'service_company',
        recipient_email: 'owner@kilo.test',
        trigger: 'founder',
        status: 'dry_run',
        skip_reason: 'send_disabled',
      },
    ],
  });
  const later = await runOrgWelcomeTrigger(
    new NextRequest('https://repairplanet.net/api/org/welcome', {
      method: 'POST',
      headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      body: JSON.stringify({ organizationId: 77 }),
    }),
    {
      admin: db.admin,
      hasServiceRole: () => true,
      getUser: async () => ({ id: 'user-2', email: 'second-owner@kilo.test' }),
    }
  );
  assert.equal(later.status, 200);
  assert.equal(db.t.org_welcome_emails.length, 1);
  assert.equal(db.t.org_welcome_emails[0].recipient_email, 'owner@kilo.test');

  const enabled = await maybeSendOrgWelcome({
    organizationId: 77,
    orgType: 'service_company',
    recipientEmail: 'second-owner@kilo.test',
    trigger: 'org_welcome',
    admin: db.admin,
    env: {
      ORG_WELCOME_EMAIL_ENABLED: 'true',
      ORG_WELCOME_LINK_SECRET: SECRET,
      RESEND_API_KEY: 're_test',
    },
    sendEmail: async () => ({ ok: true, id: 're_keep' }),
  });
  assert.equal(enabled.status, 'sent');
  assert.equal(db.t.org_welcome_emails[0].recipient_email, 'owner@kilo.test');
});

test('welcome send skips a former member and keeps a shared business inbox', async () => {
  const enabled = {
    ORG_WELCOME_EMAIL_ENABLED: 'true',
    ORG_WELCOME_LINK_SECRET: SECRET,
    RESEND_API_KEY: 're_test',
  };

  const blank = fakeAdmin({
    organizations: [{ id: 77, name: 'Kilo Laser', type: 'service_company', email: '', created_by: 'departed' }],
    organization_memberships: [{ user_id: 'user-2', organization_id: 77, role: 'owner' }],
    user_profiles: [{ id: 'departed', email: 'former@kilo.test' }],
  });
  const blankMails: unknown[] = [];
  const blankResult = await maybeSendOrgWelcome({
    organizationId: 77,
    orgType: 'service_company',
    trigger: 'org_welcome',
    admin: blank.admin,
    env: enabled,
    sendEmail: async (mail) => {
      blankMails.push(mail);
      return { ok: true, id: 're_blank' };
    },
  });
  assert.equal(blankResult.status, 'skipped');
  assert.equal(blankResult.skip_reason, 'missing_recipient');
  assert.equal(blankMails.length, 0);

  const matched = fakeAdmin({
    organizations: [
      { id: 77, name: 'Kilo Laser', type: 'service_company', email: 'former@kilo.test', created_by: 'departed' },
    ],
    organization_memberships: [{ user_id: 'user-2', organization_id: 77, role: 'owner' }],
    user_profiles: [{ id: 'departed', email: 'former@kilo.test' }],
  });
  const matchedMails: unknown[] = [];
  const matchedResult = await maybeSendOrgWelcome({
    organizationId: 77,
    recipientEmail: 'former@kilo.test',
    trigger: 'org_welcome',
    admin: matched.admin,
    env: enabled,
    sendEmail: async (mail) => {
      matchedMails.push(mail);
      return { ok: true, id: 're_matched' };
    },
  });
  assert.equal(matchedResult.skip_reason, 'missing_recipient');
  assert.equal(matchedMails.length, 0);

  const prior = fakeAdmin({
    organizations: [
      { id: 77, name: 'Kilo Laser', type: 'service_company', email: 'billing@kilo.test', created_by: 'departed' },
    ],
    organization_memberships: [{ user_id: 'user-2', organization_id: 77, role: 'owner' }],
    user_profiles: [
      { id: 'departed', email: 'former@kilo.test' },
      { id: 'user-2', email: 'second-owner@kilo.test' },
    ],
    org_welcome_emails: [
      {
        id: WELCOME_ID,
        organization_id: 77,
        org_type: 'service_company',
        recipient_email: 'former@kilo.test',
        trigger: 'founder',
        status: 'dry_run',
        skip_reason: 'send_disabled',
      },
    ],
  });
  const priorMails: Array<{ to: string[] }> = [];
  const priorResult = await maybeSendOrgWelcome({
    organizationId: 77,
    recipientEmail: 'former@kilo.test',
    trigger: 'org_welcome',
    admin: prior.admin,
    env: enabled,
    sendEmail: async (mail) => {
      priorMails.push(mail);
      return { ok: true, id: 're_prior' };
    },
  });
  assert.equal(priorResult.status, 'sent');
  assert.deepEqual(priorMails[0].to, ['billing@kilo.test']);
  assert.equal(prior.t.org_welcome_emails[0].recipient_email, 'billing@kilo.test');

  const shared = fakeAdmin({
    organizations: [
      { id: 77, name: 'Kilo Laser', type: 'service_company', email: 'billing@kilo.test', created_by: 'user-1' },
    ],
    organization_memberships: [{ user_id: 'user-1', organization_id: 77, role: 'company_admin' }],
    user_profiles: [{ id: 'user-1', email: 'founder@kilo.test' }],
  });
  const sharedMails: Array<{ to: string[] }> = [];
  const sharedResult = await maybeSendOrgWelcome({
    organizationId: 77,
    trigger: 'org_welcome',
    admin: shared.admin,
    env: enabled,
    sendEmail: async (mail) => {
      sharedMails.push(mail);
      return { ok: true, id: 're_shared' };
    },
  });
  assert.equal(sharedResult.status, 'sent');
  assert.deepEqual(sharedMails[0].to, ['billing@kilo.test']);
});

test('welcome send skips a former founder who has no profile row', async () => {
  const enabled = {
    ORG_WELCOME_EMAIL_ENABLED: 'true',
    ORG_WELCOME_LINK_SECRET: SECRET,
    RESEND_API_KEY: 're_test',
  };

  const blank = fakeAdmin(
    {
      organizations: [{ id: 77, name: 'Kilo Laser', type: 'service_company', email: '', created_by: 'departed' }],
      organization_memberships: [{ user_id: 'user-2', organization_id: 77, role: 'owner' }],
      user_profiles: [],
      org_welcome_emails: [
        {
          id: WELCOME_ID,
          organization_id: 77,
          org_type: 'service_company',
          recipient_email: 'former@kilo.test',
          trigger: 'founder',
          status: 'dry_run',
          skip_reason: 'send_disabled',
        },
      ],
    },
    { authUsers: [{ id: 'departed', email: 'former@kilo.test' }] }
  );
  const blankMails: unknown[] = [];
  const blankResult = await maybeSendOrgWelcome({
    organizationId: 77,
    orgType: 'service_company',
    recipientEmail: 'former@kilo.test',
    trigger: 'org_welcome',
    admin: blank.admin,
    env: enabled,
    sendEmail: async (mail) => {
      blankMails.push(mail);
      return { ok: true, id: 're_blank_auth' };
    },
  });
  assert.equal(blankResult.status, 'skipped');
  assert.equal(blankResult.skip_reason, 'missing_recipient');
  assert.equal(blankMails.length, 0);

  const matched = fakeAdmin(
    {
      organizations: [
        { id: 77, name: 'Kilo Laser', type: 'service_company', email: 'former@kilo.test', created_by: 'departed' },
      ],
      organization_memberships: [{ user_id: 'user-2', organization_id: 77, role: 'owner' }],
      user_profiles: [],
    },
    { authUsers: [{ id: 'departed', email: 'former@kilo.test' }] }
  );
  const matchedMails: unknown[] = [];
  const matchedResult = await maybeSendOrgWelcome({
    organizationId: 77,
    recipientEmail: 'former@kilo.test',
    trigger: 'org_welcome',
    admin: matched.admin,
    env: enabled,
    sendEmail: async (mail) => {
      matchedMails.push(mail);
      return { ok: true, id: 're_matched_auth' };
    },
  });
  assert.equal(matchedResult.skip_reason, 'missing_recipient');
  assert.equal(matchedMails.length, 0);

  const shared = fakeAdmin(
    {
      organizations: [
        { id: 77, name: 'Kilo Laser', type: 'service_company', email: 'billing@kilo.test', created_by: 'departed' },
      ],
      organization_memberships: [{ user_id: 'user-2', organization_id: 77, role: 'owner' }],
      user_profiles: [],
    },
    { authUsers: [{ id: 'departed', email: 'former@kilo.test' }, { id: 'user-2', email: 'second-owner@kilo.test' }] }
  );
  const sharedMails: Array<{ to: string[] }> = [];
  const sharedResult = await maybeSendOrgWelcome({
    organizationId: 77,
    trigger: 'org_welcome',
    admin: shared.admin,
    env: enabled,
    sendEmail: async (mail) => {
      sharedMails.push(mail);
      return { ok: true, id: 're_shared_auth' };
    },
  });
  assert.equal(sharedResult.status, 'sent');
  assert.deepEqual(sharedMails[0].to, ['billing@kilo.test']);
});

test('welcome send skips when recipient eligibility cannot be determined', async () => {
  const enabled = {
    ORG_WELCOME_EMAIL_ENABLED: 'true',
    ORG_WELCOME_LINK_SECRET: SECRET,
    RESEND_API_KEY: 're_test',
  };

  const profileError = fakeAdmin(
    {
      organizations: [
        { id: 77, name: 'Kilo Laser', type: 'service_company', email: 'billing@kilo.test', created_by: 'user-1' },
      ],
    },
    { failTables: ['user_profiles'] }
  );
  const profileMails: unknown[] = [];
  const profileResult = await maybeSendOrgWelcome({
    organizationId: 77,
    trigger: 'org_welcome',
    admin: profileError.admin,
    env: enabled,
    sendEmail: async (mail) => {
      profileMails.push(mail);
      return { ok: true, id: 're_profile_err' };
    },
  });
  assert.equal(profileResult.status, 'skipped');
  assert.equal(profileMails.length, 0);

  const memberError = fakeAdmin(
    {
      organizations: [
        { id: 77, name: 'Kilo Laser', type: 'service_company', email: 'billing@kilo.test', created_by: 'user-1' },
      ],
    },
    { failTables: ['organization_memberships'] }
  );
  const memberMails: unknown[] = [];
  const memberResult = await maybeSendOrgWelcome({
    organizationId: 77,
    trigger: 'org_welcome',
    admin: memberError.admin,
    env: enabled,
    sendEmail: async (mail) => {
      memberMails.push(mail);
      return { ok: true, id: 're_member_err' };
    },
  });
  assert.equal(memberResult.status, 'skipped');
  assert.equal(memberMails.length, 0);

  const authError = fakeAdmin(
    {
      organizations: [
        { id: 77, name: 'Kilo Laser', type: 'service_company', email: 'billing@kilo.test', created_by: 'user-1' },
      ],
    },
    { authError: true }
  );
  const authMails: unknown[] = [];
  const authResult = await maybeSendOrgWelcome({
    organizationId: 77,
    trigger: 'org_welcome',
    admin: authError.admin,
    env: enabled,
    sendEmail: async (mail) => {
      authMails.push(mail);
      return { ok: true, id: 're_auth_err' };
    },
  });
  assert.equal(authResult.status, 'skipped');
  assert.equal(authMails.length, 0);
});

test('God welcome interests require the God gate', async () => {
  const denied = await runGodWelcomeInterests(
    new NextRequest('https://repairplanet.net/api/god/welcome-interests'),
    {
      gate: async () => ({ ok: false, response: NextResponse.json({ error: 'Not found' }, { status: 404 }) }),
    }
  );
  assert.equal(denied.status, 404);
});

test('God welcome interests roll up first click, secondary clicks, and counts', async () => {
  const db = fakeAdmin({
    org_welcome_emails: [
      {
        id: WELCOME_ID,
        organization_id: 77,
        org_type: 'service_company',
        recipient_email: 'owner@kilo.test',
        trigger: 'founder',
        status: 'dry_run',
        skip_reason: 'send_disabled',
        created_at: '2026-12-24T00:00:00.000Z',
        sent_at: null,
      },
    ],
    org_feature_interests: [
      {
        welcome_id: WELCOME_ID,
        organization_id: 77,
        org_type: 'service_company',
        feature_key: 'reports',
        confirmed_at: '2026-12-24T01:00:00.000Z',
      },
      {
        welcome_id: WELCOME_ID,
        organization_id: 77,
        org_type: 'service_company',
        feature_key: 'invoices',
        confirmed_at: '2026-12-24T02:00:00.000Z',
      },
    ],
  });
  const res = await runGodWelcomeInterests(new NextRequest('https://repairplanet.net/api/god/welcome-interests'), {
    gate: async () => ({ ok: true, caller: { userId: 'g', email: 'god@example.test' } }),
    admin: db.admin,
    hasServiceRole: () => true,
  });
  const j = await res.json();
  assert.equal(j.ok, true);
  assert.equal(j.rows[0].top_interest, 'reports');
  assert.deepEqual(j.rows[0].secondary_clicks, ['invoices']);
  assert.equal(j.by_feature.reports, 1);
  assert.equal(j.by_org_type.service_company, 2);
});

test('welcome triggers are wired at founder, claims, onboarding, and company, and not at directory approve or God org create', () => {
  const founder = readFileSync(join(here, '../app/api/org/founder/route.ts'), 'utf8');
  const directoryClaim = readFileSync(join(here, 'directory-claim-api.ts'), 'utf8');
  const clinicClaim = readFileSync(join(here, '../app/api/customers/claim/route.ts'), 'utf8');
  const directoryReview = readFileSync(join(here, 'directory-review-api.ts'), 'utf8');
  const godTables = readFileSync(join(here, '../app/api/god/tables/[table]/route.ts'), 'utf8');
  const customerForm = readFileSync(join(here, 'customer-form.ts'), 'utf8');
  const onboarding = readFileSync(join(here, '../app/onboarding/page.tsx'), 'utf8');
  const company = readFileSync(join(here, '../app/company/page.tsx'), 'utf8');
  const subnav = readFileSync(join(here, '../components/god/GodSubnav.tsx'), 'utf8');
  assert.match(founder, /maybeSendOrgWelcomeSafe/);
  assert.match(founder, /if \(createdInRequest\) \{\s*await maybeSendOrgWelcomeSafe/);
  assert.match(directoryClaim, /maybeSendOrgWelcomeSafe/);
  assert.match(clinicClaim, /maybeSendOrgWelcomeSafe/);
  assert.doesNotMatch(directoryReview, /maybeSendOrgWelcome/);
  assert.doesNotMatch(godTables, /maybeSendOrgWelcome/);
  assert.doesNotMatch(customerForm, /maybeSendOrgWelcome/);
  assert.match(onboarding, /createdNewOrg && orgId != null\) await postOrgWelcome/);
  assert.match(company, /newOrgData\?\.id/);
  assert.match(company, /postOrgWelcome\(welcomeSession\.session\.access_token, newOrgData\.id\)/);
  assert.doesNotMatch(
    readFileSync(join(here, '../app/company/page.tsx'), 'utf8').slice(
      company.indexOf('async function ensureServiceCreatorLinked'),
      company.indexOf('function CompanyProfile')
    ),
    /postOrgWelcome/
  );
  assert.match(subnav, /\/admin\/god\/welcome-interests/);
  const interestApi = readFileSync(join(here, 'org-welcome-api.ts'), 'utf8');
  const interestPage = readFileSync(join(here, '../app/welcome/interest/page.tsx'), 'utf8');
  assert.match(interestApi, /welcomeInterestAbsoluteUrl/);
  assert.doesNotMatch(interestApi, /new URL\([^)]*req\.url/);
  assert.match(interestPage, /welcomeInterestAbsoluteUrl\('\/hub'\)/);
  assert.doesNotMatch(interestPage, /redirect\('\/hub'\)/);
});

test('migration 000985 matches organizations.id bigint and locks both tables to service role', () => {
  const sql = readFileSync(join(here, '../supabase/migrations/20261224_000985_org_welcome_emails.sql'), 'utf8');
  const rollback = readFileSync(
    join(here, '../supabase/migrations/20261224_000985_org_welcome_emails_rollback.sql'),
    'utf8'
  );
  assert.match(sql, /organization_id bigint NOT NULL REFERENCES public\.organizations\(id\)/);
  assert.match(sql, /UNIQUE \(organization_id\)|org_welcome_emails_organization_id_key UNIQUE \(organization_id\)/);
  assert.match(sql, /ENABLE ROW LEVEL SECURITY/);
  assert.match(sql, /REVOKE ALL ON TABLE public\.org_welcome_emails FROM PUBLIC, anon, authenticated/);
  assert.match(sql, /REVOKE ALL ON TABLE public\.org_feature_interests FROM PUBLIC, anon, authenticated/);
  assert.doesNotMatch(sql, /CREATE POLICY/);
  assert.match(sql, /Do not apply this file to the live project/);
  assert.match(rollback, /DROP TABLE IF EXISTS public\.org_feature_interests/);
  assert.match(rollback, /DROP TABLE IF EXISTS public\.org_welcome_emails/);
});
