import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NextRequest } from 'next/server';
import { OPTIONS, POST } from '../app/api/product-issues/route.ts';
import { getGodTable } from './god-tables.ts';
import { productIssueHtml, productIssueText, PRODUCT_ISSUE_UNEXPECTED_ERROR } from './product-issues.ts';
import {
  classifyProductIssueRequest,
  deriveProductIssueSource,
  isAllowedProductIssueOrigin,
  isMissingProductIssueSourceColumn,
  productIssueCorsHeaders,
  productIssuePreflight,
  productIssueRequestOrigin,
  productIssueVaryHeader,
  PRODUCT_ISSUE_EXACT_ORIGINS,
} from './product-issue-cors.ts';

const here = dirname(fileURLToPath(import.meta.url));

const APEX = 'https://medicalrepairnetwork.com';
const WWW = 'https://www.medicalrepairnetwork.com';
const NEWSLETTER = 'https://newsletter-preview--medicalrepairnetwork.netlify.app';
const PREVIEW = 'https://deploy-preview-42--medicalrepairnetwork.netlify.app';
const REPAIR = 'https://repairplanet.net';

function acao(origin: string): string | null {
  return productIssueCorsHeaders(origin)?.['Access-Control-Allow-Origin'] ?? null;
}

test('allowed origins get their own ACAO and never a star or credentials', () => {
  for (const origin of [APEX, WWW, NEWSLETTER, PREVIEW, ...PRODUCT_ISSUE_EXACT_ORIGINS]) {
    assert.equal(isAllowedProductIssueOrigin(origin), true, origin);
    const headers = productIssueCorsHeaders(origin);
    assert.ok(headers, origin);
    assert.equal(headers['Access-Control-Allow-Origin'], origin);
    assert.equal(headers['Access-Control-Allow-Methods'], 'POST, OPTIONS');
    assert.equal(headers['Access-Control-Allow-Headers'], 'Content-Type');
    assert.equal(headers['Access-Control-Allow-Credentials'], undefined);
    assert.equal(headers.Vary, undefined);
    assert.doesNotMatch(headers['Access-Control-Allow-Headers'], /authorization/i);
    assert.notEqual(headers['Access-Control-Allow-Origin'], '*');
  }
  assert.equal(acao(' https://MedicalRepairNetwork.com '), APEX);
  assert.equal(acao('https://a--medicalrepairnetwork.netlify.app'), 'https://a--medicalrepairnetwork.netlify.app');
  const maxPrefix = 'a' + 'b'.repeat(37) + 'c';
  assert.equal(maxPrefix.length, 39);
  assert.equal(
    acao(`https://${maxPrefix}--medicalrepairnetwork.netlify.app`),
    `https://${maxPrefix}--medicalrepairnetwork.netlify.app`
  );
});

test('disallowed origins get no ACAO and are not reflected', () => {
  const rejected = [
    'https://evil.example',
    'https://medicalrepairnetwork.com.evil.com',
    'https://www.medicalrepairnetwork.com.evil.com',
    'http://medicalrepairnetwork.com',
    'https://medicalrepairnetwork.com/',
    'https://medicalrepairnetwork.com/report',
    'https://medicalrepairnetwork.com:443',
    'https://user:pass@medicalrepairnetwork.com',
    'https://medicalrepairnetwork.netlify.app',
    'https://notmedicalrepairnetwork.netlify.app',
    'https://foo--other.netlify.app',
    'https://foo--medicalrepairnetwork.netlify.app.evil.com',
    'https://newsletter-preview--medicalrepairnetwork.netlify.app.evil.com',
    'https://--medicalrepairnetwork.netlify.app',
    'https://-bad--medicalrepairnetwork.netlify.app',
    'null',
    '*',
    REPAIR,
    '',
  ];
  for (const origin of rejected) {
    assert.equal(isAllowedProductIssueOrigin(origin), false, origin);
    assert.equal(productIssueCorsHeaders(origin), null, origin);
    assert.equal(acao(origin), null, origin);
  }
  const tooLong = 'a'.repeat(40);
  assert.equal(acao(`https://${tooLong}--medicalrepairnetwork.netlify.app`), null);
  assert.equal(productIssueCorsHeaders('https://evil.example')?.['Access-Control-Allow-Origin'], undefined);
});

