import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  inspectCodexPlugin,
  isUnsupportedLocalOverride,
  reconcileCodexPluginAfterUpgrade,
  type CodexRunResult,
} from './codex-plugin';
import { getAgentDeckVersion } from './version';

/**
 * NOT-749: `codex plugin list --available --json` can stall on remote
 * plugin discovery for the full subprocess timeout. Agent Deck's
 * inspection/reconcile must run every plugin subcommand with
 * `--disable remote_plugin` on that subprocess only, so a slow or
 * unreachable remote service never blocks local marketplace work.
 */

const CLI_VERSION = getAgentDeckVersion();
const STALE_VERSION = '2.7.0';
const SELECTOR = 'agent-deck@agent-deck';
const GIT_URL = 'https://github.com/not-so-fat/agent-deck.git';
const OVERRIDE = ['--disable', 'remote_plugin'];

type OverrideSupport = 'supported' | 'no-disable-flag' | 'unknown-feature';

type FakeCodex = {
  installedVersion: string | null;
  support: OverrideSupport;
  /**
   * Version in the pinned Git marketplace checkout. `plugin add` installs
   * this version; only `plugin marketplace upgrade` advances it, so a
   * reconcile that skips the refresh leaves a stale install stale.
   */
  checkoutVersion: string;
  /** Subcommand (without override) that never settles, simulating a hang. */
  hangOn?: (args: string[]) => boolean;
  /** Raw argv of every invocation, in order. */
  raw: string[][];
};

let codexHome = '';
let installRoot = '';
let savedCodexHome: string | undefined;
let savedTimeout: string | undefined;
let output: string[] = [];
let originalLog: typeof console.log;
let originalError: typeof console.error;

beforeEach(() => {
  savedCodexHome = process.env.CODEX_HOME;
  savedTimeout = process.env.AGENT_DECK_CODEX_TIMEOUT_MS;
  codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-749-codex-'));
  // Skills-only plugin root (no `.mcp.json`) → transport `none`.
  installRoot = path.join(codexHome, 'roots', 'agent-deck');
  fs.mkdirSync(installRoot, { recursive: true });
  process.env.CODEX_HOME = codexHome;
  output = [];
  originalLog = console.log;
  originalError = console.error;
  console.log = (...args: unknown[]) => {
    output.push(args.map(String).join(' '));
  };
  console.error = (...args: unknown[]) => {
    output.push(args.map(String).join(' '));
  };
});

afterEach(() => {
  console.log = originalLog;
  console.error = originalError;
  if (savedCodexHome === undefined) {
    delete process.env.CODEX_HOME;
  } else {
    process.env.CODEX_HOME = savedCodexHome;
  }
  if (savedTimeout === undefined) {
    delete process.env.AGENT_DECK_CODEX_TIMEOUT_MS;
  } else {
    process.env.AGENT_DECK_CODEX_TIMEOUT_MS = savedTimeout;
  }
  fs.rmSync(codexHome, { recursive: true, force: true });
});

function fakeCodex(installedVersion: string | null, support: OverrideSupport = 'supported'): FakeCodex {
  return { installedVersion, support, checkoutVersion: installedVersion ?? CLI_VERSION, raw: [] };
}

const ok = (stdout: string): CodexRunResult => ({ code: 0, stdout, stderr: '' });

/**
 * Codex 0.169.0 JSON captured live (temporary CODEX_HOME, Git marketplace
 * pinned to v2.8.1): `root` / `source.path` are the local checkout, and the
 * authoritative kind is the nested `marketplaceSource.sourceType`.
 */
function liveInstalledEntry(version: string, checkoutRoot: string) {
  return {
    pluginId: SELECTOR,
    name: 'agent-deck',
    marketplaceName: 'agent-deck',
    version,
    installed: true,
    enabled: true,
    source: { source: 'local', path: checkoutRoot },
    marketplaceSource: { sourceType: 'git', source: GIT_URL },
    installPolicy: 'AVAILABLE',
    authPolicy: 'ON_INSTALL',
  };
}

