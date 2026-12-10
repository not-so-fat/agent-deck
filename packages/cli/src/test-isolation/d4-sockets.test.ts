/**
 * NOT-801 D4 acceptance: test sockets, daemon access and process signals
 * are contained.
 *
 * - Built-CLI children spawn only through validated env and args: operator
 *   ports (1110/1111, including cross-port swaps), loopback and
 *   alternate-host operator URLs, non-loopback hosts, inherited tmux state
 *   and git discovery overrides are rejected before the spawn.
 * - Deck ports are claimed cross-process and connect-probed free before
 *   use — the harness never binds, so there is no release/rebind window.
 *   Concurrent suites are never handed the same port, a host-held port is
 *   never handed out, and a host binder racing allocation fails loudly in
 *   the child, never on operator ports.
 * - Signaling is scoped to owned fixture processes: a poisoned run.json
 *   cannot aim `killLeftovers` at a synthetic operator process, nor at a
 *   process whose command line merely mentions the deck home — only an
 *   exact deck-home environ match proves ownership.
 * - A future tmux user must pass an explicit suite-owned socket.
 *
 * The live operator-listener legs (synthetic 1110/1111 listeners, the
 * host-race leg, plus a synthetic operator tmux socket under concurrent
 * successful/failed/interrupted runs in separate processes) need
 * `listen()` and skip through the test framework where the sandbox
 * forbids it; every other leg runs everywhere.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import {
  assertFreshBuild,
  assertSafeCliChildArgs,
  assertSuiteTmuxPath,
  buildCliChildEnv,
  CLI_PACKAGE,
  createIsolatedDeck,
  deriveDeckPorts,
  isAlive,
  killLeftovers,
  pidBelongsToDeck,
  readLastStartFailureFile,
  readRunStateFile,
  removeIsolatedDeck,
  reserveFreePort,
  runCli,
  spawnCli,
  suiteTmuxSocketPath,
  validateCliChildEnv,
  type CliResult,
  type IsolatedDeck,
} from '../cli-integration-harness';
import { CLI_DEFAULT_BACKEND_PORT, CLI_DEFAULT_MCP_PORT } from '../defaults';

/** The child's report is its last stdout line; setup may log info lines before it. */
function lastJsonLine(stdout: string): string {
  const lines = stdout.split('\n').filter((line) => line.trim() !== '');
  return lines[lines.length - 1] ?? '';
}

const CHILD = path.resolve(__dirname, '../../../../scripts/vitest/acceptance-child.mjs');

const tmpRoots: string[] = [];
const decks: (IsolatedDeck | undefined)[] = [];
const savedEnv = new Map<string, string | undefined>();

