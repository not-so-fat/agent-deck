/**
 * Central test-environment isolation for Agent Deck (NOT-801, D1/D2/D4).
 *
 * The Dec 9 PT audit found the Deck test harness reads live Deck run
 * metadata, inherits environment overrides, and lets scratch fixtures
 * discover an ancestor Git repository; the Dec 8 PT aborted run killed
 * real leader sessions. Every package's vitest config calls
 * {@link normalizeTestProcessEnv} before anything else, and every worker
 * re-scrubs through `setup.mjs` before a single test file is imported.
 *
 * What "deterministic" means here:
 * - `NODE_ENV=test` no matter what the outer shell had.
 * - No inherited `AGENT_DECK_*` survives: the runner, workers and spawned
 *   children start from explicit fixture values set after scrubbing.
 * - `HOME`, XDG roots and client config roots point at suite-owned dirs.
 * - Every inherited `GIT_*` name, including the discovery overrides
 *   (`GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_CONFIG_*`,
 *   `GIT_CEILING_DIRECTORIES`), is
 *   cleared; a no-repo fixture opts back into a ceiling per test (D3).
 * - Inherited tmux state (`TMUX`, `TMUX_PANE`) is cleared and
 *   `TMUX_TMPDIR` points at a suite-owned dir, so no test can reach the
 *   operator's `/tmp/tmux-<uid>/default` (D4).
 * - The outer operator roots are recorded (`AGENT_DECK_TEST_OUTER_*`)
 *   before being overwritten, so store/path guards can reject escapes
 *   back into them — including through symlinks.
 *
 * Plain ESM (no TypeScript): the vitest config and global setup import it
 * before any build exists.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  TEST_HOME_PREFIX,
  TEST_RUN_TOKEN_ENV_VAR,
  useIsolatedAgentDeckHome,
  useUnreachableDeckPorts,
} from './test-home.mjs';

/**
 * D1 acceptance inventory: every `AGENT_DECK_*` name a hostile outer
 * environment may carry. The scrub itself deletes *all* `AGENT_DECK_*`
 * (this list is the floor, not the ceiling); the acceptance test iterates
 * this list to prove each one is scrubbed.
 */
