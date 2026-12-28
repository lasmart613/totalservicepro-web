import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  applySavedLetterheadToCache,
  letterheadForReportSave,
  letterheadFromSavedReport,
} from './service-report-letterhead.ts';

const web = join(dirname(fileURLToPath(import.meta.url)), '..');

const saved = {
  tech_company_name: 'Ocean Laser',
  tech_company_address: '10 Pier Ave',
  tech_company_city: 'San Diego',
  tech_company_state: 'CA',
  tech_company_phone: '619-555-0100',
  tech_company_logo_url: 'https://cdn.example.com/ocean.png',
};

const otherShop = {
  company_name: 'Cedar Laser',
  company_address: '99 Shop Rd',
  company_city: 'Austin',
  company_state: 'TX',
  company_phone: '512-555-0199',
  company_logo_url: 'https://cdn.example.com/cedar.png',
};

test('updating a report keeps the owning organization letterhead', () => {
  const letterhead = letterheadForReportSave({
    updating: true,
    saved,
    activeCache: otherShop,
  });
  assert.equal(letterhead.tech_company_name, 'Ocean Laser');
  assert.equal(letterhead.tech_company_city, 'San Diego');
  assert.equal(letterhead.tech_company_logo_url, 'https://cdn.example.com/ocean.png');
});

test('a new report still stamps the active organization letterhead', () => {
  const letterhead = letterheadForReportSave({
    updating: false,
    saved,
    activeCache: otherShop,
  });
  assert.equal(letterhead.tech_company_name, 'Cedar Laser');
  assert.equal(letterhead.tech_company_city, 'Austin');
});

test('loading a saved report restores its letterhead onto the form cache', () => {
  const cache = applySavedLetterheadToCache(otherShop, saved);
  assert.equal(cache.company_name, 'Ocean Laser');
  assert.equal(cache.company_city, 'San Diego');
  assert.equal(letterheadFromSavedReport(saved).tech_company_name, 'Ocean Laser');
});

test('web and Android report saves preserve letterhead and check membership', () => {
  const webSrc = readFileSync(join(web, 'app/reports/new/NewServiceReportClient.tsx'), 'utf8');
  assert.match(webSrc, /letterheadForReportSave/);
  assert.match(webSrc, /lookupCurrentOrgMembership/);
  assert.match(webSrc, /savedLetterheadRef/);
  const android = readFileSync(join(web, '../app/src/main/assets/service_report.html'), 'utf8');
  assert.match(android, /savedReportLetterhead/);
  assert.match(android, /organization_memberships/);
  assert.match(android, /You must be a current member of the organization that owns this report/);
});
