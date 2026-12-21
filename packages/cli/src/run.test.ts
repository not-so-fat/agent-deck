import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readAssignment, writeAssignment } from './assignment';
import {
  CLI_ENTRY,
  CLI_PACKAGE,
  assertFreshBuild,
  isAlive,
  sanitizeSpawnEnv,
  waitUntil,
} from './cli-integration-harness';
import { claudeQueryPromptText, createRunAdapter, type RunQueryPrompt } from '@agent-deck/backend/agent-run';
import { runCli, suggestTopLevelCommand } from './index';
import { resolveMcpLaunchPlan, type McpLaunchPlan } from './mcp-launcher';
import type { DetachedStarterDeps } from './run-detach';
import {
  runRunCommand,
  type RunDeps,
  type RunMeta,
  type RunQueryFn,
  type RunQueryMessage,
} from './run';

const ISO_TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const DECK = { id: 'deck-planner', name: 'planner' };

const tmpDirs: string[] = [];
let logs: string[];
let errors: string[];

beforeEach(() => {
  logs = [];
  errors = [];
  vi.spyOn(console, 'log').mockImplementation((message?: unknown) => {
    logs.push(String(message));
  });
  vi.spyOn(console, 'error').mockImplementation((message?: unknown) => {
    errors.push(String(message));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function successMessages(sessionId = 'ses_1'): RunQueryMessage[] {
  return [
    {
      type: 'assistant',
      session_id: sessionId,
      message: {
        content: [
          { type: 'text', text: 'hello from the session' },
          { type: 'tool_use', name: 'Read' },
        ],
      },
    },
    { type: 'result', subtype: 'success', session_id: sessionId, result: 'done' },
  ];
}

/** Fake `query()` that captures its params and replays canned messages. */
function fakeQuery(messages: RunQueryMessage[] | Error): {
  query: RunQueryFn & ReturnType<typeof vi.fn>;
} {
  const query = vi.fn(async function* (params: {
    prompt: string;
    options: Record<string, unknown>;
  }): AsyncGenerator<RunQueryMessage> {
    void params;
    if (messages instanceof Error) {
      throw messages;
    }
    yield* messages;
  });
  return { query: query as unknown as RunQueryFn & ReturnType<typeof vi.fn> };
}

function matchingPlan(cwd: string): McpLaunchPlan {
  return {
    workspaceRoot: cwd,
    mcpUrl: 'http://127.0.0.1:1110/mcp',
    deckId: DECK.id,
    deckName: DECK.name,
    headers: [],
  };
}

function makeDeps(
  cwd: string,
  homeDir: string,
  messages: RunQueryMessage[] | Error = successMessages(),
  plan: McpLaunchPlan | null = matchingPlan(cwd),
): RunDeps & { query: ReturnType<typeof vi.fn> } {
  const { query } = fakeQuery(messages);
  return {
    query,
    // Real adapter behavior with the NOT-669 gate bypassed: these tests
    // exercise CLI prompting and records, not the sibling-ticket mapping.
    createAdapter: (client) => ({
      ...createRunAdapter(client, { claude: { query } }),
      profileEnforcement: () => ({ ok: true as const }),
    }),
    resolveDeck: vi.fn(async (ref: string) =>
      ref === DECK.name || ref === DECK.id ? { ...DECK } : null,
    ),
    resolveLaunchPlan: vi.fn(async () => plan) as unknown as RunDeps['resolveLaunchPlan'],
    claudeProbe: vi.fn(async () => ({ ok: true as const })),
    homeDir,
  };
}

function baseArgs(cwd: string, extra: string[] = []): string[] {
  return ['planner', '--client', 'claude', '--cwd', cwd, '--prompt', 'one-line brief', ...extra];
}

function readJsonLines(logPath: string): Array<Record<string, unknown>> {
  return fs
    .readFileSync(logPath, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe('agent-deck run (NOT-400)', () => {
  it('writes text/tool/result/end log lines with ISO ts', async () => {
    const cwd = makeDir('agent-deck-run-cwd-');
    const homeDir = makeDir('agent-deck-run-home-');
    const deps = makeDeps(cwd, homeDir);

    const code = await runRunCommand(baseArgs(cwd), deps);

    expect(code).toBe(0);
    const loggedOptions = deps.query.mock.calls[0][0] as { prompt: RunQueryPrompt };
    expect(claudeQueryPromptText(loggedOptions.prompt)).toBe('one-line brief');
    const finalLine = logs.at(-1) ?? '';
    const logPath = (finalLine.match(/log (\S+) sessionId/) ?? [])[1] ?? '';
    expect(logPath).toContain(path.join(homeDir, 'runs'));
    const lines = readJsonLines(logPath);
    expect(lines.map((line) => line.t)).toEqual(['text', 'tool', 'result', 'end']);
    for (const line of lines) {
      expect(line.ts).toMatch(ISO_TS);
    }
    expect(lines[0]).toMatchObject({ t: 'text', text: 'hello from the session' });
    expect(lines[1]).toMatchObject({ t: 'tool', name: 'Read' });
    expect(lines[2]).toMatchObject({ t: 'result', sessionId: 'ses_1', subtype: 'success' });
    expect(lines[3]).toMatchObject({ t: 'end', sessionId: 'ses_1' });
  });

  it('writes meta.json with the run record fields incl tools', async () => {
    const cwd = makeDir('agent-deck-run-cwd-');
    const homeDir = makeDir('agent-deck-run-home-');
    const deps = makeDeps(cwd, homeDir);

    expect(await runRunCommand(baseArgs(cwd), deps)).toBe(0);

    const runDirs = fs.readdirSync(path.join(homeDir, 'runs'));
    expect(runDirs).toHaveLength(1);
    const meta = JSON.parse(
      fs.readFileSync(path.join(homeDir, 'runs', runDirs[0], 'meta.json'), 'utf8'),
    ) as RunMeta;
    expect(meta.runId).toBe(runDirs[0]);
    expect(meta).toMatchObject({
      deck: DECK.id,
      client: 'claude',
      tools: 'readonly',
      cwd,
      state: 'ended',
      sessionId: 'ses_1',
    });
    expect(meta.pid).toBe(process.pid);
    expect(meta.startedAt).toMatch(ISO_TS);
  });

  it('passes --resume through to query() and keeps the session id under a new log', async () => {
    const cwd = makeDir('agent-deck-run-cwd-');
    const homeDir = makeDir('agent-deck-run-home-');
    const first = makeDeps(cwd, homeDir, successMessages('ses_resume'));
    expect(await runRunCommand(baseArgs(cwd), first)).toBe(0);
    const firstLog = (logs.at(-1)?.match(/log (\S+) sessionId/) ?? [])[1] ?? '';

    logs = [];
    const second = makeDeps(cwd, homeDir, successMessages('ses_resume'));
    const code = await runRunCommand(baseArgs(cwd, ['--resume', 'ses_resume']), second);

    expect(code).toBe(0);
    const params = second.query.mock.calls[0][0] as { options: { resume?: string } };
    expect(params.options.resume).toBe('ses_resume');
    const secondLog = (logs.at(-1)?.match(/log (\S+) sessionId/) ?? [])[1] ?? '';
    expect(secondLog).not.toBe(firstLog);
    const lines = readJsonLines(secondLog);
    expect(lines.at(-1)).toMatchObject({ t: 'end', sessionId: 'ses_resume' });
  });

  it('an unknown --client exits non-zero without calling query()', async () => {
    const cwd = makeDir('agent-deck-run-cwd-');
    const homeDir = makeDir('agent-deck-run-home-');
    const deps = makeDeps(cwd, homeDir);

    const code = await runRunCommand(
      ['planner', '--client', 'clippy', '--cwd', cwd, '--prompt', 'brief'],
      deps,
    );

    expect(code).not.toBe(0);
    expect(deps.query).not.toHaveBeenCalled();
    expect(errors.join('\n')).toMatch(/must be one of/);
  });

  it('deck mismatch exits non-zero before any query() call', async () => {
    const cwd = makeDir('agent-deck-run-cwd-');
    const homeDir = makeDir('agent-deck-run-home-');
    const deps = makeDeps(cwd, homeDir, successMessages(), {
      ...matchingPlan(cwd),
      deckId: 'deck-other',
      deckName: 'other',
    });

    const code = await runRunCommand(baseArgs(cwd), deps);

    expect(code).not.toBe(0);
    expect(deps.query).not.toHaveBeenCalled();
    expect(errors.join('\n')).toMatch(/mis-bound/);
  });

  it('missing assignment exits non-zero before any query() call', async () => {
    const cwd = makeDir('agent-deck-run-cwd-');
    const homeDir = makeDir('agent-deck-run-home-');
    const deps = makeDeps(cwd, homeDir, successMessages(), {
      workspaceRoot: cwd,
      mcpUrl: 'http://127.0.0.1:1110/mcp',
      headers: [],
      unassigned: true,
    });

    const code = await runRunCommand(baseArgs(cwd), deps);

    expect(code).not.toBe(0);
    expect(deps.query).not.toHaveBeenCalled();
    expect(errors.join('\n')).toMatch(/No deck assigned/);
  });

  it(
    'unpinned quest launch: default and approved-worker decks start, pins win, unauthorized fails closed',
    { timeout: 30_000 },
    async () => {
    const LEADER = { id: 'deck-leader', name: 'leader' };
    const OTHER = { id: 'deck-other', name: 'other' };
    const decks = [LEADER, DECK, OTHER];
    const homeDir = makeDir('agent-deck-run-home-');
    // Owner-configured authorization in the run home: leader is the default
    // deck and planner is approved as a worker deck for leader (NOT-1347).
    fs.writeFileSync(
      path.join(homeDir, 'default-deck.json'),
      `${JSON.stringify({
        version: 1,
        deckId: LEADER.id,
        deckName: LEADER.name,
        updatedAt: new Date().toISOString(),
      })}\n`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(homeDir, 'worker-decks.json'),
      `${JSON.stringify({
        version: 1,
        approvals: { [LEADER.id]: [DECK.id] },
        updatedAt: new Date().toISOString(),
      })}\n`,
      'utf8',
    );

    const unassignedPlan = (cwd: string): McpLaunchPlan => ({
      workspaceRoot: cwd,
      mcpUrl: 'http://127.0.0.1:1110/mcp',
      headers: [],
      unassigned: true,
    });
    const pinnedPlan = (cwd: string, deck: { id: string; name: string }): McpLaunchPlan => ({
      workspaceRoot: cwd,
      mcpUrl: 'http://127.0.0.1:1110/mcp',
      deckId: deck.id,
      deckName: deck.name,
      headers: [],
    });
    const questDeps = (cwd: string, plan: McpLaunchPlan) => {
      const deps = makeDeps(cwd, homeDir, successMessages(), plan);
      deps.resolveDeck = vi.fn(async (ref: string) =>
        decks.find((deck) => deck.name === ref || deck.id === ref) ?? null,
      );
      return deps;
    };
    const questArgs = (cwd: string, deckName: string): string[] => [
      deckName,
      '--client',
      'claude',
      '--cwd',
      cwd,
      '--prompt',
      'quest brief',
      '--tools',
      'edit',
      '--detach',
    ];
    const launchDeckHeader = (deps: ReturnType<typeof questDeps>): string | undefined => {
      const params = deps.query.mock.calls.at(-1)?.[0] as
        | { options?: { mcpServers?: Record<string, { headers?: Record<string, string> }> } }
        | undefined;
      return params?.options?.mcpServers?.['agent-deck']?.headers?.['x-agent-deck-deck-id'];
    };
    // Detached-starter seam (NOT-401): the starter validates, allocates the
    // run record, and "spawns" the child through spawnFn. This fake spawn
    // runs the exact child argument list back through runRunCommand
    // in-process with fresh fake deps whose binding is re-derived from the
    // cwd pin file — so the child re-parses its args and re-validates the
    // deck binding (the NOT-1347 authorization included) before executing
    // with its own query(). The real built-CLI starter+child segment below
    // then drives the same quest command through actual processes.
    type ChildRun = {
      childArgs: string[];
      deps: ReturnType<typeof questDeps>;
      done: Promise<number>;
    };
    const childRuns: ChildRun[] = [];
    let nextChildPid = 9100;
    function detachedStarter(cwd: string, plan: McpLaunchPlan) {
      const starterDeps = questDeps(cwd, plan);
      const spawnFn = vi.fn((command: string, spawnArgs: string[], _options: SpawnOptions) => {
        void command;
        void _options;
        const childDeps = questDeps(cwd, plan);
        // The child re-derives its binding from the cwd pin file itself —
        // not from the starter's captured plan — exactly as a fresh process
        // reading the folder would, then re-validates authorization.
        childDeps.resolveLaunchPlan = vi.fn(async () => {
          const assignment = await readAssignment(cwd);
          return assignment
            ? pinnedPlan(cwd, { id: assignment.deckId, name: assignment.deckName })
            : unassignedPlan(cwd);
        }) as unknown as RunDeps['resolveLaunchPlan'];
        const childArgs = spawnArgs.slice(2);
        const done = runRunCommand(childArgs, childDeps);
        childRuns.push({ childArgs, deps: childDeps, done });
        const child = new EventEmitter() as EventEmitter & {
          pid: number;
          unref: ReturnType<typeof vi.fn>;
        };
        child.pid = nextChildPid;
        nextChildPid += 1;
        child.unref = vi.fn();
        return child as unknown as ChildProcess;
      });
      const deps: DetachedStarterDeps = {
        ...starterDeps,
        spawnFn,
        cliEntry: '/fake/agent-deck.js',
      };
      return { deps, spawnFn, query: starterDeps.query };
    }

    async function launchDetached(cwd: string, plan: McpLaunchPlan, deckName: string) {
      const starter = detachedStarter(cwd, plan);
      const before = childRuns.length;
      const code = await runRunCommand(questArgs(cwd, deckName), starter.deps);
      const child = childRuns.length > before ? childRuns[before] : undefined;
      return {
        code,
        starter,
        child,
        childCode: child ? await child.done : undefined,
      };
    }

    function parseDetachedLine(): { runId: string; pid: number; logPath: string } {
      const match = /run (\S+) detached: pid (\d+) log (\S+)/.exec(logs.join('\n'));
      expect(match, `detached starter line in: ${logs.join('\n')}`).toBeTruthy();
      const [, runId, pid, logPath] = match as unknown as [string, string, string, string];
      return { runId, pid: Number(pid), logPath };
    }

    async function expectDetachedStart(
      cwd: string,
      plan: McpLaunchPlan,
      deck: { id: string; name: string },
    ): Promise<{ meta: RunMeta; child: ChildRun }> {
      logs = [];
      errors = [];
      const { code, starter, child, childCode } = await launchDetached(cwd, plan, deck.name);
      expect(code, `starter errors: ${errors.join('\n')}`).toBe(0);
      // The starter only validates and spawns; the child is what executes.
      expect(starter.query).not.toHaveBeenCalled();
      expect(starter.spawnFn).toHaveBeenCalledTimes(1);
      const [command, spawnArgs, spawnOpts] = starter.spawnFn.mock.calls[0] as unknown as [
        string,
        string[],
        SpawnOptions & { detached?: boolean; stdio?: unknown },
      ];
      expect(command).toBe(process.execPath);
      expect(spawnArgs[0]).toBe('/fake/agent-deck.js');
      expect(spawnArgs[1]).toBe('run');
      expect(spawnArgs).not.toContain('--detach');
      expect(spawnOpts.detached).toBe(true);
      expect(Array.isArray(spawnOpts.stdio) ? spawnOpts.stdio[0] : undefined).toBe('ignore');
      expect(child).toBeTruthy();
      expect(childCode).toBe(0);
      const childRun = child as ChildRun;
      // Child argument construction: deck first, --tools edit preserved,
      // allocated --log and --_run-id appended by the starter.
      const childArgs = childRun.childArgs;
      expect(childArgs[0]).toBe(deck.name);
      expect(childArgs[childArgs.indexOf('--tools') + 1]).toBe('edit');
      const { runId, logPath } = parseDetachedLine();
      expect(childArgs[childArgs.indexOf('--_run-id') + 1]).toBe(runId);
      expect(childArgs[childArgs.indexOf('--log') + 1]).toBe(logPath);
      expect(logPath).toContain(path.join(homeDir, 'runs', runId));
      // The child's own (re-validated) execution is the accepted run.
      expect(childRun.deps.query).toHaveBeenCalledTimes(1);
      const meta = JSON.parse(
        fs.readFileSync(path.join(path.dirname(logPath), 'meta.json'), 'utf8'),
      ) as RunMeta;
      expect(meta).toMatchObject({ runId, deck: deck.id, state: 'ended' });
      return { meta, child: childRun };
    }

    async function expectDetachedRefusal(
      cwd: string,
      plan: McpLaunchPlan,
      deckName: string,
      pattern: RegExp,
    ): Promise<void> {
      logs = [];
      errors = [];
      const before = childRuns.length;
      const { code, starter } = await launchDetached(cwd, plan, deckName);
      expect(code).not.toBe(0);
      // Refused by the starter's validation — before any child is spawned.
      expect(starter.spawnFn).not.toHaveBeenCalled();
      expect(starter.query).not.toHaveBeenCalled();
      expect(childRuns).toHaveLength(before);
      expect(errors.join('\n')).toMatch(pattern);
    }

    // An existing pin takes precedence: a matching request starts on the
    // pinned deck through the detached starter and child...
    const pinnedCwd = makeDir('agent-deck-run-cwd-');
    await writeAssignment(pinnedCwd, { deckId: LEADER.id, deckName: LEADER.name });
    const pinPath = path.join(pinnedCwd, '.agent-deck', 'use.json');
    const pinBefore = fs.readFileSync(pinPath, 'utf8');
    const matching = await expectDetachedStart(pinnedCwd, pinnedPlan(pinnedCwd, LEADER), LEADER);
    expect(matching.meta.deck).toBe(LEADER.id);
    expect(fs.readFileSync(pinPath, 'utf8')).toBe(pinBefore);

    // ...and a conflicting request refuses before spawning, even when the
    // requested deck is an approved worker deck for the default.
    await expectDetachedRefusal(pinnedCwd, pinnedPlan(pinnedCwd, LEADER), DECK.name, /is bound to|mis-bound/);
    expect(fs.readFileSync(pinPath, 'utf8')).toBe(pinBefore);

    // Unpinned folder, a deck that is neither the default nor an approved
    // worker for it: the supplied name alone establishes no trust.
    const cwd = makeDir('agent-deck-run-cwd-');
    await expectDetachedRefusal(cwd, unassignedPlan(cwd), OTHER.name, /No deck assigned/);

    // Unpinned folder: the default deck (leader) and its approved worker
    // deck (planner) each start a run bound to the requested deck through
    // the launch header, without any pin being written.
    for (const deck of [LEADER, DECK]) {
      const started = await expectDetachedStart(cwd, unassignedPlan(cwd), deck);
      expect(launchDeckHeader(started.child.deps)).toBe(deck.id);
      expect(fs.existsSync(path.join(cwd, '.agent-deck', 'use.json'))).toBe(false);
    }

    // Real detached processes (built CLI, AGENT_DECK_RUN_FAKE seam): the
    // quest-admission command shape — `run <deck> --client claude --cwd …
    // --prompt … --tools edit --detach` — drives a real starter process
    // that spawns a real detached child, which re-validates the unpinned
    // authorization from the home files and binds its MCP session through
    // the launch header recorded by the fake client. No pin is written.
    assertFreshBuild(CLI_PACKAGE);
    const realChildPids: number[] = [];
    async function runRealStarter(
      deck: { id: string; name: string },
      targetCwd: string,
    ): Promise<{ code: number | null; stdout: string; stderr: string; recordPath: string }> {
      const recordPath = path.join(homeDir, `recorded-${deck.name}.json`);
      const behaviorPath = path.join(homeDir, `fake-${deck.name}.json`);
      fs.writeFileSync(
        behaviorPath,
        `${JSON.stringify({
          deckId: deck.id,
          deckName: deck.name,
          mode: 'success',
          sessionId: `ses_real_${deck.name}`,
          recordOptionsPath: recordPath,
        })}\n`,
        'utf8',
      );
      const env = sanitizeSpawnEnv({
        ...process.env,
        AGENT_DECK_HOME: homeDir,
        AGENT_DECK_RUN_FAKE: behaviorPath,
        AGENT_DECK_SECRET_STORE: 'memory',
        AGENT_DECK_NO_UPDATE_CHECK: '1',
      });
      const starter = spawn(
        process.execPath,
        [
          CLI_ENTRY,
          'run',
          deck.name,
          '--client',
          'claude',
          '--cwd',
          targetCwd,
          '--prompt',
          'quest brief',
          '--tools',
          'edit',
          '--detach',
        ],
        { env, stdio: ['ignore', 'pipe', 'pipe'] },
      );
      let stdout = '';
      let stderr = '';
      starter.stdout?.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
      });
      starter.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });
      const code = await new Promise<number | null>((resolve) => {
        starter.on('close', (closeCode) => resolve(closeCode));
      });
      return { code, stdout, stderr, recordPath };
    }
    try {
      for (const deck of [LEADER, DECK]) {
        const { code, stdout, stderr, recordPath } = await runRealStarter(deck, cwd);
        expect(code, `real starter stderr: ${stderr}`).toBe(0);
        const match = /run (\S+) detached: pid (\d+) log (\S+)/.exec(stdout);
        expect(match, `real starter stdout: ${stdout}`).toBeTruthy();
        const [, runId, pidText, logPath] = match as unknown as [string, string, string, string];
        realChildPids.push(Number(pidText));
        const settled = await waitUntil(() => {
          try {
            const lines = fs
              .readFileSync(logPath, 'utf8')
              .split('\n')
              .filter((line) => line.trim().length > 0)
              .map((line) => JSON.parse(line) as Record<string, unknown>);
            const meta = JSON.parse(
              fs.readFileSync(path.join(path.dirname(logPath), 'meta.json'), 'utf8'),
            ) as RunMeta;
            return lines.some((line) => line.t === 'end') && meta.state === 'ended';
          } catch {
            return false;
          }
        }, 10_000);
        expect(settled, `real detached child for ${deck.name} never ended`).toBe(true);
        const meta = JSON.parse(
          fs.readFileSync(path.join(path.dirname(logPath), 'meta.json'), 'utf8'),
        ) as RunMeta;
        expect(meta).toMatchObject({ runId, deck: deck.id, state: 'ended', tools: 'edit' });
        const recorded = JSON.parse(fs.readFileSync(recordPath, 'utf8')) as {
          options: {
            mcpServers?: Record<string, { headers?: Record<string, string> }>;
          };
        };
        expect(
          recorded.options.mcpServers?.['agent-deck']?.headers?.['x-agent-deck-deck-id'],
        ).toBe(deck.id);
        expect(fs.existsSync(path.join(cwd, '.agent-deck', 'use.json'))).toBe(false);
      }

      // Real starter, pinned folder: a conflicting approved-worker request
      // refuses before any child is spawned (no run record allocated).
      const runsDir = path.join(homeDir, 'runs');
      const runsBefore = fs.existsSync(runsDir) ? fs.readdirSync(runsDir).length : 0;
      const refused = await runRealStarter(DECK, pinnedCwd);
      expect(refused.code).not.toBe(0);
      expect(refused.stderr).toMatch(/is bound to|mis-bound/);
      expect(fs.existsSync(runsDir) ? fs.readdirSync(runsDir).length : 0).toBe(runsBefore);
      expect(fs.readFileSync(pinPath, 'utf8')).toBe(pinBefore);
    } finally {
      for (const pid of realChildPids) {
        if (isAlive(pid)) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            // Already gone.
          }
        }
      }
    }
    },
  );

  it('unknown deck exits non-zero before any query() call', async () => {
    const cwd = makeDir('agent-deck-run-cwd-');
    const homeDir = makeDir('agent-deck-run-home-');
    const deps = makeDeps(cwd, homeDir);

    const code = await runRunCommand(baseArgs(cwd).map((arg) => (arg === 'planner' ? 'nope' : arg)), deps);

    expect(code).not.toBe(0);
    expect(deps.query).not.toHaveBeenCalled();
    expect(errors.join('\n')).toMatch(/Deck not found/);
  });

  it('a query() failure writes an error line, marks meta error, and exits non-zero', async () => {
    const cwd = makeDir('agent-deck-run-cwd-');
    const homeDir = makeDir('agent-deck-run-home-');
    const deps = makeDeps(cwd, homeDir, new Error('boom happened'));

    const code = await runRunCommand(baseArgs(cwd), deps);

    expect(code).not.toBe(0);
    const finalLine = logs.at(-1) ?? '';
    const logPath = (finalLine.match(/log (\S+) sessionId/) ?? [])[1] ?? '';
    const lines = readJsonLines(logPath);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ t: 'error', message: 'boom happened', sessionId: null });
    expect(lines[0].ts).toMatch(ISO_TS);
    const meta = JSON.parse(
      fs.readFileSync(path.join(path.dirname(logPath), 'meta.json'), 'utf8'),
    ) as RunMeta;
    expect(meta.state).toBe('error');
    expect(finalLine).toContain('sessionId unknown');
  });

  it('a non-success result still writes end but exits non-zero', async () => {
    const cwd = makeDir('agent-deck-run-cwd-');
    const homeDir = makeDir('agent-deck-run-home-');
    const deps = makeDeps(cwd, homeDir, [
      { type: 'result', subtype: 'error_max_turns', session_id: 'ses_2' },
    ]);

    const code = await runRunCommand(baseArgs(cwd), deps);

    expect(code).not.toBe(0);
    const logPath = (logs.at(-1)?.match(/log (\S+) sessionId/) ?? [])[1] ?? '';
    const lines = readJsonLines(logPath);
    expect(lines.map((line) => line.t)).toEqual(['result', 'end']);
    expect(lines[0]).toMatchObject({ subtype: 'error_max_turns', sessionId: 'ses_2' });
    expect(lines[1]).toMatchObject({ t: 'end', sessionId: 'ses_2' });
  });

  it('does not rewrite the existing .agent-deck/use.json in --cwd', async () => {
    const cwd = makeDir('agent-deck-run-cwd-');
    const homeDir = makeDir('agent-deck-run-home-');
    await writeAssignment(cwd, { deckId: DECK.id, deckName: DECK.name });
    const usePath = path.join(cwd, '.agent-deck', 'use.json');
    const before = fs.readFileSync(usePath, 'utf8');
    const { query } = fakeQuery(successMessages());
    const deps: RunDeps = {
      query,
      createAdapter: (client) => ({
        ...createRunAdapter(client, { claude: { query } }),
        profileEnforcement: () => ({ ok: true as const }),
      }),
      resolveDeck: async () => ({ ...DECK }),
      resolveLaunchPlan: resolveMcpLaunchPlan,
      claudeProbe: async () => ({ ok: true }),
      homeDir,
    };

    expect(await runRunCommand(baseArgs(cwd), deps)).toBe(0);

    expect(fs.readFileSync(usePath, 'utf8')).toBe(before);
  });

  it('reads the brief from --prompt-file and honors --log with meta.json next to it', async () => {
    const cwd = makeDir('agent-deck-run-cwd-');
    const homeDir = makeDir('agent-deck-run-home-');
    const promptFile = path.join(cwd, 'brief.md');
    fs.writeFileSync(promptFile, 'file brief text');
    const logPath = path.join(homeDir, 'custom', 'session.jsonl');
    const deps = makeDeps(cwd, homeDir);

    const code = await runRunCommand(
      ['planner', '--client', 'claude', '--cwd', cwd, '--prompt-file', promptFile, '--log', logPath],
      deps,
    );

    expect(code).toBe(0);
    const params = deps.query.mock.calls[0][0] as { prompt: RunQueryPrompt };
    expect(claudeQueryPromptText(params.prompt)).toBe('file brief text');
    expect(fs.existsSync(logPath)).toBe(true);
    const meta = JSON.parse(
      fs.readFileSync(path.join(homeDir, 'custom', 'meta.json'), 'utf8'),
    ) as RunMeta;
    expect(meta.state).toBe('ended');
  });

  it.each([
    ['missing brief', ['planner', '--client', 'claude', '--cwd', 'X']],
    ['both briefs', ['planner', '--client', 'claude', '--cwd', 'X', '--prompt', 'a', '--prompt-file', 'b']],
    ['missing client', ['planner', '--cwd', 'X', '--prompt', 'a']],
    ['missing cwd', ['planner', '--client', 'claude', '--prompt', 'a']],
    ['missing deck', ['--client', 'claude', '--cwd', 'X', '--prompt', 'a']],
  ])('invalid args (%s) exit non-zero before any query() call', async (_label, template) => {
    const cwd = makeDir('agent-deck-run-cwd-');
    const homeDir = makeDir('agent-deck-run-home-');
    const deps = makeDeps(cwd, homeDir);

    const code = await runRunCommand(template.map((arg) => (arg === 'X' ? cwd : arg)), deps);

    expect(code).not.toBe(0);
    expect(deps.query).not.toHaveBeenCalled();
  });

  it('final stdout line prints the log path and session id', async () => {
    const cwd = makeDir('agent-deck-run-cwd-');
    const homeDir = makeDir('agent-deck-run-home-');
    const deps = makeDeps(cwd, homeDir, successMessages('ses_final'));

    expect(await runRunCommand(baseArgs(cwd), deps)).toBe(0);

    expect(logs.at(-1)).toMatch(/log \S+\.jsonl sessionId ses_final/);
  });

  it('run --help lists the flags via the top-level CLI', async () => {
    const code = await runCli(['node', 'agent-deck', 'run', '--help']);

    expect(code).toBe(0);
    expect(logs.join('\n')).toContain('--tools readonly|edit');
    expect(logs.join('\n')).toContain('--resume');
  });

  it('unknown-command suggestions know about run', () => {
    expect(suggestTopLevelCommand('urn')).toBe('run');
  });
});
