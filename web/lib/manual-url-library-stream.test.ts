import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, '../../supabase/functions/get-manual-url/index.ts'), 'utf8');

test('GET stream requires current library ownership even when a ticket is valid', () => {
  const get = src.slice(src.indexOf('if (req.method === "GET" && isStream)'), src.indexOf('// ---------- POST ----------'));
  assert.match(get, /const libraryOk = owned\.has\(manualId\)/);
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
