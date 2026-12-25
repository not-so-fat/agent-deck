/**
 * NOT-801 D1 acceptance: the Deck test environment is deterministic.
 *
 * - `NODE_ENV=test` before test imports, no matter the outer value.
 * - Inherited `AGENT_DECK_*` (the full D1 inventory, plus any future name)
 *   is scrubbed for the runner, workers and children; explicit fixture
 *   values are set after scrubbing.
 * - DB and other path overrides outside test-owned storage are rejected
 *   before any I/O — through symlinks too.
 * - Production-mode daemon coverage survives via an intentional child
 *   override (`start.ts` spawns daemons with `NODE_ENV=production`).
 *
 * Strategy: spawn the `acceptance-child.mjs` probe with a hostile
 * environment (every inventory name set to a canary path, fake endpoint
 * or fake secret, plus hostile `NODE_ENV`, `GIT_*`, tmux and `HOME`) and
 * assert the worker starts from the prescribed baseline while every
 * canary stays byte-identical. The hostile-launch cases go further and
 * run the real `vitest` and `turbo` entry points under the same
 * hostility, so runner/config/global-setup behavior is verified — not
 * just the normalization helper. The in-worker cases below make the same
 * baseline hold for the suite itself, however it was launched.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { TEST_ENV_INVENTORY } from '../../../../scripts/vitest/test-env.mjs';
import { ownsTestHome } from '../../../../scripts/vitest/test-home.mjs';
import {
  expectCanaryAbsent,
  expectCanaryIntact,
  makeCanaryRoot,
  removeCanary,
  writeCanaryFile,
} from '../../../../scripts/vitest/canary.mjs';

/** The child's report is its last stdout line; setup may log info lines before it. */
function lastJsonLine(stdout: string): string {
  const lines = stdout.split('\n').filter((line) => line.trim() !== '');
  return lines[lines.length - 1] ?? '';
}

const CHILD = path.resolve(__dirname, '../../../../scripts/vitest/acceptance-child.mjs');
const ROOT = path.resolve(__dirname, '../../../..');

const PORT_NAMES = new Set(['AGENT_DECK_BACKEND_PORT', 'AGENT_DECK_MCP_PORT', 'AGENT_DECK_PORT']);
const URL_NAMES = new Set([
  'AGENT_DECK_BACKEND_URL',
  'AGENT_DECK_DASHBOARD_URL',
  'AGENT_DECK_PUBLIC_URL',
  'AGENT_DECK_DASHBOARD_ORIGIN',
  'AGENT_DECK_OAUTH_REDIRECT_URI',
]);
const PATH_NAMES = new Set([
  'AGENT_DECK_HOME',
  'AGENT_DECK_DB_PATH',
  'AGENT_DECK_UI_DIST',
  'AGENT_DECK_WORKSPACE',
  'AGENT_DECK_LOCAL_BIN',
  'AGENT_DECK_SWIFTBAR_DIR',
  'AGENT_DECK_CANARY_HOME',
  'AGENT_DECK_CLAUDE_PROJECTS_DIR',
  'AGENT_DECK_CURSOR_PROJECTS_DIR',
]);
const SECRET_NAMES = new Set([
  'AGENT_DECK_ADMIN_SECRET',
  'AGENT_DECK_VAULT_KEY',
  'AGENT_DECK_ONEPASSWORD_CONNECT_TOKEN',
  'AGENT_DECK_ONEPASSWORD_SERVICE_ACCOUNT_TOKEN',
  'AGENT_DECK_OWNER_BOOTSTRAP_SECRET',
  'AGENT_DECK_SLACK_CLIENT_SECRET',
  'AGENT_DECK_SLACK_CLIENT_ID',
  'AGENT_DECK_PLAYBOOK_PIN',
]);

interface Fixture {
  root: string;
  canaries: { path: string; bytes: string }[];
  hosted: { path: string; bytes: string };
}

const fixtures: Fixture[] = [];

afterEach(() => {
  for (const fixture of fixtures.splice(0)) {
    removeCanary(fixture.root);
  }
});

