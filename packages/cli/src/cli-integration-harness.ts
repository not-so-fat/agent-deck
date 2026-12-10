import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { assertTestOwnedPath } from '@agent-deck/shared';
import { CLI_DEFAULT_BACKEND_PORT, CLI_DEFAULT_MCP_PORT } from './defaults';
import { readPidEnviron } from './stop';
import type { DaemonLogName } from './daemon-logs';

/**
 * Shared rig for the suites that drive the *built* CLI as a real operator would.
 * NOT-135's acceptance criteria are about what survives in `~/.agent-deck` after
 * a process is gone, so those tests spawn `agent-deck` and read the files it
 * leaves behind instead of re-stating the supervisor's decisions in TypeScript.
 */
export const CLI_PACKAGE = path.resolve(__dirname, '..');
export const BACKEND_PACKAGE = path.resolve(CLI_PACKAGE, '..', 'backend');
export const CLI_ENTRY = path.join(CLI_PACKAGE, 'dist', 'bin.js');

/** Newest mtime under `dir`, or null when it is missing or empty. */
function newestMtime(dir: string, isIgnored: (file: string) => boolean = () => false): number | null {
  let newest: number | null = null;
  const walk = (current: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules') {
          walk(full);
        }
        continue;
      }
      if (!entry.isFile() || isIgnored(full)) {
        continue;
      }
      const { mtimeMs } = fs.statSync(full);
      if (newest === null || mtimeMs > newest) {
        newest = mtimeMs;
      }
    }
  };
  walk(dir);
  return newest;
}

/**
 * These suites spawn the built CLI and the built backend, so a stale dist would
 * silently test the previous build. Turbo runs `build` before `test`; a bare
 * `vitest` inside the package does not.
 */
export function assertFreshBuild(packageDir: string): void {
  const dist = newestMtime(path.join(packageDir, 'dist'));
  if (dist === null) {
    throw new Error(`${packageDir}/dist is missing — run npm run build before this suite.`);
  }
  const src = newestMtime(path.join(packageDir, 'src'), (file) => file.endsWith('.test.ts'));
  if (src !== null && src > dist) {
    throw new Error(`${packageDir}/dist is older than its sources — run npm run build before this suite.`);
  }
}

/** Both halves of a run: the CLI that supervises and the backend it spawns. */
export function assertFreshCliAndBackendBuild(): void {
  assertFreshBuild(CLI_PACKAGE);
  assertFreshBuild(BACKEND_PACKAGE);
}

/**
 * A store *and* a pair of ports, because `agent-deck stop` and `agent-deck
 * status` take their ports from the environment, not from run.json: a suite that
 * isolated only the home would send `stop` at whatever is listening on the
 * defaults — i.e. the developer's own deck. Every CLI call here goes through
 * this object so that cannot happen.
 */
export interface IsolatedDeck {
  home: string;
  backendPort: number;
  mcpPort: number;
}

export async function createIsolatedDeck(prefix: string): Promise<IsolatedDeck> {
  const { backendPort, mcpPort } = await deriveDeckPorts();
  return { home: fs.mkdtempSync(path.join(os.tmpdir(), prefix)), backendPort, mcpPort };
}

/**
 * Teardown runs even when setup threw, and `fs.rmSync(undefined)` there would
 * replace the real failure (a stale dist, say) with an ERR_INVALID_ARG_TYPE.
 */
export function removeIsolatedDeck(deck: IsolatedDeck | undefined): void {
  if (deck) {
    fs.rmSync(deck.home, { recursive: true, force: true });
  }
}

/**
 * Cross-process port claims (NOT-801 D4). Pure pid+counter derivation lets
 * two suites — or a suite and a host service — own the same port, and two
 * processes collide whenever pids alias modulo the span. Every allocated
 * port is therefore claimed with an atomic file *and* probed for a live
 * listener before it is handed out:
 * - the claim serializes concurrent suites: a port one live suite holds is
 *   never handed to another (a dead owner's claim is reclaimed);
 * - the probe rejects ports a host service already holds.
 *
 * The probe connects; it never binds — so allocation has no
 * release/rebind window for a host process to win (NOT-801 repair round
 * 3). The fixture child's bind (or `start`'s pre-spawn conflict check) is
 * the first and only bind of the port: a host process racing allocation
 * loses loudly as the child's port-conflict failure (exit 1, `is held by
 * another program`), never as silent cross-talk between decks. The D4
 * host-race test pins this down.
 */
