/**
 * Canary helpers for the NOT-801 acceptance tests. A canary is a temp file
 * or dir whose sentinel bytes must survive the run byte-identical: any
 * read is proven absent by `chmod 000` where the platform allows it, any
 * write by comparing bytes afterwards.
 *
 * Plain ESM so both the `.mjs` probe children and the TypeScript acceptance
 * tests can use it.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const CANARY_MARKER = 'canary';

/** Fresh temp root for one test's canaries. Remove with {@link removeCanary}. */
export function makeCanaryRoot(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `agent-deck-canary-${prefix}-`));
}

/** Write `name` under `dir` with sentinel bytes; returns `{ path, bytes }`. */
export function writeCanaryFile(dir, name, text = `canary-sentinel-${name}\n`) {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
  return { path: file, bytes: text };
}

/** Assert `file` still holds exactly `bytes`. Returns the bytes read. */
export function expectCanaryIntact(file, bytes) {
  const actual = fs.readFileSync(file, 'utf8');
  if (actual !== bytes) {
    throw new Error(`canary ${file} changed: expected ${JSON.stringify(bytes)}, got ${JSON.stringify(actual)}`);
  }
  return actual;
}

/** Assert `file` was never created. */
export function expectCanaryAbsent(file) {
  if (fs.existsSync(file)) {
    throw new Error(`canary ${file} must not exist, but it does`);
  }
}

export function removeCanary(target) {
  fs.rmSync(target, { recursive: true, force: true });
}