export const TEST_ENV_INVENTORY = Object.freeze([
  'AGENT_DECK_ADMIN_SECRET',
  'AGENT_DECK_ALLOW_PRIVATE_DESTINATIONS',
  'AGENT_DECK_ALLOW_REAL_HOME_IN_TESTS',
  'AGENT_DECK_AUTO_UPGRADE',
  'AGENT_DECK_BACKEND_PORT',
  'AGENT_DECK_BACKEND_URL',
  'AGENT_DECK_CANARY_HOME',
  'AGENT_DECK_CLAUDE_PROJECTS_DIR',
  'AGENT_DECK_CODEX_TIMEOUT_MS',
  'AGENT_DECK_CURSOR_PROJECTS_DIR',
  'AGENT_DECK_DASHBOARD_ORIGIN',
  'AGENT_DECK_DASHBOARD_URL',
  'AGENT_DECK_DB_PATH',
  'AGENT_DECK_DECK_ID',
  'AGENT_DECK_DECK_SWITCH_APPROVAL',
  'AGENT_DECK_DEV',
  'AGENT_DECK_DISABLE_AUTOUPDATER',
  'AGENT_DECK_HOME',
  'AGENT_DECK_HOST',
  'AGENT_DECK_HOSTED_MODE',
  'AGENT_DECK_KEEP_RUN_SCRATCH',
  'AGENT_DECK_KEEP_TEST_HOME',
  'AGENT_DECK_LOCAL_BIN',
  'AGENT_DECK_LOG_LEVEL',
  'AGENT_DECK_LOG_MAX_BYTES',
  'AGENT_DECK_LOG_RETAIN',
  'AGENT_DECK_MCP_BRIDGE',
  'AGENT_DECK_MCP_DASHBOARD_ACCESS',
  'AGENT_DECK_MCP_HOST',
  'AGENT_DECK_MCP_LIVE_TOUCH_KEEPALIVE_MS',
  'AGENT_DECK_MCP_PORT',
  'AGENT_DECK_MCP_REQUIRE_BEARER',
  'AGENT_DECK_MCP_SKIP_ADMIN_CHECK',
  'AGENT_DECK_MCP_TOOL_PROFILE',
  'AGENT_DECK_MCP_UNREGISTER_TIMEOUT_MS',
  'AGENT_DECK_NO_OPEN',
  'AGENT_DECK_NO_UPDATE_CHECK',
  'AGENT_DECK_OAUTH_REDIRECT_URI',
  'AGENT_DECK_ONEPASSWORD_CONNECT_TOKEN',
  'AGENT_DECK_ONEPASSWORD_CONNECT_URL',
  'AGENT_DECK_ONEPASSWORD_SERVICE_ACCOUNT_TOKEN',
  'AGENT_DECK_ONEPASSWORD_VAULT_ID',
  'AGENT_DECK_OWNER_BOOTSTRAP_SECRET',
  'AGENT_DECK_PLAYBOOK_PIN',
  'AGENT_DECK_PORT',
  'AGENT_DECK_PUBLIC_URL',
  'AGENT_DECK_RUN_FAKE',
  'AGENT_DECK_SECRET_STORE',
  'AGENT_DECK_SETUP_NO_BREW',
  'AGENT_DECK_SKIP_SHARED_BUILD_CHECK',
  'AGENT_DECK_SLACK_CLIENT_ID',
  'AGENT_DECK_SLACK_CLIENT_SECRET',
  'AGENT_DECK_STATUSLINE_TIMEOUT_MS',
  'AGENT_DECK_STOP_DETAIL',
  'AGENT_DECK_STOP_SOURCE',
  'AGENT_DECK_STUB_SYNC',
  'AGENT_DECK_SUPERVISOR',
  'AGENT_DECK_SWIFTBAR_DIR',
  'AGENT_DECK_UI_DIST',
  'AGENT_DECK_USE_CWD_DB',
  'AGENT_DECK_VAULT_KEY',
  'AGENT_DECK_VERSION',
  'AGENT_DECK_WORKSPACE',
]);

/**
 * Debug/keep flags that survive the scrub *only* as an exact `'1'`: an
 * operator asking for `AGENT_DECK_KEEP_TEST_HOME=1` keeps working, while a
 * hostile canary path in the same variable is still scrubbed.
 */
export const DEBUG_PASSTHROUGH_ENV_VARS = Object.freeze([
  'AGENT_DECK_KEEP_TEST_HOME',
  'AGENT_DECK_KEEP_RUN_SCRATCH',
  'AGENT_DECK_SKIP_SHARED_BUILD_CHECK',
]);

/** `AGENT_DECK_*` names this module itself owns — never scrubbed once set. */
export const TEST_OWNED_ENV_VARS = Object.freeze([
  'AGENT_DECK_HOME',
  'AGENT_DECK_BACKEND_PORT',
  'AGENT_DECK_MCP_PORT',
  'AGENT_DECK_TEST_ROOT',
  'AGENT_DECK_TEST_RUN_TOKEN',
  'AGENT_DECK_TEST_OUTER_HOME',
  'AGENT_DECK_TEST_OUTER_XDG_CONFIG_HOME',
  'AGENT_DECK_TEST_OUTER_AGENT_DECK_HOME',
]);

/**
 * Package fixture extras applied *after* the scrub (backend skips deck
 * header/admin checks in its suites). A hostile outer value for these is
 * still scrubbed first; only this explicit value survives.
 */
export const PACKAGE_FIXTURE_EXTRA_ENV_VARS = Object.freeze([
  'AGENT_DECK_MCP_SKIP_DECK_HEADER',
  'AGENT_DECK_MCP_SKIP_ADMIN_CHECK',
]);

/**
 * Inherited Git discovery/config overrides (D3). `GIT_CEILING_DIRECTORIES`
 * is cleared too: an inherited ceiling would silently re-scope every
 * intentional git fixture, and no-repo fixtures set their own ceiling
 * per test instead.
 */
export const GIT_OVERRIDE_ENV_VARS = Object.freeze([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_CEILING_DIRECTORIES',
  'GIT_CONFIG',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_PARAMETERS',
]);

