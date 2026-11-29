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
 * Usage (from web/):
 *   node scripts/purge-orphaned-provider-credentials.mjs
 *   node scripts/purge-orphaned-provider-credentials.mjs --apply
 *
 * Requires SUPABASE_URL (or NEXT_PUBLIC_SUPABASE_URL) and
 * SUPABASE_SERVICE_ROLE_KEY. The rollback for 000979 does not delete these
 * objects. Run this script with --apply before that rollback when the bucket
 * still has files.
 */

import { createClient } from '@supabase/supabase-js';
import { pathToFileURL } from 'node:url';

const BUCKET = 'provider-credentials';
const PAGE = 100;

export function orphanedCredentialPaths(objects, referenced) {
  const keep = new Set();
  for (const path of referenced || []) {
    if (typeof path === 'string' && path) keep.add(path);
  }
  const orphans = [];
  const seen = new Set();
  for (const path of objects || []) {
    if (typeof path !== 'string' || !path || keep.has(path) || seen.has(path)) continue;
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
          files.push(path);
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
      .select('image_path')
      .not('image_path', 'is', null)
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
  const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '';
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  if (!url || !key) {
    console.error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required.');
    process.exit(1);
  }
  const admin = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const objects = await listObjects(admin.storage.from(BUCKET));
  const referenced = await referencedPaths(admin);
  const orphans = orphanedCredentialPaths(objects, referenced);
  console.log(`provider-credentials orphans: ${orphans.length}`);
  for (const path of orphans) console.log(path);
  if (!apply) {
    console.log('Dry run. Pass --apply to remove these objects through the Storage API.');
    return;
  }
  const removed = await removePaths(admin.storage.from(BUCKET), orphans);
  console.log(`Removed ${removed} orphaned provider-credentials objects.`);
}

if (invokedDirectly()) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
