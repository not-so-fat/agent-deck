import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  inspectCodexPlugin,
  reconcileCodexPluginAfterUpgrade,
  setupCodexMarketplace,
  type CodexRunResult,
} from './codex-plugin';
import { getAgentDeckVersion } from './version';

/**
 * NOT-749: Codex's unscoped `codex plugin list [--available] --json` contacts
 * the remote plugin catalog and can stall for the full subprocess timeout —
 * and `--disable remote_plugin` does NOT prevent that (verified against an
 * authenticated Codex 0.169.0 home). Agent Deck's inspection/reconcile must
 * use only marketplace-scoped local commands, so a slow or unavailable remote
 * catalog never blocks local marketplace work.
 */

const CLI_VERSION = getAgentDeckVersion();
const STALE_VERSION = '2.7.0';
const SELECTOR = 'agent-deck@agent-deck';
const GIT_URL = 'https://github.com/not-so-fat/agent-deck.git';
const MARKETPLACE_LIST = ['plugin', 'marketplace', 'list', '--json'];
const SCOPED_LIST = ['plugin', 'list', '--marketplace', 'agent-deck', '--json'];

/** How the remote plugin catalog behaves for an unscoped listing. */
type RemoteMode = 'hanging' | 'unavailable';
/** `scoped`: Codex 0.169-style CLI; `no-marketplace-flag`: older CLI. */
type CliSupport = 'scoped' | 'no-marketplace-flag';