test('preflight allows POST and OPTIONS for an allowlisted origin only', () => {
  const ok = productIssuePreflight(APEX);
  assert.equal(ok.status, 204);
  assert.equal(ok.headers['Access-Control-Allow-Origin'], APEX);
  assert.equal(ok.headers['Access-Control-Allow-Methods'], 'POST, OPTIONS');
  assert.equal(ok.headers['Access-Control-Allow-Headers'], 'Content-Type');
  assert.equal(ok.headers['Access-Control-Allow-Credentials'], undefined);
  assert.equal(ok.headers.Vary, 'Origin');

  const newsletter = productIssuePreflight(NEWSLETTER);
  assert.equal(newsletter.headers['Access-Control-Allow-Origin'], NEWSLETTER);

  const preview = productIssuePreflight('https://branch-name--medicalrepairnetwork.netlify.app');
  assert.equal(
    preview.headers['Access-Control-Allow-Origin'],
    'https://branch-name--medicalrepairnetwork.netlify.app'
  );

  const blocked = productIssuePreflight('https://evil.example');
  assert.equal(blocked.status, 204);
  assert.equal(blocked.headers['Access-Control-Allow-Origin'], undefined);
  assert.equal(blocked.headers.Vary, 'Origin');
  assert.deepEqual(Object.keys(blocked.headers), ['Vary']);

  const missing = productIssuePreflight(null);
  assert.equal(missing.headers['Access-Control-Allow-Origin'], undefined);
  assert.equal(missing.headers.Vary, 'Origin');

  const home = productIssuePreflight(REPAIR);
  assert.equal(home.headers['Access-Control-Allow-Origin'], undefined);
  assert.equal(home.headers.Vary, 'Origin');
});

test('Vary: Origin is appended and not duplicated', () => {
  assert.equal(productIssueVaryHeader(null), 'Origin');
  assert.equal(productIssueVaryHeader(''), 'Origin');
  assert.equal(productIssueVaryHeader('Accept-Encoding'), 'Accept-Encoding, Origin');
  assert.equal(productIssueVaryHeader('Accept-Encoding,'), 'Accept-Encoding, Origin');
  assert.equal(productIssueVaryHeader('Origin'), 'Origin');
  assert.equal(productIssueVaryHeader('accept-encoding, origin'), 'accept-encoding, origin');
  assert.equal(productIssueVaryHeader('*'), '*');
  assert.equal(productIssueVaryHeader('Accept-Encoding, *'), 'Accept-Encoding, *');
});

test('source comes from the allowed Origin, not from the client field', () => {
  const fromMrn = deriveProductIssueSource(APEX, 'repairplanet');
  assert.equal(fromMrn.ok, true);
  if (fromMrn.ok) assert.equal(fromMrn.source, 'medicalrepairnetwork');

  const www = deriveProductIssueSource(WWW);
  assert.equal(www.ok, true);
  if (www.ok) assert.equal(www.source, 'medicalrepairnetwork');

  const preview = deriveProductIssueSource(PREVIEW, 'medicalrepairnetwork');
  assert.equal(preview.ok, true);
  if (preview.ok) assert.equal(preview.source, 'medicalrepairnetwork');

  const sameOrigin = deriveProductIssueSource(REPAIR, 'medicalrepairnetwork');
  assert.equal(sameOrigin.ok, true);
  if (sameOrigin.ok) assert.equal(sameOrigin.source, 'repairplanet');

  const omitted = deriveProductIssueSource(null, 'medicalrepairnetwork');
  assert.equal(omitted.ok, true);
  if (omitted.ok) assert.equal(omitted.source, 'repairplanet');

  const spoofed = deriveProductIssueSource('https://evil.example', 'medicalrepairnetwork');
  assert.equal(spoofed.ok, true);
  if (spoofed.ok) assert.equal(spoofed.source, 'repairplanet');

  const blank = deriveProductIssueSource(APEX, '   ');
  assert.equal(blank.ok, true);
  if (blank.ok) assert.equal(blank.source, 'medicalrepairnetwork');

  const bad = deriveProductIssueSource(APEX, 'other-site');
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.equal(bad.error, 'Source is not recognized.');
  assert.equal(deriveProductIssueSource(REPAIR, 12).ok, false);
});

