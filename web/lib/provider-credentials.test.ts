import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { emptyCredentialBucket, orphanedCredentialPaths } from '../scripts/purge-orphaned-provider-credentials.mjs';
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
  CREDENTIAL_SIGNED_URL_SECONDS,
  credentialExpiryWhen,
  credentialFileUploadAllowed,
  credentialFileVisible,
  credentialIsExpired,
  credentialObjectPath,
  credentialStorageCleanup,
  CREDENTIAL_FILE_PROBE_LIMIT,
  CREDENTIAL_PRIVATE_FILE_LIMIT,
  credentialFileClientIp,
  credentialFileRateBucket,
  credentialRateLimited,
  credentialUploadLimited,
  pruneCredentialUploadWindows,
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
const PUBLIC_ID = '11111111-1111-1111-1111-111111111111';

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
    visibleToTeam: false,
    visibleToCustomers: true,
    visibleToPublic: false,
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
      visibleToTeam: false,
      visibleToCustomers: true,
      visibleToPublic: false,
    },
  });
  assert.equal(validateCredential({ type: 'nope', name: 'X' }).ok, false);
  assert.equal(validateCredential({ type: 'credential', name: 'X', expiresOn: '2026-02-31' }).ok, false);
});

test('public projection keeps the entry and drops the number, the file, and the path', () => {
  const now = new Date('2026-11-29T12:00:00Z');
  const projected = projectPublicCredential(
    {
      id: PUBLIC_ID.toUpperCase(),
      name: ' Laser safety ',
      issuer: 'Board',
      type: 'certificate',
      expires_on: '2028-03-01',
      credential_number: SECRET,
      file_available: true,
      image_path: IMAGE,
      image: IMAGE,
      user_id: 'aaaaaaaa-0000-0000-0000-000000000032',
      show_on_public_profile: false,
    },
    now
  );
  assert.deepEqual(projected, {
    id: PUBLIC_ID,
    name: 'Laser safety',
    issuer: 'Board',
    type: 'certificate',
    expires_on: '2028-03-01',
    expired: false,
  });
  const json = JSON.stringify(projected);
  assert.equal(json.includes(SECRET), false);
  assert.equal(json.includes(IMAGE), false);
  assert.equal(json.includes('image_path'), false);
  assert.equal(json.includes('file_available'), false);
  assert.deepEqual(Object.keys(projected ?? {}).sort(), ['expired', 'expires_on', 'id', 'issuer', 'name', 'type']);
  assert.equal(projectPublicCredential({ name: 'Laser safety', type: 'certificate' }, now), null);

  const list = projectPublicCredentials(
    [
      { id: PUBLIC_ID, name: 'Old', type: 'license', expires_on: '2020-01-15', credential_number: SECRET, image_path: IMAGE },
      { id: '22222222-2222-2222-2222-222222222222', name: 'Old', type: 'license', expires_on: '2020-01-15' },
      { name: '', type: 'license' },
      { id: '33333333-3333-3333-3333-333333333333', type: 'certificate', name: 'Missing date' },
      'nope',
    ],
    now
  );
  assert.equal(list.length, 3);
  assert.equal(list[0].expired, true);
  assert.equal(list[0].id, PUBLIC_ID);
  assert.notEqual(list[0].id, list[1].id);
  assert.equal(list[2].expires_on, null);
  assert.equal(JSON.stringify(list).includes(SECRET), false);
  assert.equal(JSON.stringify(list).includes(IMAGE), false);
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
  assert.doesNotMatch(migration, /CREATE POLICY provider_credentials_object_insert/);
  assert.doesNotMatch(migration, /CREATE POLICY provider_credentials_object_update/);
  assert.match(migration, /CREATE POLICY provider_credentials_object_select/);
  assert.match(migration, /CREATE POLICY provider_credentials_object_delete/);
  const pub = migration.slice(
    migration.indexOf('FUNCTION public.provider_credentials_public'),
    migration.indexOf('COMMENT ON FUNCTION public.provider_credentials_public')
  );
  assert.doesNotMatch(pub, /credential_number/);
  assert.doesNotMatch(pub, /image_path/);
  assert.doesNotMatch(pub, /file_available/);
  assert.match(pub, /visible_to_public IS TRUE/);
  assert.match(pub, /SET search_path = ''/);
  const membership = readFileSync(
    join(here, '../supabase/migrations/20261228_000992_reviews_credentials_membership.sql'),
    'utf8'
  );
  const nextPub = membership.slice(
    membership.indexOf('FUNCTION public.provider_credentials_public'),
    membership.indexOf('COMMENT ON FUNCTION public.provider_credentials_public')
  );
  assert.match(nextPub, /c.user_id IS NULL/);
  assert.match(nextPub, /organization_memberships/);
  assert.doesNotMatch(membership, /DELETE FROM public\.provider_credentials/i);
  const entries = migration.slice(
    migration.indexOf('FUNCTION public.provider_credentials_entries'),
    migration.indexOf('COMMENT ON FUNCTION public.provider_credentials_entries')
  );
  assert.doesNotMatch(entries, /credential_number/);
  assert.doesNotMatch(entries, /image_path/);
  assert.match(entries, /provider_credential_visible/);
  assert.match(rollback, /DROP FUNCTION IF EXISTS public\.provider_credentials_entries/);
  const counts = migration.slice(
    migration.indexOf('FUNCTION public.provider_credential_public_counts'),
    migration.indexOf('COMMENT ON FUNCTION public.provider_credential_public_counts')
  );
  assert.doesNotMatch(counts, /credential_number/);
  assert.doesNotMatch(counts, /image/);
  assert.match(rollback, /DROP TABLE IF EXISTS public\.provider_credentials/);
  assert.match(rollback, /provider-credentials bucket stays/);
  assert.doesNotMatch(rollback, /DELETE FROM storage\.buckets/);
  assert.doesNotMatch(migration, /DELETE FROM storage\.objects/);
  assert.doesNotMatch(rollback, /DELETE FROM storage\.objects/);
  assert.doesNotMatch(migration, /ALTER TABLE storage\.objects/);
  assert.doesNotMatch(migration, /provider_credentials_purge_image/);
  assert.match(migration, /user_id must be an active member of the organization/);
  assert.match(migration, /service_company/);
  assert.match(migration, /purge-orphaned-provider-credentials\.mjs/);
  assert.match(rollback, /purge-orphaned-provider-credentials\.mjs/);
  assert.equal(CREDENTIAL_SIGNED_URL_SECONDS, 300);
});

