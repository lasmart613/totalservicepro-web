import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { manualStreamLibraryOk } from './manual-stream-library.ts';

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, '../../supabase/functions/get-manual-url/index.ts'), 'utf8');
const MANUAL = 'shared/Candela/GentleMAX Pro/GentleMAX Pro Service Manual.pdf';

test('a current library row allows the stream', () => {
  assert.equal(
    manualStreamLibraryOk({
      ownedManualIds: ['1086'],
      ownedStoragePaths: [MANUAL],
      manualId: 1086,
      ticketPath: MANUAL,
    }),
    true
  );
});

test('a valid ticket does not stream after the manual leaves the library', () => {
  assert.equal(
    manualStreamLibraryOk({
      ownedManualIds: [],
      ownedStoragePaths: [],
      manualId: 1086,
      ticketPath: MANUAL,
    }),
    false
  );
});

test('a folder library row still covers a chapter path on the ticket', () => {
  assert.equal(
    manualStreamLibraryOk({
      ownedManualIds: ['22'],
      ownedStoragePaths: ['shared/Candela/MGL'],
      manualId: '99',
      ticketPath: 'shared/Candela/MGL/chapter-1.pdf',
    }),
    true
  );
});

test('GET stream uses the library helper and does not treat a ticket as ownership', () => {
  const get = src.slice(src.indexOf('if (req.method === "GET" && isStream)'), src.indexOf('// ---------- POST ----------'));
  assert.match(get, /manualStreamLibraryOk\(/);
  assert.match(get, /if \(!libraryOk\) \{/);
  assert.doesNotMatch(get, /if \(!libraryOk && !ticketTrusted\)/);
  const library = get.indexOf('if (!libraryOk)');
  const stream = get.indexOf('streamPdfFromStorage');
  assert.ok(library > 0 && stream > library, 'library check happens before bytes are streamed');
});

test('POST still refuses a manual that is not in the caller library', () => {
  const post = src.slice(src.indexOf('// ---------- POST ----------'));
  assert.match(post, /if \(!allowed\) \{/);
  assert.match(post, /Add to library to open/);
});