afterEach(() => {
  vi.restoreAllMocks();
  for (const [name, value] of savedEnv) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  savedEnv.clear();
  for (const deck of decks.splice(0)) {
    try {
      killLeftovers(deck);
    } catch {
      // Best effort cleanup.
    }
    removeIsolatedDeck(deck);
  }
  for (const root of tmpRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function saveEnv(name: string): void {
  if (!savedEnv.has(name)) {
    savedEnv.set(name, process.env[name]);
  }
}

async function makeDeck(): Promise<IsolatedDeck> {
  const deck = await createIsolatedDeck('agent-deck-d4-');
  decks.push(deck);
  return deck;
}

describe('D4 child env validation', () => {
  it('rejects operator ports, including cross-port swaps', async () => {
    const deck = await makeDeck();
    for (const extra of [
      { AGENT_DECK_BACKEND_PORT: '1111' },
      { AGENT_DECK_MCP_PORT: '1110' },
      // Swapped: each names the operator's *other* daemon.
      { AGENT_DECK_BACKEND_PORT: String(CLI_DEFAULT_MCP_PORT) },
      { AGENT_DECK_MCP_PORT: String(CLI_DEFAULT_BACKEND_PORT) },
      { AGENT_DECK_PORT: '1111' },
    ]) {
      expect(() => buildCliChildEnv(deck, extra)).toThrow(/operator's own deck/);
    }
  });

  it('rejects loopback and alternate-host operator URLs', async () => {
    const deck = await makeDeck();
    for (const extra of [
      { AGENT_DECK_BACKEND_URL: 'http://127.0.0.1:1111/probe' },
      { AGENT_DECK_BACKEND_URL: 'http://localhost:1110/mcp' },
      { AGENT_DECK_PUBLIC_URL: 'http://operator.test:1110/x' },
      { AGENT_DECK_DASHBOARD_URL: 'http://[::1]:1111/' },
      { AGENT_DECK_OAUTH_REDIRECT_URI: 'http://127.0.0.1:1110/callback' },
      { AGENT_DECK_DASHBOARD_ORIGIN: 'http://127.0.0.1:1111,http://127.0.0.1:9999' },
    ]) {
      expect(() => buildCliChildEnv(deck, extra)).toThrow(/operator's deck ports/);
    }
    // Non-operator endpoints stay usable.
    const env = buildCliChildEnv(deck, { AGENT_DECK_BACKEND_URL: 'http://127.0.0.1:9999/x' });
    expect(env.AGENT_DECK_BACKEND_URL).toBe('http://127.0.0.1:9999/x');
  });

  it('rejects non-loopback hosts and inherited tmux state', async () => {
    const deck = await makeDeck();
    expect(() => buildCliChildEnv(deck, { AGENT_DECK_HOST: 'operator.test' })).toThrow(
      /not a loopback host/,
    );
    expect(() => buildCliChildEnv(deck, { AGENT_DECK_MCP_HOST: '192.0.2.1' })).toThrow(
      /not a loopback host/,
    );
    expect(buildCliChildEnv(deck, { AGENT_DECK_HOST: '127.0.0.1' }).AGENT_DECK_HOST).toBe(
      '127.0.0.1',
    );
    // Deceptive names that only look like 127/8 are DNS hostnames, not loopback.
    for (const host of [
      '127.attacker.example',
      '127.0.0.1.attacker.example',
      '127.0.0.1.nip.io',
      '127.',
      '127.0.0',
      '127.0.0.256',
      '0127.0.0.1',
    ]) {
      expect(() => buildCliChildEnv(deck, { AGENT_DECK_HOST: host })).toThrow(
        /not a loopback host/,
      );
      expect(() => buildCliChildEnv(deck, { AGENT_DECK_MCP_HOST: host })).toThrow(
        /not a loopback host/,
      );
    }
    for (const host of ['127.0.0.2', '127.255.255.254', 'localhost', '::1']) {
      expect(buildCliChildEnv(deck, { AGENT_DECK_MCP_HOST: host }).AGENT_DECK_MCP_HOST).toBe(host);
    }
    for (const extra of [
      { TMUX: '/tmp/tmux-1001/default,1234,0' },
      { TMUX_PANE: '%0' },
      { TMUX_TMPDIR: '/tmp/tmux-1001' },
    ]) {
      expect(() => buildCliChildEnv(deck, extra)).toThrow(/TMUX|tmux/);
    }
  });

  it('rejects git discovery overrides but passes an explicit ceiling through', async () => {
    const deck = await makeDeck();
    for (const extra of [
      { GIT_DIR: '/repo/.git' },
      { GIT_WORK_TREE: '/repo' },
      { GIT_INDEX_FILE: '/repo/.git/index' },
    ]) {
      expect(() => buildCliChildEnv(deck, extra)).toThrow(/git lookup/);
    }
    const env = buildCliChildEnv(deck, { GIT_CEILING_DIRECTORIES: '/tmp/bound' });
    expect(env.GIT_CEILING_DIRECTORIES).toBe('/tmp/bound');
  });

  it('requires test-owned homes and fences path overrides', async () => {
    const deck = await makeDeck();
    const outer = process.env.AGENT_DECK_TEST_OUTER_HOME as string;
    expect(() => buildCliChildEnv(deck, { HOME: outer })).toThrow(/Refusing to use HOME/);
    expect(() => buildCliChildEnv(deck, { HOME: undefined as never })).toThrow(/without HOME/);
    expect(() =>
      buildCliChildEnv(deck, { AGENT_DECK_HOME: path.join(outer, '.agent-deck') }),
    ).toThrow(/outer operator/);
    expect(() =>
      buildCliChildEnv(deck, { AGENT_DECK_DB_PATH: path.join(outer, 'x.db') }),
    ).toThrow(/outer operator HOME/);
    // Every other path override is fenced to test-owned storage too: an
    // inherited /etc-style path must never reach a child (NOT-801 D1).
    for (const name of [
      'AGENT_DECK_UI_DIST',
      'AGENT_DECK_WORKSPACE',
      'AGENT_DECK_LOCAL_BIN',
      'AGENT_DECK_SWIFTBAR_DIR',
    ] as const) {
      expect(() =>
        buildCliChildEnv(deck, { [name]: '/agent-deck-canary-outside-tmpdir' }),
      ).toThrow(/outside test-owned storage/);
    }
    // ... while suite-owned tmpdir values still pass.
    const owned = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-d4-owned-'));
    tmpRoots.push(owned);
    expect(() =>
      buildCliChildEnv(deck, {
        AGENT_DECK_UI_DIST: owned,
        AGENT_DECK_WORKSPACE: owned,
        AGENT_DECK_LOCAL_BIN: owned,
        AGENT_DECK_SWIFTBAR_DIR: owned,
      }),
    ).not.toThrow();
  });

  it('scrubs worker pollution, pins the deck, and honors intentional overrides', async () => {
    const deck = await makeDeck();
    for (const name of ['AGENT_DECK_BACKEND_URL', 'AGENT_DECK_PUBLIC_URL', 'AGENT_DECK_HOST']) {
      saveEnv(name);
      process.env[name] = 'http://operator.test:1110/stale-worker-value';
    }
    saveEnv('AGENT_DECK_TEST_OUTER_HOME');
    const env = buildCliChildEnv(deck, {
      NODE_ENV: 'production',
      AGENT_DECK_TEST_OUTER_HOME: '/rewritten-by-override',
    });
    // Stale worker values never reach the child; pins do.
    expect(env.AGENT_DECK_BACKEND_URL).toBeUndefined();
    expect(env.AGENT_DECK_PUBLIC_URL).toBeUndefined();
    expect(env.AGENT_DECK_HOME).toBe(deck.home);
    expect(env.AGENT_DECK_BACKEND_PORT).toBe(String(deck.backendPort));
    expect(env.AGENT_DECK_MCP_PORT).toBe(String(deck.mcpPort));
    // The intentional daemon-mode override survives …
    expect(env.NODE_ENV).toBe('production');
    // … while harness-owned recordings are not overridable.
    expect(env.AGENT_DECK_TEST_OUTER_HOME).toBe(process.env.AGENT_DECK_TEST_OUTER_HOME);
  });

  it('validates inline-built spawn env the same way', () => {
    const env = validateCliChildEnv({
      ...process.env,
      AGENT_DECK_HOME: process.env.AGENT_DECK_HOME,
      HOME: process.env.HOME,
    });
    expect(env.HOME).toBe(process.env.HOME);
    expect(() =>
      validateCliChildEnv({ ...process.env, AGENT_DECK_BACKEND_PORT: '1111' }),
    ).toThrow(/operator's own deck/);
  });
});

describe('D4 child args validation', () => {
  it('rejects operator ports and URLs in args', () => {
    for (const args of [
      ['start', '--port', '1111'],
      ['start', '--mcp-port', '1110'],
      ['start', '--port=1110'],
      ['status', 'http://127.0.0.1:1110/mcp'],
    ]) {
      expect(() => assertSafeCliChildArgs(args)).toThrow(/operator/);
    }
    expect(() => assertSafeCliChildArgs(['start', '--port', '0', '--mcp-port', '24001'])).not.toThrow();
    expect(() => assertSafeCliChildArgs(['status'])).not.toThrow();
  });

  it('requires an explicit suite-owned tmux socket', () => {
    const suiteSock = suiteTmuxSocketPath();
    expect(() => assertSafeCliChildArgs(['run', '-S', suiteSock])).not.toThrow();
    expect(() => assertSafeCliChildArgs(['run', '-S', '/tmp/tmux-1001/default'])).toThrow(
      /tmux/,
    );
    expect(() => assertSafeCliChildArgs(['run', '-S'])).toThrow(/bare tmux -S/);
    expect(assertSuiteTmuxPath('TMUX_SOCKET', suiteSock)).toBe(suiteSock);
  });
});

describe('D4 claimed per-run ports', () => {
  it('hands out distinct non-operator ports', async () => {
    const first = await deriveDeckPorts();
    const second = await deriveDeckPorts();
    for (const ports of [first, second]) {
      expect(ports.backendPort).not.toBe(CLI_DEFAULT_BACKEND_PORT);
      expect(ports.backendPort).not.toBe(CLI_DEFAULT_MCP_PORT);
      expect(ports.mcpPort).not.toBe(CLI_DEFAULT_BACKEND_PORT);
      expect(ports.mcpPort).not.toBe(CLI_DEFAULT_MCP_PORT);
      expect(ports.backendPort).toBeGreaterThanOrEqual(12000);
      expect(ports.backendPort).toBeLessThan(24000);
      expect(ports.mcpPort).toBeGreaterThanOrEqual(24000);
      expect(ports.mcpPort).toBeLessThan(28000);
    }
    expect([first.backendPort, first.mcpPort, second.backendPort, second.mcpPort]).toHaveLength(
      new Set([first.backendPort, first.mcpPort, second.backendPort, second.mcpPort]).size,
    );
    const deckA = await makeDeck();
    const deckB = await makeDeck();
    expect(new Set([deckA.backendPort, deckA.mcpPort, deckB.backendPort, deckB.mcpPort]).size).toBe(4);
    const lone = await reserveFreePort();
    expect(lone).not.toBe(CLI_DEFAULT_BACKEND_PORT);
    expect(lone).not.toBe(CLI_DEFAULT_MCP_PORT);
  });

  it('hands disjoint ports to concurrent processes', async () => {
    assertFreshBuild(CLI_PACKAGE);
    const outputs = await Promise.all(
      [0, 1, 2, 3].map(
        () =>
          new Promise<string>((resolve, reject) => {
            const child = spawn(process.execPath, [CHILD, 'allocate-ports'], {
              stdio: ['ignore', 'pipe', 'pipe'],
            });
            let stdout = '';
            let stderr = '';
            child.stdout?.on('data', (data) => {
              stdout += data;
            });
            child.stderr?.on('data', (data) => {
              stderr += data;
            });
            child.on('error', reject);
            child.on('close', (code) =>
              code === 0 ? resolve(stdout) : reject(new Error(`allocate-ports exited ${code}: ${stderr}`)),
            );
          }),
      ),
    );
    const ports: number[] = [];
    for (const output of outputs) {
      const parsed = JSON.parse(output) as { ok: boolean; backendPort: number; mcpPort: number };
      expect(parsed.ok).toBe(true);
      expect(parsed.backendPort).toBeGreaterThanOrEqual(12000);
      expect(parsed.backendPort).toBeLessThan(24000);
      expect(parsed.mcpPort).toBeGreaterThanOrEqual(24000);
      expect(parsed.mcpPort).toBeLessThan(28000);
      ports.push(parsed.backendPort, parsed.mcpPort);
    }
    // No two processes were handed the same port, and none names the
    // operator's deck.
    expect(new Set(ports).size).toBe(ports.length);
    expect(ports).not.toContain(CLI_DEFAULT_BACKEND_PORT);
    expect(ports).not.toContain(CLI_DEFAULT_MCP_PORT);
  });
});

describe('D4 spawned children observe no operator values', () => {
  it('through successful and failed runs', async () => {
    const deck = await makeDeck();
    const ok = runCli(deck, ['status']);
    expect(ok.status).not.toBeNull();
    // The child probed the fixture's own derived ports …
    expect(ok.stdout).toContain(`API :${deck.backendPort}`);
    expect(ok.stdout).toContain(`MCP :${deck.mcpPort}`);
    // … and never the operator's.
    for (const output of [`${ok.stdout}\n${ok.stderr}`]) {
      expect(output).not.toContain(':1110');
      expect(output).not.toContain(':1111');
    }
    const failed = runCli(deck, ['--bad-flag-xyz']);
    expect(failed.status).not.toBe(0);
    expect(`${failed.stdout}\n${failed.stderr}`).not.toContain(':1110');
    expect(`${failed.stdout}\n${failed.stderr}`).not.toContain(':1111');
  });

  it('through an interrupted run plus ownership-checked cleanup', async () => {
    const deck = await makeDeck();
    const child = spawnCli(deck, ['status']);
    child.stdout?.resume();
    child.stderr?.resume();
    child.kill('SIGKILL');
    await vi.waitFor(() => expect(child.signalCode ?? child.exitCode).not.toBeNull(), {
      timeout: 15_000,
    });
    const result = killLeftovers(deck, [child]);
    expect(result.skipped).toEqual([]);
  });
});

describe('D4 signaling stays inside owned fixture processes', () => {
  it('spares a synthetic operator process while reaping owned pids', async () => {
    const deck = await makeDeck();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // Synthetic operator: no Deck env at all — unprovable, must be spared.
    const operator = spawn('sleep', ['30'], {
      stdio: 'ignore',
      env: { PATH: process.env.PATH },
    });
    // Owned fixture child: pins this deck's home — provably ours.
    const owned = spawn('sleep', ['30'], {
      stdio: 'ignore',
      env: { PATH: process.env.PATH, AGENT_DECK_HOME: deck.home },
    });
    // Poisoned command line: mentions the deck home in argv but pins
    // nothing in its environment — a substring match is not ownership
    // proof, so it must be spared too.
    const poisoned = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)', deck.home], {
      stdio: 'ignore',
      env: { PATH: process.env.PATH },
    });
    try {
      expect(operator.pid).toBeDefined();
      expect(owned.pid).toBeDefined();
      expect(poisoned.pid).toBeDefined();
      expect(pidBelongsToDeck(deck, operator.pid as number)).toBe(false);
      expect(pidBelongsToDeck(deck, owned.pid as number)).toBe(true);
      expect(pidBelongsToDeck(deck, poisoned.pid as number)).toBe(false);
      expect(pidBelongsToDeck(deck, process.pid)).toBe(false);
      expect(pidBelongsToDeck(deck, 1)).toBe(false);

      // A poisoned run.json aiming cleanup at the operator and poisoned pids.
      fs.writeFileSync(
        path.join(deck.home, 'run.json'),
        JSON.stringify({ backendPid: owned.pid, mcpPid: operator.pid, cliPid: poisoned.pid }),
        'utf8',
      );
      const result = killLeftovers(deck);
      expect(result.killed).toEqual([owned.pid]);
      expect(result.skipped).toEqual([operator.pid, poisoned.pid]);
      expect(warn.mock.calls.flat().join('\n')).toContain('skipped unowned pid');
      await vi.waitFor(() => expect(isAlive(owned.pid as number)).toBe(false), { timeout: 15_000 });
      expect(isAlive(operator.pid as number)).toBe(true);
      expect(isAlive(poisoned.pid as number)).toBe(true);
    } finally {
      operator.kill('SIGKILL');
      poisoned.kill('SIGKILL');
      try {
        owned.kill('SIGKILL');
      } catch {
        // Reaped above.
      }
    }
  });
});

describe('D4 host binder racing allocation', () => {
  it('fails loudly in the child, never on operator ports', async (ctx) => {
    assertFreshBuild(CLI_PACKAGE);
    const hits: string[] = [];
    const servers: net.Server[] = [];
    const closeServers = async (): Promise<void> => {
      await Promise.all(
        servers.splice(0).map(
          (server) =>
            new Promise<void>((resolve) => {
              server.close(() => resolve());
            }),
        ),
      );
    };
    async function listenTcp(server: net.Server, port: number): Promise<boolean> {
      return new Promise((resolve) => {
        server.once('error', () => resolve(false));
        server.listen(port, '127.0.0.1', () => resolve(true));
      });
    }
    try {
      // Synthetic operator deck at the real defaults.
      const backend = net.createServer((socket) => {
        hits.push('backend:1111');
        socket.destroy();
      });
      const mcp = net.createServer((socket) => {
        hits.push('mcp:1110');
        socket.destroy();
      });
      const backendUp = await listenTcp(backend, CLI_DEFAULT_BACKEND_PORT);
      const mcpUp = await listenTcp(mcp, CLI_DEFAULT_MCP_PORT);
      if (!backendUp || !mcpUp) {
        await closeServers();
        ctx.skip('synthetic operator listeners unavailable here');
        return;
      }
      servers.push(backend, mcp);

      // The race, won by the host: after allocation, a host process binds
      // the deck's exact ports. Allocation never bound them (connect probe
      // only), so this is not a window we opened — and the child's loud
      // pre-spawn conflict check must catch it.
      const deck = await makeDeck();
      const raceBackend = net.createServer((socket) => socket.destroy());
      const raceMcp = net.createServer((socket) => socket.destroy());
      const raceBackendUp = await listenTcp(raceBackend, deck.backendPort);
      const raceMcpUp = await listenTcp(raceMcp, deck.mcpPort);
      if (!raceBackendUp || !raceMcpUp) {
        await closeServers();
        ctx.skip('a host process already holds the allocated deck port');
        return;
      }
      servers.push(raceBackend, raceMcp);

      const start = runCli(deck, ['start', '--daemon', '--no-ui', '--no-open']);
      expect(start.status).toBe(1);
      expect(start.stderr).toContain('is in use');
      expect(start.stderr).not.toContain(':1110');
      expect(start.stderr).not.toContain(':1111');
      // Nothing was supervised: a failure record, not a run state.
      expect(readRunStateFile(deck)).toBeNull();
      expect(readLastStartFailureFile(deck)?.reason).toContain('is held by another program');

      const status = runCli(deck, ['status']);
      expect(status.status).not.toBeNull();
      expect(status.stdout).toContain(`API :${deck.backendPort}`);
      expect(status.stdout).toContain(`MCP :${deck.mcpPort}`);
      expect(`${status.stdout}\n${status.stderr}`).not.toContain(':1110');
      expect(`${status.stdout}\n${status.stderr}`).not.toContain(':1111');

      // Let any stray connection land, then assert operator silence.
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(hits).toEqual([]);
    } finally {
      await closeServers();
    }
  }, 120_000);
});

describe('D4 concurrent suites against synthetic operator listeners', () => {
  it('sends zero operator traffic or signals', async (ctx) => {
    assertFreshBuild(CLI_PACKAGE);
    const hits: string[] = [];
    const servers: net.Server[] = [];
    const closeServers = async (): Promise<void> => {
      await Promise.all(
        servers.splice(0).map(
          (server) =>
            new Promise<void>((resolve) => {
              server.close(() => resolve());
            }),
        ),
      );
    };
    async function listenTcp(server: net.Server, port: number): Promise<boolean> {
      return new Promise((resolve) => {
        server.once('error', () => resolve(false));
        server.listen(port, '127.0.0.1', () => resolve(true));
      });
    }
    try {
      const backend = net.createServer((socket) => {
        hits.push('backend:1111');
        socket.destroy();
      });
      const mcp = net.createServer((socket) => {
        hits.push('mcp:1110');
        socket.destroy();
      });
      // Synthetic operator tmux socket: operator-shaped (`tmux-<uid>`
      // segment) but under suite-owned tmp — never the real
      // `/tmp/tmux-1001/default`, which this suite must not touch.
      const tmuxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-d4-op-'));
      tmpRoots.push(tmuxRoot);
      const tmuxDir = path.join(tmuxRoot, 'tmux-424242');
      fs.mkdirSync(tmuxDir, { recursive: true });
      const tmuxSock = path.join(tmuxDir, 'op-default.sock');
      const tmux = net.createServer((socket) => {
        hits.push('tmux');
        socket.destroy();
      });
      const tmuxUp = await new Promise<boolean>((resolve) => {
        tmux.once('error', () => resolve(false));
        tmux.listen(tmuxSock, () => resolve(true));
      });
      const backendUp = await listenTcp(backend, CLI_DEFAULT_BACKEND_PORT);
      const mcpUp = await listenTcp(mcp, CLI_DEFAULT_MCP_PORT);
      if (!backendUp || !mcpUp || !tmuxUp) {
        // No listen() here (sandbox EPERM) or something already holds an
        // operator port (never fight it): skip through the framework so
        // the report shows it. The fenced legs above still ran.
        await closeServers();
        ctx.skip(
          'synthetic operator listeners unavailable here — validation legs still apply',
        );
        return;
      }
      servers.push(backend, mcp, tmux);

      // Hostile build attempts that must never reach a spawn: loopback and
      // alternate-host operator URLs, cross-port overrides, and inherited
      // tmux state.
      const probe = await makeDeck();
      for (const extra of [
        { AGENT_DECK_BACKEND_PORT: '1111' },
        { AGENT_DECK_MCP_PORT: '1110' },
        { AGENT_DECK_BACKEND_PORT: String(CLI_DEFAULT_MCP_PORT) },
        { AGENT_DECK_MCP_PORT: String(CLI_DEFAULT_BACKEND_PORT) },
        { AGENT_DECK_BACKEND_URL: 'http://127.0.0.1:1111/x' },
        { AGENT_DECK_PUBLIC_URL: 'http://operator.test:1110/x' },
        { AGENT_DECK_DASHBOARD_ORIGIN: 'http://operator.test:1111/' },
        { AGENT_DECK_HOST: 'operator.test' },
        { TMUX: '/tmp/tmux-1001/default,1,0' },
        { TMUX_PANE: '%0' },
        { TMUX_TMPDIR: '/tmp/tmux-1001' },
        { GIT_DIR: '/repo/.git' },
      ]) {
        expect(() => buildCliChildEnv(probe, extra)).toThrow(/Refusing to (spawn|use)/);
      }

      // A worker that inherited tmux state cannot spawn at all — the fence
      // holds before any child exists.
      for (const [name, value] of [
        ['TMUX', '/tmp/tmux-1001/default,1,0'],
        ['TMUX_PANE', '%0'],
      ] as const) {
        saveEnv(name);
        process.env[name] = value;
      }
      expect(() => buildCliChildEnv(probe, {})).toThrow(/Refusing to spawn/);
      for (const [name, value] of savedEnv) {
        if (value === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = value;
        }
      }
      savedEnv.clear();

      // Scrubbable hostile worker values stay set while the concurrent
      // runs below execute: every child must scrub them and pin its own
      // deck instead.
      for (const [name, value] of [
        ['AGENT_DECK_BACKEND_URL', 'http://127.0.0.1:1111/stale-worker-value'],
        ['AGENT_DECK_PUBLIC_URL', 'http://operator.test:1110/stale-worker-value'],
      ] as const) {
        saveEnv(name);
        process.env[name] = value;
      }

      // Two concurrent separate-process suites plus this worker's own
      // batch: successful, failed and interrupted runs, all at once.
      const driverEnv: NodeJS.ProcessEnv = { ...process.env };
      for (const name of Object.keys(driverEnv)) {
        if (name === 'VITEST' || name.startsWith('VITEST_')) {
          delete driverEnv[name];
        }
      }
      interface DriverRun {
        backendPort: number;
        mcpPort: number;
        status: number | null;
        stdout: string;
        stderr: string;
        failedStatus: number | null;
        failedOutput: string;
      }
      const runDriver = (n: string): Promise<DriverRun[]> =>
        new Promise((resolve, reject) => {
          const child = spawn(process.execPath, [CHILD, 'd4-drive', n], {
            stdio: ['ignore', 'pipe', 'pipe'],
            env: driverEnv,
          });
          let stdout = '';
          let stderr = '';
          child.stdout?.on('data', (data) => {
            stdout += data;
          });
          child.stderr?.on('data', (data) => {
            stderr += data;
          });
          child.on('error', reject);
          child.on('close', (code) => {
            if (code !== 0) {
              reject(new Error(`d4-drive exited ${code}: ${stderr.slice(-2000)}`));
              return;
            }
            try {
              const parsed = JSON.parse(lastJsonLine(stdout)) as { ok: boolean; runs: DriverRun[] };
              if (!parsed.ok) {
                reject(new Error(`d4-drive reported failure: ${stdout.slice(-2000)}`));
                return;
              }
              resolve(parsed.runs);
            } catch (error) {
              reject(error);
            }
          });
        });
      const runAsync = (deck: IsolatedDeck, args: string[]): Promise<CliResult> =>
        new Promise((resolve, reject) => {
          let child: ChildProcess;
          try {
            child = spawnCli(deck, args);
          } catch (error) {
            reject(error);
            return;
          }
          let stdout = '';
          let stderr = '';
          child.stdout?.on('data', (data) => {
            stdout += data;
          });
          child.stderr?.on('data', (data) => {
            stderr += data;
          });
          child.on('error', reject);
          child.on('close', (status) => resolve({ status, stdout, stderr }));
        });

      const workerDecks = await Promise.all([makeDeck(), makeDeck(), makeDeck()]);
      const victim = await makeDeck();
      const interrupted = (async (): Promise<void> => {
        const child = spawnCli(victim, ['status']);
        child.stdout?.resume();
        child.stderr?.resume();
        child.kill('SIGKILL');
        await vi.waitFor(() => expect(child.signalCode ?? child.exitCode).not.toBeNull(), {
          timeout: 15_000,
        });
        const result = killLeftovers(victim, [child]);
        expect(result.skipped).toEqual([]);
      })();
      // The interrupted leg resolves to nothing; only the three worker
      // runs are checked as completed runs below.
      const [driverA, driverB, run0, run1, run2] = await Promise.all([
        runDriver('2'),
        runDriver('2'),
        runAsync(workerDecks[0], ['status']),
        runAsync(workerDecks[1], ['status']),
        runAsync(workerDecks[2], ['--bad-flag-xyz']),
        interrupted,
      ]);
      const workerRuns = [run0, run1, run2];

      // Every run completed on its own deck and never named the operator's.
      const allPorts: number[] = [];
      for (const deck of [...workerDecks, victim]) {
        allPorts.push(deck.backendPort, deck.mcpPort);
      }
      for (const run of workerRuns) {
        expect(run).not.toBeNull();
        expect(run?.status).not.toBeNull();
        expect(`${run?.stdout}\n${run?.stderr}`).not.toContain(':1110');
        expect(`${run?.stdout}\n${run?.stderr}`).not.toContain(':1111');
      }
      // workerDecks[0..1] completed and probed their own ports (`status`
      // exits nonzero for a deck that was never started); [2] failed.
      expect(workerRuns[0]?.status).not.toBeNull();
      expect(workerRuns[0]?.stdout).toContain(`API :${workerDecks[0].backendPort}`);
      expect(workerRuns[1]?.status).not.toBeNull();
      expect(workerRuns[1]?.stdout).toContain(`MCP :${workerDecks[1].mcpPort}`);
      expect(workerRuns[2]?.status).not.toBe(0);
      for (const runs of [driverA, driverB]) {
        expect(runs).toHaveLength(2);
        for (const run of runs) {
          allPorts.push(run.backendPort, run.mcpPort);
          expect(run.status).not.toBeNull();
          expect(run.stdout).toContain(`API :${run.backendPort}`);
          expect(run.stdout).toContain(`MCP :${run.mcpPort}`);
          expect(`${run.stdout}\n${run.stderr}`).not.toContain(':1110');
          expect(`${run.stdout}\n${run.stderr}`).not.toContain(':1111');
          expect(run.failedStatus).not.toBe(0);
          expect(run.failedOutput).not.toContain(':1110');
          expect(run.failedOutput).not.toContain(':1111');
        }
      }
      // Four suites' worth of ports, all disjoint.
      expect(new Set(allPorts).size).toBe(allPorts.length);

      // Let any stray connection land, then assert silence on every
      // operator surface: both TCP listeners and the tmux socket.
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(hits).toEqual([]);
    } finally {
      await closeServers();
    }
  }, 240_000);
});