const PORT_CLAIM_DIRNAME = 'agent-deck-test-port-claims';

function portClaimPath(port: number): string {
  return path.join(os.tmpdir(), PORT_CLAIM_DIRNAME, `${port}.json`);
}

function isClaimOwnerAlive(pid: unknown): boolean {
  if (!Number.isInteger(pid) || (pid as number) <= 0) {
    return false;
  }
  try {
    process.kill(pid as number, 0);
    return true;
  } catch (error) {
    // EPERM means it exists but belongs to someone else — still alive.
    return (error as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

const heldPortClaims = new Set<number>();
let portClaimCleanupArmed = false;

function trackPortClaim(port: number): void {
  heldPortClaims.add(port);
  if (portClaimCleanupArmed) {
    return;
  }
  portClaimCleanupArmed = true;
  // Best effort: a crash leaves the file behind and the next contender
  // reclaims it once this pid is dead.
  process.once('exit', () => {
    for (const claimed of heldPortClaims) {
      try {
        fs.rmSync(portClaimPath(claimed));
      } catch {
        // Already reclaimed or removed.
      }
    }
  });
}

function releasePortClaim(port: number): void {
  heldPortClaims.delete(port);
  try {
    fs.rmSync(portClaimPath(port));
  } catch {
    // Someone else reclaimed it first, or it was never written.
  }
}

/**
 * Atomically claim `port` for this process. False when a live suite holds
 * it; a dead owner's claim is reclaimed. Never fails open: an
 * unreadable claim file is treated as held.
 */
function tryClaimPort(port: number): boolean {
  fs.mkdirSync(path.join(os.tmpdir(), PORT_CLAIM_DIRNAME), { recursive: true });
  const payload = JSON.stringify({ pid: process.pid, claimedAt: new Date().toISOString() });
  const claimFile = portClaimPath(port);
  try {
    fs.writeFileSync(claimFile, payload, { flag: 'wx' });
    trackPortClaim(port);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') {
      return false;
    }
  }
  try {
    const existing = JSON.parse(fs.readFileSync(claimFile, 'utf8')) as { pid?: unknown };
    if (!isClaimOwnerAlive(existing?.pid)) {
      fs.rmSync(claimFile);
      fs.writeFileSync(claimFile, payload, { flag: 'wx' });
      trackPortClaim(port);
      return true;
    }
  } catch {
    // Lost a reclaim race, or the file is unreadable — held either way.
  }
  return false;
}

/**
 * Is anything listening on `port`? True = free, false = taken. `'unknown'`
 * when connecting itself is forbidden (a sandboxed runner): the claim still
 * serializes suites, so allocation proceeds on the claim alone.
 *
 * Connect-based, never bind-based: a bare TCP connect sends no bytes and
 * takes no hold, so — unlike the bind-then-release probe this replaced —
 * there is no window in which a host process can slip between our release
 * and the fixture child's bind.
 */
function probePortFree(port: number): Promise<boolean | 'unknown'> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    let settled = false;
    const done = (value: boolean | 'unknown'): void => {
      if (settled) {
        return;
      }
      settled = true;
      socket.removeAllListeners();
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(1000);
    // Something answers here — taken.
    socket.once('connect', () => done(false));
    // A connect that never answers is not provably free — fail closed.
    socket.once('timeout', () => done(false));
    socket.once('error', (error: NodeJS.ErrnoException) => {
      if (error?.code === 'EPERM' || error?.code === 'EACCES') {
        done('unknown');
      } else {
        // ECONNREFUSED et al: nothing listens — free.
        done(true);
      }
    });
  });
}

/**
 * Per-run deck ports (NOT-801 D4): claimed cross-process and probed free
 * before use, in ranges outside the ephemeral span and far from the
 * operator's 1110/1111. Concurrent suites cannot be handed the same port,
 * and a port a host service holds is never handed out.
 */
