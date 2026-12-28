import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const asset = (name: string) => readFileSync(join(here, '../../app/src/main/assets', name), 'utf8');

test('offline helpers reject a blank-looking fax and accept a phone-shaped one', async () => {
  const parity = require('../../app/src/main/assets/tsp-parity.js');
  assert.equal(parity.faxError(''), null);
  assert.equal(parity.normalizeFax(''), null);
  assert.equal(parity.normalizeFax('   '), null);
  assert.match(parity.faxError('123'), /7–20 digits/);
  assert.equal(parity.normalizeFax('480-555-0199'), '480-555-0199');
  assert.equal(parity.normalizeLine2(''), null);
  assert.equal(parity.normalizeLine2('Suite 4'), 'Suite 4');
  assert.throws(() => parity.normalizeLine2('x'.repeat(201)), /200/);
  assert.equal(parity.equipmentTypeOrNull('beds'), 'beds');
  assert.equal(parity.equipmentTypeOrNull('not-a-type'), null);
  assert.deepEqual(parity.notesPatch(null, 'secret'), {});
  assert.deepEqual(parity.notesPatch({ notes: 'a', tax_id: null }, 'b'), { notes: 'b' });
  const asFile = (bytes: number[]) => ({
    size: bytes.length,
    type: '',
    slice() {
      return { arrayBuffer: async () => Uint8Array.from(bytes).buffer };
    },
  });
  const checked = await parity.inspectImage(asFile([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  assert.equal(checked.ok, true);
  assert.equal(checked.contentType, 'image/png');
  const rejected = await parity.inspectImage(asFile([0x47, 0x49, 0x46, 0x38]));
  assert.equal(rejected.ok, false);
});

test('customer, invoice, and manual offline assets match the live write path', () => {
  const directory = asset('customer_directory.html');
  const profile = asset('customer_profile.html');
  const invoices = asset('invoices_list.html');
  const estimates = asset('estimates_list.html');
  const invoiceForm = asset('invoice_form.html');
  const estimate = asset('estimate_generator.html');
  const report = asset('service_report.html');
  const market = asset('marketplace.html');
  const parts = asset('parts_catalog.html');
  const library = asset('manual_library.html');
  const manuals = asset('service_manuals.html');
  const viewer = asset('pdf_viewer.html');
  const onboarding = asset('onboarding.html');

  for (const src of [directory, profile, invoiceForm, estimate, report, onboarding]) {
    assert.match(src, /tspFaxError|tspNormalizeFax/);
    assert.doesNotMatch(src, /from\('organizations'\)[\s\S]{0,80}\.select\(\s*['"]\*['"]\s*\)/);
  }
  assert.match(directory, /create_shop_customer_org|tspCreateShopCustomerOrg/);
  assert.match(directory, /organization_customers|tspLinkedCustomerIds/);
  assert.match(profile, /org_private_fields|tspLoadOrgPrivateFields/);
  assert.match(profile, /customer_organization_id/);
  assert.doesNotMatch(invoices, /Desert Dermatology/);
  assert.doesNotMatch(estimates, /Desert Dermatology/);
  assert.doesNotMatch(estimates, /City Medical Center/);
  assert.match(invoices, /tspDocNumber/);
  assert.match(invoices, /Retry/);
  assert.match(invoices, /invoice_form\.html\?id=/);
  assert.match(estimate, /Beds \/ exam tables & chairs/);
  assert.match(estimate, /pulseCountWrap/);
  assert.match(estimate, /equipmentType === 'laser'|type === 'laser'/);
  assert.match(estimate, /clinicEquipment/);
  assert.match(report, /work_performed/);
  assert.match(report, /pending_issues/);
  assert.match(report, /replace_service_report_items/);
  assert.match(report, /sr_template_sections/);
  assert.doesNotMatch(market, /object\/public\/marketplace-images/);
  assert.match(market, /\/listings\//);
  assert.match(market, /tspInspectImage/);
  assert.match(market, /tspSignStorageUrls/);
  assert.match(asset('tsp-parity.js'), /\/api\/storage\/signed-urls/);
  assert.doesNotMatch(parts, /marketplace-images/);
  assert.doesNotMatch(parts, /equipment-photos/);
  assert.match(parts, /\/api\/parts\/photos/);
  assert.match(parts, /tspInspectImage/);
  const company = asset('company_profile.html');
  const user = asset('user_profile.html');
  assert.match(company, /tspInspectImage/);
  assert.match(company, /\/logo\./);
  assert.match(company, /logos\//);
  assert.match(user, /tspInspectImage/);
  assert.match(user, /\/avatar\./);
  assert.match(user, /avatars\//);
  assert.match(onboarding, /tspInspectImage/);
  assert.match(invoiceForm, /amount_paid/);
  assert.match(invoiceForm, /organization_memberships/);
  assert.match(invoiceForm, /Could not load the stored payment/);
  assert.match(library, /action:\s*'add'/);
  assert.match(library, /source:\s*'android'/);
  assert.match(library, /organization_manuals/);
  assert.match(manuals, /organization_manuals/);
  assert.match(manuals, /published/);
  assert.match(viewer, /not_found/);
  assert.match(viewer, /access_token/);
  assert.doesNotMatch(onboarding, /organizations\(\*\)/);
});

test('grok voice treats repair_ai_forbidden as a denial, not a device-voice fallback', () => {
  const voice = require('../../app/src/main/assets/grok-voice.js');
  assert.equal(
    voice.edgeDenialMessage(403, { error: 'repair_ai_forbidden', message: 'Repair AI is for service companies.' }),
    'Repair AI is for service companies.'
  );
  assert.equal(voice.edgeDenialMessage(403, { error: 'library_full', library_full: true, message: 'Library is full.' }), 'Library is full.');
  assert.equal(voice.edgeDenialMessage(429, { error: 'repair_ai_forbidden' }), null);
  const speech = readFileSync(join(here, '../../app/src/main/java/com/photometrytools/GrokSpeech.java'), 'utf8');
  assert.match(speech, /repair_ai_forbidden/);
  assert.match(speech, /return "forbidden"/);
  const html = asset('ai_assistant.html');
  assert.match(html, /edgeDenialMessage/);
  assert.match(html, /result === 'forbidden'/);
});
