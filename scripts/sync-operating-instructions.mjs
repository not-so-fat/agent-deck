#!/usr/bin/env node
/**
 * NOT-1408 preflight for syncing leader operating instructions from a repo
 * file. Reads `core/leader/operating-instructions.md` in the agent-box
 * checkout and refuses a missing, empty, or over-limit source before any
 * MCP write (exit 2). On success it prints the normalized length and
 * SHA-256 used to verify the fresh `get_session_context`.
 *
 * This script only validates locally — applying the text is the leader
 * session's `set_operating_instructions` MCP call with the file contents
 * as data (see docs/OPERATING_INSTRUCTIONS.md). The server never reads
 * this path.
 *
 * Usage:
 *   node scripts/sync-operating-instructions.mjs --agent-box <checkout>
 *     [--source <path-relative-to-checkout>]
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// Mirror of the shared bound in @agent-deck/shared
// (OPERATING_INSTRUCTIONS_MAX_LENGTH / normalizeOperatingInstructions) so
// the preflight can run from a bare checkout without a shared build. The
// server re-validates with the real schema regardless.
const MAX_LENGTH = 16_000;

function normalize(value) {
  if (value === '' || value === '\n') return '';
  return value.endsWith('\n') ? value : `${value}\n`;
}

function fail(message) {
  console.error(`sync-operating-instructions: ${message}`);
  process.exit(2);
}

function argValue(flag) {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const agentBox = argValue('--agent-box');
if (!agentBox) {
  fail('usage: node scripts/sync-operating-instructions.mjs --agent-box <agent-box-checkout>');
}

const sourceRelative = argValue('--source') ?? path.join('core', 'leader', 'operating-instructions.md');
const sourcePath = path.join(agentBox, sourceRelative);

let raw;
try {
  raw = fs.readFileSync(sourcePath, 'utf8');
} catch {
  fail(`missing operating instructions source: ${sourcePath} — refusing to sync`);
}

if (!raw.trim()) {
  fail(`empty operating instructions source: ${sourcePath} — refusing to sync`);
}

const normalized = normalize(raw);
if (normalized.length > MAX_LENGTH) {
  fail(
    `operating instructions exceed ${MAX_LENGTH} characters after normalization (${normalized.length}) — refusing to sync`,
  );
}

const sha256 = createHash('sha256').update(normalized, 'utf8').digest('hex');
console.log(`source: ${sourcePath}`);
console.log(`normalized_chars: ${normalized.length}`);
console.log(`sha256: ${sha256}`);
console.log('preflight ok — apply with set_operating_instructions, then verify via a fresh get_session_context');