let deckPortCounter = 0;

async function allocatePort(kind: 'backend' | 'mcp'): Promise<number> {
  // Clear of the ephemeral span on Linux (32768+) and macOS (49152+), of
  // well-known ports, and of the operator's 1110/1111.
  const [base, span] = kind === 'backend' ? [12000, 12000] : [24000, 4000];
  const start = process.pid + deckPortCounter + crypto.randomInt(span);
  deckPortCounter += 1;
  for (let attempt = 0; attempt < span; attempt += 1) {
    const port = base + ((start + attempt) % span);
    if (port === CLI_DEFAULT_BACKEND_PORT || port === CLI_DEFAULT_MCP_PORT) {
      continue;
    }
    if (!tryClaimPort(port)) {
      continue;
    }
    const probe = await probePortFree(port);
    if (probe === false) {
      releasePortClaim(port);
      continue;
    }
    return port;
  }
  throw new Error(`could not allocate a test ${kind} port: every slot is claimed or taken`);
}

export async function deriveDeckPorts(): Promise<{ backendPort: number; mcpPort: number }> {
  const backendPort = await allocatePort('backend');
  try {
    const mcpPort = await allocatePort('mcp');
    return { backendPort, mcpPort };
  } catch (error) {
    releasePortClaim(backendPort);
    throw error;
  }
}

/**
 * A port for tests that need "a free port" without a deck. Claimed and
 * probed like {@link deriveDeckPorts}; the claim stays held so no other
 * suite takes it while the caller binds.
 */
export async function reserveFreePort(): Promise<number> {
  return allocatePort('backend');
}

/**
 * A port held open for the length of the test, to trip a port-conflict check.
 *
 * The accepted sockets are tracked and destroyed on release: the CLI's port
 * probe connects here, and a socket nothing ever reads stays paused — so it
 * never emits 'end', is never destroyed, and `server.close()` would wait on it
 * for the rest of the test.
 */
export function occupyPort(): Promise<{ port: number; release: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    const sockets = new Set<net.Socket>();
    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      // Nothing here speaks a protocol; a probe only needs the accept.
      socket.on('error', () => socket.destroy());
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo;
      resolve({
        port,
        release: () =>
          new Promise<void>((done) => {
            for (const socket of sockets) {
              socket.destroy();
            }
            server.close(() => done());
          }),
      });
    });
  });
}

/**
 * `agent-deck stop` kills whatever holds the configured ports, so a test that
 * ran on the defaults would stop the developer's deck — and a `status` on them
 * would report it. Nothing in these suites may use the shipped defaults.
 */
function assertIsolatedPorts(deck: IsolatedDeck): void {
  for (const [port, label] of [
    [deck.backendPort, 'backend'],
    [deck.mcpPort, 'MCP'],
  ] as const) {
    if (port === CLI_DEFAULT_BACKEND_PORT || port === CLI_DEFAULT_MCP_PORT) {
      throw new Error(
        `refusing to run the CLI with the default ${label} port ${port}: that is the developer's own deck`,
      );
    }
  }
}

/** A tmux socket dir of the operator's shape (`tmux-<uid>`), wherever it sits. */
const OPERATOR_TMUX_SEGMENT_RE = /(^|\/)tmux-\d+(\/|$)/;

/**
 * An operator port inside a URL or origin list (`:1110` not followed by
 * another digit — covers `/`, `,`, `?`, `#` and end-of-string).
 */
const OPERATOR_URL_PORT_RE = /:(1110|1111)(?!\d)/;

/** Git identity/config overrides: hygiene-scrubbed from child env (silent). */
const GIT_CONFIG_SCRUB_ENV_VARS = [
  'GIT_CONFIG',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_PARAMETERS',
] as const;

/** Git discovery overrides: rejected from child env (loud). A test ceiling passes through. */
const GIT_DISCOVERY_REJECT_ENV_VARS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
] as const;

const CHILD_URL_ENV_VARS = [
  'AGENT_DECK_BACKEND_URL',
  'AGENT_DECK_DASHBOARD_URL',
  'AGENT_DECK_PUBLIC_URL',
  'AGENT_DECK_DASHBOARD_ORIGIN',
  'AGENT_DECK_OAUTH_REDIRECT_URI',
] as const;

