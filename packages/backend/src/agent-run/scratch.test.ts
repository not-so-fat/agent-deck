/**
 * NOT-727: every `start_run` worker gets a per-run scratch dir as
 * `TMPDIR`/`TMP`/`TEMP`, deleted at the terminal run state, with an orphan
 * sweep for crashes and daemon restarts and an opt-out for debugging.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  createAgentRunService,
  createClaudeAdapter,
  createCodexAdapter,
  createCursorAdapter,
  createMuseAdapter,
  createRunScratchDir,
  DAEMON_ONLY_SECRET_ENV_VARS,
  defaultCodexProbe,
  defaultCursorProbe,
  defaultCursorSandboxProbe,
  defaultMuseProbe,
  KEEP_RUN_SCRATCH_ENV_VAR,
  readRunMeta,
  removeRunScratchDir,
  runPaths,
  scratchDirForRun,
  sweepRunScratchOrphans,
  writeRunMeta,
  type AdapterStartArgs,
  type AgentRunRequest,
  type AgentRunServiceDeps,
  type ClientAdapter,
  type NormalizedEvent,
  type RunClient,
  type RunMeta,
  type RunQueryOptions,
} from './index';

const DECK = { id: 'deck-api', name: 'api' };
const DEAD_PID = 2147483647;
const RUN_TOKEN = 't'.repeat(64);
const MARKER = 'fake-marker-not-a-secret';

const tmpDirs: string[] = [];

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function request(cwd: string, extra: Partial<AgentRunRequest> = {}): AgentRunRequest {
  return { deckRef: 'api', client: 'codex', cwd, prompt: 'brief', tools: 'readonly', ...extra };
}

function successEvents(sessionId = 'ses_1'): NormalizedEvent[] {
  return [
    { kind: 'text', text: '◆ api · 1 MCP · 0 keys · 2 playbooks', sessionId },
    { kind: 'tool', name: 'Read', sessionId },
    { kind: 'result', subtype: 'success', result: 'done', sessionId },
  ];
}

type FixtureScript = {
  events?: NormalizedEvent[];
  fail?: Error;
  hold?: Promise<void>;
  preflightRemedy?: string;
  /** Worker-like writes into the run's scratch dir (files, subdirs, symlinks). */
  writeWorkerFiles?: (scratchDir: string) => void;
};

type FixtureAdapter = ClientAdapter & {
  starts: AdapterStartArgs[];
  preflightInputs: Array<{ scratchDir?: string } | undefined>;
};

function fixtureAdapter(client: RunClient, script: FixtureScript): FixtureAdapter {
  const starts: AdapterStartArgs[] = [];
  const preflightInputs: Array<{ scratchDir?: string } | undefined> = [];
  return {
    id: client,
    starts,
    preflightInputs,
    async preflight(input) {
      preflightInputs.push(input);
      return script.preflightRemedy ? { ok: false, remedy: script.preflightRemedy } : { ok: true };
    },
    planStart() {
      return { ok: true, trustOverride: false };
    },
    profileEnforcement() {
      return { ok: true };
    },
    async *start(args) {
      starts.push(args);
      if (args.scratchDir && script.writeWorkerFiles) {
        script.writeWorkerFiles(args.scratchDir);
      }
      const events = script.events ?? [];
      for (let i = 0; i < events.length; i += 1) {
        yield events[i];
        if (i === 0 && script.hold) {
          await script.hold;
        }
      }
      if (script.fail) {
        throw script.fail;
      }
    },
  };
}

function makeService(
  homeDir: string,
  daemonTmp: string,
  adapter: FixtureAdapter,
  overrides: Partial<AgentRunServiceDeps> = {},
): { service: ReturnType<typeof createAgentRunService>; logs: string[] } {
  const logs: string[] = [];
  const service = createAgentRunService({
    homeDir,
    resolveDeck: async (ref) => (ref === DECK.name || ref === DECK.id ? { ...DECK } : null),
    resolveDeckBinding: async () => ({ deckId: DECK.id, deckName: DECK.name }),
    claudeProbe: async () => ({ ok: true }),
    createAdapter: () => adapter,
    tmpDir: daemonTmp,
    scratchLog: (message) => {
      logs.push(message);
    },
    ...overrides,
  });
  return { service, logs };
}

