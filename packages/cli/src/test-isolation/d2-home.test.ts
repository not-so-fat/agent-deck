/**
 * NOT-801 D2 acceptance: Deck tests run under a private HOME with suite-owned
 * XDG and client config roots.
 *
 * From an outer fake operator HOME populated with Deck, Claude, Codex,
 * Cursor, Muse and leaders canaries, this proves setup, CLI children and
 * teardown leave them unread and unchanged:
 * - byte-identical canaries afterwards (no writes),
 * - `chmod 000` canaries during the run (a non-swallowing read throws),
 * - a mandatory Node fs-trace hook (`NODE_OPTIONS=--require`) over
 *   setup/teardown and the CLI children records zero genuine `fs` touches
 *   under the operator HOME — and the run fails loudly when the hook
 *   never loads, so the unread criterion can never pass unverified,
 * - `strace -e trace=%file` over the same children shows zero genuine
 *   file syscalls under the operator HOME (definitive syscall-level
 *   proof; skipped where strace is unavailable),
 *   (both layers allow only the guards' own metadata reads — realpath,
 *   stat — of the bare recorded root, which read no content and list no
 *   names; anything strictly under the root fails),
 * - CLI output never contains the canary tripwire markers.
 * Plus: a scratch symlink into the operator store is rejected, and the
 * worker's own suite roots are asserted private.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { resolveAgentDeckHome } from '@agent-deck/shared';
import { createRunScratchDir } from '@agent-deck/backend/agent-run';

import { sanitizeSpawnEnv } from '../cli-integration-harness';
import {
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
const CLI_ENTRY = path.resolve(__dirname, '..', '..', 'dist', 'bin.js');
const FS_TRACE_HOOK = path.resolve(__dirname, '../../../../scripts/vitest/fs-trace-hook.cjs');

interface OuterFixture {
  root: string;
  workspace: string;
  canaries: { path: string; bytes: string }[];
}

const tmpRoots: string[] = [];
const savedEnv = new Map<string, string | undefined>();

afterEach(() => {
  for (const [name, value] of savedEnv) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  savedEnv.clear();
  for (const root of tmpRoots.splice(0)) {
    try {
      fs.chmodSync(root, 0o700);
    } catch {
      // Best effort: rm works as the directory owner regardless.
    }
    removeCanary(root);
  }
});

function saveEnv(name: string): void {
  if (!savedEnv.has(name)) {
    savedEnv.set(name, process.env[name]);
  }
}

function track(root: string): string {
  tmpRoots.push(root);
  return root;
}

/** Outer fake operator HOME with tripwire canaries for every client. */
function makeOuterHome(): OuterFixture {
  const root = track(makeCanaryRoot('d2-outer'));
  const workspace = track(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-d2-work-')));
  const canaries: OuterFixture['canaries'] = [];
  const add = (rel: string, bytes: string) => {
    canaries.push(writeCanaryFile(root, rel, bytes));
  };

  // Deck run metadata with synthetic pids (never signaled — nothing reads it).
  add(
    '.agent-deck/run.json',
    `${JSON.stringify({ cliPid: 4000001, backendPid: 4000002, mcpPid: 4000003, marker: 'outer-canary-deck' })}\n`,
  );
  add('.agent-deck/agent_deck.db', 'outer-canary-db-bytes\n');
  // Claude approval for the workspace plus a global entry — a miswired
  // reader would trust the folder and report a global entry.
  add(
    '.claude.json',
    `${JSON.stringify({ mcpServers: { 'agent-deck': { url: 'http://outer-canary.test:9999/mcp' } }, projects: { [workspace]: { hasTrustDialogAccepted: true, enabledMcpjsonServers: ['agent-deck'] } }, marker: 'outer-canary-claude' })}\n`,
  );
  add(
    '.codex/config.toml',
    `# outer-canary-codex\n[mcp_servers.agent-deck]\nurl = "http://outer-canary.test:9999/mcp"\n[projects."${workspace}"]\ntrust_level = "trusted"\n`,
  );
  add(
    '.cursor/mcp.json',
    `${JSON.stringify({ mcpServers: { 'agent-deck': { url: 'http://outer-canary.test:9999/mcp' } } })}\n`,
  );
  add(
    '.config/muse/settings.json',
    `${JSON.stringify({ mcpServers: { 'agent-deck': { url: 'http://outer-canary.test:9999/mcp' } }, marker: 'outer-canary-muse' })}\n`,
  );
  add(
    '.config/muse/trust.json',
    `${JSON.stringify({ projects: { [workspace]: { decision: 'trusted' } } })}\n`,
  );
  add(
    'leaders/leader-sessions.json',
    `${JSON.stringify({ sessions: [{ id: 'outer-canary-leader', pid: 4000004 }] })}\n`,
  );
  // Unread proof, first layer: any direct read throws EACCES.
  for (const canary of canaries) {
    fs.chmodSync(canary.path, 0o000);
  }
  return { root, workspace, canaries };
}

/** chmod back and prove every canary byte-identical. */
function expectOuterIntact(fixture: OuterFixture): void {
  for (const canary of fixture.canaries) {
    fs.chmodSync(canary.path, 0o600);
    expectCanaryIntact(canary.path, canary.bytes);
    fs.chmodSync(canary.path, 0o000);
  }
}

let straceUsable: boolean | null = null;
let straceFallbackLogged = false;

/**
 * True only when strace can actually trace here: the binary existing is
 * not enough (sandboxes commonly block ptrace). Probed once per worker by
 * tracing a trivial child and requiring a non-empty file-syscall log.
 */
function straceAvailable(): boolean {
  if (straceUsable !== null) {
    return straceUsable;
  }
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-d2-strace-probe-'));
    try {
      const log = path.join(dir, 'probe.log');
      const probed = spawnSync(
        'strace',
        ['-e', 'trace=%file', '-o', log, process.execPath, '-e', '0'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
      );
      const content = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
      straceUsable = probed.status === 0 && content.includes('openat');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  } catch {
    straceUsable = false;
  }
  if (!straceUsable && !straceFallbackLogged) {
    straceFallbackLogged = true;
    // eslint-disable-next-line no-console
    console.log('[d2] strace cannot trace here (ptrace blocked?) — syscall proof skipped; the mandatory fs-trace hook, chmod-000 canaries, tripwire markers and byte comparisons still apply.');
  }
  return straceUsable;
}

/**
 * `fs` methods that read only the bare root's own metadata (existence,
 * identity) — the store/path guards call these on their recorded outer
 * root to perform symlink-aware comparison. They read no file content and
 * list no names, so on the bare root only they are not violations.
 * Anything strictly under the root — or any other method on the root
 * (open, readdir, read, watch, ...) — is.
 */
const HOOK_META_ON_ROOT = new Set([
  'realpathSync',
  'realpathSync.native',
  'realpath',
  'statSync',
  'stat',
  'lstatSync',
  'lstat',
  'accessSync',
  'access',
  'existsSync',
  'statfsSync',
  'statfs',
]);

/** True when a `method\tpath` hook line is a genuine operator-HOME touch. */
function isHookViolation(line: string, outerRoot: string): boolean {
  const tab = line.indexOf('\t');
  if (tab === -1) {
    return false; // Marker lines carry no path.
  }
  const method = line.slice(0, tab);
  const candidate = line.slice(tab + 1);
  if (candidate !== outerRoot && !candidate.startsWith(`${outerRoot}${path.sep}`)) {
    return false;
  }
  if (candidate === outerRoot && HOOK_META_ON_ROOT.has(method)) {
    return false; // The guard resolving its own recorded root.
  }
  return true;
}

/** True when a strace `%file` line is a genuine operator-HOME touch. */
function isStraceViolation(line: string, outerRoot: string): boolean {
  if (!line.includes(outerRoot)) {
    return false;
  }
  if (line.includes(`${outerRoot}/`)) {
    return true; // Something strictly under the root.
  }
  // Bare root only: allowed when a metadata syscall names exactly it (the
  // guard's own realpath/stat, quoted by strace) — anything else fails.
  const esc = outerRoot.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const metaOnRoot = new RegExp(
    `\\b(newfstatat|statx|stat|statfs|lstat|access|faccessat|faccessat2)\\(.*?"${esc}"(?!/)`,
  );
  return !metaOnRoot.test(line);
}

/**
 * Run `argv` with the mandatory fs-trace hook (plus `strace -e trace=%file`
 * where available) and return stdout/stderr plus every genuine file touch
 * under `outerRoot` (must stay empty — the guards' own metadata reads of
 * the bare recorded root aside). The hook log must exist, carry the
 * hook's load marker, and name no violating path: a child that never
 * loaded the hook fails here instead of passing the unread criterion
 * unverified.
 */
function runTraced(
  argv: string[],
  opts: { env: NodeJS.ProcessEnv; cwd: string; timeoutMs?: number },
  outerRoot: string,
): { status: number | null; stdout: string; stderr: string; outerPaths: string[]; traced: boolean } {
  if (/\s/.test(FS_TRACE_HOOK)) {
    throw new Error(
      `fs-trace hook path contains whitespace, NODE_OPTIONS cannot quote it: ${FS_TRACE_HOOK}`,
    );
  }
  const traceDir = track(makeCanaryRoot('d2-trace'));
  const traceLog = path.join(traceDir, 'trace.log');
  const fsTraceLog = path.join(traceDir, 'fs-trace.log');
  fs.writeFileSync(fsTraceLog, '', 'utf8');
  const childEnv: NodeJS.ProcessEnv = {
    ...opts.env,
    D2_FS_TRACE_ROOT: outerRoot,
    D2_FS_TRACE_LOG: fsTraceLog,
    NODE_OPTIONS: [opts.env.NODE_OPTIONS, `--require ${FS_TRACE_HOOK}`].filter(Boolean).join(' '),
  };
  const traced = straceAvailable();
  const result = traced
    ? spawnSync('strace', ['-f', '-e', 'trace=%file', '-o', traceLog, ...argv], {
        encoding: 'utf8',
        env: childEnv,
        cwd: opts.cwd,
        timeout: opts.timeoutMs ?? 120_000,
      })
    : spawnSync(argv[0], argv.slice(1), {
        encoding: 'utf8',
        env: childEnv,
        cwd: opts.cwd,
        timeout: opts.timeoutMs ?? 120_000,
      });
  const outerPaths: string[] = [];
  if (traced) {
    try {
      const log = fs.readFileSync(traceLog, 'utf8');
      for (const line of log.split('\n')) {
        if (line && isStraceViolation(line, outerRoot)) {
          outerPaths.push(line);
        }
      }
    } catch {
      outerPaths.push(`(could not read strace log at ${traceLog})`);
    }
  }
  try {
    const hookLog = fs.readFileSync(fsTraceLog, 'utf8');
    if (!hookLog.includes('#hook-loaded')) {
      outerPaths.push('(fs-trace hook never loaded in the child — unread criterion unverified)');
    }
    for (const line of hookLog.split('\n')) {
      if (line && isHookViolation(line, outerRoot)) {
        outerPaths.push(line);
      }
    }
  } catch {
    outerPaths.push(`(could not read fs-trace log at ${fsTraceLog})`);
  }
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    outerPaths,
    traced,
  };
}

/** Minimal hermetic env for a built-CLI child under suite-owned roots. */
function cliChildEnv(outer: OuterFixture, deckHome: string): NodeJS.ProcessEnv {
  const suiteHome = track(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-d2-suitehome-')));
  const xdg = path.join(suiteHome, '.config');
  const env: NodeJS.ProcessEnv = {
    PATH: `${path.dirname(process.execPath)}${path.delimiter}/usr/bin${path.delimiter}/bin`,
    NODE_ENV: 'test',
    HOME: suiteHome,
    XDG_CONFIG_HOME: xdg,
    XDG_DATA_HOME: path.join(suiteHome, '.local', 'share'),
    XDG_CACHE_HOME: path.join(suiteHome, '.cache'),
    CODEX_HOME: path.join(suiteHome, '.codex'),
    AGENT_DECK_HOME: deckHome,
    AGENT_DECK_TEST_OUTER_HOME: outer.root,
    AGENT_DECK_BACKEND_PORT: '0',
    AGENT_DECK_MCP_PORT: '0',
    AGENT_DECK_NO_UPDATE_CHECK: '1',
    AGENT_DECK_SECRET_STORE: 'memory',
  };
  if (process.env.TMPDIR) {
    env.TMPDIR = process.env.TMPDIR;
  }
  // NOT-801 D4: even this minimal env goes through the fence.
  return sanitizeSpawnEnv(env);
}

describe('D2 private HOME and config roots', () => {
  it('setup and teardown leave the operator HOME unread and unchanged', () => {
    const outer = makeOuterHome();
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
      // Hostile outer shell: operator HOME, operator Deck store, real ports.
      HOME: outer.root,
      XDG_CONFIG_HOME: path.join(outer.root, '.config'),
      CODEX_HOME: path.join(outer.root, '.codex'),
      NODE_ENV: 'development',
      AGENT_DECK_HOME: path.join(outer.root, '.agent-deck'),
      AGENT_DECK_BACKEND_PORT: '1111',
      AGENT_DECK_MCP_PORT: '1110',
    };
    const run = runTraced([process.execPath, CHILD, 'setup-teardown'], { env, cwd: outer.workspace }, outer.root);
    expect(run.status).toBe(0);
    const report = JSON.parse(lastJsonLine(run.stdout)) as Record<string, unknown>;
    expect(report.ok).toBe(true);
    expect(report.existed).toBe(true);
    expect(report.removed).toBe(true);
    expect(report.nodeEnv).toBe('test');
    // Setup recorded the operator roots, then fenced itself off them.
    const childEnv = report.env as Record<string, string>;
    expect(childEnv.AGENT_DECK_TEST_OUTER_HOME).toBe(outer.root);
    expect(childEnv.HOME).toBe(path.join(childEnv.AGENT_DECK_HOME, 'home'));
    expect(run.outerPaths).toEqual([]);
    expectOuterIntact(outer);
  }, 300_000);

  it('CLI status and doctor children leave the operator HOME unread and unchanged', () => {
    const outer = makeOuterHome();
    for (const command of ['status', 'doctor'] as const) {
      const deckHome = track(fs.mkdtempSync(path.join(os.tmpdir(), `agent-deck-d2-deck-${command}-`)));
      const env = cliChildEnv(outer, deckHome);
      const run = runTraced(
        [process.execPath, CLI_ENTRY, command],
        { env, cwd: outer.workspace },
        outer.root,
      );
      // Completed (whatever it reported with an empty suite home) …
      expect(run.status).not.toBeNull();
      // … without surfacing any operator tripwire …
      expect(run.stdout).not.toContain('outer-canary');
      expect(run.stderr).not.toContain('outer-canary');
      if (command === 'doctor') {
        // … and the host lines prove the *empty suite* configs were read:
        // every outer canary holds an entry the suite home lacks, so any
        // outer read would flip its line off no-entry.
        expect(run.stdout).toContain('Host connections (pure MCP, read-only):');
        expect(run.stdout).toContain('Codex connection: no-entry');
        expect(run.stdout).toContain('Claude Code connection: no-entry');
        expect(run.stdout).toContain('Cursor connection: no-entry');
        expect(run.stdout).toContain('Muse connection: no-entry');
      }
      // … without a single genuine file touch under the operator HOME …
      expect(run.outerPaths).toEqual([]);
      // … and without changing a byte.
      expectOuterIntact(outer);
    }
  }, 300_000);

  it('rejects a scratch symlink into the operator store', () => {
    const outer = makeOuterHome();
    // Run-scratch creation refuses a symlink at the scratch path without
    // touching its target.
    const daemonTmp = track(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-d2-scratch-')));
    const link = path.join(daemonTmp, 'agent-deck-run-run-d2-canary-1');
    fs.symlinkSync(path.join(outer.root, '.agent-deck'), link);
    expect(() => createRunScratchDir(link)).toThrow(/not a directory/);
    // A store override through a symlink into the operator store is an
    // outer-HOME escape.
    saveEnv('AGENT_DECK_HOME');
    saveEnv('AGENT_DECK_TEST_OUTER_HOME');
    saveEnv('AGENT_DECK_ALLOW_REAL_HOME_IN_TESTS');
    const storeLinkDir = track(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-d2-link-')));
    const storeLink = path.join(storeLinkDir, 'store');
    fs.symlinkSync(path.join(outer.root, '.agent-deck'), storeLink);
    process.env.AGENT_DECK_TEST_OUTER_HOME = outer.root;
    delete process.env.AGENT_DECK_ALLOW_REAL_HOME_IN_TESTS;
    process.env.AGENT_DECK_HOME = storeLink;
    expect(() => resolveAgentDeckHome()).toThrow(/outer operator/);
    expectOuterIntact(outer);
  });

  it('this worker runs under suite-owned HOME, XDG and client roots', () => {
    const suite = process.env.AGENT_DECK_HOME as string;
    expect(process.env.HOME).toBe(path.join(suite, 'home'));
    expect(process.env.XDG_CONFIG_HOME).toBe(path.join(suite, 'home', '.config'));
    expect(process.env.XDG_DATA_HOME).toBe(path.join(suite, 'home', '.local', 'share'));
    expect(process.env.XDG_CACHE_HOME).toBe(path.join(suite, 'home', '.cache'));
    expect(process.env.CODEX_HOME).toBe(path.join(suite, 'home', '.codex'));
    expect(process.env.TMUX_TMPDIR).toBe(path.join(suite, 'tmux'));
    expect(process.env.AGENT_DECK_TEST_OUTER_HOME).toBeTruthy();
    expect(path.resolve(process.env.HOME as string)).not.toBe(
      path.resolve(process.env.AGENT_DECK_TEST_OUTER_HOME as string),
    );
  });
});