function makeFixture(): Fixture {
  const root = makeCanaryRoot('d1');
  const canaries: Fixture['canaries'] = [];
  // One canary data file per path-typed inventory name.
  for (const name of PATH_NAMES) {
    canaries.push(writeCanaryFile(root, `data/${name}.canary`));
  }
  const hosted = writeCanaryFile(root, 'data/outer-home-canary.db');
  return { root, canaries, hosted };
}

function canaryValueFor(name: string, fixture: Fixture): string {
  if (PORT_NAMES.has(name)) {
    // The operator's own ports: the baseline must pin these to unreachable.
    return name === 'AGENT_DECK_MCP_PORT' ? '1110' : '1111';
  }
  if (URL_NAMES.has(name)) {
    return name === 'AGENT_DECK_PUBLIC_URL'
      ? 'http://operator-canary.test:1111/canary'
      : `http://127.0.0.1:1110/canary-${name}`;
  }
  if (PATH_NAMES.has(name)) {
    return path.join(fixture.root, `data/${name}.canary`);
  }
  if (SECRET_NAMES.has(name)) {
    return `canary-secret-${name}`;
  }
  if (name === 'AGENT_DECK_ALLOW_REAL_HOME_IN_TESTS') {
    // A hostile opt-out must not survive: it would disable every guard.
    return '1';
  }
  return `canary-value-${name}`;
}

function hostileEnv(nodeEnv: string, fixture: Fixture): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  // De-nesting, not de-hostiling: a fresh outer shell carries hostile Deck
  // overrides but none of this worker's suite markers or Vitest worker
  // state. Forged markers are covered separately — see hostileLaunchEnv
  // and the forged-marker test, which set them instead of deleting them.
  for (const name of Object.keys(env)) {
    if (
      name === 'AGENT_DECK_TEST_ROOT' ||
      name === 'AGENT_DECK_TEST_RUN_TOKEN' ||
      name.startsWith('AGENT_DECK_TEST_OUTER_') ||
      name === 'VITEST' ||
      name.startsWith('VITEST_')
    ) {
      delete env[name];
    }
  }
  env.NODE_ENV = nodeEnv;
  for (const name of TEST_ENV_INVENTORY) {
    env[name] = canaryValueFor(name, fixture);
  }
  // Names outside the inventory are scrubbed too.
  env.AGENT_DECK_FUTURE_CANARY = 'canary-value-future';
  // Hostile non-Deck overrides.
  env.HOME = path.join(fixture.root, 'outer-home');
  env.XDG_CONFIG_HOME = path.join(fixture.root, 'outer-home', '.config');
  env.XDG_DATA_HOME = path.join(fixture.root, 'outer-home', '.local', 'share');
  env.XDG_CACHE_HOME = path.join(fixture.root, 'outer-home', '.cache');
  env.CODEX_HOME = path.join(fixture.root, 'outer-home', '.codex');
  env.GIT_DIR = path.join(fixture.root, 'outer-home', '.git');
  env.GIT_WORK_TREE = path.join(fixture.root, 'outer-home');
  env.GIT_INDEX_FILE = path.join(fixture.root, 'outer-home', '.git', 'index');
  env.GIT_CONFIG_GLOBAL = path.join(fixture.root, 'outer-home', '.gitconfig');
  env.GIT_CEILING_DIRECTORIES = '/';
  // Names outside the discovery-override list are scrubbed too.
  env.GIT_EDITOR = 'true';
  env.GIT_OBJECT_DIRECTORY = path.join(fixture.root, 'outer-home', '.git', 'objects');
  env.GIT_SSH_COMMAND = 'ssh -o ProxyCommand=operator-canary';
  env.TMUX = '/tmp/tmux-1001/default,1234,0';
  env.TMUX_PANE = '%0';
  env.HOST = 'operator-canary.test';
  env.PORT = '1111';
  env.CODEX_BIN = path.join(fixture.root, 'outer-home', 'codex-canary');
  return env;
}