/** Run one successful run and return its outcome, meta, and scratch dir. */
async function runSuccess(
  cwd: string,
  home: string,
  daemonTmp: string,
  script: FixtureScript = {},
): Promise<{ runId: string; meta: RunMeta; scratchDir: string; adapter: FixtureAdapter }> {
  const adapter = fixtureAdapter('codex', { events: successEvents(), ...script });
  const { service } = makeService(home, daemonTmp, adapter);
  const outcome = await service.start(request(cwd));
  if (outcome.kind !== 'finished') {
    throw new Error(`expected a finished run: ${outcome.message}`);
  }
  const read = readRunMeta(outcome.metaPath);
  if (!read.ok) {
    throw new Error('meta.json unreadable after the run');
  }
  const scratchDir = scratchDirForRun(daemonTmp, outcome.runId);
  return { runId: outcome.runId, meta: read.meta, scratchDir, adapter };
}

function writeMeta(home: string, meta: RunMeta): string {
  const { dir, metaPath } = runPaths(home, meta.runId);
  fs.mkdirSync(dir, { recursive: true });
  writeRunMeta(metaPath, meta);
  return metaPath;
}

function baseMeta(runId: string, cwd: string, extra: Partial<RunMeta> = {}): RunMeta {
  return {
    runId,
    deck: DECK.id,
    deckName: DECK.name,
    client: 'codex',
    tools: 'readonly',
    cwd,
    pid: DEAD_PID,
    startedAt: new Date().toISOString(),
    state: 'running',
    ...extra,
  };
}

describe('run scratch creation (NOT-727)', () => {
  it('creates <tmp>/agent-deck-run-<runId> mode 0700, records meta.scratchDir, passes AdapterStartArgs.scratchDir', async () => {
    const home = makeDir('ad-scratch-home-');
    const cwd = makeDir('ad-scratch-cwd-');
    const daemonTmp = makeDir('ad-scratch-tmp-');
    let seenMode = 0;
    let seenDuringRun = false;
    const { runId, meta, scratchDir, adapter } = await runSuccess(cwd, home, daemonTmp, {
      writeWorkerFiles: (dir) => {
        seenDuringRun = fs.existsSync(dir);
        seenMode = fs.statSync(dir).mode & 0o777;
      },
    });

    expect(scratchDir).toBe(path.join(daemonTmp, `agent-deck-run-${runId}`));
    expect(seenDuringRun).toBe(true);
    expect(seenMode.toString(8)).toBe('700');
    expect(meta.scratchDir).toBe(scratchDir);
    expect(adapter.starts).toHaveLength(1);
    expect(adapter.starts[0].scratchDir).toBe(scratchDir);
    expect(adapter.preflightInputs).toEqual([{ scratchDir }]);
  });

  it('removes the still-unrecorded scratch dir when a launch gate rejects', async () => {
    const home = makeDir('ad-scratch-home-');
    const cwd = makeDir('ad-scratch-cwd-');
    const daemonTmp = makeDir('ad-scratch-tmp-');
    const adapter = fixtureAdapter('codex', { preflightRemedy: 'nope' });
    const { service } = makeService(home, daemonTmp, adapter);

    const outcome = await service.start(request(cwd));
    expect(outcome).toMatchObject({ kind: 'rejected', code: 'client_unavailable' });
    expect(fs.readdirSync(daemonTmp)).toEqual([]);
    expect(fs.existsSync(path.join(home, 'runs'))).toBe(false);
  });

  it('createRunScratchDir is idempotent and enforces 0700', () => {
    const daemonTmp = makeDir('ad-scratch-tmp-');
    const dir = path.join(daemonTmp, 'agent-deck-run-retry');
    fs.mkdirSync(dir, { mode: 0o755 });
    expect(createRunScratchDir(dir)).toBe(dir);
    expect((fs.statSync(dir).mode & 0o777).toString(8)).toBe('700');
  });
});