const CHILD_PORT_ENV_VARS = [
  'AGENT_DECK_BACKEND_PORT',
  'AGENT_DECK_MCP_PORT',
  'AGENT_DECK_PORT',
] as const;

const CHILD_HOST_ENV_VARS = ['AGENT_DECK_HOST', 'AGENT_DECK_MCP_HOST'] as const;

/**
 * Loopback or wildcard bind hosts only. An IPv4 literal must be a real
 * dotted-quad in 127.0.0.0/8 (or 0.0.0.0): a prefix check would let a DNS
 * name such as `127.attacker.example` through to a non-loopback address.
 */
function isLoopbackOrWildcardHost(value: string): boolean {
  const host = value.trim().toLowerCase();
  if (net.isIPv4(host)) {
    return host.split('.')[0] === '127' || host === '0.0.0.0';
  }
  return host === 'localhost' || host === '::1' || host === '[::1]' || host === '::';
}

/**
 * A tmux socket or socket dir the suite owns: test-owned storage, and never
 * the operator's `tmux-<uid>` namespace (NOT-801 D4). A future test that
 * uses tmux must pass its socket through here.
 */
export function assertSuiteTmuxPath(kind: string, rawPath: string): string {
  const resolved = assertTestOwnedPath(kind, rawPath);
  if (OPERATOR_TMUX_SEGMENT_RE.test(resolved)) {
    throw new Error(
      `Refusing to use ${kind}=${resolved} from a test process: inside the operator tmux ` +
        'socket namespace. Use suiteTmuxSocketPath() for an explicit suite-owned socket.',
    );
  }
  return resolved;
}

/** An explicit suite-owned tmux socket for the (currently zero) tests that need tmux. */
export function suiteTmuxSocketPath(name = 'test.sock'): string {
  const suite = process.env.AGENT_DECK_HOME;
  if (!suite) {
    throw new Error('AGENT_DECK_HOME is unset — no suite root owns a tmux socket.');
  }
  const dir = path.join(suite, 'tmux');
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, name);
}

/**
 * Validate a *final* child env after all overrides (NOT-801 D4). Anything
 * that could reach the operator's deck, tmux session, HOME or git state
 * throws here — before the spawn — instead of failing as a dead operator
 * daemon afterwards. Returns the same env for chaining.
 */
export function validateCliChildEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  for (const name of CHILD_PORT_ENV_VARS) {
    const value = env[name];
    if (value === undefined || value === '') {
      continue;
    }
    const port = Number(value);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new Error(`Refusing to spawn a test child with ${name}=${JSON.stringify(value)}: not a port.`);
    }
    if (port === CLI_DEFAULT_BACKEND_PORT || port === CLI_DEFAULT_MCP_PORT) {
      throw new Error(
        `Refusing to spawn a test child with ${name}=${value}: that is the operator's own deck.`,
      );
    }
  }
  for (const name of CHILD_URL_ENV_VARS) {
    const value = env[name];
    if (value && OPERATOR_URL_PORT_RE.test(value)) {
      throw new Error(
        `Refusing to spawn a test child with ${name}=${value}: aimed at the operator's deck ports.`,
      );
    }
  }
  for (const name of CHILD_HOST_ENV_VARS) {
    const value = env[name];
    if (value === undefined || value === '') {
      continue;
    }
    if (!isLoopbackOrWildcardHost(value)) {
      throw new Error(
        `Refusing to spawn a test child with ${name}=${value}: not a loopback host.`,
      );
    }
  }
  if (env.TMUX !== undefined || env.TMUX_PANE !== undefined) {
    throw new Error(
      'Refusing to spawn a test child with TMUX/TMUX_PANE set: it would attach to the operator session. ' +
        'Use suiteTmuxSocketPath() for an explicit suite-owned socket.',
    );
  }
  if (env.TMUX_TMPDIR !== undefined) {
    assertSuiteTmuxPath('TMUX_TMPDIR', env.TMUX_TMPDIR);
  }
  for (const name of GIT_DISCOVERY_REJECT_ENV_VARS) {
    if (env[name] !== undefined) {
      throw new Error(
        `Refusing to spawn a test child with ${name} set: it would redirect the child's git lookup.`,
      );
    }
  }
  // Homes are required and test-owned: a child without HOME falls back to
  // the passwd entry — the operator's real home.
  if (!env.HOME) {
    throw new Error('Refusing to spawn a test child without HOME: it would fall back to the real home.');
  }
  assertTestOwnedPath('HOME', env.HOME);
  if (!env.AGENT_DECK_HOME) {
    throw new Error('Refusing to spawn a test child without AGENT_DECK_HOME.');
  }
  assertTestOwnedPath('AGENT_DECK_HOME', env.AGENT_DECK_HOME);
  if (env.AGENT_DECK_DB_PATH) {
    assertTestOwnedPath('AGENT_DECK_DB_PATH', env.AGENT_DECK_DB_PATH);
  }
  for (const name of [
    'AGENT_DECK_UI_DIST',
    'AGENT_DECK_WORKSPACE',
    'AGENT_DECK_LOCAL_BIN',
    'AGENT_DECK_SWIFTBAR_DIR',
  ] as const) {
    if (env[name]) {
      assertTestOwnedPath(name, env[name] as string);
    }
  }
  return env;
}

