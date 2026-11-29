/**
 * Remove provider-credentials objects that no credential row still references.
 *
 * Deleting an organization cascades provider_credentials and does not delete
 * the private files. A row delete in the app removes its file through the
 * Storage API; anything that path misses (a failed remove, or an org delete)
 * stays in the bucket. Direct deletion of storage.objects is refused in
 * production (42501). This script removes leftovers through the Storage API.
 *
 * Dry-run is the default. Nothing is removed unless --apply is passed.
 * Do not pass --apply against production unless you intend to delete orphaned
 * credential files.
 *
 * Objects created in the last hour are left alone, so an upload that has not
 * been written onto a row yet is not removed. References are read after the
 * object list, and each path is checked again immediately before it is removed.
 *
 * Usage (from web/):
 *   node scripts/purge-orphaned-provider-credentials.mjs
 *   node scripts/purge-orphaned-provider-credentials.mjs --apply
 *
 * After 000979 is rolled back, the bucket row is still there. This empties
 * it and deletes it through the Storage API. It refuses to run while
 * public.provider_credentials still exists:
 *   node scripts/purge-orphaned-provider-credentials.mjs --empty-bucket --confirm
 *
 * Requires SUPABASE_URL (or NEXT_PUBLIC_SUPABASE_URL) and
 * SUPABASE_SERVICE_ROLE_KEY. The SQL rollback does not delete the bucket
 * or the objects.
 */

import { createClient } from '@supabase/supabase-js';
import { pathToFileURL } from 'node:url';

const BUCKET = 'provider-credentials';
const PAGE = 100;
export const ORPHAN_GRACE_MS = 60 * 60 * 1000;

export function orphanedCredentialPaths(objects, referenced, now = Date.now()) {
  const keep = new Set();
  for (const path of referenced || []) {
    if (typeof path === 'string' && path) keep.add(path);
  }
  const orphans = [];
  const seen = new Set();
  for (const item of objects || []) {
    const path = typeof item === 'string' ? item : item && item.path;
    const createdAt = typeof item === 'string' ? null : item && item.createdAt;
    if (typeof path !== 'string' || !path || keep.has(path) || seen.has(path)) continue;
    const created = createdAt ? Date.parse(String(createdAt)) : NaN;
    // No timestamp, or newer than the grace window: leave the object.
    if (!Number.isFinite(created) || now - created < ORPHAN_GRACE_MS) continue;
    seen.add(path);
    orphans.push(path);
  }
  return orphans;
}

function invokedDirectly() {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(entry).href;
}

async function listObjects(storage) {
  const files = [];
  const seenPrefixes = new Set();
  async function walk(prefix) {
    if (seenPrefixes.has(prefix)) return;
    seenPrefixes.add(prefix);
    let offset = 0;
    for (;;) {
      const { data, error } = await storage.list(prefix, {
        limit: PAGE,
        offset,
        sortBy: { column: 'name', order: 'asc' },
      });
      if (error) throw new Error(error.message);
      const rows = data || [];
      for (const entry of rows) {
        const name = String(entry?.name || '');
        if (!name || name === '.' || name === '..') continue;
        const path = prefix ? `${prefix}/${name}` : name;
        if (entry?.id == null && entry?.metadata == null) {
          await walk(path);
        } else {
          files.push({ path, createdAt: entry?.created_at || entry?.createdAt || null });
        }
      }
      if (rows.length < PAGE) break;
      offset += rows.length;
    }
  }
  await walk('');
  return files;
}

async function referencedPaths(admin) {
  const paths = [];
  let from = 0;
  for (;;) {
    const { data, error } = await admin
      .from('provider_credentials')
      .select('id, image_path')
      .not('image_path', 'is', null)
      .order('id', { ascending: true })
      .range(from, from + PAGE - 1);
    if (error) throw new Error(error.message);
    const rows = data || [];
    for (const row of rows) {
      if (typeof row.image_path === 'string' && row.image_path) paths.push(row.image_path);
    }
    if (rows.length < PAGE) break;
    from += PAGE;
  }
  return paths;
}