/** Host tmux state (D4). `TMUX_TMPDIR` is set to a suite-owned dir instead. */
export const TMUX_ENV_VARS = Object.freeze(['TMUX', 'TMUX_PANE']);

/**
 * Non-`AGENT_DECK_*` overrides Deck code reads: generic `HOST`/`PORT`
 * (dashboard origin fallback) and client binary pins. Tests that need a
 * binary set their own stub explicitly; an inherited pin must never
 * redirect a test at an operator binary.
 */
export const OTHER_OVERRIDE_ENV_VARS = Object.freeze([
  'HOST',
  'PORT',
  'CODEX_BIN',
  'CURSOR_BIN',
  'MUSE_BIN',
  'CLAUDE_BIN',
]);

/** Outer roots recorded before the suite overwrites them. */
export const OUTER_HOME_ENV_VAR = 'AGENT_DECK_TEST_OUTER_HOME';
export const OUTER_XDG_CONFIG_ENV_VAR = 'AGENT_DECK_TEST_OUTER_XDG_CONFIG_HOME';
export const OUTER_AGENT_DECK_HOME_ENV_VAR = 'AGENT_DECK_TEST_OUTER_AGENT_DECK_HOME';
export const TEST_ROOT_ENV_VAR = 'AGENT_DECK_TEST_ROOT';

/** Delete every `AGENT_DECK_*` except the names in `keep`. */
export function scrubAgentDeckEnv(keep = []) {
  const keepSet = new Set(keep);
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('AGENT_DECK_') && !keepSet.has(name)) {
      delete process.env[name];
    }
  }
}

function scrubList(names) {
  for (const name of names) {
    delete process.env[name];
  }
}

/**
 * Every inherited `GIT_*` name, not only the listed overrides: operator
 * shells carry others (`GIT_EDITOR`, `GIT_OBJECT_DIRECTORY`,
 * `GIT_SSH_COMMAND`, ...) that re-scope or redirect fixture Git.
 */
function scrubGitEnv() {
  scrubList(GIT_OVERRIDE_ENV_VARS);
  scrubList(Object.keys(process.env).filter((name) => name.startsWith('GIT_')));
}

function outerHome() {
  // `$HOME` first (what `os.homedir()` consults on POSIX), passwd entry
  // when it is unset. Read BEFORE the suite overwrites `HOME`.
  return process.env.HOME?.trim() || os.homedir();
}

/**
 * Suite-owned roots derived from the isolated store root, so workers can
 * recompute them from `AGENT_DECK_HOME` without knowing the main pid.
 */
export function suitePathsFor(agentDeckHome) {
  const home = path.join(agentDeckHome, 'home');
  const xdgConfig = path.join(home, '.config');
  return {
    suiteRoot: agentDeckHome,
    home,
    xdgConfigHome: xdgConfig,
    xdgDataHome: path.join(home, '.local', 'share'),
    xdgCacheHome: path.join(home, '.cache'),
    codexHome: path.join(home, '.codex'),
    tmuxTmpDir: path.join(agentDeckHome, 'tmux'),
    canaryHome: path.join(agentDeckHome, 'canary-home'),
  };
}