describe('scratch removal on terminal states (NOT-727)', () => {
  function workerMess(outsideTarget: string): (dir: string) => void {
    return (dir) => {
      fs.writeFileSync(path.join(dir, 'test-output.log'), 'worker output');
      fs.mkdirSync(path.join(dir, 'venv', 'lib'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'venv', 'lib', 'pyvenv.cfg'), 'cfg');
      // A symlink escaping the scratch dir: removal must unlink it without
      // touching its target.
      fs.symlinkSync(outsideTarget, path.join(dir, 'escape'));
    };
  }

  it('ended: removes the scratch dir incl. an escaping symlink, keeps the cwd and the link target', async () => {
    const home = makeDir('ad-scratch-home-');
    const cwd = makeDir('ad-scratch-cwd-');
    const daemonTmp = makeDir('ad-scratch-tmp-');
    const deliverable = path.join(cwd, 'deliverable.txt');
    fs.writeFileSync(deliverable, 'keep me');
    const target = path.join(cwd, 'outside-target.txt');
    fs.writeFileSync(target, 'do not delete');

    const { meta, scratchDir } = await runSuccess(cwd, home, daemonTmp, {
      writeWorkerFiles: workerMess(target),
    });

    expect(meta.state).toBe('ended');
    expect(meta.scratchRemoved).toBe(true);
    expect(meta.scratchRemoveError).toBeUndefined();
    expect(fs.existsSync(scratchDir)).toBe(false);
    expect(fs.readFileSync(deliverable, 'utf8')).toBe('keep me');
    expect(fs.readFileSync(target, 'utf8')).toBe('do not delete');
  });

  it('error: removes the scratch dir when the adapter throws', async () => {
    const home = makeDir('ad-scratch-home-');
    const cwd = makeDir('ad-scratch-cwd-');
    const daemonTmp = makeDir('ad-scratch-tmp-');
    const target = path.join(cwd, 'outside-target.txt');
    fs.writeFileSync(target, 'do not delete');

    const { meta, scratchDir } = await runSuccess(cwd, home, daemonTmp, {
      fail: new Error('client exploded'),
      writeWorkerFiles: workerMess(target),
    });

    expect(meta.state).toBe('error');
    expect(meta.scratchRemoved).toBe(true);
    expect(fs.existsSync(scratchDir)).toBe(false);
    expect(fs.readFileSync(target, 'utf8')).toBe('do not delete');
  });

  it('canceled: removes the scratch dir of a live run', async () => {
    const home = makeDir('ad-scratch-home-');
    const cwd = makeDir('ad-scratch-cwd-');
    const daemonTmp = makeDir('ad-scratch-tmp-');
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const adapter = fixtureAdapter('codex', { events: successEvents(), hold });
    const { service } = makeService(home, daemonTmp, adapter);

    const launched = await service.launch(request(cwd));
    if (launched.kind !== 'launched') {
      throw new Error(`expected a launch: ${launched.message}`);
    }
    const scratchDir = scratchDirForRun(daemonTmp, launched.runId);
    expect(fs.existsSync(scratchDir)).toBe(true);

    expect(service.cancel(launched.runId)).toEqual({ kind: 'canceled' });
    release();
    const finished = await launched.completion;
    expect(finished.state).toBe('canceled');
    expect(fs.existsSync(scratchDir)).toBe(false);
    const read = readRunMeta(launched.metaPath);
    expect(read.ok && read.meta.scratchRemoved).toBe(true);
  });

  it('reconcile: removes the scratch dir of a run whose owner is gone', async () => {
    const home = makeDir('ad-scratch-home-');
    const cwd = makeDir('ad-scratch-cwd-');
    const daemonTmp = makeDir('ad-scratch-tmp-');
    const runId = 'run-reconcile-me';
    const scratchDir = scratchDirForRun(daemonTmp, runId);
    createRunScratchDir(scratchDir);
    const target = path.join(cwd, 'outside-target.txt');
    fs.writeFileSync(target, 'do not delete');
    workerMess(target)(scratchDir);
    writeMeta(home, baseMeta(runId, cwd, { scratchDir }));

    const { service } = makeService(home, daemonTmp, fixtureAdapter('codex', {}));
    const reconciled = service.reconcile();

    expect(reconciled).toEqual([{ runId, state: 'died', orphanSignaled: false }]);
    expect(fs.existsSync(scratchDir)).toBe(false);
    expect(fs.readFileSync(target, 'utf8')).toBe('do not delete');
    const read = readRunMeta(runPaths(home, runId).metaPath);
    expect(read.ok && read.meta.state).toBe('died');
    expect(read.ok && read.meta.scratchRemoved).toBe(true);
  });

  it('refuses to delete a scratch path that is not exactly <tmp>/agent-deck-run-<runId>', () => {
    const daemonTmp = makeDir('ad-scratch-tmp-');
    const decoy = path.join(daemonTmp, 'not-a-run-scratch');
    fs.mkdirSync(decoy);
    fs.writeFileSync(path.join(decoy, 'decoy.txt'), 'survive');

    const outcome = removeRunScratchDir({
      daemonTmpDir: daemonTmp,
      runId: 'run-1',
      scratchDir: decoy,
    });

    expect(outcome.removed).toBe(false);
    expect(outcome.error).toMatch(/refused/);
    expect(fs.readFileSync(path.join(decoy, 'decoy.txt'), 'utf8')).toBe('survive');
  });

  it('reconcile records the refusal when meta.scratchDir points elsewhere', () => {
    const home = makeDir('ad-scratch-home-');
    const cwd = makeDir('ad-scratch-cwd-');
    const daemonTmp = makeDir('ad-scratch-tmp-');
    const runId = 'run-tampered-scratch';
    const decoy = path.join(daemonTmp, 'agent-deck-run-other');
    fs.mkdirSync(decoy);
    fs.writeFileSync(path.join(decoy, 'decoy.txt'), 'survive');
    writeMeta(home, baseMeta(runId, cwd, { scratchDir: decoy }));

    const { service } = makeService(home, daemonTmp, fixtureAdapter('codex', {}));
    expect(service.reconcile()).toEqual([{ runId, state: 'died', orphanSignaled: false }]);

    expect(fs.readFileSync(path.join(decoy, 'decoy.txt'), 'utf8')).toBe('survive');
    const read = readRunMeta(runPaths(home, runId).metaPath);
    expect(read.ok && read.meta.scratchRemoved).toBe(false);
    expect(read.ok && read.meta.scratchRemoveError).toMatch(/refused/);
  });
});