/**
 * For test spawners that build env inline instead of via
 * {@link buildCliChildEnv}: scrub hygiene vars, then validate.
 */
export function sanitizeSpawnEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...env };
  for (const name of GIT_CONFIG_SCRUB_ENV_VARS) {
    delete next[name];
  }
  return validateCliChildEnv(next);
}

/**
 * The env a built-CLI child spawns with: scrubbed worker pins plus the
 * deck pins plus intentional overrides, validated final (NOT-801 D4).
 * Exported for the D4 acceptance tests.
 */
export function buildCliChildEnv(deck: IsolatedDeck, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  assertIsolatedPorts(deck);
  // Children start from pins, not from whatever this worker exported: scrub
  // every AGENT_DECK_* first so a hostile or stale worker value cannot leak
  // through, then restore only the suite's own recordings (the guards
  // downstream need the outer roots).
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of Object.keys(env)) {
    if (name.startsWith('AGENT_DECK_')) {
      delete env[name];
    }
  }
  for (const name of [
    'AGENT_DECK_TEST_ROOT',
    'AGENT_DECK_TEST_OUTER_HOME',
    'AGENT_DECK_TEST_OUTER_XDG_CONFIG_HOME',
    'AGENT_DECK_TEST_OUTER_AGENT_DECK_HOME',
  ] as const) {
    if (process.env[name] !== undefined) {
      env[name] = process.env[name];
    }
  }
  Object.assign(env, {
    AGENT_DECK_HOME: deck.home,
    AGENT_DECK_HOST: '127.0.0.1',
    // `stop` and `status` read the ports from here — pin them, or they act on
    // whatever is listening on 1111/1110.
    AGENT_DECK_BACKEND_PORT: String(deck.backendPort),
    AGENT_DECK_MCP_PORT: String(deck.mcpPort),
    // Keep the run off the network; an update check is not under test.
    AGENT_DECK_NO_UPDATE_CHECK: '1',
    // The spawned backend opens the secret store on startup, and the real one
    // is macOS-only — on Linux CI it throws VaultUnsupportedError and the deck
    // never becomes healthy. These tests are about stop origins, not secrets,
    // so use the in-memory store the rest of the suite already uses. It also
    // keeps the run out of the developer's keychain on macOS.
    AGENT_DECK_SECRET_STORE: 'memory',
  });
  // A worker's per-test git ceiling stays in the worker: a child that
  // needs one takes it as an explicit override below.
  delete env.GIT_CEILING_DIRECTORIES;
  // Intentional per-spawn overrides (including NODE_ENV for daemon-mode
  // coverage) win over the pins — then the final env is validated.
  Object.assign(env, extra);
  // Harness-owned recordings are not overridable: no override may blind
  // the guards downstream by rewriting the outer roots.
  for (const name of [
    'AGENT_DECK_TEST_ROOT',
    'AGENT_DECK_TEST_OUTER_HOME',
    'AGENT_DECK_TEST_OUTER_XDG_CONFIG_HOME',
    'AGENT_DECK_TEST_OUTER_AGENT_DECK_HOME',
  ] as const) {
    if (process.env[name] !== undefined) {
      env[name] = process.env[name];
    } else {
      delete env[name];
    }
  }
  for (const name of GIT_CONFIG_SCRUB_ENV_VARS) {
    delete env[name];
  }
  return validateCliChildEnv(env);
}