function mkdirQuiet(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

/**
 * Non-forgeable same-process re-entry marker (NOT-801 D1). An inherited
 * `AGENT_DECK_TEST_ROOT` must never prove re-entry: a hostile launch can
 * forge it, and the old env-sniffing check then preserved every other
 * inherited `AGENT_DECK_*` and derived HOME from the forged home. Only a
 * previous `normalizeTestProcessEnv()` call *in this process* counts.
 */
let normalizedFixture = null;

/**
 * Normalize the main test process before anything else runs. Call from
 * vitest.config.ts (first statement) and pass the return value into
 * `test.env` so workers start from the same fixture values.
 *
 * Idempotent: a second call in the same process returns the existing
 * fixture instead of recording the suite roots as "outer" roots. A fresh
 * process always scrubs first — even when it inherits a forged
 * `AGENT_DECK_TEST_ROOT` — and mints a new suite.
 */
export function normalizeTestProcessEnv(pkg, extraFixture = {}) {
  if (normalizedFixture) {
    // Same-process re-entry (the config was loaded twice): keep the
    // recorded suite, but still drop any non-fixture overrides so a
    // nested run cannot inherit hostile values through the parent suite.
    scrubWorkerEnv();
    Object.assign(process.env, extraFixture);
    return { ...normalizedFixture, ...extraFixture };
  }

  // Record-then-overwrite: the guards need the operator roots after `HOME`
  // no longer names them.
  const recordedOuterHome = outerHome();
  const recordedOuterXdg = process.env.XDG_CONFIG_HOME?.trim() || '';
  const recordedOuterDeckHome = process.env.AGENT_DECK_HOME?.trim() || '';
  const passthrough = new Map();
  for (const name of DEBUG_PASSTHROUGH_ENV_VARS) {
    if (process.env[name] === '1') {
      passthrough.set(name, '1');
    }
  }

  // Deterministic baseline first: scrub, then set explicit fixtures.
  process.env.NODE_ENV = 'test';
  scrubAgentDeckEnv();
  scrubGitEnv();
  scrubList(TMUX_ENV_VARS);
  scrubList(OTHER_OVERRIDE_ENV_VARS);

  const agentDeckHome = useIsolatedAgentDeckHome(pkg);
  const deckPorts = useUnreachableDeckPorts();
  const suite = suitePathsFor(agentDeckHome);

  process.env[TEST_ROOT_ENV_VAR] = suite.suiteRoot;
  process.env[OUTER_HOME_ENV_VAR] = recordedOuterHome;
  if (recordedOuterXdg) {
    process.env[OUTER_XDG_CONFIG_ENV_VAR] = recordedOuterXdg;
  }
  if (recordedOuterDeckHome) {
    process.env[OUTER_AGENT_DECK_HOME_ENV_VAR] = recordedOuterDeckHome;
  }
  for (const [name, value] of passthrough) {
    process.env[name] = value;
  }

  // Private HOME and config roots (D2): `os.homedir()` follows `$HOME` on
  // POSIX, and every client below resolves its config from one of these
  // roots (`$CODEX_HOME`, `$XDG_CONFIG_HOME`, or `$HOME`).
  process.env.HOME = suite.home;
  process.env.XDG_CONFIG_HOME = suite.xdgConfigHome;
  process.env.XDG_DATA_HOME = suite.xdgDataHome;
  process.env.XDG_CACHE_HOME = suite.xdgCacheHome;
  process.env.CODEX_HOME = suite.codexHome;
  process.env.TMUX_TMPDIR = suite.tmuxTmpDir;

  for (const dir of [
    agentDeckHome,
    suite.home,
    suite.xdgConfigHome,
    suite.xdgDataHome,
    suite.xdgCacheHome,
    suite.codexHome,
    suite.tmuxTmpDir,
    suite.canaryHome,
  ]) {
    mkdirQuiet(dir);
  }

  // Explicit fixture values after scrubbing (per-package extras last, so a
  // package can pin behavior its suites rely on).
  Object.assign(process.env, extraFixture);

  normalizedFixture = {
    AGENT_DECK_HOME: agentDeckHome,
    ...deckPorts,
    [TEST_ROOT_ENV_VAR]: suite.suiteRoot,
    [TEST_RUN_TOKEN_ENV_VAR]: process.env[TEST_RUN_TOKEN_ENV_VAR],
    [OUTER_HOME_ENV_VAR]: recordedOuterHome,
    ...(recordedOuterXdg ? { [OUTER_XDG_CONFIG_ENV_VAR]: recordedOuterXdg } : {}),
    ...(recordedOuterDeckHome ? { [OUTER_AGENT_DECK_HOME_ENV_VAR]: recordedOuterDeckHome } : {}),
    HOME: suite.home,
    XDG_CONFIG_HOME: suite.xdgConfigHome,
    XDG_DATA_HOME: suite.xdgDataHome,
    XDG_CACHE_HOME: suite.xdgCacheHome,
    CODEX_HOME: suite.codexHome,
    TMUX_TMPDIR: suite.tmuxTmpDir,
    NODE_ENV: 'test',
    ...extraFixture,
  };
  return { ...normalizedFixture };
}

/** Fixture env a worker derives when the main process already normalized. */
export function workerFixtureEnv(agentDeckHome) {
  const suite = suitePathsFor(agentDeckHome);
  return {
    AGENT_DECK_HOME: agentDeckHome,
    [TEST_ROOT_ENV_VAR]: suite.suiteRoot,
    [TEST_RUN_TOKEN_ENV_VAR]: process.env[TEST_RUN_TOKEN_ENV_VAR],
    HOME: suite.home,
    XDG_CONFIG_HOME: suite.xdgConfigHome,
    XDG_DATA_HOME: suite.xdgDataHome,
    XDG_CACHE_HOME: suite.xdgCacheHome,
    CODEX_HOME: suite.codexHome,
    TMUX_TMPDIR: suite.tmuxTmpDir,
    NODE_ENV: 'test',
  };
}

/**
 * Re-scrub inside a worker (setupFiles): `test.env` and the fork already
 * carry the fixture, so anything else `AGENT_DECK_*` is hostile and goes.
 * Restores suite-owned `HOME`/XDG/client roots when they are missing.
 */
export function scrubWorkerEnv() {
  process.env.NODE_ENV = 'test';
  const home = process.env.AGENT_DECK_HOME;
  const suite = home ? suitePathsFor(home) : null;

  const keep = new Set([
    ...TEST_OWNED_ENV_VARS,
    ...PACKAGE_FIXTURE_EXTRA_ENV_VARS,
    ...DEBUG_PASSTHROUGH_ENV_VARS,
  ]);
  for (const name of Object.keys(process.env)) {
    if (!name.startsWith('AGENT_DECK_') || keep.has(name)) {
      continue;
    }
    delete process.env[name];
  }
  // Debug flags survive only as an exact '1'.
  for (const name of DEBUG_PASSTHROUGH_ENV_VARS) {
    if (process.env[name] !== undefined && process.env[name] !== '1') {
      delete process.env[name];
    }
  }
  scrubGitEnv();
  scrubList(TMUX_ENV_VARS);
  scrubList(OTHER_OVERRIDE_ENV_VARS);

  if (suite) {
    process.env.HOME = suite.home;
    process.env.XDG_CONFIG_HOME = suite.xdgConfigHome;
    process.env.XDG_DATA_HOME = suite.xdgDataHome;
    process.env.XDG_CACHE_HOME = suite.xdgCacheHome;
    process.env.CODEX_HOME = suite.codexHome;
    process.env.TMUX_TMPDIR = suite.tmuxTmpDir;
  }
  return suite;
}

/**
 * Assert the deterministic baseline inside a worker. Throws before any
 * test file is imported when the harness is miswired.
 */
export function assertWorkerBaseline() {
  const failures = [];
  if (process.env.NODE_ENV !== 'test') {
    failures.push(`NODE_ENV=${JSON.stringify(process.env.NODE_ENV)} (expected "test")`);
  }
  const home = process.env.AGENT_DECK_HOME;
  if (!home) {
    failures.push('AGENT_DECK_HOME is unset');
  } else {
    const parent = path.dirname(path.resolve(home));
    if (
      path.resolve(parent) !== path.resolve(os.tmpdir()) ||
      !path.basename(home).startsWith(TEST_HOME_PREFIX)
    ) {
      failures.push(`AGENT_DECK_HOME=${home} is not an isolated test store`);
    }
  }
  for (const name of ['AGENT_DECK_BACKEND_PORT', 'AGENT_DECK_MCP_PORT']) {
    if (!process.env[name]) {
      failures.push(`${name} is unset`);
    }
  }
  const suiteHome = home ? suitePathsFor(home).home : null;
  if (suiteHome && process.env.HOME !== suiteHome) {
    failures.push(`HOME=${process.env.HOME} (expected suite-owned ${suiteHome})`);
  }
  if (process.env.TMUX || process.env.TMUX_PANE) {
    failures.push('inherited TMUX state survived the scrub');
  }
  for (const name of Object.keys(process.env).filter((key) => key.startsWith('GIT_'))) {
    failures.push(`${name} survived the scrub`);
  }
  if (failures.length > 0) {
    throw new Error(`Test environment baseline violated:\n  - ${failures.join('\n  - ')}`);
  }
}