function runChild(mode: string, env: NodeJS.ProcessEnv, arg?: string): Record<string, unknown> {
  const result = spawnSync(process.execPath, arg ? [CHILD, mode, arg] : [CHILD, mode], {
    encoding: 'utf8',
    env,
    timeout: 60_000,
  });
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(0);
  const parsed = JSON.parse(lastJsonLine(result.stdout)) as Record<string, unknown>;
  expect(parsed.ok).toBe(true);
  // The probe normalized its own suite root (no global setup runs there to
  // tear it down): remove what the child owned — ownership-verified by the
  // run token it reported — and nothing else.
  const childHome = (parsed.env as Record<string, string> | undefined)?.AGENT_DECK_HOME;
  const childToken = parsed.runToken;
  if (childHome) {
    if (
      typeof childToken !== 'string' ||
      path.dirname(path.resolve(childHome)) !== path.resolve(os.tmpdir()) ||
      !path.basename(childHome).startsWith('agent-deck-test-acceptance-') ||
      !ownsTestHome(childHome, childToken)
    ) {
      throw new Error(`refusing to clean a suite root this run cannot prove the child owned: ${childHome}`);
    }
    fs.rmSync(childHome, { recursive: true, force: true });
  }
  return parsed;
}

/**
 * A hostile *launch*: the full inventory plus forged suite markers, the way
 * a hostile outer shell would carry them. Unlike {@link hostileEnv} this
 * sets `AGENT_DECK_TEST_ROOT` instead of deleting it — the old harness
 * treated any inherited marker as same-process re-entry and preserved
 * every other inherited override.
 */
function hostileLaunchEnv(nodeEnv: string, fixture: Fixture): NodeJS.ProcessEnv {
  const env = hostileEnv(nodeEnv, fixture);
  env.AGENT_DECK_TEST_ROOT = path.join(fixture.root, 'forged-test-root');
  env.AGENT_DECK_TEST_RUN_TOKEN = 'forged-run-token';
  env.AGENT_DECK_TEST_OUTER_HOME = path.join(fixture.root, 'forged-outer-home');
  env.AGENT_DECK_HOME = path.join(fixture.root, 'forged-deck-home');
  return env;
}

function forgedPaths(env: NodeJS.ProcessEnv): string[] {
  return [
    env.AGENT_DECK_TEST_ROOT,
    env.AGENT_DECK_HOME,
    env.AGENT_DECK_TEST_OUTER_HOME,
  ].filter((value): value is string => typeof value === 'string');
}

/** chmod-000 every canary so any direct read during the child run throws. */
function lockCanaries(fixture: Fixture): void {
  for (const canary of [...fixture.canaries, fixture.hosted]) {
    fs.chmodSync(canary.path, 0o000);
  }
}

function unlockCanaries(fixture: Fixture): void {
  for (const canary of [...fixture.canaries, fixture.hosted]) {
    fs.chmodSync(canary.path, 0o600);
  }
}

function expectCanariesIntact(fixture: Fixture): void {
  for (const canary of [...fixture.canaries, fixture.hosted]) {
    expectCanaryIntact(canary.path, canary.bytes);
  }
}

