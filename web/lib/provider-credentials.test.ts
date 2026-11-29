import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AR_COPY } from './ar/copy.ts';
import { DE_COPY } from './de/copy.ts';
import { ES_COPY } from './es/copy.ts';
import { FA_COPY } from './fa/copy.ts';
import { FR_COPY } from './fr/copy.ts';
import { HE_COPY } from './he/copy.ts';
import { IT_COPY } from './it/copy.ts';
import { PT_COPY } from './pt/copy.ts';
import {
  CREDENTIAL_COPY_KEYS,
  CREDENTIAL_FILE_MAX_BYTES,
  attachCredentialCounts,
  credentialExpiryWhen,
  credentialIsExpired,
  credentialObjectPath,
  detectCredentialFile,
  inspectCredentialBytes,
  projectPublicCredential,
  projectPublicCredentials,
  validateCredential,
} from './provider-credentials.ts';

const here = dirname(fileURLToPath(import.meta.url));
const migration = readFileSync(join(here, '../supabase/migrations/20261129_000979_provider_credentials.sql'), 'utf8');
const rollback = readFileSync(join(here, '../supabase/migrations/20261129_000979_provider_credentials_rollback.sql'), 'utf8');
const copies = [AR_COPY, DE_COPY, ES_COPY, FA_COPY, FR_COPY, HE_COPY, IT_COPY, PT_COPY];

const SECRET = 'SECRET-NUM-99';
const IMAGE = '88031/org/11111111-1111-1111-1111-111111111111.png';

test('validation requires a name and keeps expires on or after issued', () => {
  assert.equal(validateCredential({ type: 'license', name: '  ' }).ok, false);
  const bad = validateCredential({
    type: 'license',
    name: 'State license',
    issuedOn: '2026-05-02',
    expiresOn: '2026-05-01',
  });
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.equal(bad.error, 'The expiration date must be on or after the issued date.');
  const good = validateCredential({
    type: 'certificate',
    name: '  Laser safety  ',
    issuer: '  ',
    credentialNumber: ' A-1 ',
    issuedOn: '2020-01-01',
    expiresOn: '2028-03-15',
    showOnPublicProfile: false,
  });
  assert.deepEqual(good, {
    ok: true,
    value: {
      type: 'certificate',
      name: 'Laser safety',
      issuer: null,
      credentialNumber: 'A-1',
      issuedOn: '2020-01-01',
      expiresOn: '2028-03-15',
      showOnPublicProfile: false,
    },
  });
  assert.equal(validateCredential({ type: 'nope', name: 'X' }).ok, false);
  assert.equal(validateCredential({ type: 'credential', name: 'X', expiresOn: '2026-02-31' }).ok, false);
});

test('public projection never includes the number or the image', () => {
  const now = new Date('2026-11-29T12:00:00Z');
  const projected = projectPublicCredential(
    {
      name: ' Laser safety ',
      issuer: 'Board',
      type: 'certificate',
      expires_on: '2028-03-01',
      credential_number: SECRET,
      image_path: IMAGE,
      image: IMAGE,
      user_id: 'aaaaaaaa-0000-0000-0000-000000000032',
      show_on_public_profile: false,
    },
    now
  );
  assert.deepEqual(projected, {
    name: 'Laser safety',
    issuer: 'Board',
    type: 'certificate',
    expires_on: '2028-03-01',
    expired: false,
  });
  const json = JSON.stringify(projected);
  assert.equal(json.includes(SECRET), false);
  assert.equal(json.includes(IMAGE), false);
  assert.equal(json.includes('credential_number'), false);
  assert.equal(json.includes('image'), false);
  assert.deepEqual(Object.keys(projected ?? {}).sort(), ['expired', 'expires_on', 'issuer', 'name', 'type']);

  const list = projectPublicCredentials(
    [
      { name: 'Old', type: 'license', expires_on: '2020-01-15', credential_number: SECRET, image_path: IMAGE },
      { name: '', type: 'license' },
      { type: 'certificate', name: 'Missing date' },
      'nope',
    ],
    now
  );
  assert.equal(list.length, 2);
  assert.equal(list[0].expired, true);
  assert.equal(list[1].expires_on, null);
  assert.equal(JSON.stringify(list).includes(SECRET), false);
  assert.equal(projectPublicCredentials({ credential_number: SECRET }).length, 0);
});

test('expiry text is MMM YYYY or expired', () => {
  const now = new Date('2026-11-29T00:00:00Z');
  assert.equal(credentialIsExpired('2026-11-28', now), true);
  assert.equal(credentialIsExpired('2026-11-29', now), false);
  assert.equal(credentialExpiryWhen('2028-03-01'), 'Mar 2028');
  assert.equal(credentialExpiryWhen('2028-03-01T00:00:00Z'), null);
  assert.equal(credentialExpiryWhen(null), null);
});

