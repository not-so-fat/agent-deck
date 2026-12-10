import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Prefix every isolated store root shares — teardown refuses to delete anything else. */
export const TEST_HOME_PREFIX = 'agent-deck-test-';

/** Run identity: a random token proving this process owns its suite root. */
export const TEST_RUN_TOKEN_ENV_VAR = 'AGENT_DECK_TEST_RUN_TOKEN';

/** Ownership marker written inside every suite root at creation. */
export const TEST_OWNER_MARKER = '.agent-deck-test-owner.json';

/**
 * Per-run Agent Deck home for one package's vitest process, so tests never touch
 * the developer's real ~/.agent-deck. Call from vitest.config.ts: it sets the
 * variable for the main process (config + globalSetup) and returns the path so
 * the caller can also hand it to workers via `test.env`.
 *
 * The root carries a random suffix plus an ownership marker (`pid` + random
 * token), so a later process reusing the same pid can never open this run's
 * directory and teardown only ever removes what this run owns (NOT-801 D2).
 */
export function useIsolatedAgentDeckHome(pkg) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `${TEST_HOME_PREFIX}${pkg}-${process.pid}-`));
  const token = crypto.randomBytes(16).toString('hex');
  const marker = { pid: process.pid, token, pkg, createdAt: new Date().toISOString() };
  fs.writeFileSync(path.join(home, TEST_OWNER_MARKER), `${JSON.stringify(marker)}\n`, 'utf8');
  process.env.AGENT_DECK_HOME = home;
  process.env[TEST_RUN_TOKEN_ENV_VAR] = token;
  return home;
}

/** Read the ownership marker, or null when it is missing or unparsable. */
export function readOwnerMarker(home) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(home, TEST_OWNER_MARKER), 'utf8'));
    if (
      parsed &&
      typeof parsed === 'object' &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0 &&
      typeof parsed.token === 'string' &&
      parsed.token.length > 0
    ) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

/** True only when `token` is this suite root's recorded owner. Fail-closed. */
export function ownsTestHome(home, token) {
  if (typeof token !== 'string' || token.length === 0) {
    return false;
  }
  const marker = readOwnerMarker(home);
  return marker !== null && marker.token === token;
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means it exists but belongs to someone else — still alive.
    return error?.code === 'EPERM';
  }
}

/**
 * Ownership-checked recovery of interrupted runs (NOT-801): remove stale
 * suite roots from previous runs whose owner is provably dead.
 *
 * Fail-closed on every axis: only tmpdir entries this repo minted (prefix
 * match), only roots carrying a well-formed harness ownership marker
 * (unknown provenance is left for the operator — never deleted), and only
 * when the recorded owner pid is dead (a live pid, including a reused one,
 * vetoes removal). Returns the removed roots.
 */
export function reapStaleTestStores(currentHome) {
  const removed = [];
  const tmpdir = path.resolve(os.tmpdir());
  let entries;
  try {
    entries = fs.readdirSync(tmpdir, { withFileTypes: true });
  } catch {
    return removed;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(TEST_HOME_PREFIX)) {
      continue;
    }
    const candidate = path.join(tmpdir, entry.name);
    if (currentHome && path.resolve(candidate) === path.resolve(currentHome)) {
      continue;
    }
    const marker = readOwnerMarker(candidate);
    if (!marker) {
      continue;
    }
    if (isPidAlive(marker.pid)) {
      continue;
    }
    try {
      fs.rmSync(candidate, { recursive: true, force: true });
      removed.push(candidate);
    } catch {
      // A concurrent reaper won the race, or permissions changed — leave it.
    }
  }
  return removed;
}

/**
 * Ports every test process starts with. `stop`/`status` resolve ports from the
 * environment, and `runStop` kills whatever listens on them — so an isolated
 * AGENT_DECK_HOME alone never protected the developer's deck: with no port pin
 * the CLI falls back to 1111/1110 and acts on the real daemon (NOT-135).
 *
 * Port 0 is not a listening port, so a probe can never find a deck here and
 * `stop` can never match a pid. A test that genuinely needs a running deck
 * reserves free ports through the integration harness, which overrides these.
 */
export const UNREACHABLE_DECK_PORTS = Object.freeze({
  AGENT_DECK_BACKEND_PORT: '0',
  AGENT_DECK_MCP_PORT: '0',
});

/** Set the unreachable defaults on this process and return them for `test.env`. */
export function useUnreachableDeckPorts() {
  Object.assign(process.env, UNREACHABLE_DECK_PORTS);
  return { ...UNREACHABLE_DECK_PORTS };
}