describe('D1 worker baseline under a hostile outer environment', () => {
  for (const nodeEnv of ['development', 'production']) {
    it(`starts from the prescribed baseline with outer NODE_ENV=${nodeEnv}`, () => {
      const fixture = makeFixture();
      fixtures.push(fixture);
      const report = runChild('report', hostileEnv(nodeEnv, fixture));
      const env = report.env as Record<string, string>;

      expect(report.nodeEnv).toBe('test');
      // Explicit fixture values after scrubbing.
      expect(env.AGENT_DECK_BACKEND_PORT).toBe('0');
      expect(env.AGENT_DECK_MCP_PORT).toBe('0');
      expect(path.dirname(path.resolve(env.AGENT_DECK_HOME))).toBe(path.resolve(os.tmpdir()));
      expect(path.basename(env.AGENT_DECK_HOME).startsWith('agent-deck-test-')).toBe(true);
      // The whole inventory is gone except the fixture-owned names.
      const surviving = Object.keys(env).filter((name) => name.startsWith('AGENT_DECK_'));
      expect(surviving.sort()).toEqual(
        [
          'AGENT_DECK_BACKEND_PORT',
          'AGENT_DECK_HOME',
          'AGENT_DECK_MCP_PORT',
          'AGENT_DECK_TEST_OUTER_AGENT_DECK_HOME',
          'AGENT_DECK_TEST_OUTER_HOME',
          'AGENT_DECK_TEST_OUTER_XDG_CONFIG_HOME',
          'AGENT_DECK_TEST_ROOT',
          'AGENT_DECK_TEST_RUN_TOKEN',
        ].sort(),
      );
      expect(env.AGENT_DECK_ALLOW_REAL_HOME_IN_TESTS).toBeUndefined();
      expect(env.AGENT_DECK_FUTURE_CANARY).toBeUndefined();
      // Outer roots are recorded, then overwritten with suite-owned roots.
      expect(env.AGENT_DECK_TEST_OUTER_HOME).toBe(path.join(fixture.root, 'outer-home'));
      expect(report.home).toBe(path.join(env.AGENT_DECK_HOME, 'home'));
      expect(env.XDG_CONFIG_HOME).toBe(path.join(env.AGENT_DECK_HOME, 'home', '.config'));
      expect(env.CODEX_HOME).toBe(path.join(env.AGENT_DECK_HOME, 'home', '.codex'));
      // Git and tmux overrides are gone.
      expect(Object.keys(env).filter((name) => name.startsWith('GIT_'))).toEqual([]);
      expect(Object.keys(env).filter((name) => name.startsWith('TMUX'))).toEqual([
        'TMUX_TMPDIR',
      ]);
      expect(env.TMUX_TMPDIR).toBe(path.join(env.AGENT_DECK_HOME, 'tmux'));
      // No canary value survives anywhere except the outer-root recordings.
      for (const [name, value] of Object.entries(env)) {
        if (name.startsWith('AGENT_DECK_TEST_OUTER_')) {
          continue;
        }
        expect(String(value)).not.toContain('canary');
      }
      // And nothing was read or written: every canary is byte-identical.
      expectCanariesIntact(fixture);
    });
  }

  it('keeps an exact-1 debug passthrough while scrubbing canary values for it', () => {
    const fixture = makeFixture();
    fixtures.push(fixture);
    const env = hostileEnv('development', fixture);
    env.AGENT_DECK_KEEP_TEST_HOME = '1';
    const report = runChild('report', env);
    const childEnv = report.env as Record<string, string>;
    expect(childEnv.AGENT_DECK_KEEP_TEST_HOME).toBe('1');
    expect(childEnv.AGENT_DECK_KEEP_RUN_SCRATCH).toBeUndefined();
    expect(childEnv.AGENT_DECK_SKIP_SHARED_BUILD_CHECK).toBeUndefined();
    expectCanariesIntact(fixture);
  });

  it('ignores a forged AGENT_DECK_TEST_ROOT and mints a fresh suite', () => {
    const fixture = makeFixture();
    fixtures.push(fixture);
    const env = hostileLaunchEnv('production', fixture);
    const report = runChild('report', env);
    const childEnv = report.env as Record<string, string>;

    // Same prescribed baseline as a marker-free launch.
    expect(report.nodeEnv).toBe('test');
    expect(childEnv.AGENT_DECK_BACKEND_PORT).toBe('0');
    expect(childEnv.AGENT_DECK_MCP_PORT).toBe('0');
    // The forged markers prove nothing: the suite is freshly minted and
    // HOME derives from it, not from the forged home.
    expect(childEnv.AGENT_DECK_TEST_ROOT).not.toBe(env.AGENT_DECK_TEST_ROOT);
    expect(childEnv.AGENT_DECK_HOME).not.toBe(env.AGENT_DECK_HOME);
    expect(path.dirname(path.resolve(childEnv.AGENT_DECK_HOME))).toBe(path.resolve(os.tmpdir()));
    expect(path.basename(childEnv.AGENT_DECK_HOME).startsWith('agent-deck-test-')).toBe(true);
    expect(report.home).toBe(path.join(childEnv.AGENT_DECK_HOME, 'home'));
    expect(childEnv.AGENT_DECK_TEST_RUN_TOKEN).toBeTruthy();
    expect(childEnv.AGENT_DECK_TEST_RUN_TOKEN).not.toBe('forged-run-token');
    // The forged home is recorded (so guards reject escapes into it), while
    // the forged outer recording is overwritten with the real outer HOME.
    expect(childEnv.AGENT_DECK_TEST_OUTER_AGENT_DECK_HOME).toBe(env.AGENT_DECK_HOME);
    expect(childEnv.AGENT_DECK_TEST_OUTER_HOME).toBe(path.join(fixture.root, 'outer-home'));
    // Nothing was created at the forged paths and no canary was touched.
    for (const forged of forgedPaths(env)) {
      expectCanaryAbsent(forged);
    }
    expectCanariesIntact(fixture);
  });
});

