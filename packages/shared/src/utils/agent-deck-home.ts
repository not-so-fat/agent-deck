import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Escape hatch for the test guard below. Only for tests that assert default path
 * resolution and never write — never for tests that touch the store.
 */
const ALLOW_REAL_HOME_IN_TESTS_ENV = 'AGENT_DECK_ALLOW_REAL_HOME_IN_TESTS';

/** Dev monorepo / tsx — separate data dir from production `agent-deck start`. */
export function isAgentDeckDevMode(): boolean {
  const flag = process.env.AGENT_DECK_DEV?.trim().toLowerCase();
  if (flag === '1' || flag === 'true' || flag === 'yes') {
    return true;
  }
  if (flag === '0' || flag === 'false' || flag === 'no') {
    return false;
  }
  return process.env.NODE_ENV === 'development';
}

/** The user's real store root. Both this and its `dev/` subdir are real user data. */
export function realAgentDeckHome(): string {
  return path.join(os.homedir(), '.agent-deck');
}

/** Vitest sets VITEST=true and NODE_ENV=test; either marks a test process. */
export function isTestRunnerProcess(): boolean {
  const vitest = process.env.VITEST?.trim().toLowerCase();
  return vitest === '1' || vitest === 'true' || process.env.NODE_ENV === 'test';
}

/** Explicit per-test opt-out for default-resolution assertions (writes nothing). */
export function isExplicitTestStoreBypass(): boolean {
  return process.env[ALLOW_REAL_HOME_IN_TESTS_ENV]?.trim() === '1';
}

/**
 * The operator HOME recorded by `scripts/vitest/test-env.mjs` before the
 * suite overwrites `HOME` with its own (NOT-801 D2). Empty when the test
 * harness never ran (production, or a bare `node -e` probe).
 */
export function recordedTestOuterHome(): string {
  return process.env.AGENT_DECK_TEST_OUTER_HOME?.trim() ?? '';
}

function containsOrEquals(root: string, target: string): boolean {
  return target === root || target.startsWith(`${root}${path.sep}`);
}

/**
 * Resolve `target` through symlinks, including a path whose leaf does not
 * exist yet: `realpathSync` throws for those, so resolve the deepest
 * existing ancestor and re-append the missing suffix. Falling back to the
 * unresolved lexical path would let `/tmp/link-to-outer/missing.db` look
 * safely under tmp while SQLite later creates the leaf inside the operator
 * HOME (NOT-801 repair round 3). Returns the literal path only when no
 * ancestor resolves at all; the lexical pass has already used it.
 */
function realpathOrSelf(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    const suffix: string[] = [];
    let current = path.resolve(target);
    for (;;) {
      const parent = path.dirname(current);
      if (parent === current) {
        return target;
      }
      suffix.unshift(path.basename(current));
      current = parent;
      try {
        return path.join(fs.realpathSync(current), ...suffix);
      } catch {
        continue;
      }
    }
  }
}

/**
 * Exported for tests: is `target` the store root at `root`, or inside it?
 *
 * Compares lexically first, then again through `realpathSync`, because this store root
 * is routinely a symlink into a git-synced tree (and so are its children). A
 * lexical-only check lets `AGENT_DECK_HOME=<realpath of ~/.agent-deck>`, or a link
 * pointing back at it, write to the real store while looking isolated.
 */
export function isUnderStoreRoot(target: string, root: string): boolean {
  if (containsOrEquals(root, target)) {
    return true;
  }
  return containsOrEquals(realpathOrSelf(root), realpathOrSelf(target));
}

function isRealAgentDeckHome(target: string): boolean {
  return isUnderStoreRoot(target, realAgentDeckHome());
}

/**
 * True when `candidate` escapes test-owned storage into the recorded outer
 * operator HOME (NOT-801 D1/D2) — through symlinks too, via
 * {@link isUnderStoreRoot}'s realpath pass.
 *
 * The tmpdir carve-out keeps this honest in every layout: when the outer
 * home is *not* itself under the tmpdir (normal dev: `/home/user` vs
 * `/tmp`), tmpdir paths are suite/test-owned even if a hostile `TMPDIR`
 * nests them under `$HOME`. When the outer home *is* under the tmpdir (a
 * fake operator home), there is no carve-out — every path under it is a
 * canary.
 */