test('same-origin RepairPlanet requests stay anonymous-capable and get no CORS headers', () => {
  const requestOrigin = productIssueRequestOrigin({
    forwardedHost: 'repairplanet.net',
    host: 'internal.example',
    forwardedProto: 'https',
    fallbackOrigin: 'http://localhost:8888',
  });
  assert.equal(requestOrigin, REPAIR);
  const same = classifyProductIssueRequest({ originHeader: REPAIR, requestOrigin });
  assert.equal(same.crossOrigin, false);
  assert.equal(same.corsHeaders, null);
  assert.equal(same.source, 'repairplanet');
  assert.equal(same.sourceOrigin, null);

  const noOrigin = classifyProductIssueRequest({ originHeader: null, requestOrigin });
  assert.equal(noOrigin.crossOrigin, false);
  assert.equal(noOrigin.corsHeaders, null);
  assert.equal(noOrigin.source, 'repairplanet');

  const mrn = classifyProductIssueRequest({ originHeader: WWW, requestOrigin });
  assert.equal(mrn.crossOrigin, true);
  assert.equal(mrn.corsHeaders?.['Access-Control-Allow-Origin'], WWW);
  assert.equal(mrn.source, 'medicalrepairnetwork');
  assert.equal(mrn.sourceOrigin, WWW);

  const evil = classifyProductIssueRequest({ originHeader: 'https://evil.example', requestOrigin });
  assert.equal(evil.crossOrigin, true);
  assert.equal(evil.corsHeaders, null);
  assert.equal(evil.source, 'repairplanet');

  const localOrigin = productIssueRequestOrigin({
    host: 'localhost:3000',
    fallbackOrigin: 'http://localhost:3000',
  });
  assert.equal(localOrigin, 'http://localhost:3000');
  const dev = classifyProductIssueRequest({
    originHeader: 'http://localhost:3000',
    requestOrigin: localOrigin,
  });
  assert.equal(dev.crossOrigin, false);
  assert.equal(dev.corsHeaders, null);
});

test('team email names the source, and a missing source column is the only fallback', () => {
  const report = {
    whatHappened: 'The report form on the static site did not show a confirmation.',
    pageUrl: 'https://medicalrepairnetwork.com/support',
    userAgent: 'TestAgent',
  };
  const text = productIssueText({
    report,
    reporterEmail: 'guest@clinic.example',
    source: 'medicalrepairnetwork',
    sourceOrigin: APEX,
  });
  const html = productIssueHtml({
    report,
    reporterEmail: 'guest@clinic.example',
    source: 'medicalrepairnetwork',
    sourceOrigin: APEX,
  });
  assert.match(text, /Source: medicalrepairnetwork \(https:\/\/medicalrepairnetwork\.com\)/);
  assert.match(html, /Source:/);
  assert.match(html, /medicalrepairnetwork \(https:\/\/medicalrepairnetwork\.com\)/);
  assert.doesNotMatch(html, /<script/i);

  const ignored = productIssueText({
    report,
    source: 'medicalrepairnetwork',
    sourceOrigin: 'https://evil.example/<script>',
  });
  assert.match(ignored, /Source: medicalrepairnetwork$/m);
  assert.doesNotMatch(ignored, /evil\.example/);

  const home = productIssueText({ report });
  assert.match(home, /Source: repairplanet/);

  assert.equal(
    isMissingProductIssueSourceColumn({
      code: 'PGRST204',
      message: "Could not find the 'source' column of 'product_issue_reports' in the schema cache",
    }),
    true
  );
  assert.equal(
    isMissingProductIssueSourceColumn({
      code: '42703',
      message: 'column "source" of relation "product_issue_reports" does not exist',
    }),
    true
  );
  assert.equal(
    isMissingProductIssueSourceColumn({
      code: '42703',
      message: 'column "page_url" of relation "product_issue_reports" does not exist',
    }),
    false
  );
  assert.equal(
    isMissingProductIssueSourceColumn({
      code: '23514',
      message: 'new row violates check constraint "product_issue_reports_source_check"',
    }),
    false
  );

  const god = getGodTable('product_issue_reports');
  assert.ok(god);
  assert.ok(god.listColumns.includes('source'));
});