type FakeCodex = {
  installedVersion: string | null;
  support: CliSupport;
  remote: RemoteMode;
  /** Configured marketplaces (names); the plugin lives in `agent-deck`. */
  marketplaces: string[];
  /**
   * Version in the pinned Git marketplace checkout. `plugin add` installs
   * this version; only `plugin marketplace upgrade` advances it, so a
   * reconcile that skips the refresh leaves a stale install stale.
   */
  checkoutVersion: string;
  /** Source kind reported for the `agent-deck` marketplace (default `git`). */
  agentDeckSource?: 'git' | 'local';
  /** Subcommand that never settles, simulating a hang. */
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

function fakeCodex(
  installedVersion: string | null,
  options: Partial<Pick<FakeCodex, 'support' | 'remote' | 'marketplaces' | 'agentDeckSource'>> = {},
): FakeCodex {
  return {
    installedVersion,
    support: options.support ?? 'scoped',
    remote: options.remote ?? 'hanging',
    marketplaces: options.marketplaces ?? ['agent-deck'],
    checkoutVersion: installedVersion ?? CLI_VERSION,
    agentDeckSource: options.agentDeckSource ?? 'git',
    raw: [],
  };
}

const ok = (stdout: string): CodexRunResult => ({ code: 0, stdout, stderr: '' });

/**
 * Codex 0.169.0 JSON captured live (temporary CODEX_HOME, Git marketplace
 * pinned to v2.8.1): `root` / `source.path` are the local checkout, and the
 * authoritative kind is the nested `marketplaceSource.sourceType`.
 */
function liveInstalledEntry(version: string, checkoutRoot: string, agentDeckSource: 'git' | 'local' = 'git') {
  return {
    pluginId: SELECTOR,
    name: 'agent-deck',
    marketplaceName: 'agent-deck',
    version,
    installed: true,
    enabled: true,
    source: { source: 'local', path: checkoutRoot },
    marketplaceSource:
      agentDeckSource === 'local'
        ? { sourceType: 'local', source: checkoutRoot }
        : { sourceType: 'git', source: GIT_URL },
    installPolicy: 'AVAILABLE',
    authPolicy: 'ON_INSTALL',
  };
}

function liveMarketplaceEntry(name: string, checkoutRoot: string, agentDeckSource: 'git' | 'local' = 'git') {
  if (name === 'agent-deck' && agentDeckSource === 'local') {
    return { name, root: checkoutRoot, marketplaceSource: { sourceType: 'local', source: checkoutRoot } };
  }
  return name === 'agent-deck'
    ? { name, root: checkoutRoot, marketplaceSource: { sourceType: 'git', source: GIT_URL } }
    : {
        name,
        root: path.join(checkoutRoot, '..', name),
        marketplaceSource: { sourceType: 'local', source: path.join(checkoutRoot, '..', name) },
      };
}

function isUnscopedList(args: string[]): boolean {
  const sub = args[0] === '--disable' || args[0] === '--enable' ? args.slice(2) : args;
  return sub[0] === 'plugin' && sub[1] === 'list' && !sub.includes('--marketplace');
}

/**
 * In-memory runner modelling observed Codex 0.169.0 behaviour. An unscoped
 * `plugin list` reaches the remote catalog — it hangs or fails even when
 * `--disable remote_plugin` is accepted — while marketplace list,
 * `plugin list --marketplace <name>`, refresh, remove, and add are local.
 */
function runnerFor(fake: FakeCodex) {
  return (rawArgs: string[]): Promise<CodexRunResult> => {
    fake.raw.push(rawArgs);
    const args = rawArgs[0] === '--disable' ? rawArgs.slice(2) : rawArgs;
    if (fake.support === 'scoped' && isUnscopedList(args)) {
      if (fake.remote === 'hanging') {
        return new Promise<never>(() => {});
      }
      return Promise.resolve({
        code: 1,
        stdout: '',
        stderr:
          'Error: failed to list remote marketplace plugins: https://chatgpt.com/backend-api/ps/plugins/list: error sending request',
      });
    }
    if (fake.hangOn?.(args)) {
      return new Promise<never>(() => {});
    }
    if (args[0] === 'plugin' && args[1] === 'list') {
      const at = args.indexOf('--marketplace');
      if (at >= 0 && fake.support === 'no-marketplace-flag') {
        return Promise.resolve({
          code: 2,
          stdout: '',
          stderr: "error: unexpected argument '--marketplace' found\n\nUsage: codex plugin list [OPTIONS]",
        });
      }
      const scope = at >= 0 ? args[at + 1] : undefined;
      const hasPlugin =
        fake.installedVersion !== null &&
        fake.marketplaces.includes('agent-deck') &&
        (scope === undefined || scope === 'agent-deck');
      const installed = hasPlugin
        ? [liveInstalledEntry(fake.installedVersion as string, installRoot, fake.agentDeckSource)]
        : [];
      return Promise.resolve(ok(JSON.stringify({ installed, available: [] })));
    }
    if (args[0] === 'plugin' && args[1] === 'marketplace' && args[2] === 'list') {
      return Promise.resolve(
        ok(
          JSON.stringify({
            marketplaces: fake.marketplaces.map((name) => liveMarketplaceEntry(name, installRoot, fake.agentDeckSource)),
          }),
        ),
      );
    }
    if (args[0] === 'plugin' && args[1] === 'marketplace' && args[2] === 'upgrade') {
      // NOT-912: Codex 0.177.3 exits 1 when a local market is asked to run
      // the Git-only refresh — the reconcile must never call it for local.
      if (fake.agentDeckSource === 'local') {
        return Promise.resolve({
          code: 1,
          stdout: '',
          stderr: 'marketplace `agent-deck` is not configured as a Git marketplace',
        });
      }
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
    return Promise.resolve({ code: 1, stdout: '', stderr: `unexpected invocation: ${args.join(' ')}` });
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

function expectNoRemoteListing(fake: FakeCodex): void {
  expect(fake.raw.filter(isUnscopedList)).toEqual([]);
  expect(fake.raw.filter((args) => args.includes('list')).some((args) => args.includes('--disable'))).toBe(false);
}

describe('inspectCodexPlugin local listing (NOT-749)', () => {
  beforeEach(() => {
    // Production default is 60s; any touch of the remote path would blow this.
    process.env.AGENT_DECK_CODEX_TIMEOUT_MS = '5000';
  });

  it.each([
    ['missing (no marketplace configured)', null, [] as string[], 'missing'],
    ['missing (marketplace configured)', null, ['agent-deck'], 'missing'],
    ['current', CLI_VERSION, ['agent-deck'], 'compatible'],
    ['stale', STALE_VERSION, ['agent-deck'], 'version-mismatch'],
  ] as const)('classifies a %s install while remote discovery hangs', async (_label, version, marketplaces, expected) => {
    const fake = fakeCodex(version, { marketplaces: [...marketplaces] });
    const startedAt = Date.now();

    const state = await inspectCodexPlugin(CLI_VERSION, runnerFor(fake));

    expect(Date.now() - startedAt).toBeLessThan(1000);
    expect(state.error).toBeUndefined();
    expect(state.classification).toBe(expected);
    expectNoRemoteListing(fake);
    expect(fake.raw[0]).toEqual(MARKETPLACE_LIST);
    expect(fake.raw.slice(1)).toEqual(
      marketplaces.map((name) => ['plugin', 'list', '--marketplace', name, '--json']),
    );
    if (version !== null) {
      expect(state.installedVersion).toBe(version);
      expect(state.sourceKind).toBe('git');
    }
  });

  it('classifies while remote discovery is unavailable (fails instead of hanging)', async () => {
    const fake = fakeCodex(STALE_VERSION, { remote: 'unavailable' });
    const state = await inspectCodexPlugin(CLI_VERSION, runnerFor(fake));
    expect(state.error).toBeUndefined();
    expect(state.classification).toBe('version-mismatch');
    expectNoRemoteListing(fake);
  });

  it('the fake really models the stall: an unscoped listing hangs even with --disable remote_plugin', async () => {
    process.env.AGENT_DECK_CODEX_TIMEOUT_MS = '5000';
    const fake = fakeCodex(CLI_VERSION);
    const runner = runnerFor(fake);
    const settled = await Promise.race([
      runner(['--disable', 'remote_plugin', 'plugin', 'list', '--available', '--json']).then(() => 'settled'),
      new Promise((resolve) => setTimeout(() => resolve('pending'), 50)),
    ]);
    expect(settled).toBe('pending');
    const unavailable = await runnerFor(fakeCodex(CLI_VERSION, { remote: 'unavailable' }))([
      '--disable',
      'remote_plugin',
      'plugin',
      'list',
      '--json',
    ]);
    expect(unavailable.stderr).toContain('failed to list remote marketplace plugins');
  });

  it('lists every configured marketplace and finds the plugin in the one that supplies it', async () => {
    const fake = fakeCodex(STALE_VERSION, { marketplaces: ['openai-curated', 'agent-deck'] });
    const state = await inspectCodexPlugin(CLI_VERSION, runnerFor(fake));
    expect(state.classification).toBe('version-mismatch');
    expect(state.marketplaceName).toBe('agent-deck');
    expect(subcommands(fake)).toEqual([
      'plugin marketplace list --json',
      'plugin list --marketplace openai-curated --json',
      'plugin list --marketplace agent-deck --json',
    ]);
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
      if (args[1] === 'list') {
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

  it.each([
    ['marketplace list', (args: string[]) => args[2] === 'list', 'codex plugin marketplace list --json', [MARKETPLACE_LIST]],
    [
      'scoped plugin list',
      (args: string[]) => args[1] === 'list',
      'codex plugin list --marketplace agent-deck --json',
      [MARKETPLACE_LIST, SCOPED_LIST],
    ],
  ] as const)('keeps the bounded timeout on the %s and names the exact command', async (_label, hangOn, command, raw) => {
    process.env.AGENT_DECK_CODEX_TIMEOUT_MS = '200';
    const fake = fakeCodex(CLI_VERSION);
    fake.hangOn = hangOn;
    const startedAt = Date.now();

    const state = await inspectCodexPlugin(CLI_VERSION, runnerFor(fake));

    expect(Date.now() - startedAt).toBeLessThan(3000);
    expect(state.available).toBe(true);
    expect(state.classification).toBeUndefined();
    expect(state.error).toContain(`${command} timed out after 200ms`);
    // A timeout is never retried (and never retried unscoped).
    expect(fake.raw).toEqual(raw);
  });

  it('reports a non-zero exit with the exact command', async () => {
    const runner = async (): Promise<CodexRunResult> => ({ code: 3, stdout: '', stderr: '' });
    const state = await inspectCodexPlugin(CLI_VERSION, runner);
    expect(state.error).toBe('`codex plugin marketplace list --json` exited 3');

    const fake = fakeCodex(CLI_VERSION);
    const inner = runnerFor(fake);
    const failingScoped = (args: string[]) =>
      args.includes('--marketplace') ? Promise.resolve({ code: 1, stdout: '', stderr: 'boom' }) : inner(args);
    const scoped = await inspectCodexPlugin(CLI_VERSION, failingScoped);
    expect(scoped.classification).toBeUndefined();
    expect(scoped.error).toBe('`codex plugin list --marketplace agent-deck --json` exited 1: boom');
  });

  it('treats exit 127 as codex CLI not found', async () => {
    const runner = async (): Promise<CodexRunResult> => ({ code: 127, stdout: '', stderr: 'spawn codex ENOENT' });
    const state = await inspectCodexPlugin(CLI_VERSION, runner);
    expect(state.available).toBe(false);
    expect(state.error).toBe('codex CLI not found');
  });

  it('names the exact command when a listing is not JSON', async () => {
    const runner = async (): Promise<CodexRunResult> => ok('not json');
    const state = await inspectCodexPlugin(CLI_VERSION, runner);
    expect(state.error).toBe('could not parse `codex plugin marketplace list --json` output as JSON');

    const fake = fakeCodex(CLI_VERSION);
    const inner = runnerFor(fake);
    const garbledScoped = (args: string[]) =>
      args.includes('--marketplace') ? Promise.resolve(ok('not json')) : inner(args);
    const scoped = await inspectCodexPlugin(CLI_VERSION, garbledScoped);
    expect(scoped.error).toBe(
      'could not parse `codex plugin list --marketplace agent-deck --json` output as JSON',
    );
  });

  it('never treats a failed marketplace listing as "no marketplaces"', async () => {
    const fake = fakeCodex(STALE_VERSION);
    const inner = runnerFor(fake);
    const runner = (args: string[]) =>
      args[1] === 'marketplace' ? Promise.resolve({ code: 1, stdout: '', stderr: 'snapshot not found' }) : inner(args);
    const state = await inspectCodexPlugin(CLI_VERSION, runner);
    expect(state.classification).toBeUndefined();
    expect(state.available).toBe(true);
    expect(state.error).toBe('`codex plugin marketplace list --json` exited 1: snapshot not found');
    expect(fake.raw).toEqual([]);
  });

  it('reports an unsupported scope without retrying against the remote catalog', async () => {
    const fake = fakeCodex(STALE_VERSION, { support: 'no-marketplace-flag' });

    const state = await inspectCodexPlugin(CLI_VERSION, runnerFor(fake));

    expect(state.classification).toBeUndefined();
    expect(state.error).toContain("`codex plugin list --marketplace agent-deck --json` exited 2");
    expect(state.error).toContain("unexpected argument '--marketplace'");
    expect(fake.raw).toEqual([MARKETPLACE_LIST, SCOPED_LIST]);
  });

  it('skips the reserved remote marketplace when enumerating local marketplaces', async () => {
    const fake = fakeCodex(CLI_VERSION, { marketplaces: ['openai-curated-remote', 'agent-deck'] });
    const state = await inspectCodexPlugin(CLI_VERSION, runnerFor(fake));

    expect(state.classification).toBe('compatible');
    expect(fake.raw).toEqual([MARKETPLACE_LIST, SCOPED_LIST]);
  });
});

describe('reconcileCodexPluginAfterUpgrade runner (NOT-749)', () => {
  beforeEach(() => {
    process.env.AGENT_DECK_CODEX_TIMEOUT_MS = '5000';
  });

  it('skips mutation when the plugin is missing (no marketplace configured)', async () => {
    const fake = fakeCodex(null, { marketplaces: [] });
    const startedAt = Date.now();
    const code = await reconcileCodexPluginAfterUpgrade(CLI_VERSION, runnerFor(fake));
    expect(Date.now() - startedAt).toBeLessThan(1000);
    expect(code).toBe(1);
    expect(output.join('\n')).toContain('Codex plugin unchanged (plugin not installed)');
    expect(mutations(fake)).toEqual([]);
    expect(fake.raw).toEqual([MARKETPLACE_LIST]);
  });

  it('skips mutation when the plugin is current', async () => {
    const fake = fakeCodex(CLI_VERSION);
    const code = await reconcileCodexPluginAfterUpgrade(CLI_VERSION, runnerFor(fake));
    expect(code).toBe(0);
    expect(output.join('\n')).toContain(`Codex plugin manifest: OK (${CLI_VERSION}, none)`);
    expect(mutations(fake)).toEqual([]);
    expectNoRemoteListing(fake);
  });

  it.each(['hanging', 'unavailable'] as const)(
    'refreshes the Git marketplace and removes/adds a stale install while remote discovery is %s',
    async (remote) => {
      const fake = fakeCodex(STALE_VERSION, { remote });
      const startedAt = Date.now();

      const code = await reconcileCodexPluginAfterUpgrade(CLI_VERSION, runnerFor(fake));

      expect(Date.now() - startedAt).toBeLessThan(1000);
      expect(code).toBe(0);
      expect(output.join('\n')).toContain(`Codex plugin manifest: OK (${CLI_VERSION}, none)`);
      expect(subcommands(fake)).toEqual([
        'plugin marketplace list --json',
        'plugin list --marketplace agent-deck --json',
        'plugin marketplace upgrade agent-deck',
        `plugin remove ${SELECTOR}`,
        `plugin add ${SELECTOR}`,
        // Post-install re-read confirms the new version, still scoped.
        'plugin marketplace list --json',
        'plugin list --marketplace agent-deck --json',
      ]);
      expectNoRemoteListing(fake);
      expect(fake.raw.filter((args) => args[0] === '--disable')).toEqual([
        ['--disable', 'remote_plugin', 'plugin', 'marketplace', 'upgrade', 'agent-deck'],
        ['--disable', 'remote_plugin', 'plugin', 'remove', SELECTOR],
        ['--disable', 'remote_plugin', 'plugin', 'add', SELECTOR],
      ]);
      // The refresh is what made the reinstall current: the pinned checkout
      // only advances on `plugin marketplace upgrade`.
      expect(fake.checkoutVersion).toBe(CLI_VERSION);
      expect(fake.installedVersion).toBe(CLI_VERSION);
    },
  );

  it.each(['upgrade', 'setup', 'failed tag'] as const)(
    'handles an official marketplace pinned to the previous tag during %s',
    async (operation) => {
      const fake = fakeCodex(STALE_VERSION);
      const run = runnerFor(fake);
      const config = path.join(process.env.CODEX_HOME!, 'config.toml');
      fs.writeFileSync(config, `[marketplaces.agent-deck]\nsource_type = "git"\nsource = "${GIT_URL}"\nref = "v${STALE_VERSION}"\n`);
      const runner = async (rawArgs: string[]) => {
        const args = rawArgs.slice(2);
        if (rawArgs[0] === '--disable' && args[0] === 'plugin' && args[1] === 'marketplace') {
          if (args[2] === 'remove' || args[2] === 'add') {
            fake.raw.push(rawArgs);
            if (args[2] === 'remove') {
              fake.marketplaces = [];
            } else {
              const ref = args[5];
              if (operation === 'failed tag' && ref === `v${CLI_VERSION}`) {
                return { code: 1, stdout: '', stderr: 'tag not found' };
              }
              fake.marketplaces = ['agent-deck'];
              fake.checkoutVersion = ref!.slice(1);
            }
            return ok('');
          }
        }
        return run(rawArgs);
      };

      const code = operation === 'setup'
        ? await setupCodexMarketplace(CLI_VERSION, runner)
        : await reconcileCodexPluginAfterUpgrade(CLI_VERSION, runner);

      const failed = operation === 'failed tag';
      expect(fake.checkoutVersion).toBe(failed ? STALE_VERSION : CLI_VERSION);
      expect(fake.installedVersion).toBe(failed ? STALE_VERSION : CLI_VERSION);
      expect(mutations(fake)).toEqual([
        'plugin marketplace remove agent-deck',
        `plugin marketplace add ${GIT_URL} --ref v${CLI_VERSION}`,
        ...(failed
          ? [`plugin marketplace add ${GIT_URL} --ref v${STALE_VERSION}`]
          : [`plugin remove ${SELECTOR}`, `plugin add ${SELECTOR}`]),
      ]);
      expect(fake.raw.filter((args) => args[0] === '--disable' && args[1] === 'remote_plugin' && !args.includes('list'))).toHaveLength(failed ? 3 : 4);
      expect(fake.raw.filter(isUnscopedList)).toHaveLength(0);
      expect(code).toBe(operation === 'setup' ? undefined : failed ? 1 : 0);
    },
  );

  it('retries a rejected mutation override on an older CLI without unscoping inspection', async () => {
    const fake = fakeCodex(STALE_VERSION);
    const inner = runnerFor(fake);
    const rejected: string[][] = [];
    const runner = (args: string[]) => {
      if (args[0] === '--disable') {
        rejected.push(args);
        return Promise.resolve({ code: 1, stdout: '', stderr: 'Error: Unknown feature flag: remote_plugin' });
      }
      return inner(args);
    };

    const code = await reconcileCodexPluginAfterUpgrade(CLI_VERSION, runner);

    expect(code).toBe(0);
    expect(rejected).toEqual([['--disable', 'remote_plugin', 'plugin', 'marketplace', 'upgrade', 'agent-deck']]);
    expectNoRemoteListing(fake);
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
      'Codex plugin reinstalled but post-install check failed (codex plugin list --marketplace agent-deck --json timed out after 200ms)',
    );
    expect(text).toContain('Verify manually with: codex plugin list --marketplace agent-deck --json');
    expect(text).not.toContain('still unreadable');
    expect(mutations(fake)).toEqual([
      'plugin marketplace upgrade agent-deck',
      `plugin remove ${SELECTOR}`,
      `plugin add ${SELECTOR}`,
    ]);
  });

  it('leaves the plugin unchanged and names the command when the marketplace listing fails', async () => {
    const fake = fakeCodex(STALE_VERSION);
    const inner = runnerFor(fake);
    const runner = (args: string[]) =>
      args[1] === 'marketplace' && args[2] === 'list'
        ? Promise.resolve({ code: 1, stdout: '', stderr: 'boom' })
        : inner(args);
    const code = await reconcileCodexPluginAfterUpgrade(CLI_VERSION, runner);
    expect(code).toBe(1);
    expect(output.join('\n')).toContain(
      'Codex plugin unchanged (`codex plugin marketplace list --json` exited 1: boom)',
    );
    expect(mutations(fake)).toEqual([]);
  });

  it('leaves a stale install unchanged when the CLI rejects marketplace scoping', async () => {
    const fake = fakeCodex(STALE_VERSION, { support: 'no-marketplace-flag' });
    const code = await reconcileCodexPluginAfterUpgrade(CLI_VERSION, runnerFor(fake));

    expect(code).toBe(1);
    expect(mutations(fake)).toEqual([]);
    expect(output.join('\n')).toContain("`codex plugin list --marketplace agent-deck --json` exited 2");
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

describe('NOT-912 local source and setup recovery', () => {
  beforeEach(() => {
    process.env.AGENT_DECK_CODEX_TIMEOUT_MS = '5000';
  });

  it('reinstalls from an updated local source to the enabled CLI version without Git refresh', async () => {
    // The stale install must differ from the target; never pin the release version here.
    expect(CLI_VERSION).not.toBe('2.10.1');
    const fake = fakeCodex('2.10.1', { agentDeckSource: 'local' });
    // Operator updated the local checkout to the target before reinstall.
    fake.checkoutVersion = CLI_VERSION;

    const code = await reconcileCodexPluginAfterUpgrade(CLI_VERSION, runnerFor(fake));

    expect(code).toBe(0);
    expect(output.join('\n')).toContain(`Codex plugin manifest: OK (${CLI_VERSION}, none)`);
    // No Git-only refresh: a local market would exit 1 on upgrade.
    expect(mutations(fake)).toEqual([`plugin remove ${SELECTOR}`, `plugin add ${SELECTOR}`]);
    expect(subcommands(fake).some((cmd) => cmd.includes('marketplace upgrade'))).toBe(false);
    expectNoRemoteListing(fake);
    expect(fake.checkoutVersion).toBe(CLI_VERSION);
    expect(fake.installedVersion).toBe(CLI_VERSION);
    // Scoped listing yields the enabled matching plugin.
    output.length = 0;
    const reread = await inspectCodexPlugin(CLI_VERSION, runnerFor(fake));
    expect(reread.classification).toBe('compatible');
    expect(reread.installedVersion).toBe(CLI_VERSION);
    expect(reread.installed).toHaveLength(1);
    expect(reread.installed[0]?.enabled).toBe(true);
    expect(reread.sourceKind).toBe('local');
  });

  it('setup registers a missing marketplace at the official CLI tag', async () => {
    const fake = fakeCodex(null, { marketplaces: [] });
    const inner = runnerFor(fake);
    const runner = async (rawArgs: string[]): Promise<CodexRunResult> => {
      const args = rawArgs[0] === '--disable' ? rawArgs.slice(2) : rawArgs;
      if (args[0] === 'plugin' && args[1] === 'marketplace' && args[2] === 'add') {
        fake.raw.push(rawArgs);
        fake.marketplaces = ['agent-deck'];
        return ok('');
      }
      return inner(rawArgs);
    };

    await setupCodexMarketplace(CLI_VERSION, runner);

    expect(subcommands(fake)).toEqual([
      'plugin marketplace list --json',
      `plugin marketplace add ${GIT_URL} --ref v${CLI_VERSION}`,
    ]);
    expect(output.join('\n')).toContain(
      `Registered the Agent Deck Codex marketplace at v${CLI_VERSION}.`,
    );
    expect(fake.raw.filter(isUnscopedList)).toEqual([]);
  });
});