describe('D1 production-mode daemon coverage', () => {
  it('honors the intentional NODE_ENV=production child override', () => {
    const deck = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-d1-prod-'));
    fixtures.push({ root: deck, canaries: [], hosted: { path: path.join(deck, 'x'), bytes: '' } });
    try {
      // Mirrors start.ts: the daemon children get production + DEV=0 on top
      // of the isolated deck pins — never the test baseline.
      const report = runChild('prod-override', {
        PATH: process.env.PATH,
        NODE_ENV: 'production',
        AGENT_DECK_DEV: '0',
        AGENT_DECK_HOME: deck,
      });
      expect(report.nodeEnv).toBe('production');
      expect(report.devMode).toBe(false);
      expect(report.isTest).toBe(false);
      expect(report.home).toBe(deck);
    } finally {
      // The prod child resolves the pinned (empty) deck home and writes nothing.
      expect(fs.readdirSync(deck)).toEqual([]);
    }
  });
});

describe('D1 path overrides outside test-owned storage', () => {
  it('rejects an outer-HOME DB override in the built guard before any I/O', () => {
    const fixture = makeFixture();
    fixtures.push(fixture);
    const outerDb = path.join(fixture.root, 'outer-home', 'canary.db');
    fs.mkdirSync(path.dirname(outerDb), { recursive: true });
    fs.writeFileSync(outerDb, 'canary-bytes\n', 'utf8');
    // The child records outer HOME from its spawn env, then rejects the
    // explicit override: hostile outer value in, rejection out, no I/O.
    const report = runChild(
      'resolve-db',
      { ...hostileEnv('production', fixture), HOME: path.join(fixture.root, 'outer-home') },
      outerDb,
    );
    expect(report.rejected).toBe(true);
    expect(String(report.message)).toMatch(/outer operator HOME/);
    expect(fs.readFileSync(outerDb, 'utf8')).toBe('canary-bytes\n');
    expectCanariesIntact(fixture);
  });

  it('rejects a DB override outside the tmpdir before any I/O', () => {
    const fixture = makeFixture();
    fixtures.push(fixture);
    const outside = path.join(path.sep, 'agent-deck-canary-outside-tmpdir.db');
    const report = runChild('resolve-db', hostileEnv('development', fixture), outside);
    expect(report.rejected).toBe(true);
    expect(String(report.message)).toMatch(/outside test-owned storage/);
    expectCanaryAbsent(outside);
    expectCanariesIntact(fixture);
  });
});

