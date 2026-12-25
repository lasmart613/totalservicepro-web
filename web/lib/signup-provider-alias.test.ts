import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { NextRequest } from 'next/server';
import { middleware } from '../middleware.ts';
import { PUBLIC_PATHS } from './i18n/locales.ts';
import { PUBLIC_SITEMAP_PATHS } from './seo.ts';
import {
  SIGNUP_COMPANY_PATH,
  SIGNUP_PROVIDER_ALIAS,
  mapSignupProviderPath,
} from './signup-provider-alias.ts';

const here = dirname(fileURLToPath(import.meta.url));
const webDir = join(here, '..');

test('provider signup alias maps to the repair-company form', () => {
  assert.equal(mapSignupProviderPath('/signup/provider'), '/signup/company');
  assert.equal(mapSignupProviderPath('/signup/provider/'), '/signup/company');
  assert.equal(mapSignupProviderPath('/de/signup/provider'), '/de/signup/company');
  assert.equal(mapSignupProviderPath('/fa/signup/provider/'), '/fa/signup/company');
  assert.equal(mapSignupProviderPath('/ar/signup/provider'), '/ar/signup/company');
  assert.equal(mapSignupProviderPath('/signup/company'), null);
  assert.equal(mapSignupProviderPath('/signup/supplier'), null);
  assert.equal(mapSignupProviderPath('/signup/providers'), null);
  assert.equal(mapSignupProviderPath('/signup/provider/extra'), null);
  assert.equal(mapSignupProviderPath('/xx/signup/provider'), null);
});

test('middleware permanently redirects /signup/provider and keeps the query string', () => {
  const res = middleware(new NextRequest('https://repairplanet.net/signup/provider?next=/directory'));
  assert.equal(res.status, 308);
  assert.equal(res.headers.get('location'), 'https://repairplanet.net/signup/company?next=/directory');

  const locale = middleware(new NextRequest('https://repairplanet.net/de/signup/provider'));
  assert.equal(locale.status, 308);
  assert.equal(locale.headers.get('location'), 'https://repairplanet.net/de/signup/company');

  const live = middleware(new NextRequest('https://repairplanet.net/signup/company'));
  assert.equal(live.headers.get('location'), null);
  assert.equal(live.headers.get('x-middleware-next'), '1');
});

test('company signup remains the canonical public route; provider stays an alias', () => {
  assert.equal(existsSync(join(webDir, 'app/signup/company/page.tsx')), true);
  assert.equal(existsSync(join(webDir, 'app/signup/provider/page.tsx')), false);
  assert.equal(PUBLIC_PATHS.has(SIGNUP_COMPANY_PATH), true);
  assert.equal(PUBLIC_PATHS.has(SIGNUP_PROVIDER_ALIAS), false);
  assert.equal((PUBLIC_SITEMAP_PATHS as readonly string[]).includes(SIGNUP_COMPANY_PATH), true);
  assert.equal((PUBLIC_SITEMAP_PATHS as readonly string[]).includes(SIGNUP_PROVIDER_ALIAS), false);

  const nextConfig = readFileSync(join(webDir, 'next.config.mjs'), 'utf8');
  const redirectsBlock = nextConfig.slice(
    nextConfig.indexOf('async redirects'),
    nextConfig.indexOf('async headers'),
  );
  assert.match(redirectsBlock, /source: '\/signup\/provider'/);
  assert.match(redirectsBlock, /destination: '\/signup\/company'/);
  assert.match(redirectsBlock, /signup\/provider/);
  assert.match(redirectsBlock, /:locale\(fa\|es\|fr\|he\|it\|de\|pt\|ar\)\/signup\/provider/);

  const chooser = readFileSync(join(webDir, 'app/signup/page.tsx'), 'utf8');
  assert.match(chooser, /href="\/signup\/company"/);
  assert.doesNotMatch(chooser, /\/signup\/provider/);
});