function liveMarketplaceList(checkoutRoot: string) {
  return {
    marketplaces: [
      {
        name: 'agent-deck',
        root: checkoutRoot,
        marketplaceSource: { sourceType: 'git', source: GIT_URL },
      },
    ],
  };
}

/**
 * In-memory Codex 0.169-shaped runner. Without the override, the
 * remote-discovery listing never settles (the observed production stall).
 */
function runnerFor(fake: FakeCodex) {
  return (rawArgs: string[]): Promise<CodexRunResult> => {
    fake.raw.push(rawArgs);
    let args = rawArgs;
    if (rawArgs[0] === '--disable') {
      if (fake.support === 'no-disable-flag') {
        return Promise.resolve({
          code: 2,
          stdout: '',
          stderr: "error: unexpected argument '--disable' found\n\nUsage: codex [OPTIONS] [PROMPT]",
        });
      }
      if (fake.support === 'unknown-feature') {
        return Promise.resolve({ code: 1, stdout: '', stderr: `Error: Unknown feature flag: ${rawArgs[1]}` });
      }
      args = rawArgs.slice(2);
    } else if (fake.support === 'supported' && args[1] === 'list') {
      // Remote plugin discovery enabled on a CLI that has it: stalls.
      return new Promise<never>(() => {});
    }
    if (fake.hangOn?.(args)) {
      return new Promise<never>(() => {});
    }
    if (args[0] === 'plugin' && args[1] === 'list') {
      const installed =
        fake.installedVersion === null ? [] : [liveInstalledEntry(fake.installedVersion, installRoot)];
      return Promise.resolve(ok(JSON.stringify({ installed, available: [] })));
    }
    if (args[0] === 'plugin' && args[1] === 'marketplace' && args[2] === 'list') {
      return Promise.resolve(
        ok(JSON.stringify(liveMarketplaceList(installRoot))),
      );
    }
    if (args[0] === 'plugin' && args[1] === 'marketplace' && args[2] === 'upgrade') {
      fake.checkoutVersion = CLI_VERSION;
      return Promise.resolve(ok(''));
    }
    if (args[0] === 'plugin' && args[1] === 'remove') {
      fake.installedVersion = null;
      return Promise.resolve(ok(''));
    }
    if (args[0] === 'plugin' && args[1] === 'add') {
      fake.installedVersion = fake.checkoutVersion;
      return Promise.resolve(ok(''));
    }
    return Promise.resolve({ code: 1, stdout: '', stderr: `unexpected invocation: ${rawArgs.join(' ')}` });
  };
}

function subcommands(fake: FakeCodex): string[] {
  return fake.raw.map((args) => (args[0] === '--disable' ? args.slice(2) : args).join(' '));
}

function mutations(fake: FakeCodex): string[] {
  return subcommands(fake).filter((cmd) =>
    /^plugin (remove|add|marketplace (upgrade|add|remove))\b/.test(cmd),
  );
}