test('route preflight and error responses follow the allowlist and ignore cross-origin auth', async () => {
  const route = readFileSync(join(here, '../app/api/product-issues/route.ts'), 'utf8');
  assert.match(route, /export function OPTIONS/);
  assert.match(route, /productIssuePreflight/);
  assert.match(route, /classifyProductIssueRequest/);
  assert.match(route, /requestClass\.crossOrigin[\s\S]*await optionalCaller\(req\)/);
  assert.match(route, /isMissingProductIssueSourceColumn/);
  assert.match(route, /parseProductIssueSource/);
  assert.doesNotMatch(route, /Access-Control-Allow-Credentials/);
  assert.doesNotMatch(route, /Access-Control-Allow-Origin['"]?\s*[:=]\s*['"]\*['"]/);
  assert.doesNotMatch(route, /const retry = await admin\.from\('product_issue_reports'\)/);

  const up = readFileSync(
    join(here, '../supabase/migrations/20261129_000978_product_issue_report_source.sql'),
    'utf8'
  );
  const down = readFileSync(
    join(here, '../supabase/migrations/20261129_000978_product_issue_report_source_rollback.sql'),
    'utf8'
  );
  assert.match(up, /ADD COLUMN IF NOT EXISTS source text/);
  assert.match(up, /source IN \('repairplanet', 'medicalrepairnetwork'\)/);
  assert.match(up, /000978/);
  assert.match(up, /psql "\$DATABASE_URL" -v ON_ERROR_STOP=1 -1/);
  assert.match(up, /20261129_000978_product_issue_report_source\.sql/);
  assert.match(down, /DROP COLUMN IF EXISTS source/);
  assert.match(down, /psql "\$DATABASE_URL" -v ON_ERROR_STOP=1 -1/);
  assert.match(down, /20261129_000978_product_issue_report_source_rollback\.sql/);

  const allowed = await OPTIONS(
    new NextRequest('https://repairplanet.net/api/product-issues', {
      method: 'OPTIONS',
      headers: { origin: APEX, 'access-control-request-method': 'POST' },
    })
  );
  assert.equal(allowed.status, 204);
  assert.equal(allowed.headers.get('access-control-allow-origin'), APEX);
  assert.equal(allowed.headers.get('access-control-allow-methods'), 'POST, OPTIONS');
  assert.equal(allowed.headers.get('access-control-allow-headers'), 'Content-Type');
  assert.equal(allowed.headers.get('access-control-allow-credentials'), null);
  assert.match(allowed.headers.get('vary') || '', /(^|,)\s*origin\s*(,|$)/i);

  const blocked = await OPTIONS(
    new NextRequest('https://repairplanet.net/api/product-issues', {
      method: 'OPTIONS',
      headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' },
    })
  );
  assert.equal(blocked.status, 204);
  assert.equal(blocked.headers.get('access-control-allow-origin'), null);
  assert.match(blocked.headers.get('vary') || '', /(^|,)\s*origin\s*(,|$)/i);

  const short = JSON.stringify({ whatHappened: 'too short' });
  const headers = (origin: string | null, ip: string): Record<string, string> => {
    const h: Record<string, string> = {
      'content-type': 'application/json',
      host: 'repairplanet.net',
      'x-forwarded-proto': 'https',
      'x-nf-client-connection-ip': ip,
      authorization: 'Bearer stolen-session',
    };
    if (origin) h.origin = origin;
    return h;
  };
  const post = (origin: string | null, ip: string, body = short) =>
    POST(
      new NextRequest('https://repairplanet.net/api/product-issues', {
        method: 'POST',
        headers: headers(origin, ip),
        body,
      })
    );

  const fromMrn = await post(APEX, '203.0.113.21');
  assert.equal(fromMrn.status, 400);
  assert.equal(fromMrn.headers.get('access-control-allow-origin'), APEX);
  assert.equal(fromMrn.headers.get('access-control-allow-credentials'), null);
  assert.match(fromMrn.headers.get('vary') || '', /(^|,)\s*origin\s*(,|$)/i);

  const fromEvil = await post('https://evil.example', '203.0.113.22');
  assert.equal(fromEvil.status, 400);
  assert.equal(fromEvil.headers.get('access-control-allow-origin'), null);
  assert.match(fromEvil.headers.get('vary') || '', /(^|,)\s*origin\s*(,|$)/i);

  const fromHome = await post(REPAIR, '203.0.113.23');
  assert.equal(fromHome.status, 400);
  assert.equal(fromHome.headers.get('access-control-allow-origin'), null);
  assert.match(fromHome.headers.get('vary') || '', /(^|,)\s*origin\s*(,|$)/i);

  const noOrigin = await post(null, '203.0.113.25');
  assert.equal(noOrigin.status, 400);
  assert.equal(noOrigin.headers.get('access-control-allow-origin'), null);
  assert.match(noOrigin.headers.get('vary') || '', /(^|,)\s*origin\s*(,|$)/i);

  const badSource = await post(
    PREVIEW,
    '203.0.113.24',
    JSON.stringify({
      whatHappened: 'The save button stayed disabled after I added a line item.',
      email: 'guest@clinic.example',
      source: 'not-a-site',
    })
  );
  assert.equal(badSource.status, 400);
  const badJson = (await badSource.json()) as { error?: string };
  assert.equal(badJson.error, 'Source is not recognized.');
  assert.equal(badSource.headers.get('access-control-allow-origin'), PREVIEW);
  assert.match(badSource.headers.get('vary') || '', /(^|,)\s*origin\s*(,|$)/i);

  assert.match(route, /PRODUCT_ISSUE_UNEXPECTED_ERROR/);
  assert.doesNotMatch(route, /error:\s*message/);
  assert.doesNotMatch(route, /e\.message/);

  const secret = 'postgres://user:super-secret@db.internal/app';
  const boom = new NextRequest('https://repairplanet.net/api/product-issues', {
    method: 'POST',
    headers: {
      origin: REPAIR,
      host: 'repairplanet.net',
      'x-forwarded-proto': 'https',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ whatHappened: 'too short' }),
  });
  const origGet = boom.headers.get.bind(boom.headers);
  boom.headers.get = (name: string) => {
    if (name.toLowerCase() === 'x-nf-client-connection-ip') throw new Error(secret);
    return origGet(name);
  };
  const failed = await POST(boom);
  assert.equal(failed.status, 500);
  const failedJson = (await failed.json()) as { error?: string };
  assert.equal(failedJson.error, PRODUCT_ISSUE_UNEXPECTED_ERROR);
  assert.equal(JSON.stringify(failedJson).includes('super-secret'), false);
  assert.match(failed.headers.get('vary') || '', /(^|,)\s*origin\s*(,|$)/i);
  assert.equal(failed.headers.get('access-control-allow-origin'), null);
});