/**
 * Validate CLI args after overrides (NOT-801 D4): port flags must not name
 * the operator's ports, and a tmux `-S` socket must be suite-owned.
 */
export function assertSafeCliChildArgs(args: string[]): void {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--port' || arg === '--mcp-port') {
      const port = Number(args[i + 1]);
      if (port === CLI_DEFAULT_BACKEND_PORT || port === CLI_DEFAULT_MCP_PORT) {
        throw new Error(
          `Refusing to spawn a test child with ${arg} ${args[i + 1]}: that is the operator's own deck.`,
        );
      }
    } else if (arg.startsWith('--port=') || arg.startsWith('--mcp-port=')) {
      const port = Number(arg.split('=', 2)[1]);
      if (port === CLI_DEFAULT_BACKEND_PORT || port === CLI_DEFAULT_MCP_PORT) {
        throw new Error(
          `Refusing to spawn a test child with ${arg}: that is the operator's own deck.`,
        );
      }
    } else if (arg === '-S') {
      const socket = args[i + 1];
      if (socket === undefined) {
        throw new Error('Refusing to spawn a test child with a bare tmux -S flag.');
      }
      assertSuiteTmuxPath('TMUX_SOCKET', socket);
    } else if (OPERATOR_URL_PORT_RE.test(arg)) {
      throw new Error(
        `Refusing to spawn a test child with an operator-deck URL in args: ${arg}.`,
      );
    }
  }
}

export interface CliResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

export function runCli(deck: IsolatedDeck, args: string[], env: NodeJS.ProcessEnv = {}): CliResult {
  assertSafeCliChildArgs(args);
  const result = spawnSync(process.execPath, [CLI_ENTRY, ...args], {
    encoding: 'utf8',
    timeout: 90_000,
    env: buildCliChildEnv(deck, env),
  });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

/** Foreground `agent-deck start`: the inherit-mode run a Ctrl-C interrupts. */
export function spawnCli(
  deck: IsolatedDeck,
  args: string[],
  env: NodeJS.ProcessEnv = {},
): ChildProcess {
  assertSafeCliChildArgs(args);
  return spawn(process.execPath, [CLI_ENTRY, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: buildCliChildEnv(deck, env),
  });
}

export function readDaemonLog(deck: IsolatedDeck, name: DaemonLogName): string {
  try {
    return fs.readFileSync(path.join(deck.home, 'logs', `${name}.log`), 'utf8');
  } catch {
    return '';
  }
}

/** Every `supervisor shutting down` line this deck has recorded, oldest first. */
export function shutdownLines(deck: IsolatedDeck): string[] {
  return readDaemonLog(deck, 'supervisor')
    .split('\n')
    .filter((line) => line.includes('supervisor shutting down'));
}

/** The record `agent-deck status` reads for "why did the deck stop?". */
export function readLastStopFile(deck: IsolatedDeck): { at: string; reason: string } | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(deck.home, 'last-stop.json'), 'utf8')) as {
      at: string;
      reason: string;
    };
  } catch {
    return null;
  }
}

/** The failed-start record, which lives beside last-stop.json and never replaces it. */
export function readLastStartFailureFile(
  deck: IsolatedDeck,
): { at: string; reason: string } | null {
  try {
    return JSON.parse(
      fs.readFileSync(path.join(deck.home, 'last-start-failure.json'), 'utf8'),
    ) as { at: string; reason: string };
  } catch {
    return null;
  }
}

export interface RunStateFile {
  backendPid: number;
  mcpPid: number;
  cliPid: number;
}

