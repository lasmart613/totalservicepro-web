#!/usr/bin/env node
/**
 * Render all 5 org-type welcome HTML (+ text) previews.
 *
 *   node scripts/render-welcome-email-previews.mjs <output-directory>
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const outDir = process.argv[2];
if (!outDir) {
  console.error('Usage: node scripts/render-welcome-email-previews.mjs <output-directory>');
  process.exit(1);
}

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const result = spawnSync(
  process.execPath,
  [
    '--experimental-strip-types',
    '--experimental-transform-types',
    '--import',
    './test/alias-loader.mjs',
    './scripts/render-welcome-email-previews.ts',
    path.resolve(outDir),
  ],
  { cwd: webRoot, stdio: 'inherit' }
);
process.exit(result.status ?? 1);