test('upload checks accept png jpeg webp pdf and refuse size, svg, and a renamed file', () => {
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
  const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]);
  const webp = Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
  const pdf = Uint8Array.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34]);
  const svg = Uint8Array.from(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg">'));
  assert.equal(detectCredentialFile(png)?.extension, 'png');
  assert.equal(detectCredentialFile(jpeg)?.contentType, 'image/jpeg');
  assert.equal(detectCredentialFile(webp)?.extension, 'webp');
  assert.equal(detectCredentialFile(pdf)?.contentType, 'application/pdf');
  assert.equal(detectCredentialFile(svg), null);
  assert.equal(inspectCredentialBytes(12, png).ok, true);
  assert.equal(inspectCredentialBytes(CREDENTIAL_FILE_MAX_BYTES + 1, png).ok, false);
  assert.equal(inspectCredentialBytes(4, svg).ok, false);
  const gif = Uint8Array.from(new TextEncoder().encode('GIF89a'));
  assert.equal(inspectCredentialBytes(gif.length, gif).ok, false);
});

test('object paths stay inside the org and the owner scope', () => {
  const id = '11111111-1111-1111-1111-111111111111';
  const user = 'AAAAAAAA-0000-0000-0000-000000000032';
  assert.equal(credentialObjectPath({ organizationId: 88031, userId: null, credentialId: id, extension: 'png' }), `88031/org/${id}.png`);
  assert.equal(
    credentialObjectPath({ organizationId: 88031, userId: user, credentialId: id, extension: 'PDF' }),
    `88031/${user.toLowerCase()}/${id}.pdf`
  );
  assert.equal(credentialObjectPath({ organizationId: 0, userId: null, credentialId: id, extension: 'png' }), null);
  assert.equal(credentialObjectPath({ organizationId: 88031, userId: '../88032', credentialId: id, extension: 'png' }), null);
  assert.equal(credentialObjectPath({ organizationId: 88031, userId: null, credentialId: id, extension: 'svg' }), null);
  assert.equal(credentialObjectPath({ organizationId: 88031, userId: null, credentialId: 'not-a-uuid', extension: 'png' }), null);
});

test('directory counts do not copy private fields onto a listing', () => {
  const rows = attachCredentialCounts([{ id: 5, name: 'Acme' }], [
    { organization_id: 5, public_count: 2, credential_number: SECRET, image_path: IMAGE },
  ]);
  assert.equal(rows[0].credentialCount, 2);
  assert.equal(JSON.stringify(rows).includes(SECRET), false);
  assert.equal('credential_number' in rows[0], false);
  assert.equal(attachCredentialCounts([{ id: 5 }], [{ organization_id: 5, public_count: 0 }])[0].credentialCount, null);
});

test('000979 migration is one psql -1 script and the public function omits the number and image', () => {
  assert.doesNotMatch(migration, /^\s*BEGIN;/m);
  assert.doesNotMatch(migration, /^\s*COMMIT;/m);
  assert.doesNotMatch(rollback, /^\s*BEGIN;/m);
  assert.doesNotMatch(migration, /pg_catalog\.(extract|coalesce)\b/i);
  assert.doesNotMatch(rollback, /pg_catalog\.(extract|coalesce)\b/i);
  assert.match(migration, /provider-credentials/);
  assert.match(migration, /public = false/);
  assert.match(migration, /5242880/);
  assert.match(migration, /application\/pdf/);
  assert.match(migration, /owner = auth\.uid\(\)/);
  const pub = migration.slice(
    migration.indexOf('FUNCTION public.provider_credentials_public'),
    migration.indexOf('COMMENT ON FUNCTION public.provider_credentials_public')
  );
  assert.doesNotMatch(pub, /credential_number/);
  assert.doesNotMatch(pub, /image_path/);
  assert.match(pub, /show_on_public_profile IS TRUE/);
  assert.match(pub, /SET search_path = ''/);
  const counts = migration.slice(
    migration.indexOf('FUNCTION public.provider_credential_public_counts'),
    migration.indexOf('COMMENT ON FUNCTION public.provider_credential_public_counts')
  );
  assert.doesNotMatch(counts, /credential_number/);
  assert.doesNotMatch(counts, /image/);
  assert.match(rollback, /DROP TABLE IF EXISTS public\.provider_credentials/);
  assert.match(rollback, /DELETE FROM storage\.buckets WHERE id = 'provider-credentials'/);
});

test('locale copy files have every new credential string', () => {
  for (const copy of copies) {
    for (const key of CREDENTIAL_COPY_KEYS) {
      assert.equal(typeof copy[key], 'string', key);
      assert.ok(copy[key].length > 0, key);
    }
  }
});

test('directory profile route projects credentials and does not return the raw rpc row', () => {
  const route = readFileSync(join(here, '../app/api/directory/profile/route.ts'), 'utf8');
  assert.match(route, /projectPublicCredentials/);
  assert.doesNotMatch(route, /credential_number/);
  assert.doesNotMatch(route, /image_path/);
});