test('orphan cleanup keeps paths a credential row still references', () => {
  const live = '88031/org/11111111-1111-1111-1111-111111111111.png';
  const gone = '88031/aaaaaaaa-0000-0000-0000-000000000032/22222222-2222-2222-2222-222222222222.pdf';
  assert.deepEqual(orphanedCredentialPaths([live, gone, gone, ''], [live, null]), []);
  const now = Date.parse('2026-11-29T12:00:00Z');
  const young = new Date(now - 30 * 60 * 1000).toISOString();
  const old = new Date(now - 2 * 60 * 60 * 1000).toISOString();
  assert.deepEqual(
    orphanedCredentialPaths(
      [
        { path: gone, createdAt: young },
        { path: live, createdAt: old },
        { path: '88031/org/no-time.png' },
      ],
      [live],
      now
    ),
    []
  );
  assert.deepEqual(
    orphanedCredentialPaths([{ path: gone, createdAt: old }, { path: '88031/org/no-time.png' }], [], now),
    [gone]
  );
});

test('uploads are limited to 20 in 10 minutes', () => {
  const now = 1_000_000;
  let stamps: number[] = [];
  for (let i = 0; i < 20; i += 1) {
    const next = credentialUploadLimited(stamps, now);
    assert.equal(next.limited, false);
    stamps = next.stamps;
  }
  assert.equal(credentialUploadLimited(stamps, now).limited, true);
  assert.equal(credentialUploadLimited(stamps, now + 10 * 60 * 1000).limited, false);
  const windows = new Map<string, number[]>([
    ['old', [now - 11 * 60 * 1000]],
    ['fresh', [now - 1000]],
  ]);
  pruneCredentialUploadWindows(windows, now);
  assert.equal(windows.has('old'), false);
  assert.deepEqual(windows.get('fresh'), [now - 1000]);
});