async function pathIsReferenced(admin, path) {
  const { data, error } = await admin
    .from('provider_credentials')
    .select('id')
    .eq('image_path', path)
    .order('id', { ascending: true })
    .limit(1);
  if (error) throw new Error(error.message);
  return Array.isArray(data) && data.length > 0;
}

/**
 * The table is gone only on a 404 whose code is PGRST205 (not in the schema
 * cache because it does not exist) or 42P01 (undefined_table). PGRST002 is a
 * 503 while the schema cache is down and must not be treated as gone.
 */
export function classifyCredentialsProbe(status, body) {
  if (status >= 200 && status < 300) return 'present';
  const code = body && typeof body === 'object' && body.code != null ? String(body.code) : '';
  if (status === 404 && (code === 'PGRST205' || code === '42P01')) return 'missing';
  const error = new Error(`provider_credentials probe failed: ${code || status}`);
  error.status = status;
  error.code = code;
  throw error;
}

export async function probeCredentialsTable(fetchImpl, url, key) {
  let response;
  try {
    response = await fetchImpl(new URL('/rest/v1/provider_credentials?select=id&limit=1', url), {
      method: 'GET',
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
        Accept: 'application/json',
      },
    });
  } catch (err) {
    throw new Error(`provider_credentials probe failed: ${err instanceof Error ? err.message : 'network'}`);
  }
  const text = typeof response.text === 'function' ? await response.text() : '';
  let body = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
  }
  return classifyCredentialsProbe(response.status, body);
}

/**
 * Empties and deletes the bucket through the Storage API only after the
 * probe says the credential table is gone. Any other probe result throws
 * and does not delete.
 */
export async function emptyCredentialBucket({ url, key, fetchImpl = globalThis.fetch }) {
  const state = await probeCredentialsTable(fetchImpl, url, key);
  if (state !== 'missing') {
    throw new Error('provider_credentials still exists. Roll it back before --empty-bucket --confirm.');
  }
  const admin = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: fetchImpl },
  });
  const storage = admin.storage.from(BUCKET);
  const listed = await listObjects(storage);
  console.log(`provider-credentials objects to empty: ${listed.length}`);
  for (const item of listed) console.log(item.path);
  const removed = await removePaths(storage, listed.map((item) => item.path));
  const { error } = await admin.storage.deleteBucket(BUCKET);
  if (error) throw new Error(error.message);
  console.log(`Removed ${removed} objects and deleted the provider-credentials bucket.`);
  return { removed };
}

async function removePaths(storage, paths) {
  let removed = 0;
  for (let i = 0; i < paths.length; i += PAGE) {
    const batch = paths.slice(i, i + PAGE);
    const { error } = await storage.remove(batch);
    if (error) throw new Error(error.message);
    removed += batch.length;
  }
  return removed;
}

async function main() {
  const apply = process.argv.includes('--apply');
  const emptyBucket = process.argv.includes('--empty-bucket');
  const confirm = process.argv.includes('--confirm');
  const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '';
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  if (!url || !key) {
    console.error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required.');
    process.exit(1);
  }
  if (emptyBucket && !confirm) {
    console.error('Refusing to empty the bucket without --confirm.');
    process.exit(1);
  }
  const admin = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const storage = admin.storage.from(BUCKET);
  if (emptyBucket) {
    await emptyCredentialBucket({ url, key });
    return;
  }
  const objects = await listObjects(storage);
  const referenced = await referencedPaths(admin);
  const orphans = orphanedCredentialPaths(objects, referenced);
  console.log(`provider-credentials orphans: ${orphans.length}`);
  for (const path of orphans) console.log(path);
  if (!apply) {
    console.log('Dry run. Pass --apply to remove these objects through the Storage API.');
    return;
  }
  let removed = 0;
  for (const path of orphans) {
    if (await pathIsReferenced(admin, path)) {
      console.log(`still referenced, skipped: ${path}`);
      continue;
    }
    removed += await removePaths(storage, [path]);
  }
  console.log(`Removed ${removed} orphaned provider-credentials objects.`);
}

if (invokedDirectly()) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