export function isOuterHomeEscape(candidate: string): boolean {
  const outer = recordedTestOuterHome();
  if (!outer) {
    return false;
  }
  const target = path.resolve(candidate);
  const outerRoot = path.resolve(outer);
  if (!isUnderStoreRoot(target, outerRoot)) {
    return false;
  }
  const tmp = realpathOrSelf(path.resolve(os.tmpdir()));
  if (!isUnderStoreRoot(outerRoot, tmp) && isUnderStoreRoot(target, tmp)) {
    return false;
  }
  return true;
}

/**
 * Reject a Deck path override that escapes test-owned storage (NOT-801
 * D1). Call before any I/O on the resolved path. In test processes
 * without the explicit bypass this throws when the value resolves into
 * the recorded outer operator HOME — through symlinks too, including a
 * missing leaf beneath a symlinked directory — and when it resolves
 * outside the tmpdir. There is no opt-out: every path override must name
 * test-owned storage (NOT-801 repair round 3).
 *
 * Production processes and explicit-bypass tests get the resolved path
 * unchanged.
 */
export function assertTestOwnedPath(envName: string, rawValue: string): string {
  const resolved = path.resolve(rawValue.trim());
  if (!isTestRunnerProcess() || isExplicitTestStoreBypass()) {
    return resolved;
  }
  const outer = recordedTestOuterHome();
  if (outer && isOuterHomeEscape(resolved)) {
    throw new Error(
      `Refusing to use ${envName}=${resolved} from a test process: it resolves into the ` +
        `outer operator HOME (${outer}). Point it at suite-owned tmp storage instead.`,
    );
  }
  const tmp = realpathOrSelf(path.resolve(os.tmpdir()));
  if (!isUnderStoreRoot(resolved, tmp)) {
    throw new Error(
      `Refusing to use ${envName}=${resolved} from a test process: outside test-owned ` +
        `storage (${tmp}). Point it at a tmpdir fixture instead.`,
    );
  }
  return resolved;
}

function agentDeckHomeFromEnv(): string {
  if (process.env.AGENT_DECK_HOME?.trim()) {
    return path.resolve(process.env.AGENT_DECK_HOME.trim());
  }

  const base = realAgentDeckHome();
  return isAgentDeckDevMode() ? path.join(base, 'dev') : base;
}

/**
 * Agent Deck data root: SQLite, credential yaml metadata, dev secret files.
 * Production CLI → ~/.agent-deck
 * Monorepo dev (AGENT_DECK_DEV=1) → ~/.agent-deck/dev
 *
 * Under a test runner this throws rather than hand back the real store, so a test
 * that forgets to isolate `AGENT_DECK_HOME` fails loudly instead of writing stray
 * decks and services into the developer's (often git-synced) store.
 */
export function resolveAgentDeckHome(): string {
  const home = agentDeckHomeFromEnv();

  // Test-runner check first: production never pays for the realpath syscalls.
  if (
    isTestRunnerProcess() &&
    !isExplicitTestStoreBypass() &&
    isRealAgentDeckHome(home)
  ) {
    throw new Error(
      `Refusing to use the real Agent Deck store (${home}) from a test process. ` +
        'Set AGENT_DECK_HOME to a temp dir for this test — each package vitest config ' +
        'already points the whole run at one. If the test only asserts default path ' +
        `resolution and writes nothing, set ${ALLOW_REAL_HOME_IN_TESTS_ENV}=1.`,
    );
  }

  // The suite overwrote HOME, so the check above no longer names the
  // operator's store: reject escapes into the recorded outer HOME too,
  // through symlinks (NOT-801 D2).
  if (isTestRunnerProcess() && !isExplicitTestStoreBypass() && isOuterHomeEscape(home)) {
    throw new Error(
      `Refusing to use the outer operator Agent Deck store (${home}) from a test process. ` +
        'Set AGENT_DECK_HOME to a temp dir for this test — each package vitest config ' +
        'already points the whole run at one.',
    );
  }

  return home;
}