test('file reads use a private bucket and a per-IP probe bucket', () => {
  const now = 2_000_000;
  const header = (values: Record<string, string | null>) => (name: string) => values[name] ?? null;
  assert.equal(
    credentialFileClientIp(header({ 'x-nf-client-connection-ip': '203.0.113.9', 'x-forwarded-for': '1.2.3.4, 203.0.113.9' })),
    '203.0.113.9'
  );
  assert.equal(credentialFileClientIp(header({ 'x-forwarded-for': '9.9.9.9, 8.8.8.8' })), '9.9.9.9');
  assert.equal(credentialFileClientIp(header({})), 'unknown');
  assert.equal(credentialFileClientIp(header({ 'x-nf-client-connection-ip': '  ', 'x-forwarded-for': '  ' })), 'unknown');

  const probeA = credentialFileRateBucket({ allowed: false, callerId: null, clientIp: '203.0.113.9' });
  const probeB = credentialFileRateBucket({ allowed: false, callerId: null, clientIp: '198.51.100.2' });
  const member = credentialFileRateBucket({
    allowed: true,
    callerId: 'aaaaaaaa-0000-0000-0000-000000000032',
    clientIp: '203.0.113.9',
  });
  const unsigned = credentialFileRateBucket({
    allowed: true,
    callerId: null,
    clientIp: '203.0.113.9',
  });
  assert.equal(probeA.bucket, 'probe');
  assert.equal(probeA.limit, CREDENTIAL_FILE_PROBE_LIMIT);
  assert.notEqual(probeA.key, probeB.key);
  assert.equal(member.bucket, 'private');
  assert.equal(member.limit, CREDENTIAL_PRIVATE_FILE_LIMIT);
  assert.notEqual(member.key, probeA.key);
  assert.equal(unsigned.bucket, 'probe');

  let probes: number[] = [];
  for (let i = 0; i < CREDENTIAL_FILE_PROBE_LIMIT; i += 1) {
    const next = credentialRateLimited(probes, now, probeA.limit);
    assert.equal(next.limited, false);
    probes = next.stamps;
  }
  assert.equal(credentialRateLimited(probes, now, probeA.limit).limited, true);
  assert.equal(credentialRateLimited([], now, member.limit).limited, false);
  const route = readFileSync(join(here, '../app/api/provider-credentials/file/route.ts'), 'utf8');
  const lib = readFileSync(join(here, './provider-credentials.ts'), 'utf8');
  assert.match(lib, /x-nf-client-connection-ip/);
  assert.doesNotMatch(lib, /CREDENTIAL_PUBLIC_FILE_LIMIT/);
  assert.doesNotMatch(lib, /bucket: 'public'/);
  assert.match(route, /credentialFileClientIp/);
  assert.doesNotMatch(route, /public: new Map/);
  assert.match(route, /Content-Security-Policy': 'sandbox'/);
  assert.match(route, /Retry-After/);
  assert.match(route, /Too many requests, try again in a few minutes/);
  assert.doesNotMatch(route, /signed-out/);
  assert.doesNotMatch(route, /arrayBuffer\(/);
});

test('a replace keeps the old file until the row write succeeds', () => {
  const previous = '88031/org/11111111-1111-1111-1111-111111111111.png';
  const uploaded = '88031/org/22222222-2222-2222-2222-222222222222.png';
  assert.deepEqual(
    credentialStorageCleanup({ previousPath: previous, nextPath: uploaded, uploadedPath: uploaded, saved: false }),
    [uploaded]
  );
  assert.deepEqual(
    credentialStorageCleanup({ previousPath: previous, nextPath: uploaded, uploadedPath: uploaded, saved: true }),
    [previous]
  );
  assert.deepEqual(
    credentialStorageCleanup({ previousPath: previous, nextPath: null, uploadedPath: null, saved: true }),
    [previous]
  );
  assert.deepEqual(
    credentialStorageCleanup({ previousPath: previous, nextPath: previous, uploadedPath: null, saved: true }),
    []
  );
});

test('file visibility is only an org admin or the owning tech', () => {
  const base = {
    callerId: 'aaaaaaaa-0000-0000-0000-000000000099',
    callerIsOrgAdmin: false,
    callerIsMember: false,
    subjectUserId: null,
  };
  assert.equal(credentialFileVisible({ ...base, callerIsMember: true }), false);
  assert.equal(credentialFileVisible({ ...base, callerId: null }), false);
  assert.equal(credentialFileVisible({ ...base, callerIsOrgAdmin: true }), true);
  assert.equal(
    credentialFileVisible({
      ...base,
      callerId: 'aaaaaaaa-0000-0000-0000-000000000032',
      callerIsMember: true,
      subjectUserId: 'aaaaaaaa-0000-0000-0000-000000000032',
    }),
    true
  );
  assert.equal(
    credentialFileVisible({
      ...base,
      callerId: 'aaaaaaaa-0000-0000-0000-000000000032',
      callerIsMember: false,
      subjectUserId: 'aaaaaaaa-0000-0000-0000-000000000032',
    }),
    false
  );
  assert.equal(credentialFileVisible(base), false);
});

test('upload permission requires an active member and a writer', () => {
  const owner = 'aaaaaaaa-0000-0000-0000-000000000031';
  const tech = 'aaaaaaaa-0000-0000-0000-000000000032';
  const stranger = 'dddddddd-0000-0000-0000-000000000099';
  assert.equal(
    credentialFileUploadAllowed({
      callerId: owner,
      callerIsMember: true,
      callerRole: 'owner',
      subjectUserId: null,
      subjectIsMember: false,
    }),
    true
  );
  assert.equal(
    credentialFileUploadAllowed({
      callerId: tech,
      callerIsMember: true,
      callerRole: 'fse',
      subjectUserId: tech,
      subjectIsMember: true,
    }),
    true
  );
  assert.equal(
    credentialFileUploadAllowed({
      callerId: tech,
      callerIsMember: true,
      callerRole: 'fse',
      subjectUserId: null,
      subjectIsMember: false,
    }),
    false
  );
  assert.equal(
    credentialFileUploadAllowed({
      callerId: owner,
      callerIsMember: true,
      callerRole: 'owner',
      subjectUserId: stranger,
      subjectIsMember: false,
    }),
    false
  );
  assert.equal(
    credentialFileUploadAllowed({
      callerId: stranger,
      callerIsMember: false,
      callerRole: 'admin',
      subjectUserId: null,
      subjectIsMember: false,
    }),
    false
  );
});

test('the panel uploads on the server, signs for 5 minutes, and does not toast raw database errors', () => {
  const panel = readFileSync(join(here, '../components/ProviderCredentialsPanel.tsx'), 'utf8');
  const route = readFileSync(join(here, '../app/api/provider-credentials/upload/route.ts'), 'utf8');
  const script = readFileSync(join(here, '../scripts/purge-orphaned-provider-credentials.mjs'), 'utf8');
  const sqlTest = readFileSync(join(here, '../supabase/tests/20261129_provider_credentials.sql'), 'utf8');
  const company = readFileSync(join(here, '../app/company/page.tsx'), 'utf8');
  const profile = readFileSync(join(here, '../app/profile/page.tsx'), 'utf8');
  const list = readFileSync(join(here, '../components/PublicCredentials.tsx'), 'utf8');
  assert.match(panel, /\/api\/provider-credentials\/upload/);
  assert.doesNotMatch(panel, /\.upload\(/);
  assert.match(panel, /createSignedUrl\(row\.imagePath, CREDENTIAL_SIGNED_URL_SECONDS\)/);
  assert.match(panel, /imagePath\.endsWith\('\.pdf'\)\) continue/);
  assert.match(panel, /openPdf/);
  assert.match(panel, /\.select\('id'\)/);
  assert.match(panel, /toast\.warning/);
  assert.match(panel, /CREDENTIAL_COPY\.viewFile/);
  assert.doesNotMatch(panel, /toast\.error\([^)\n]*\.message/);
  assert.match(panel, /credentialStorageCleanup/);
  assert.match(panel, /\.remove\(/);
  assert.doesNotMatch(panel, /\.storage[\s\S]{0,80}\.upload\(/);
  assert.match(route, /inspectCredentialBytes/);
  assert.match(route, /hasServiceRole/);
  assert.match(route, /getSupabaseAdmin/);
  assert.match(route, /credentialFileUploadAllowed/);
  assert.match(route, /credentialUploadLimited/);
  assert.match(route, /content-length/i);
  assert.match(route, /readBodyLimited/);
  assert.match(route, /organization_id/);
  assert.match(route, /upsert: false/);
  assert.doesNotMatch(route, /req\.formData\(/);
  assert.match(script, /--apply/);
  assert.match(script, /--empty-bucket/);
  assert.match(script, /--confirm/);
  assert.match(script, /Dry run/);
  assert.match(script, /\.order\('id'/);
  assert.match(script, /pathIsReferenced/);
  assert.match(script, /\.remove\(/);
  assert.match(sqlTest, /supabase_storage_admin/);
  assert.match(sqlTest, /protect_objects_delete/);
  assert.match(sqlTest, /protect_buckets_delete/);
  assert.match(sqlTest, /REFERENCES storage\.buckets/);
  assert.match(sqlTest, /SET ROLE migrator/);
  assert.match(sqlTest, /FOR EACH STATEMENT/);
  assert.match(sqlTest, /OWNER TO supabase_storage_admin/);
  assert.match(sqlTest, /member cannot insert a credential object/);
  assert.match(sqlTest, /member cannot update a credential object/);
  assert.match(sqlTest, /Direct deletion from storage tables is not allowed/);
  assert.match(sqlTest, /42501/);
  assert.match(company, /isServiceOrgType\(org\?\.type\)/);
  assert.doesNotMatch(company, /isServiceCompany\(userRole, org\?\.type\) && \(isAdmin\(userRole\) \|\| userRole === 'owner'\)/);
  assert.match(profile, /isServiceOrgType/);
  assert.match(profile, /userId && serviceOrg/);
  assert.match(profile, /CredentialEntries/);
  assert.match(profile, /ProviderCredentialsPanel/);
  assert.match(company, /CredentialEntries/);
  assert.match(company, /ProviderCredentialsPanel/);
  const directory = readFileSync(join(here, '../app/directory/[id]/page.tsx'), 'utf8');
  assert.match(directory, /CredentialEntries/);
  assert.match(directory, /PublicCredentials/);
  const entries = readFileSync(join(here, '../components/CredentialEntries.tsx'), 'utf8');
  assert.match(entries, /PROVIDER_CREDENTIALS_ENTRIES_RPC/);
  assert.match(entries, /\.rpc\(PROVIDER_CREDENTIALS_ENTRIES_RPC/);
  assert.match(entries, /projectPublicCredentials/);
  assert.doesNotMatch(entries, /from\('provider_credentials'\)/);
  assert.doesNotMatch(entries, /provider_credentials_public/);
  assert.doesNotMatch(entries, /credential_number/);
  assert.doesNotMatch(entries, /image_path/);
  assert.doesNotMatch(entries, /fileOnRecord|viewFile|\/api\/provider-credentials\/file/);
  assert.match(readFileSync(join(here, './provider-credentials.ts'), 'utf8'), /provider_credentials_entries/);
  assert.match(list, /key=\{item\.id\}/);
  assert.doesNotMatch(list, /credential_number/);
  assert.doesNotMatch(list, /fileOnRecord/);
  assert.doesNotMatch(list, /provider-credentials\/file/);
  assert.match(list, /CREDENTIAL_COPY\.expired/);
});

test('empty-bucket deletes only after a confirmed missing table', async () => {
  const url = 'https://example.supabase.co';
  const key = 'service-role-test';
  function requestUrl(input: unknown): string {
    if (typeof input === 'string') return input;
    if (input instanceof URL) return input.href;
    return String((input as { url?: string }).url || '');
  }
  function mock(probe: { status?: number; body?: unknown; throw?: boolean }) {
    const calls: string[] = [];
    const fetchImpl = async (input: unknown) => {
      const target = requestUrl(input);
      calls.push(target);
      if (probe.throw) throw new Error('network down');
      if (target.includes('/rest/v1/provider_credentials')) {
        return new Response(JSON.stringify(probe.body ?? null), {
          status: probe.status ?? 500,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (target.includes('/object/list/')) {
        return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ message: 'ok' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    return { calls, fetchImpl };
  }
  function deleted(calls: string[]): boolean {
    return calls.some((target) => target.includes('/storage/v1/'));
  }

  const unavailable = mock({
    status: 503,
    body: { code: 'PGRST002', message: 'Could not query the database for the schema cache. Retrying.' },
  });
  await assert.rejects(() => emptyCredentialBucket({ url, key, fetchImpl: unavailable.fetchImpl }));
  assert.equal(deleted(unavailable.calls), false);

  const present = mock({ status: 200, body: [] });
  await assert.rejects(
    () => emptyCredentialBucket({ url, key, fetchImpl: present.fetchImpl }),
    /still exists/
  );
  assert.equal(deleted(present.calls), false);

  const offline = mock({ throw: true });
  await assert.rejects(() => emptyCredentialBucket({ url, key, fetchImpl: offline.fetchImpl }), /network down/);
  assert.equal(deleted(offline.calls), false);

  for (const probe of [
    { status: 404, body: { code: 'PGRST205', message: "Could not find the table 'public.provider_credentials' in the schema cache" } },
    { status: 404, body: { code: '42P01', message: 'relation "public.provider_credentials" does not exist' } },
  ]) {
    const gone = mock(probe);
    const result = await emptyCredentialBucket({ url, key, fetchImpl: gone.fetchImpl });
    assert.equal(result.removed, 0);
    assert.equal(gone.calls.some((target) => target.includes('/storage/v1/bucket/provider-credentials')), true);
  }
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