describe('scratch orphan sweep (NOT-727)', () => {
  const NOW = Date.now();
  const OLD = new Date(NOW - 2 * 60 * 60 * 1000);
  const FRESH = new Date(NOW);

  function seedSweep(home: string, cwd: string, daemonTmp: string): void {
    const oldDir = (runId: string): string => {
      const dir = scratchDirForRun(daemonTmp, runId);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'leftover.txt'), 'orphan');
      fs.utimesSync(dir, OLD, OLD);
      return dir;
    };
    // Old + terminal meta → removed.
    oldDir('run-old-terminal');
    writeMeta(
      home,
      baseMeta('run-old-terminal', cwd, { state: 'ended', pid: process.pid, scratchRemoved: false }),
    );
    // Old + missing meta → removed.
    oldDir('run-old-missing');
    // Old + running meta but a dead pid → removed.
    oldDir('run-old-dead');
    writeMeta(home, baseMeta('run-old-dead', cwd, { state: 'running', pid: DEAD_PID }));
    // Old + running meta with a live pid → kept. The run started "now",
    // after its owner process started, so the pid-reuse check passes.
    oldDir('run-old-live');
    writeMeta(
      home,
      baseMeta('run-old-live', cwd, {
        state: 'running',
        pid: process.pid,
        startedAt: new Date(NOW).toISOString(),
      }),
    );
    // Fresh + missing meta → kept (younger than one hour).
    const young = scratchDirForRun(daemonTmp, 'run-young-missing');
    fs.mkdirSync(young, { recursive: true });
    fs.writeFileSync(path.join(young, 'leftover.txt'), 'young');
    fs.utimesSync(young, FRESH, FRESH);
    // Not a run scratch dir → ignored entirely.
    const foreign = path.join(daemonTmp, 'something-else');
    fs.mkdirSync(foreign);
    fs.utimesSync(foreign, OLD, OLD);
  }

  it('removes old terminal/missing/dead-pid dirs and keeps live and young ones', () => {
    const home = makeDir('ad-scratch-home-');
    const cwd = makeDir('ad-scratch-cwd-');
    const daemonTmp = makeDir('ad-scratch-tmp-');
    seedSweep(home, cwd, daemonTmp);
    const logs: string[] = [];

    const result = sweepRunScratchOrphans({
      daemonTmpDir: daemonTmp,
      homeDir: home,
      now: () => NOW,
      log: (message) => {
        logs.push(message);
      },
    });

    expect(result.errors).toEqual({});
    expect(result.removed.sort()).toEqual([
      'agent-deck-run-run-old-dead',
      'agent-deck-run-run-old-missing',
      'agent-deck-run-run-old-terminal',
    ]);
    expect(result.kept.sort()).toEqual([
      'agent-deck-run-run-old-live',
      'agent-deck-run-run-young-missing',
    ]);
    expect(fs.existsSync(scratchDirForRun(daemonTmp, 'run-old-terminal'))).toBe(false);
    expect(fs.existsSync(scratchDirForRun(daemonTmp, 'run-old-missing'))).toBe(false);
    expect(fs.existsSync(scratchDirForRun(daemonTmp, 'run-old-dead'))).toBe(false);
    expect(fs.existsSync(scratchDirForRun(daemonTmp, 'run-old-live'))).toBe(true);
    expect(fs.existsSync(scratchDirForRun(daemonTmp, 'run-young-missing'))).toBe(true);
    expect(fs.existsSync(path.join(daemonTmp, 'something-else'))).toBe(true);
    expect(logs).toEqual([]);
  });

  it('unlinks a stale scratch symlink without touching its target', () => {
    const home = makeDir('ad-scratch-home-');
    const cwd = makeDir('ad-scratch-cwd-');
    const daemonTmp = makeDir('ad-scratch-tmp-');
    const target = path.join(cwd, 'link-target.txt');
    fs.writeFileSync(target, 'do not delete');
    const link = path.join(daemonTmp, 'agent-deck-run-stray-link');
    fs.symlinkSync(target, link);

    const result = sweepRunScratchOrphans({
      daemonTmpDir: daemonTmp,
      homeDir: home,
      // Old enough whatever the clock says.
      now: () => Date.now() + 2 * 60 * 60 * 1000,
      log: () => {},
    });

    expect(result.removed).toEqual(['agent-deck-run-stray-link']);
    expect(fs.existsSync(link)).toBe(false);
    expect(fs.readFileSync(target, 'utf8')).toBe('do not delete');
  });

  it('keeps everything and logs when the keep opt-out is set', () => {
    const home = makeDir('ad-scratch-home-');
    const cwd = makeDir('ad-scratch-cwd-');
    const daemonTmp = makeDir('ad-scratch-tmp-');
    seedSweep(home, cwd, daemonTmp);
    const logs: string[] = [];

    const result = sweepRunScratchOrphans({
      daemonTmpDir: daemonTmp,
      homeDir: home,
      now: () => NOW,
      env: { [KEEP_RUN_SCRATCH_ENV_VAR]: '1' },
      log: (message) => {
        logs.push(message);
      },
    });

    expect(result.removed).toEqual([]);
    expect(result.errors).toEqual({});
    expect(result.kept).toContain('agent-deck-run-run-old-terminal');
    expect(result.kept).toContain('agent-deck-run-run-old-missing');
    expect(fs.existsSync(scratchDirForRun(daemonTmp, 'run-old-terminal'))).toBe(true);
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.every((line) => line.includes(KEEP_RUN_SCRATCH_ENV_VAR))).toBe(true);
  });
});