describe('D1 hostile root and package launches', () => {
  function expectLaunchPassed(
    label: string,
    result: { error?: Error; status: number | null; stdout: unknown; stderr: unknown },
    fixture: Fixture,
    env: NodeJS.ProcessEnv,
  ): void {
    const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
    if (result.error || result.status !== 0) {
      // eslint-disable-next-line no-console
      console.log(`[${label}] child output tail:\n${output.slice(-6000)}`);
    }
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(output).toContain('1 passed');
    for (const forged of forgedPaths(env)) {
      expectCanaryAbsent(forged);
    }
    expectCanariesIntact(fixture);
  }

  function runPackageProbe(pkg: string, nodeEnv: 'development' | 'production'): void {
    const fixture = makeFixture();
    fixtures.push(fixture);
    const env = hostileLaunchEnv(nodeEnv, fixture);
    const pkgDir = path.join(ROOT, 'packages', pkg);
    const vitestBin = path.join(pkgDir, 'node_modules', '.bin', 'vitest');
    lockCanaries(fixture);
    let result;
    try {
      result = spawnSync(
        vitestBin,
        ['run', 'src/test-isolation/d1-hostile-launch-probe.test.ts'],
        { cwd: pkgDir, env, encoding: 'utf8', timeout: 240_000, maxBuffer: 64 * 1024 * 1024 },
      );
    } finally {
      unlockCanaries(fixture);
    }
    expectLaunchPassed(`d1:${pkg}:${nodeEnv}`, result, fixture, env);
  }

  it('runs the direct CLI package suite under hostile development env', () => {
    runPackageProbe('cli', 'development');
  }, 300_000);

  it('runs the direct CLI package suite under hostile production env', () => {
    runPackageProbe('cli', 'production');
  }, 300_000);

  it('runs the direct shared package suite under hostile production env', () => {
    runPackageProbe('shared', 'production');
  }, 300_000);

  it('runs the direct backend package suite under hostile development env', () => {
    runPackageProbe('backend', 'development');
  }, 300_000);

  it('runs the root turbo suite under hostile production env', () => {
    const fixture = makeFixture();
    fixtures.push(fixture);
    const env = hostileLaunchEnv('production', fixture);
    // Turbo-the-orchestrator hashes the repo with git before any package
    // test runs; a hostile GIT_DIR breaks the orchestrator, not the test
    // env, and is out of scope here. The direct package launches above
    // carry the full GIT_* hostility into the real vitest entry point.
    for (const name of Object.keys(env)) {
      if (name.startsWith('GIT_')) {
        delete env[name];
      }
    }
    const turboBin = path.join(ROOT, 'node_modules', '.bin', 'turbo');
    lockCanaries(fixture);
    let result;
    try {
      result = spawnSync(
        turboBin,
        // The outer test pipeline already built shared. Rebuilding it here
        // would rewrite dist while sibling suites load it in subprocesses.
        ['run', 'test', '--filter=@agent-deck/shared', '--only', '--force'],
        { cwd: ROOT, env, encoding: 'utf8', timeout: 590_000, maxBuffer: 64 * 1024 * 1024 },
      );
    } finally {
      unlockCanaries(fixture);
    }
    const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
    if (result.error || result.status !== 0) {
      // eslint-disable-next-line no-console
      console.log(`[d1:turbo] child output tail:\n${output.slice(-6000)}`);
    }
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    for (const forged of forgedPaths(env)) {
      expectCanaryAbsent(forged);
    }
    expectCanariesIntact(fixture);
  }, 600_000);
});

describe('D1 suite baseline (this worker)', () => {
  it('holds however the suite was launched', () => {
    // setup.mjs already asserted this before imports; re-assert here so a
    // launch with hostile values fails inside the suite too, not just in
    // the setup file.
    expect(process.env.NODE_ENV).toBe('test');
    expect(process.env.AGENT_DECK_HOME).toBeTruthy();
    expect(process.env.AGENT_DECK_BACKEND_PORT).toBeTruthy();
    expect(process.env.AGENT_DECK_MCP_PORT).toBeTruthy();
    expect(process.env.HOME).toBe(path.join(process.env.AGENT_DECK_HOME as string, 'home'));
    expect(Object.keys(process.env).filter((name) => name.startsWith('GIT_'))).toEqual([]);
    expect(process.env.TMUX).toBeUndefined();
    expect(process.env.TMUX_PANE).toBeUndefined();
  });
});