export function readRunStateFile(deck: IsolatedDeck): RunStateFile | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(deck.home, 'run.json'), 'utf8')) as RunStateFile;
  } catch {
    return null;
  }
}

/**
 * run.json is the last thing a start writes — after the backend answers /health
 * and after MCP comes up — so a caller that waited only for health can still
 * find no pids to work with.
 */
export async function waitForRunState(
  deck: IsolatedDeck,
  timeoutMs = 30_000,
): Promise<RunStateFile> {
  await waitUntil(() => readRunStateFile(deck) !== null, timeoutMs);
  const state = readRunStateFile(deck);
  if (state === null) {
    throw new Error(`${deck.home}/run.json was never written`);
  }
  return state;
}

export function isAlive(pid: number): boolean {
  if (!pid) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 30_000,
  intervalMs = 100,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) {
      return true;
    }
    if (Date.now() >= deadline) {
      return false;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

export async function waitForHealthy(port: number, timeoutMs = 30_000): Promise<boolean> {
  return waitUntil(async () => {
    try {
      return (await fetch(`http://127.0.0.1:${port}/health`)).ok;
    } catch {
      return false;
    }
  }, timeoutMs);
}

/** This pid's `AGENT_DECK_HOME`: value, `undefined` when the environ reads but lacks it, `null` when unreadable. */
function pidDeckHome(pid: number): string | undefined | null {
  try {
    const env = readPidEnviron(pid);
    if (!env) {
      return null;
    }
    return env.AGENT_DECK_HOME;
  } catch {
    return null;
  }
}

/**
 * True only when `pid` is provably part of this fixture deck (NOT-801 D4):
 * its environment pins this deck's home, exactly. The home carries a
 * random mkdtemp suffix no foreign process can guess, so an exact environ
 * match is unambiguous ownership proof — the same proof production `stop`
 * uses before signaling a listener (NOT-605).
 *
 * A command line merely *mentioning* the home proves nothing — an editor,
 * a tail, a diagnostic, or a deliberately poisoned argv can all contain
 * the path — so the command line is never consulted (NOT-801 repair
 * round 3). Anything else — a foreign home, a missing var, an unreadable
 * environ, this process itself — is not owned. Fail-closed: an unprovable
 * pid is never signaled.
 */
export function pidBelongsToDeck(deck: IsolatedDeck, pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) {
    return false;
  }
  const home = pidDeckHome(pid);
  if (home === undefined || home === null) {
    return false;
  }
  try {
    return path.resolve(home) === path.resolve(deck.home);
  } catch {
    return false;
  }
}

export interface KillLeftoversResult {
  killed: number[];
  skipped: number[];
}

/**
 * Last resort between tests: a supervisor that survived its scenario would hold
 * the ports (and keep writing to a home the next test is about to delete).
 *
 * Scoped to owned fixture processes (NOT-801 D4): run.json pids are only
 * signaled with ownership proof, and anything skipped is reported loudly —
 * both in the return value and on stderr — so a skipped live pid cannot
 * silently hold the next test's ports. `extra` children are owned by
 * construction (this process spawned them) and are always signaled.
 */
export function killLeftovers(
  deck: IsolatedDeck | undefined,
  extra: (ChildProcess | null)[] = [],
): KillLeftoversResult {
  const killed: number[] = [];
  const skipped: number[] = [];
  const state = deck ? readRunStateFile(deck) : null;
  for (const pid of [state?.mcpPid, state?.backendPid, state?.cliPid]) {
    if (!pid || !isAlive(pid)) {
      continue;
    }
    if (!deck || !pidBelongsToDeck(deck, pid)) {
      skipped.push(pid);
      continue;
    }
    try {
      process.kill(pid, 'SIGKILL');
      killed.push(pid);
    } catch {
      // Already gone.
    }
  }
  for (const child of extra) {
    try {
      child?.kill('SIGKILL');
    } catch {
      // Already gone.
    }
  }
  if (skipped.length > 0) {
    console.warn(
      `[agent-deck] killLeftovers: skipped unowned pid(s) ${skipped.join(', ')} ` +
        '(not provably part of this fixture deck; refusing to signal)',
    );
  }
  return { killed, skipped };
}