describe('inspectCodexPlugin local listing (NOT-749)', () => {
  beforeEach(() => {
    // Production default is 60s; a stall on the remote path would blow this.
    process.env.AGENT_DECK_CODEX_TIMEOUT_MS = '5000';
  });

  it.each([
    ['missing', null, 'missing'],
    ['current', CLI_VERSION, 'compatible'],
    ['stale', STALE_VERSION, 'version-mismatch'],
  ] as const)('classifies a %s install without touching remote discovery', async (_label, version, expected) => {
    const fake = fakeCodex(version);
    const startedAt = Date.now();

    const state = await inspectCodexPlugin(CLI_VERSION, runnerFor(fake));

    expect(Date.now() - startedAt).toBeLessThan(1000);
    expect(state.error).toBeUndefined();
    expect(state.classification).toBe(expected);
    expect(fake.raw.length).toBeGreaterThan(0);
    for (const args of fake.raw) {
      expect(args.slice(0, 2)).toEqual(OVERRIDE);
    }
    expect(fake.raw[0]).toEqual([...OVERRIDE, 'plugin', 'list', '--available', '--json']);
    if (version !== null) {
      expect(state.installedVersion).toBe(version);
      expect(state.sourceKind).toBe('git');
    }
  });

  it('classifies the live Codex 0.169.0 Git marketplace by nested sourceType, not its local checkout root', async () => {
    const fake = fakeCodex('2.8.1');
    const state = await inspectCodexPlugin('2.8.2', runnerFor(fake));
    expect(state.classification).toBe('version-mismatch');
    expect(state.installedVersion).toBe('2.8.1');
    expect(state.sourceKind).toBe('git');
    expect(state.marketplaceName).toBe('agent-deck');
    // The checkout is the root; the Git URL is never mistaken for one.
    expect(state.marketplaceRoot).toBe(installRoot);
    expect(state.installedRoot).toBe(installRoot);
  });

  it('honours nested sourceType local and falls back to root heuristics only without it', async () => {
    const listing = (marketplace: Record<string, unknown>) => async (args: string[]): Promise<CodexRunResult> => {
      const sub = args[0] === '--disable' ? args.slice(2) : args;
      if (sub[1] === 'list') {
        return ok(JSON.stringify({ installed: [liveInstalledEntry(STALE_VERSION, installRoot)], available: [] }));
      }
      return ok(JSON.stringify({ marketplaces: [{ name: 'agent-deck', ...marketplace }] }));
    };
    const local = await inspectCodexPlugin(
      CLI_VERSION,
      listing({ root: installRoot, marketplaceSource: { sourceType: 'local', source: installRoot } }),
    );
    expect(local.sourceKind).toBe('local');
    const legacyLocal = await inspectCodexPlugin(CLI_VERSION, listing({ root: installRoot }));
    expect(legacyLocal.sourceKind).toBe('local');
    const legacyGit = await inspectCodexPlugin(CLI_VERSION, listing({ root: GIT_URL }));
    expect(legacyGit.sourceKind).toBe('git');
  });

  it('keeps the bounded timeout on the local listing and names the exact command', async () => {
    process.env.AGENT_DECK_CODEX_TIMEOUT_MS = '200';
    const fake = fakeCodex(CLI_VERSION);
    fake.hangOn = (args) => args[1] === 'list';
    const startedAt = Date.now();

    const state = await inspectCodexPlugin(CLI_VERSION, runnerFor(fake));

    expect(Date.now() - startedAt).toBeLessThan(3000);
    expect(state.available).toBe(true);
    expect(state.classification).toBeUndefined();
    expect(state.error).toContain(
      'codex --disable remote_plugin plugin list --available --json timed out after 200ms',
    );
    // A timeout is never mistaken for an unsupported override: no plain retry.
    expect(fake.raw).toEqual([[...OVERRIDE, 'plugin', 'list', '--available', '--json']]);
  });

  it('reports a non-zero listing exit with the exact command', async () => {
    const runner = async (): Promise<CodexRunResult> => ({ code: 3, stdout: '', stderr: '' });
    const state = await inspectCodexPlugin(CLI_VERSION, runner);
    expect(state.error).toBe('`codex --disable remote_plugin plugin list --available --json` exited 3');
  });

  it('treats exit 127 as codex CLI not found', async () => {
    const runner = async (): Promise<CodexRunResult> => ({ code: 127, stdout: '', stderr: 'spawn codex ENOENT' });
    const state = await inspectCodexPlugin(CLI_VERSION, runner);
    expect(state.available).toBe(false);
    expect(state.error).toBe('codex CLI not found');
  });

  it('names the exact command when the listing is not JSON', async () => {
    const runner = async (): Promise<CodexRunResult> => ok('not json');
    const state = await inspectCodexPlugin(CLI_VERSION, runner);
    expect(state.error).toBe(
      'could not parse `codex --disable remote_plugin plugin list --available --json` output as JSON',
    );
  });

  it('reports a failed marketplace listing with the exact command', async () => {
    const fake = fakeCodex(STALE_VERSION);
    const inner = runnerFor(fake);
    const runner = (args: string[]) =>
      args.includes('marketplace')
        ? Promise.resolve({ code: 1, stdout: '', stderr: 'boom' })
        : inner(args);
    const state = await inspectCodexPlugin(CLI_VERSION, runner);
    expect(state.marketplaceListError).toBe(
      '`codex --disable remote_plugin plugin marketplace list --json` exited 1: boom',
    );
  });

  it.each([
    ['without the global --disable flag', 'no-disable-flag'],
    ['without the remote_plugin feature', 'unknown-feature'],
  ] as const)('falls back to the plain listing once on a Codex CLI %s', async (_label, support) => {
    const fake = fakeCodex(STALE_VERSION, support);

    const state = await inspectCodexPlugin(CLI_VERSION, runnerFor(fake));

    expect(state.error).toBeUndefined();
    expect(state.classification).toBe('version-mismatch');
    // One rejected override, then plain commands for the rest of the pass.
    expect(fake.raw).toEqual([
      [...OVERRIDE, 'plugin', 'list', '--available', '--json'],
      ['plugin', 'list', '--available', '--json'],
      ['plugin', 'marketplace', 'list', '--json'],
    ]);
  });
});