describe('adapter child env propagation (NOT-727)', () => {
  const START = { cwd: '/tmp', prompt: 'hi', tools: 'readonly', runToken: RUN_TOKEN } as const;

  function emptyLines(): AsyncIterable<string> {
    return (async function* (): AsyncGenerator<string> {})();
  }

  async function drain(stream: AsyncIterable<unknown>): Promise<void> {
    try {
      for await (const _event of stream) {
        // consume
      }
    } catch {
      // Fake children carry no valid client output — expected here.
    }
  }

  function withDaemonSecrets(fn: () => void | Promise<void>): () => Promise<void> {
    return async () => {
      const saved: Record<string, string | undefined> = {};
      for (const name of DAEMON_ONLY_SECRET_ENV_VARS) {
        saved[name] = process.env[name];
        process.env[name] = MARKER;
      }
      try {
        await fn();
      } finally {
        for (const [name, value] of Object.entries(saved)) {
          if (value === undefined) {
            delete process.env[name];
          } else {
            process.env[name] = value;
          }
        }
      }
    };
  }

  function expectScratchEnv(
    env: NodeJS.ProcessEnv | Record<string, string> | undefined,
    scratchDir: string,
  ): void {
    expect(env === undefined).toBe(false);
    expect(env?.TMPDIR).toBe(scratchDir);
    expect(env?.TMP).toBe(scratchDir);
    expect(env?.TEMP).toBe(scratchDir);
    const names = Object.keys(env ?? {});
    expect(names.filter((n) => (DAEMON_ONLY_SECRET_ENV_VARS as readonly string[]).includes(n))).toEqual(
      [],
    );
    expect(Object.values(env ?? {}).includes(MARKER)).toBe(false);
  }

  it(
    'claude SDK options.env carries the scratch dir with secrets still stripped',
    withDaemonSecrets(async () => {
      const daemonTmp = makeDir('ad-scratch-tmp-');
      const scratchDir = createRunScratchDir(path.join(daemonTmp, 'agent-deck-run-claude'));
      const seen: RunQueryOptions[] = [];
      const adapter = createClaudeAdapter({
        query: (params) => {
          seen.push(params.options);
          return (async function* () {
            yield { type: 'result', subtype: 'success', session_id: 'ses_1', result: 'ok' };
          })();
        },
      });
      await drain(adapter.start({ ...START, scratchDir }));
      expect(seen).toHaveLength(1);
      expectScratchEnv(seen[0].env, scratchDir);
    }),
  );

  it(
    'codex spawn env carries the scratch dir with secrets still stripped',
    withDaemonSecrets(async () => {
      const daemonTmp = makeDir('ad-scratch-tmp-');
      const scratchDir = createRunScratchDir(path.join(daemonTmp, 'agent-deck-run-codex'));
      const seen: Array<NodeJS.ProcessEnv | undefined> = [];
      const adapter = createCodexAdapter({
        spawn: (_bin, _argv, opts) => {
          seen.push(opts.env);
          return { stdout: emptyLines(), wait: async () => ({ code: 0, stderrTail: '' }) };
        },
        isGitRepo: () => true,
      });
      await drain(adapter.start({ ...START, scratchDir }));
      expect(seen).toHaveLength(1);
      expectScratchEnv(seen[0], scratchDir);
    }),
  );

  it('codex run-tied probes receive the scratch dir', async () => {
    const daemonTmp = makeDir('ad-scratch-tmp-');
    const scratchDir = createRunScratchDir(path.join(daemonTmp, 'agent-deck-run-codex-probe'));
    const probeOpts: Array<{ scratchDir?: string } | undefined> = [];
    const adapter = createCodexAdapter({
      probe: (_bin, argv, opts) => {
        probeOpts.push(opts);
        const text = argv.includes('login') ? 'Logged in using ChatGPT' : 'codex-cli 0.169.0';
        return { code: 0, stdout: text, stderr: '' };
      },
      isGitRepo: () => true,
    });
    expect(await adapter.preflight({ scratchDir })).toEqual({ ok: true });
    expect(adapter.profileEnforcement({ ...START, cwd: daemonTmp, scratchDir })).toEqual({
      ok: true,
    });
    expect(probeOpts.length).toBeGreaterThan(0);
    for (const opts of probeOpts) {
      expect(opts?.scratchDir).toBe(scratchDir);
    }
  });

  it(
    'cursor spawn env carries the scratch dir alongside the worker HOME',
    withDaemonSecrets(async () => {
      const daemonTmp = makeDir('ad-scratch-tmp-');
      const scratchDir = createRunScratchDir(path.join(daemonTmp, 'agent-deck-run-cursor'));
      const seen: Array<NodeJS.ProcessEnv | undefined> = [];
      const fakeHome = makeDir('ad-scratch-home-');
      const adapter = createCursorAdapter({
        homedir: () => fakeHome,
        makeWorkerHome: () => makeDir('ad-scratch-cursor-'),
        readFile: () => null,
        spawn: (_bin, _argv, opts) => {
          seen.push(opts.env);
          return { stdout: emptyLines(), wait: async () => ({ code: 0, stderrTail: '' }) };
        },
      });
      await drain(adapter.start({ ...START, scratchDir }));
      expect(seen).toHaveLength(1);
      expectScratchEnv(seen[0], scratchDir);
      expect(seen[0]?.HOME).toMatch(/ad-scratch-cursor-/);
    }),
  );

  it(
    'muse spawn env carries the scratch dir alongside the worker config',
    withDaemonSecrets(async () => {
      const daemonTmp = makeDir('ad-scratch-tmp-');
      const scratchDir = createRunScratchDir(path.join(daemonTmp, 'agent-deck-run-muse'));
      const seen: Array<NodeJS.ProcessEnv | undefined> = [];
      const adapter = createMuseAdapter({
        makeWorkerConfig: () => makeDir('ad-scratch-muse-'),
        readFile: () => null,
        spawn: (_bin, _argv, opts) => {
          seen.push(opts.env);
          return {
            stdout: emptyLines(),
            stderr: emptyLines(),
            wait: async () => ({ code: 0, stderrTail: '' }),
          };
        },
      });
      await drain(adapter.start({ ...START, scratchDir }));
      expect(seen).toHaveLength(1);
      expectScratchEnv(seen[0], scratchDir);
      expect(seen[0]?.XDG_CONFIG_HOME).toMatch(/ad-scratch-muse-/);
    }),
  );

  it.each([
    ['codex', defaultCodexProbe],
    ['cursor', defaultCursorProbe],
    ['muse', defaultMuseProbe],
  ] as const)('%s default probe child sees the scratch TMPDIR, not the secrets', (_name, probe) => {
    const daemonTmp = makeDir('ad-scratch-tmp-');
    const scratchDir = createRunScratchDir(path.join(daemonTmp, 'agent-deck-run-probe'));
    const saved: Record<string, string | undefined> = {};
    for (const name of DAEMON_ONLY_SECRET_ENV_VARS) {
      saved[name] = process.env[name];
      process.env[name] = MARKER;
    }
    try {
      const script = `process.stdout.write(JSON.stringify({tmp:[process.env.TMPDIR,process.env.TMP,process.env.TEMP],seen:${JSON.stringify(
        [...DAEMON_ONLY_SECRET_ENV_VARS],
      )}.filter((n) => n in process.env)}))`;
      const result = probe(process.execPath, ['-e', script], { scratchDir });
      expect(result.code).toBe(0);
      const parsed = JSON.parse(result.stdout) as { tmp: string[]; seen: string[] };
      expect(parsed.tmp).toEqual([scratchDir, scratchDir, scratchDir]);
      expect(parsed.seen).toEqual([]);
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = value;
        }
      }
    }
  });

  it('cursor sandbox probe child sees the scratch TMPDIR', () => {
    const daemonTmp = makeDir('ad-scratch-tmp-');
    const scratchDir = createRunScratchDir(path.join(daemonTmp, 'agent-deck-run-sandbox'));
    const outFile = path.join(daemonTmp, 'sandbox-probe-out.txt');
    const bin = path.join(daemonTmp, 'fake-cursor-agent');
    fs.writeFileSync(bin, '#!/bin/sh\nprintf "%s" "$TMPDIR" > "$AD_SCRATCH_PROBE_OUT"\n');
    fs.chmodSync(bin, 0o755);
    const saved = process.env.AD_SCRATCH_PROBE_OUT;
    process.env.AD_SCRATCH_PROBE_OUT = outFile;
    try {
      const result = defaultCursorSandboxProbe(bin, { scratchDir });
      expect(result).toEqual({ ok: true });
      expect(fs.readFileSync(outFile, 'utf8')).toBe(scratchDir);
    } finally {
      if (saved === undefined) {
        delete process.env.AD_SCRATCH_PROBE_OUT;
      } else {
        process.env.AD_SCRATCH_PROBE_OUT = saved;
      }
    }
  });
});

describe('keep opt-out (NOT-727)', () => {
  it('AGENT_DECK_KEEP_RUN_SCRATCH=1 keeps the scratch dir after the run ends', async () => {
    const home = makeDir('ad-scratch-home-');
    const cwd = makeDir('ad-scratch-cwd-');
    const daemonTmp = makeDir('ad-scratch-tmp-');
    const saved = process.env[KEEP_RUN_SCRATCH_ENV_VAR];
    process.env[KEEP_RUN_SCRATCH_ENV_VAR] = '1';
    try {
      const adapter = fixtureAdapter('codex', { events: successEvents() });
      const { service, logs } = makeService(home, daemonTmp, adapter);
      const outcome = await service.start(request(cwd));
      if (outcome.kind !== 'finished') {
        throw new Error(`expected a finished run: ${outcome.message}`);
      }
      const scratchDir = scratchDirForRun(daemonTmp, outcome.runId);
      expect(fs.existsSync(scratchDir)).toBe(true);
      fs.writeFileSync(path.join(scratchDir, 'debug-note.txt'), 'kept for debugging');
      const read = readRunMeta(outcome.metaPath);
      expect(read.ok && read.meta.scratchRemoved).toBe(false);
      expect(read.ok && read.meta.scratchRemoveError).toMatch(/kept by AGENT_DECK_KEEP_RUN_SCRATCH=1/);
      expect(logs.some((line) => line.includes('keeping scratch dir'))).toBe(true);
    } finally {
      if (saved === undefined) {
        delete process.env[KEEP_RUN_SCRATCH_ENV_VAR];
      } else {
        process.env[KEEP_RUN_SCRATCH_ENV_VAR] = saved;
      }
    }
  });
});