describe('isUnsupportedLocalOverride (NOT-749)', () => {
  it.each([
    ["error: unexpected argument '--disable' found", true],
    ['Error: Unknown feature flag: remote_plugin', true],
    ["error: Found argument '--disable' which wasn't expected", true],
    ['Error: Unknown feature flag: something_else', false],
    ['codex plugin list --available --json timed out after 60000ms', false],
    ['network error', false],
  ])('%s → %s', (stderr, expected) => {
    expect(isUnsupportedLocalOverride({ code: 2, stdout: '', stderr })).toBe(expected);
  });

  it('never treats success or a missing binary as unsupported', () => {
    expect(isUnsupportedLocalOverride({ code: 0, stdout: '', stderr: 'Unknown feature flag: remote_plugin' })).toBe(false);
    expect(isUnsupportedLocalOverride({ code: 127, stdout: '', stderr: "unexpected argument '--disable'" })).toBe(false);
  });
});

describe('reconcileCodexPluginAfterUpgrade runner (NOT-749)', () => {
  beforeEach(() => {
    process.env.AGENT_DECK_CODEX_TIMEOUT_MS = '5000';
  });

  it('skips mutation when the plugin is missing', async () => {
    const fake = fakeCodex(null);
    const code = await reconcileCodexPluginAfterUpgrade(CLI_VERSION, runnerFor(fake));
    expect(code).toBe(1);
    expect(output.join('\n')).toContain('Codex plugin unchanged (plugin not installed)');
    expect(mutations(fake)).toEqual([]);
    expect(fake.raw.every((args) => args[0] === '--disable')).toBe(true);
  });

  it('skips mutation when the plugin is current', async () => {
    const fake = fakeCodex(CLI_VERSION);
    const code = await reconcileCodexPluginAfterUpgrade(CLI_VERSION, runnerFor(fake));
    expect(code).toBe(0);
    expect(output.join('\n')).toContain(`Codex plugin manifest: OK (${CLI_VERSION}, none)`);
    expect(mutations(fake)).toEqual([]);
  });

  it('refreshes the Git marketplace and removes/adds a stale install, all with remote discovery disabled', async () => {
    const fake = fakeCodex(STALE_VERSION);
    const startedAt = Date.now();

    const code = await reconcileCodexPluginAfterUpgrade(CLI_VERSION, runnerFor(fake));

    expect(Date.now() - startedAt).toBeLessThan(1000);
    expect(code).toBe(0);
    expect(output.join('\n')).toContain(`Codex plugin manifest: OK (${CLI_VERSION}, none)`);
    expect(mutations(fake)).toEqual([
      'plugin marketplace upgrade agent-deck',
      `plugin remove ${SELECTOR}`,
      `plugin add ${SELECTOR}`,
    ]);
    for (const args of fake.raw) {
      expect(args.slice(0, 2)).toEqual(OVERRIDE);
    }
    // Post-install re-read confirms the new version.
    expect(subcommands(fake).at(-2)).toBe('plugin list --available --json');
    // The refresh is what made the reinstall current: the pinned checkout
    // only advances on `plugin marketplace upgrade`.
    expect(fake.checkoutVersion).toBe(CLI_VERSION);
    expect(fake.installedVersion).toBe(CLI_VERSION);
  });

  it('names the exact listing command when the post-reinstall check times out after add succeeds', async () => {
    process.env.AGENT_DECK_CODEX_TIMEOUT_MS = '200';
    const fake = fakeCodex(STALE_VERSION);
    let added = false;
    fake.hangOn = (args) => {
      if (args[1] === 'add') {
        added = true;
        return false;
      }
      return added && args[1] === 'list';
    };

    const code = await reconcileCodexPluginAfterUpgrade(CLI_VERSION, runnerFor(fake));

    expect(code).toBe(1);
    const text = output.join('\n');
    expect(text).toContain(
      'Codex plugin reinstalled but post-install check failed (codex --disable remote_plugin plugin list --available --json timed out after 200ms)',
    );
    expect(text).not.toContain('still unreadable');
    expect(mutations(fake)).toEqual([
      'plugin marketplace upgrade agent-deck',
      `plugin remove ${SELECTOR}`,
      `plugin add ${SELECTOR}`,
    ]);
  });

  it('surfaces a failed marketplace listing even when the install is already current', async () => {
    const fake = fakeCodex(CLI_VERSION);
    const inner = runnerFor(fake);
    const runner = (args: string[]) =>
      args.includes('marketplace')
        ? Promise.resolve({ code: 1, stdout: '', stderr: 'boom' })
        : inner(args);
    const code = await reconcileCodexPluginAfterUpgrade(CLI_VERSION, runner);
    expect(code).toBe(0);
    expect(output.join('\n')).toContain(
      'WARN: Codex marketplace list failed: `codex --disable remote_plugin plugin marketplace list --json` exited 1: boom',
    );
    expect(mutations(fake)).toEqual([]);
  });

  it('reconciles a stale install on an older Codex CLI using plain commands after one rejected override', async () => {
    const fake = fakeCodex(STALE_VERSION, 'no-disable-flag');
    const code = await reconcileCodexPluginAfterUpgrade(CLI_VERSION, runnerFor(fake));
    expect(code).toBe(0);
    expect(fake.raw.filter((args) => args[0] === '--disable')).toHaveLength(1);
    expect(mutations(fake)).toEqual([
      'plugin marketplace upgrade agent-deck',
      `plugin remove ${SELECTOR}`,
      `plugin add ${SELECTOR}`,
    ]);
  });

  it.each([
    [
      'marketplace refresh',
      (args: string[]) => args[2] === 'upgrade',
      'Codex plugin unchanged (marketplace refresh failed: codex --disable remote_plugin plugin marketplace upgrade agent-deck timed out after 200ms)',
      ['plugin marketplace upgrade agent-deck'],
    ],
    [
      'remove',
      (args: string[]) => args[1] === 'remove',
      `Codex plugin unchanged (remove failed: codex --disable remote_plugin plugin remove ${SELECTOR} timed out after 200ms)`,
      ['plugin marketplace upgrade agent-deck', `plugin remove ${SELECTOR}`],
    ],
    [
      'add',
      (args: string[]) => args[1] === 'add',
      `Codex plugin removed but reinstall failed (add failed: codex --disable remote_plugin plugin add ${SELECTOR} timed out after 200ms)`,
      ['plugin marketplace upgrade agent-deck', `plugin remove ${SELECTOR}`, `plugin add ${SELECTOR}`],
    ],
  ])('stops and names the exact subcommand when %s times out', async (_label, hangOn, message, expectedMutations) => {
    process.env.AGENT_DECK_CODEX_TIMEOUT_MS = '200';
    const fake = fakeCodex(STALE_VERSION);
    fake.hangOn = hangOn;

    const code = await reconcileCodexPluginAfterUpgrade(CLI_VERSION, runnerFor(fake));

    expect(code).toBe(1);
    expect(output.join('\n')).toContain(message);
    expect(mutations(fake)).toEqual(expectedMutations);
  });
});
