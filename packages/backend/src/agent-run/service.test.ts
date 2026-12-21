import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  appendRunDenial,
  appendRunLogLine,
  createAgentRunService,
  createCodexAdapter,
  createCursorAdapter,
  createRunAdapter,
  findRunMetaByTokenHash,
  hashRunToken,
  listRunWakes,
  metaPathForLog,
  readRunMeta,
  runPaths,
  runTokenPointerPath,
  RUN_SUPPORTED_CLIENTS,
  RunnerPreSubmitError,
  writeRunMeta,
  type AdapterStartArgs,
  type AgentRunRequest,
  type AgentRunServiceDeps,
  type ClientAdapter,
  type NormalizedEvent,
  type RunClient,
  type RunMeta,
  type RunQueryFn,
  type RunnerExecutorTransport,
  type RunnerGrantProvider,
  type RunnerRunSnapshot,
  type RunnerRunState,
  type RunnerSubmitTransport,
  createRunnerExecutorFromEnv,
  createSubmitRunnerExecutor,
} from './index';
import { createFixtureTransport } from './runner-submit/fixture';
import { backendAgentRunDeps } from '../agent-run-api/host';
import { createStoreRunnerGrantProvider } from '../agent-run-api/runner-grant';
import { ClientGrantStore } from '../auth/client-grants';
import { buildCursorArgv } from './cursor';
import { buildMuseArgv } from './muse';
import { collectRunStatus } from './records';

const ISO_TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const DECK = { id: 'deck-api', name: 'api' };
const DEAD_PID = 2147483647;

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

type FixtureScript = {
  events?: NormalizedEvent[];
  /** Thrown after the scripted events, like a crashed client process. */
  fail?: Error;
  /** Holds the stream open after the first event until resolved. */
  hold?: Promise<void>;
  preflightRemedy?: string;
  planRemedy?: string;
  enforcementRemedy?: string;
};

type FixtureAdapter = ClientAdapter & { starts: AdapterStartArgs[] };

/** In-memory adapter: no process, no model. */
function fixtureAdapter(client: RunClient, script: FixtureScript): FixtureAdapter {
  const starts: AdapterStartArgs[] = [];
  return {
    id: client,
    starts,
    async preflight() {
      return script.preflightRemedy ? { ok: false, remedy: script.preflightRemedy } : { ok: true };
    },
    planStart() {
      return script.planRemedy
        ? { ok: false, remedy: script.planRemedy }
        : { ok: true, trustOverride: false };
    },
    profileEnforcement() {
      return script.enforcementRemedy ? { ok: false, remedy: script.enforcementRemedy } : { ok: true };
    },
    async *start(args) {
      starts.push(args);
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

function successEvents(sessionId = 'ses_1'): NormalizedEvent[] {
  return [
    { kind: 'text', text: '◆ api · 1 MCP · 0 keys · 2 playbooks', sessionId },
    { kind: 'tool', name: 'Read', sessionId },
    { kind: 'notice', message: 'heads up', sessionId },
    { kind: 'result', subtype: 'success', result: 'done', sessionId },
  ];
}

function makeService(
  homeDir: string,
  adapter: FixtureAdapter,
  overrides: Partial<AgentRunServiceDeps> = {},
) {
  const createAdapter = vi.fn(() => adapter);
  const service = createAgentRunService({
    homeDir,
    resolveDeck: async (ref) => (ref === DECK.name || ref === DECK.id ? { ...DECK } : null),
    resolveDeckBinding: async () => ({ deckId: DECK.id, deckName: DECK.name }),
    claudeProbe: async () => ({ ok: true }),
    createAdapter,
    ...overrides,
  });
  return { service, createAdapter };
}

function request(cwd: string, extra: Partial<AgentRunRequest> = {}): AgentRunRequest {
  return { deckRef: 'api', client: 'codex', cwd, prompt: 'brief', tools: 'readonly', ...extra };
}

function readJsonl(file: string): Array<Record<string, unknown>> {
  return fs
    .readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe('agent run service through injected adapters (NOT-479)', () => {
  it('starts a run and writes the canonical JSONL log and meta.json', async () => {
    const home = makeDir('ad-svc-home-');
    const cwd = makeDir('ad-svc-cwd-');
    const adapter = fixtureAdapter('codex', { events: successEvents() });
    const { service, createAdapter } = makeService(home, adapter);

    const outcome = await service.start(request(cwd));

    expect(createAdapter).toHaveBeenCalledWith('codex');
    expect(adapter.starts).toEqual([
      {
        cwd,
        prompt: 'brief',
        tools: 'readonly',
        runToken: expect.stringMatching(/^[0-9a-f]{64}$/),
        scratchDir: expect.stringContaining('agent-deck-run-'),
      },
    ]);
    if (outcome.kind !== 'finished') throw new Error(outcome.message);
    expect(outcome).toMatchObject({
      state: 'ended',
      sessionId: 'ses_1',
      receiptMismatch: null,
      failure: null,
      logPath: path.join(home, 'runs', outcome.runId, 'run.jsonl'),
      metaPath: path.join(home, 'runs', outcome.runId, 'meta.json'),
    });

    const lines = readJsonl(outcome.logPath);
    expect(lines.map((line) => Object.keys(line))).toEqual([
      ['t', 'ts', 'text'],
      ['t', 'ts', 'name'],
      ['t', 'ts', 'message', 'sessionId'],
      ['t', 'ts', 'sessionId', 'subtype', 'result'],
      ['t', 'ts', 'sessionId'],
    ]);
    for (const line of lines) {
      expect(line.ts).toMatch(ISO_TS);
    }
    expect(lines.map(({ ts: _ts, ...rest }) => rest)).toEqual([
      { t: 'text', text: '◆ api · 1 MCP · 0 keys · 2 playbooks' },
      { t: 'tool', name: 'Read' },
      { t: 'notice', message: 'heads up', sessionId: 'ses_1' },
      { t: 'result', sessionId: 'ses_1', subtype: 'success', result: 'done' },
      { t: 'end', sessionId: 'ses_1' },
    ]);

    const meta = JSON.parse(fs.readFileSync(outcome.metaPath, 'utf8')) as RunMeta;
    expect(Object.keys(meta)).toEqual([
      'runId', 'deck', 'deckName', 'client', 'tools', 'cwd', 'canonicalCwd', 'pid', 'startedAt', 'state', 'runTokenHash', 'scratchDir', 'sessionId', 'scratchRemoved',
    ]);
    expect(meta.runTokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(meta).toMatchObject({
      runId: outcome.runId,
      deck: DECK.id,
      client: 'codex',
      tools: 'readonly',
      cwd,
      canonicalCwd: fs.realpathSync(cwd),
      pid: process.pid,
      state: 'ended',
      sessionId: 'ses_1',
    });
  });

  it('observes a running run, then its terminal status and ordered events', async () => {
    const home = makeDir('ad-svc-home-');
    const cwd = makeDir('ad-svc-cwd-');
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const adapter = fixtureAdapter('claude', { events: successEvents('ses_obs'), hold });
    const { service } = makeService(home, adapter);

    const pending = service.start(request(cwd, { client: 'claude' }));
    await vi.waitFor(() => {
      expect(service.list(10)).toHaveLength(1);
      expect(service.events(service.list(10)[0].runId)?.events).toHaveLength(1);
    });
    const runId = service.list(10)[0].runId;
    const running = service.status(runId);
    expect(running.found && running.info).toMatchObject({
      runId,
      deck: DECK.id,
      client: 'claude',
      state: 'running',
      sessionId: 'ses_obs',
    });

    release();
    const outcome = await pending;
    expect(outcome).toMatchObject({ kind: 'finished', runId, state: 'ended' });
    const ended = service.status(runId);
    expect(ended.found && ended.info.state).toBe('ended');
    expect(service.events(runId)?.events.map((entry) => entry.event.t)).toEqual([
      'text', 'tool', 'notice', 'result', 'end',
    ]);
    expect(service.events('run-unknown')).toBeNull();
    expect(service.status('run-unknown')).toEqual({ found: false });
  });

  it('resumes a session as a new run that starts from the given session id', async () => {
    const home = makeDir('ad-svc-home-');
    const cwd = makeDir('ad-svc-cwd-');
    const adapter = fixtureAdapter('muse', {
      events: [{ kind: 'result', subtype: 'success', result: 'again' }],
    });
    const { service } = makeService(home, adapter);

    const outcome = await service.start(
      request(cwd, { client: 'muse', tools: 'edit', resumeId: 'ses_prev' }),
    );

    expect(adapter.starts).toEqual([
      {
        cwd,
        prompt: 'brief',
        tools: 'edit',
        resumeId: 'ses_prev',
        runToken: expect.stringMatching(/^[0-9a-f]{64}$/),
        scratchDir: expect.stringContaining('agent-deck-run-'),
      },
    ]);
    if (outcome.kind !== 'finished') throw new Error(outcome.message);
    expect(outcome).toMatchObject({ state: 'ended', sessionId: 'ses_prev' });
    const lines = readJsonl(outcome.logPath);
    expect(lines.map((line) => [line.t, line.sessionId])).toEqual([
      ['result', 'ses_prev'],
      ['end', 'ses_prev'],
    ]);
    const meta = JSON.parse(fs.readFileSync(outcome.metaPath, 'utf8')) as RunMeta;
    expect(meta).toMatchObject({ state: 'ended', tools: 'edit', sessionId: 'ses_prev' });
  });

  it('terminates in error when the client fails, ends without a result, or names another deck', async () => {
    const home = makeDir('ad-svc-home-');
    const cwd = makeDir('ad-svc-cwd-');

    const crashed = await makeService(
      home,
      fixtureAdapter('cursor', {
        events: [{ kind: 'text', text: 'partial', sessionId: 'ses_c' }],
        fail: new Error('cursor-agent exited with code 1'),
      }),
    ).service.start(request(cwd, { client: 'cursor' }));
    if (crashed.kind !== 'finished') throw new Error(crashed.message);
    expect(crashed).toMatchObject({
      state: 'error',
      sessionId: 'ses_c',
      failure: 'cursor-agent exited with code 1',
    });
    const crashLines = readJsonl(crashed.logPath);
    expect(crashLines.at(-1)).toMatchObject({
      t: 'error',
      message: 'cursor-agent exited with code 1',
      sessionId: 'ses_c',
    });
    expect(crashLines.some((line) => line.t === 'end')).toBe(false);

    const noResult = await makeService(
      home,
      fixtureAdapter('codex', { events: [{ kind: 'text', text: 'hi' }] }),
    ).service.start(request(cwd));
    expect(noResult).toMatchObject({ kind: 'finished', state: 'error', failure: null });

    const misbound = await makeService(
      home,
      fixtureAdapter('codex', {
        events: [
          { kind: 'text', text: '◆ other' },
          { kind: 'text', text: ' · 1 MCP' },
          { kind: 'result', subtype: 'success', result: 'ok' },
        ],
      }),
    ).service.start(request(cwd));
    expect(misbound).toMatchObject({ kind: 'finished', state: 'error', receiptMismatch: 'other' });
  });

  it('reports a running record whose process is gone as died', () => {
    const home = makeDir('ad-svc-home-');
    const { service } = makeService(home, fixtureAdapter('codex', {}));
    const { runId, metaPath, logPath } = service.allocate();
    expect(logPath).toBe(path.join(home, 'runs', runId, 'run.jsonl'));
    fs.mkdirSync(path.dirname(metaPath), { recursive: true });
    writeRunMeta(metaPath, {
      runId,
      deck: DECK.id,
      client: 'codex',
      tools: 'readonly',
      cwd: home,
      pid: DEAD_PID,
      startedAt: new Date().toISOString(),
      state: 'running',
    });
    const status = service.status(runId);
    expect(status.found && status.info.state).toBe('died');
  });
});

describe('agent run service fail-closed gates (NOT-479)', () => {
  it('rejects an unbound or mis-bound folder before any adapter or record', async () => {
    const home = makeDir('ad-svc-home-');
    const cwd = makeDir('ad-svc-cwd-');
    const adapter = fixtureAdapter('codex', { events: successEvents() });

    const unbound = makeService(home, adapter, { resolveDeckBinding: async () => ({}) });
    expect(await unbound.service.start(request(cwd))).toEqual({
      kind: 'rejected',
      code: 'deck_unassigned',
      message: `No deck assigned in ${cwd}: run \`agent-deck use api\` there first, then retry. Refusing to start an unbound session.`,
    });

    const misbound = makeService(home, adapter, {
      resolveDeckBinding: async () => ({ deckId: 'deck-other', deckName: 'other' }),
    });
    const outcome = await misbound.service.start(request(cwd));
    expect(outcome.kind === 'rejected' && outcome.code).toBe('deck_mismatch');
    expect(outcome.kind === 'rejected' && outcome.message).toContain(
      `Folder ${cwd} is bound to "other" (deck-other), not "api".`,
    );

    expect(unbound.createAdapter).not.toHaveBeenCalled();
    expect(misbound.createAdapter).not.toHaveBeenCalled();
    expect(adapter.starts).toEqual([]);
    expect(fs.existsSync(path.join(home, 'runs'))).toBe(false);
  });

  it('rejects an unknown deck, empty brief, missing cwd, and a signed-out Claude client', async () => {
    const home = makeDir('ad-svc-home-');
    const cwd = makeDir('ad-svc-cwd-');
    const adapter = fixtureAdapter('claude', {});
    const { service } = makeService(home, adapter, {
      claudeProbe: async () => ({ ok: false, reason: 'not-signed-in' }),
    });

    expect(await service.validate(request(cwd, { deckRef: 'nope' }))).toEqual({
      ok: false,
      code: 'deck_not_found',
      error: 'Deck not found: nope',
    });
    expect(await service.validate(request(cwd, { prompt: '  ' }))).toMatchObject({
      ok: false,
      code: 'prompt_empty',
    });
    expect(await service.validate(request(path.join(cwd, 'missing')))).toMatchObject({
      ok: false,
      code: 'cwd_not_found',
    });
    expect(await service.validate(request(cwd, { client: 'claude' }))).toEqual({
      ok: false,
      code: 'client_unavailable',
      error:
        'Claude Code is not signed in. Run `claude auth login` to sign in with your own account, then retry.',
    });
    // The Claude probe guards claude runs only.
    expect(await service.validate(request(cwd))).toEqual({ ok: true, deck: DECK });
    expect(adapter.starts).toEqual([]);
  });

  it('returns adapter preflight and start-plan remedies without writing a record', async () => {
    const home = makeDir('ad-svc-home-');
    const cwd = makeDir('ad-svc-cwd-');

    const preflight = makeService(
      home,
      fixtureAdapter('cursor', { preflightRemedy: 'cursor-agent is not signed in' }),
    );
    expect(await preflight.service.start(request(cwd, { client: 'cursor' }))).toEqual({
      kind: 'rejected',
      code: 'client_unavailable',
      message: 'cursor-agent is not signed in',
    });

    // The shipped codex adapter behind injected process seams: a codex
    // resume no Agent Deck run started fails closed before anything spawns.
    const spawn = vi.fn();
    const codex = createCodexAdapter({
      probe: () => ({ code: 0, stdout: 'Logged in using ChatGPT', stderr: '' }),
      spawn,
      isGitRepo: () => true,
    });
    const { service } = makeService(home, Object.assign(codex, { starts: [] }));
    const outcome = await service.start(request(cwd, { tools: 'edit', resumeId: 'thread-1' }));
    expect(outcome.kind === 'rejected' && outcome.code).toBe('resume_unverified');
    expect(outcome.kind === 'rejected' && outcome.message).toContain(
      'Cannot resume codex session thread-1: no Agent Deck run on this host started it',
    );
    expect(spawn).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(home, 'runs'))).toBe(false);
  });

  it('launch returns once the record is written and settles completion at the terminal state', async () => {
    const home = makeDir('ad-svc-home-');
    const cwd = makeDir('ad-svc-cwd-');
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const adapter = fixtureAdapter('codex', { events: successEvents(), hold });
    const { service } = makeService(home, adapter);

    const launched = await service.launch(request(cwd));
    if (launched.kind !== 'launched') throw new Error(launched.message);
    const running = service.status(launched.runId);
    expect(running.found && running.info.state).toBe('running');

    release();
    const finished = await launched.completion;
    expect(finished).toMatchObject({ kind: 'finished', runId: launched.runId, state: 'ended' });

    const rejected = await service.launch(request(cwd, { deckRef: 'nope' }));
    expect(rejected).toMatchObject({ kind: 'rejected', code: 'deck_not_found' });
    expect(adapter.starts).toHaveLength(1);
  });

  it('builds the shipped adapter for every supported client by default', () => {
    for (const client of RUN_SUPPORTED_CLIENTS) {
      expect(createRunAdapter(client).id).toBe(client);
    }
  });
});

const THREAD = '019a0000-0000-7000-8000-00000000c0de';
const BYPASS = '--dangerously-bypass-approvals-and-sandbox';

type CodexCall = { argv: string[]; cwd: string };

/** The shipped codex adapter over a fake `codex` process that reports `thread`. */
function codexService(
  homeDir: string,
  overrides: Partial<AgentRunServiceDeps> = {},
  thread = THREAD,
): { service: ReturnType<typeof createAgentRunService>; calls: CodexCall[] } {
  const calls: CodexCall[] = [];
  const lines = [
    JSON.stringify({ type: 'thread.started', thread_id: thread }),
    JSON.stringify({
      type: 'item.completed',
      item: { id: 'item_0', type: 'agent_message', text: '◆ api · 1 MCP · 0 keys · 2 playbooks' },
    }),
    JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }),
  ];
  const codexDeps = {
    probe: () => ({ code: 0, stdout: '', stderr: 'Logged in using ChatGPT' }),
    isGitRepo: () => true,
    spawn: (_bin: string, argv: string[], opts: { cwd: string }) => {
      calls.push({ argv, cwd: opts.cwd });
      return {
        stdout: (async function* (): AsyncGenerator<string> {
          yield* lines;
        })(),
        wait: async () => ({ code: 0, stderrTail: '' }),
      };
    },
  };
  const service = createAgentRunService({
    homeDir,
    resolveDeck: async (ref) => (ref === DECK.name || ref === DECK.id ? { ...DECK } : null),
    resolveDeckBinding: async () => ({ deckId: DECK.id, deckName: DECK.name }),
    // The real codex adapter with the NOT-669 gate bypassed: provenance
    // tests exercise planStart/spawn, not the sibling-ticket mapping.
    createAdapter: (client) => ({ ...createRunAdapter(client, { codex: codexDeps }), profileEnforcement: () => ({ ok: true as const }) }),
    ...overrides,
  });
  return { service, calls };
}

/** The shipped claude adapter over a fake SDK `query()` reporting `session`. */
function claudeService(
  homeDir: string,
  overrides: Partial<AgentRunServiceDeps> = {},
  session = THREAD,
): { service: ReturnType<typeof createAgentRunService>; calls: { queries: number } } {
  const calls = { queries: 0 };
  const query: RunQueryFn = async function* () {
    calls.queries += 1;
    yield {
      type: 'assistant',
      session_id: session,
      message: { content: [{ type: 'text', text: '◆ api · 1 MCP · 0 keys · 2 playbooks' }] },
    };
    yield { type: 'result', subtype: 'success', session_id: session, result: 'done' };
  };
  const service = createAgentRunService({
    homeDir,
    resolveDeck: async (ref) => (ref === DECK.name || ref === DECK.id ? { ...DECK } : null),
    resolveDeckBinding: async () => ({ deckId: DECK.id, deckName: DECK.name }),
    claudeProbe: async () => ({ ok: true }),
    createAdapter: (client) => createRunAdapter(client, { claude: { query } }),
    ...overrides,
  });
  return { service, calls };
}

function runDirs(home: string): string[] {
  const root = path.join(home, 'runs');
  return fs.existsSync(root) ? fs.readdirSync(root).sort() : [];
}

function readMeta(metaPath: string): RunMeta {
  return JSON.parse(fs.readFileSync(metaPath, 'utf8')) as RunMeta;
}

async function startOrigin(
  service: ReturnType<typeof createAgentRunService>,
  cwd: string,
  tools: 'readonly' | 'edit',
) {
  const origin = await service.start(request(cwd, { tools }));
  if (origin.kind !== 'finished') throw new Error(origin.message);
  expect(origin).toMatchObject({ state: 'ended', sessionId: THREAD });
  return origin;
}

describe('codex resume provenance (NOT-484)', () => {
  it.each(['edit', 'readonly'] as const)(
    'resumes a trusted %s session with the same profile under the unchanged session id',
    async (tools) => {
      const home = makeDir('ad-svc-home-');
      const cwd = makeDir('ad-svc-cwd-');
      const { service, calls } = codexService(home);
      const origin = await startOrigin(service, cwd, tools);

      const resumed = await service.start(request(cwd, { tools, resumeId: THREAD, prompt: 'again' }));

      if (resumed.kind !== 'finished') throw new Error(resumed.message);
      expect(resumed).toMatchObject({ state: 'ended', sessionId: THREAD });
      expect(resumed.runId).not.toBe(origin.runId);
      // Every run carries its worker token in the per-run MCP override
      // (NOT-669) plus the NOT-672 enforcement `-c` pairs: the MCP table,
      // then approval_policy, then (edit only) the sandbox overrides — all
      // right after `exec [resume]`, before `--json`.
      expect(calls).toHaveLength(2);
      const [startArgv, resumeArgv] = calls.map((call) => call.argv);
      const expectEnforcementHead = (argv: string[], resume: boolean): string[] => {
        const head = resume ? ['exec', 'resume'] : ['exec'];
        expect(argv.slice(0, head.length)).toEqual(head);
        const rest = argv.slice(head.length);
        expect(rest[0]).toBe('-c');
        expect(rest[1]).toMatch(/^mcp_servers\.agent-deck=\{url="http:\/\/[^"]+\/mcp",http_headers=\{/);
        expect(rest[1]).toMatch(/"x-agent-deck-run-token"="[0-9a-f]{64}"/);
        expect(rest[1]).toContain('default_tools_approval_mode="approve"');
        expect(rest[1]).toContain('enabled_tools=');
        expect(rest[2]).toBe('-c');
        expect(rest[3]).toBe('approval_policy="never"');
        if (tools === 'edit') {
          expect(rest[4]).toBe('-c');
          expect(rest[5]).toBe('sandbox_workspace_write.network_access=true');
          expect(rest[6]).toBe('-c');
          expect(rest[7]).toMatch(/^sandbox_workspace_write\.writable_roots=\["[^"]+","[^"]+"\]/);
          return rest.slice(8);
        }
        return rest.slice(4);
      };
      expect(expectEnforcementHead(startArgv, false)).toEqual([
        '--json', '-s', tools === 'edit' ? 'workspace-write' : 'read-only', '--', 'brief',
      ]);
      expect(expectEnforcementHead(resumeArgv, true)).toEqual(['--json', '--', THREAD, 'again']);
      for (const call of calls) {
        expect(call.argv).not.toContain(BYPASS);
      }

      const originRef = { runId: origin.runId, sessionId: THREAD, tools };
      expect(readMeta(resumed.metaPath)).toMatchObject({
        tools,
        sessionId: THREAD,
        canonicalCwd: fs.realpathSync(cwd),
        resumedFrom: originRef,
      });
      expect(readMeta(origin.metaPath).resumedFrom).toBeUndefined();
      const status = service.status(resumed.runId);
      expect(status.found && status.info).toMatchObject({ sessionId: THREAD, resumedFrom: originRef });
      const notice = service.events(resumed.runId)?.events[0]?.event;
      expect(notice).toMatchObject({ t: 'notice', sessionId: THREAD });
      expect(String((notice as { message?: string }).message)).toContain(
        `started by run ${origin.runId}: the thread keeps its original sandbox (--tools ${tools}`,
      );

      // A second resume still traces to the starting run, not to the resume.
      const again = await service.start(request(cwd, { tools, resumeId: THREAD }));
      if (again.kind !== 'finished') throw new Error(again.message);
      expect(readMeta(again.metaPath).resumedFrom).toEqual(originRef);
    },
  );

  it('accepts the same canonical cwd reached through a symlink', async () => {
    const home = makeDir('ad-svc-home-');
    const cwd = makeDir('ad-svc-cwd-');
    const link = path.join(makeDir('ad-svc-link-'), 'repo');
    fs.symlinkSync(cwd, link);
    const { service } = codexService(home);
    await startOrigin(service, cwd, 'edit');

    const resumed = await service.start(request(link, { tools: 'edit', resumeId: THREAD }));

    expect(resumed).toMatchObject({ kind: 'finished', state: 'ended', sessionId: THREAD });
  });

  it('rejects readonly→edit and edit→readonly before spawning codex', async () => {
    const home = makeDir('ad-svc-home-');
    const cwd = makeDir('ad-svc-cwd-');
    const { service, calls } = codexService(home);
    const readonlyOrigin = await startOrigin(service, cwd, 'readonly');
    const before = runDirs(home);

    const escalate = await service.start(request(cwd, { tools: 'edit', resumeId: THREAD }));
    expect(escalate).toEqual({
      kind: 'rejected',
      code: 'resume_unverified',
      message:
        `Cannot resume session ${THREAD} with --tools edit: run ${readonlyOrigin.runId} started it with --tools readonly, ` +
        'and a resumed codex thread keeps its original sandbox. Resume with --tools readonly, or start a new run with --tools edit.',
    });

    const otherHome = makeDir('ad-svc-home-');
    const other = codexService(otherHome);
    await startOrigin(other.service, cwd, 'edit');
    const mislabel = await other.service.start(request(cwd, { tools: 'readonly', resumeId: THREAD }));
    expect(mislabel.kind === 'rejected' && mislabel.message).toContain('started it with --tools edit');

    expect(calls).toHaveLength(1);
    expect(other.calls).toHaveLength(1);
    expect(runDirs(home)).toEqual(before);
  });

  it('rejects unknown and external sessions before spawning codex', async () => {
    const home = makeDir('ad-svc-home-');
    const cwd = makeDir('ad-svc-cwd-');
    const { service, calls } = codexService(home);

    for (const tools of ['readonly', 'edit'] as const) {
      const unknown = await service.start(request(cwd, { tools, resumeId: THREAD }));
      expect(unknown).toEqual({
        kind: 'rejected',
        code: 'resume_unverified',
        message:
          `Cannot resume codex session ${THREAD}: no Agent Deck run on this host started it, so its sandbox is unknown. ` +
          'Resume only a sessionId printed by `agent-deck run` (see `agent-deck run list`), or start a new run without --resume.',
      });
    }

    // A resume record alone is not provenance: the starting run is missing.
    const { runId, metaPath } = service.allocate();
    fs.mkdirSync(path.dirname(metaPath), { recursive: true });
    writeRunMeta(metaPath, {
      runId,
      deck: DECK.id,
      client: 'codex',
      tools: 'edit',
      cwd,
      pid: DEAD_PID,
      startedAt: new Date().toISOString(),
      state: 'ended',
      sessionId: THREAD,
      resumedFrom: { runId: 'run-gone', sessionId: THREAD, tools: 'edit' },
    });
    const orphan = await service.start(request(cwd, { tools: 'edit', resumeId: THREAD }));
    expect(orphan.kind === 'rejected' && orphan.message).toContain('no Agent Deck run on this host started it');

    expect(calls).toEqual([]);
    expect(runDirs(home)).toEqual([runId]);
  });

  it('does not treat a pre-NOT-484 resume record as the starting run', async () => {
    const home = makeDir('ad-svc-home-');
    const cwd = makeDir('ad-svc-cwd-');
    const { service, calls } = codexService(home);
    const { runId, metaPath, logPath } = service.allocate();
    fs.mkdirSync(path.dirname(metaPath), { recursive: true });
    writeRunMeta(metaPath, {
      runId,
      deck: DECK.id,
      client: 'codex',
      tools: 'readonly',
      cwd,
      pid: DEAD_PID,
      startedAt: new Date().toISOString(),
      state: 'ended',
      sessionId: THREAD,
    });
    appendRunLogLine(logPath, {
      t: 'notice',
      ts: new Date().toISOString(),
      message:
        `Resuming codex thread ${THREAD}: the thread keeps its original sandbox; ` +
        '--tools readonly is recorded but cannot be re-applied on resume.',
      sessionId: THREAD,
    });

    const outcome = await service.start(request(cwd, { tools: 'readonly', resumeId: THREAD }));

    expect(outcome.kind === 'rejected' && outcome.message).toContain('no Agent Deck run on this host started it');
    expect(calls).toEqual([]);
  });

  it('rejects a cwd mismatch before spawning codex', async () => {
    const home = makeDir('ad-svc-home-');
    const cwd = makeDir('ad-svc-cwd-');
    const elsewhere = makeDir('ad-svc-cwd-');
    const { service, calls } = codexService(home);
    const origin = await startOrigin(service, cwd, 'edit');
    const before = runDirs(home);

    const outcome = await service.start(request(elsewhere, { tools: 'edit', resumeId: THREAD }));

    expect(outcome).toEqual({
      kind: 'rejected',
      code: 'resume_unverified',
      message:
        `Cannot resume session ${THREAD} in ${elsewhere}: run ${origin.runId} started it in ${fs.realpathSync(cwd)}. ` +
        `Resume it with --cwd ${fs.realpathSync(cwd)}, or start a new run here.`,
    });
    expect(calls).toHaveLength(1);
    expect(runDirs(home)).toEqual(before);
  });

  it('rejects a deck mismatch before spawning codex', async () => {
    const home = makeDir('ad-svc-home-');
    const cwd = makeDir('ad-svc-cwd-');
    const { service, calls } = codexService(home);
    const origin = await startOrigin(service, cwd, 'edit');
    const before = runDirs(home);

    const otherDeck = { id: 'deck-other', name: 'other' };
    const onOther = codexService(home, {
      resolveDeck: async () => ({ ...otherDeck }),
      resolveDeckBinding: async () => ({ deckId: otherDeck.id, deckName: otherDeck.name }),
    });
    const outcome = await onOther.service.start(
      request(cwd, { deckRef: 'other', tools: 'edit', resumeId: THREAD }),
    );

    expect(outcome).toEqual({
      kind: 'rejected',
      code: 'resume_unverified',
      message:
        `Cannot resume session ${THREAD} on deck "other" (deck-other): run ${origin.runId} started it on deck ${DECK.id}. ` +
        'Resume it on that deck, or start a new run on "other".',
    });
    expect(calls).toHaveLength(1);
    expect(onOther.calls).toEqual([]);
    expect(runDirs(home)).toEqual(before);
  });

  it('rejects a client mismatch before spawning codex', async () => {
    const home = makeDir('ad-svc-home-');
    const cwd = makeDir('ad-svc-cwd-');
    const claude = await makeService(
      home,
      fixtureAdapter('claude', { events: successEvents(THREAD) }),
    ).service.start(request(cwd, { client: 'claude', tools: 'edit' }));
    if (claude.kind !== 'finished') throw new Error(claude.message);
    const before = runDirs(home);
    const { service, calls } = codexService(home);

    const outcome = await service.start(request(cwd, { tools: 'edit', resumeId: THREAD }));

    expect(outcome).toEqual({
      kind: 'rejected',
      code: 'resume_unverified',
      message:
        `Cannot resume session ${THREAD} with --client codex: it was started by --client claude in run ${claude.runId}. ` +
        'Resume it with --client claude, or start a new run.',
    });
    expect(calls).toEqual([]);
    expect(runDirs(home)).toEqual(before);
  });

  it('fails closed in the codex plan when execute is handed a resume without provenance', async () => {
    const home = makeDir('ad-svc-home-');
    const cwd = makeDir('ad-svc-cwd-');
    const { service, calls } = codexService(home);
    await startOrigin(service, cwd, 'readonly');

    const unproven = await service.execute({
      request: request(cwd, { tools: 'edit', resumeId: THREAD }),
      deck: DECK,
    });
    expect(unproven.kind === 'rejected' && unproven.message).toContain(
      `Cannot resume codex thread ${THREAD}: no trusted Agent Deck run is known to have started it`,
    );
    const mismatched = await service.execute({
      request: request(cwd, { tools: 'edit', resumeId: THREAD }),
      deck: DECK,
      resumedFrom: { runId: 'run-x', sessionId: THREAD, tools: 'readonly' },
    });
    expect(mismatched.kind === 'rejected' && mismatched.message).toContain(
      `Cannot resume codex thread ${THREAD} with --tools edit: run run-x started it with --tools readonly`,
    );
    expect(calls).toHaveLength(1);
  });

  it('a pinned cursor run carries the pin in its worker MCP entry (NOT-671)', async () => {
    const home = makeDir('ad-svc-home-');
    const cwd = makeDir('ad-svc-cwd-');
    // Real cursor plan gate, stubbed preflight/stream so the test is hermetic.
    const cursorPlan = createCursorAdapter().planStart;
    const adapter = fixtureAdapter('cursor', { events: successEvents() });
    const service = makeService(home, adapter, {
      createAdapter: () => ({
        ...adapter,
        planStart: (args) => cursorPlan(args),
      }),
      resolvePlaybookPin: async () => ({ versionPlaybookId: 'pb_baseline', playbookOnDeck: true }),
    }).service;

    const outcome = await service.start(
      request(cwd, {
        client: 'cursor',
        playbookPin: { playbookId: 'pb_baseline', versionId: '123e4567-e89b-42d3-a456-426614174000' },
      }),
    );

    // NOT-671: the pin travels as a header in the worker home's per-run MCP
    // entry, so cursor runs pin like codex/claude instead of rejecting.
    if (outcome.kind !== 'finished') throw new Error(JSON.stringify(outcome));
    expect(outcome.state).toBe('ended');
    expect(adapter.starts).toHaveLength(1);
    expect(adapter.starts[0].playbookPin).toEqual({
      playbookId: 'pb_baseline',
      versionId: '123e4567-e89b-42d3-a456-426614174000',
    });
    const meta = readRunMeta(runPaths(home, outcome.runId).metaPath);
    if (!meta.ok) throw new Error(meta.reason);
    expect(meta.meta.playbookPin).toEqual({
      playbookId: 'pb_baseline',
      versionId: '123e4567-e89b-42d3-a456-426614174000',
    });
  });

  it('records the pin in meta.json on a pinned run (NOT-537)', async () => {
    const home = makeDir('ad-svc-home-');
    const cwd = makeDir('ad-svc-cwd-');
    const adapter = fixtureAdapter('claude', { events: successEvents() });
    const service = makeService(home, adapter, {
      resolvePlaybookPin: async () => ({ versionPlaybookId: 'pb_baseline', playbookOnDeck: true }),
    }).service;

    const outcome = await service.start(
      request(cwd, {
        client: 'claude',
        playbookPin: { playbookId: 'pb_baseline', versionId: '123e4567-e89b-42d3-a456-426614174000' },
      }),
    );
    if (outcome.kind !== 'finished') throw new Error(JSON.stringify(outcome));
    const meta = readRunMeta(runPaths(home, outcome.runId).metaPath);
    if (!meta.ok) throw new Error(meta.reason);
    expect(meta.meta.playbookPin).toEqual({
      playbookId: 'pb_baseline',
      versionId: '123e4567-e89b-42d3-a456-426614174000',
    });
  });

  it('always carries the trusted deck: every client sends the launch deck header (NOT-671)', async () => {
    const home = makeDir('ad-svc-home-');
    const cwd = makeDir('ad-svc-cwd-');
    const trusted = { trustedBinding: { deckId: DECK.id } };

    for (const client of ['codex', 'claude', 'cursor', 'muse'] as const) {
      const adapter = fixtureAdapter(client, { events: successEvents() });
      await makeService(home, adapter).service.start(request(cwd, { client, ...trusted }));
      expect(adapter.starts[0].launchDeckId).toBe(DECK.id);
    }

    // CLI runs (no trusted caller) keep the folder-assignment launch.
    const cli = fixtureAdapter('codex', { events: successEvents() });
    await makeService(home, cli).service.start(request(cwd));
    expect(cli.starts[0]).not.toHaveProperty('launchDeckId');
  });
});

describe('claude resume provenance (NOT-672)', () => {
  it.each(['edit', 'readonly'] as const)(
    'resumes a trusted %s session with the same profile under the unchanged session id',
    async (tools) => {
      const home = makeDir('ad-svc-home-');
      const cwd = makeDir('ad-svc-cwd-');
      const { service, calls } = claudeService(home);
      const origin = await service.start(request(cwd, { client: 'claude', tools }));
      if (origin.kind !== 'finished') throw new Error(JSON.stringify(origin));
      expect(origin).toMatchObject({ state: 'ended', sessionId: THREAD });

      const resumed = await service.start(request(cwd, { client: 'claude', tools, resumeId: THREAD, prompt: 'again' }));

      if (resumed.kind !== 'finished') throw new Error(JSON.stringify(resumed));
      expect(resumed).toMatchObject({ state: 'ended', sessionId: THREAD });
      expect(resumed.runId).not.toBe(origin.runId);
      expect(calls.queries).toBe(2);
      expect(readMeta(resumed.metaPath)).toMatchObject({
        tools,
        sessionId: THREAD,
        resumedFrom: { runId: origin.runId, sessionId: THREAD, tools },
      });
    },
  );

  it('rejects unknown sessions and cross-profile resumes before the SDK runs', async () => {
    const home = makeDir('ad-svc-home-');
    const cwd = makeDir('ad-svc-cwd-');
    const { service, calls } = claudeService(home);

    const unknown = await service.start(request(cwd, { client: 'claude', resumeId: THREAD }));
    expect(unknown).toEqual({
      kind: 'rejected',
      code: 'resume_unverified',
      message:
        `Cannot resume claude session ${THREAD}: no Agent Deck run on this host started it, ` +
        'so its permissions are unknown. Resume only a sessionId printed by `agent-deck run` ' +
        '(see `agent-deck run list`), or start a new run without --resume.',
    });

    const origin = await service.start(request(cwd, { client: 'claude', tools: 'readonly' }));
    if (origin.kind !== 'finished') throw new Error(JSON.stringify(origin));
    const before = runDirs(home);
    const escalate = await service.start(request(cwd, { client: 'claude', tools: 'edit', resumeId: THREAD }));
    expect(escalate).toEqual({
      kind: 'rejected',
      code: 'resume_unverified',
      message:
        `Cannot resume session ${THREAD} with --tools edit: run ${origin.runId} started it ` +
        `with --tools readonly, and a resumed session must never keep another profile's permissions. ` +
        'Resume with --tools readonly, or start a new run with --tools edit.',
    });

    expect(calls.queries).toBe(1);
    expect(runDirs(home)).toEqual(before);
  });

  it('fails closed in the claude plan when execute is handed a resume without provenance', async () => {
    const home = makeDir('ad-svc-home-');
    const cwd = makeDir('ad-svc-cwd-');
    const { service, calls } = claudeService(home);

    const unproven = await service.execute({
      request: request(cwd, { client: 'claude', tools: 'edit', resumeId: THREAD }),
      deck: DECK,
    });
    expect(unproven.kind === 'rejected' && unproven.code).toBe('profile_unsupported');
    expect(unproven.kind === 'rejected' && unproven.message).toContain(
      `Cannot resume claude session ${THREAD}: no trusted Agent Deck run is known to have started it`,
    );
    const mismatched = await service.execute({
      request: request(cwd, { client: 'claude', tools: 'edit', resumeId: THREAD }),
      deck: DECK,
      resumedFrom: { runId: 'run-x', sessionId: THREAD, tools: 'readonly' },
    });
    expect(mismatched.kind === 'rejected' && mismatched.message).toContain(
      `Cannot resume claude session ${THREAD} with --tools edit: run run-x started it with --tools readonly`,
    );
    expect(calls.queries).toBe(0);
  });
});

describe('configured worker memory containment (NOT-837)', () => {
  const limits = { high: '2500M', max: '3G' };

  it('fails closed when the user manager cannot place workers outside agent-deck.service', async () => {
    const home = makeDir('ad-svc-home-');
    const cwd = makeDir('ad-svc-cwd-');
    const adapter = fixtureAdapter('codex', { events: successEvents() });
    const { service } = makeService(home, adapter, {
      workerMemoryLimits: limits,
      verifyWorkerMemoryIsolation: () => ({ ok: false, reason: 'still in supervisor cgroup' }),
    });

    expect(await service.start(request(cwd))).toEqual({
      kind: 'rejected',
      code: 'client_unavailable',
      message:
        'Worker memory isolation unavailable: still in supervisor cgroup. No worker was started.',
    });
    expect(adapter.starts).toEqual([]);
  });

  it('re-probes a failed isolation check at most every 30 s and caches success', async () => {
    const home = makeDir('ad-svc-home-');
    const cwd = makeDir('ad-svc-cwd-');
    const adapter = fixtureAdapter('codex', { events: successEvents() });
    const results = [
      { ok: false as const, reason: 'Failed to connect to bus: No medium found' },
      { ok: true as const },
    ];
    const verify = vi.fn(() => results.shift() ?? { ok: true as const });
    let clock = 1_000_000;
    const { service } = makeService(home, adapter, {
      workerMemoryLimits: limits,
      verifyWorkerMemoryIsolation: verify,
      now: () => clock,
    });
    expect(await service.start(request(cwd))).toMatchObject({ kind: 'rejected' });
    // Within the retry interval the failure is reused: no new blocking probe.
    clock += 1_000;
    expect(await service.start(request(cwd))).toMatchObject({ kind: 'rejected' });
    expect(verify).toHaveBeenCalledTimes(1);
    clock += 30_000;
    expect(await service.start(request(cwd))).toMatchObject({ kind: 'finished', state: 'ended' });
    expect(await service.start(request(cwd))).toMatchObject({ kind: 'finished', state: 'ended' });
    expect(verify).toHaveBeenCalledTimes(2);
  });

  it('gives every configured run an independent recorded transient unit', async () => {
    const home = makeDir('ad-svc-home-');
    const cwd = makeDir('ad-svc-cwd-');
    const adapter = fixtureAdapter('codex', { events: successEvents() });
    const { service } = makeService(home, adapter, {
      workerMemoryLimits: limits,
      verifyWorkerMemoryIsolation: () => ({ ok: true }),
    });

    const first = await service.start(request(cwd));
    const second = await service.start(request(cwd));
    if (first.kind !== 'finished' || second.kind !== 'finished') throw new Error('expected runs');
    const units = adapter.starts.map((start) => start.workerMemory?.unit);
    expect(units).toEqual([
      `agent-deck-worker-${first.runId}.service`,
      `agent-deck-worker-${second.runId}.service`,
    ]);
    expect(new Set(units).size).toBe(2);
    expect(adapter.starts[0].workerMemory?.limits).toEqual(limits);
    expect(readRunMeta(first.metaPath)).toMatchObject({
      ok: true,
      meta: { workerUnit: units[0], state: 'ended' },
    });
  });

  it('records an OOM-killed worker as a clear terminal error while another run completes', async () => {
    const home = makeDir('ad-svc-home-');
    const cwd = makeDir('ad-svc-cwd-');
    const doomed = fixtureAdapter('codex', { fail: new Error('Worker memory limit exceeded') });
    const survivor = fixtureAdapter('muse', { events: successEvents('ses_survivor') });
    const createAdapter = vi.fn((client: RunClient) => (client === 'codex' ? doomed : survivor));
    const service = createAgentRunService({
      homeDir: home,
      resolveDeck: async () => DECK,
      resolveDeckBinding: async () => ({ deckId: DECK.id, deckName: DECK.name }),
      claudeProbe: async () => ({ ok: true }),
      createAdapter,
      workerMemoryLimits: limits,
      verifyWorkerMemoryIsolation: () => ({ ok: true }),
    });

    const [capped, other] = await Promise.all([
      service.start(request(cwd, { client: 'codex' })),
      service.start(request(cwd, { client: 'muse' })),
    ]);
    expect(capped).toMatchObject({
      kind: 'finished',
      state: 'error',
      failure: 'Worker memory limit exceeded',
    });
    expect(other).toMatchObject({ kind: 'finished', state: 'ended', sessionId: 'ses_survivor' });
    if (capped.kind !== 'finished') throw new Error('expected capped run');
    expect(readJsonl(capped.logPath).at(-1)).toMatchObject({
      t: 'error',
      message: 'Worker memory limit exceeded',
    });
  });
});

describe('configured worker unit cancellation race (NOT-837)', () => {
  const limits = { high: '2500M', max: '3G' };

  it('settles the unit from cancel and launch, independent of a silent worker', async () => {
    const home = makeDir('ad-svc-home-');
    const cwd = makeDir('ad-svc-cwd-');
    const calls: string[] = [];
    let releaseSpawn!: () => void;
    const spawnGate = new Promise<void>((resolve) => {
      releaseSpawn = resolve;
    });
    let releaseWorker!: () => void;
    const workerGate = new Promise<void>((resolve) => {
      releaseWorker = resolve;
    });
    const adapter = fixtureAdapter('codex', {});
    // eslint-disable-next-line require-yield -- the launcher never emits
    adapter.start = async function* (args) {
      adapter.starts.push(args);
      // Async client setup (preflight, config) before the launcher exists.
      await spawnGate;
      calls.push('spawn');
      args.control?.onProcessGroup(424242);
      // A silent worker keeps the launcher's stdout open: no events, no end.
      await workerGate;
      throw new Error('systemd-run terminated');
    };
    const { service } = makeService(home, adapter, {
      workerMemoryLimits: limits,
      verifyWorkerMemoryIsolation: () => ({ ok: true }),
      killProcessGroup: (pgid) => calls.push(`kill:${pgid}`),
      stopWorkerUnit: (unit) => {
        calls.push(`stop:${unit}`);
      },
      settleWorkerUnit: async (unit, pgid) => {
        calls.push(`settle:${unit}:${pgid ?? '-'}`);
        return true;
      },
    });

    const launched = await service.launch(request(cwd), { ownProcessGroup: true });
    if (launched.kind !== 'launched') throw new Error('expected a launched run');
    const unit = `agent-deck-worker-${launched.runId}.service`;
    expect(service.cancel(launched.runId)).toEqual({ kind: 'canceled' });
    // Cancel starts a background settle at once (no launcher known yet).
    expect(calls).toEqual([`settle:${unit}:-`]);
    releaseSpawn();
    await new Promise((resolve) => setTimeout(resolve, 10));
    // The launcher appeared after cancel: it is killed and its unit settled
    // against that launcher while the silent worker still holds the stream.
    expect(calls).toEqual([`settle:${unit}:-`, 'spawn', 'kill:424242', `settle:${unit}:424242`]);
    releaseWorker();
    expect(await launched.completion).toMatchObject({ state: 'canceled' });
    expect(calls.at(-1)).toBe(`settle:${unit}:-`);
    expect(calls.filter((call) => call.startsWith('stop:'))).toEqual([]);
  });

  it('settles the unit of an abandoned configured run once its launcher has gone', async () => {
    const home = makeDir('ad-svc-home-');
    const cwd = makeDir('ad-svc-cwd-');
    const settled: string[] = [];
    const stoppedNow: string[] = [];
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const adapter = fixtureAdapter('codex', { events: successEvents(), hold });
    const { service } = makeService(home, adapter, {
      workerMemoryLimits: limits,
      verifyWorkerMemoryIsolation: () => ({ ok: true }),
      stopWorkerUnit: () => undefined,
      requestWorkerUnitsStopNow: (units) => {
        stoppedNow.push(...units);
        return { queued: true, killed: [], failed: [] };
      },
      settleWorkerUnit: async (unit: string) => {
        settled.push(unit);
        return true;
      },
    });
    const launched = await service.launch(request(cwd));
    if (launched.kind !== 'launched') throw new Error('expected a launched run');
    service.shutdown();
    // The stop request is queued before shutdown returns (the daemon may exit next).
    expect(stoppedNow).toEqual([`agent-deck-worker-${launched.runId}.service`]);
    release();
    await launched.completion;
    const unit = `agent-deck-worker-${launched.runId}.service`;
    // Shutdown settles in the background; the ended stream settles again.
    expect(settled.length).toBeGreaterThanOrEqual(1);
    expect(new Set(settled)).toEqual(new Set([unit]));
  });

  it('stops the unit of a run canceled just before shutdown in the same bounded call', async () => {
    const home = makeDir('ad-svc-home-');
    const cwd = makeDir('ad-svc-cwd-');
    const batches: string[][] = [];
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const adapter = fixtureAdapter('codex', { events: successEvents(), hold });
    const { service } = makeService(home, adapter, {
      workerMemoryLimits: limits,
      verifyWorkerMemoryIsolation: () => ({ ok: true }),
      stopWorkerUnit: () => undefined,
      requestWorkerUnitsStopNow: (units) => {
        batches.push([...units]);
        return { queued: true, killed: [], failed: [] };
      },
      // The cancel's settle never gets past its first status query.
      settleWorkerUnit: () => new Promise<boolean>(() => undefined),
    });
    const first = await service.launch(request(cwd));
    const second = await service.launch(request(cwd));
    if (first.kind !== 'launched' || second.kind !== 'launched') {
      throw new Error('expected launched runs');
    }
    expect(service.cancel(first.runId)).toEqual({ kind: 'canceled' });
    service.shutdown();
    expect(batches).toEqual([
      [`agent-deck-worker-${first.runId}.service`, `agent-deck-worker-${second.runId}.service`],
    ]);
    release();
  });

  it('does not settle units for unconfigured runs', async () => {
    const home = makeDir('ad-svc-home-');
    const cwd = makeDir('ad-svc-cwd-');
    const settle = vi.fn(async () => true);
    const adapter = fixtureAdapter('codex', { events: successEvents() });
    const { service } = makeService(home, adapter, {
      workerMemoryLimits: null,
      settleWorkerUnit: settle,
    });
    expect(await service.start(request(cwd))).toMatchObject({ state: 'ended' });
    expect(settle).not.toHaveBeenCalled();
  });
});

describe('worker profile enforcement gate and run token (NOT-669)', () => {
  const REMEDY = 'Worker profile enforcement is not implemented for this client yet.';

  it('rejects start and resume before spawn when the adapter cannot enforce the profile', async () => {
    const home = makeDir('ad-svc-home-');
    const cwd = makeDir('ad-svc-cwd-');
    const adapter = fixtureAdapter('codex', { events: successEvents(), enforcementRemedy: REMEDY });
    const { service, createAdapter } = makeService(home, adapter);

    const started = await service.start(request(cwd));
    expect(started).toEqual({ kind: 'rejected', code: 'profile_unsupported', message: REMEDY });
    expect(adapter.starts).toEqual([]);
    expect(createAdapter).toHaveBeenCalled();

    // Resume goes through the same gate (muse needs no resume provenance,
    // so the request reaches the gate instead of failing validation first).
    const resumed = await service.start(request(cwd, { client: 'muse', resumeId: 'ses_prev' }));
    expect(resumed).toEqual({ kind: 'rejected', code: 'profile_unsupported', message: REMEDY });
    expect(adapter.starts).toEqual([]);

    // Nothing was recorded: the gate fires before the run record is written.
    expect(fs.existsSync(path.join(home, 'runs'))).toBe(false);
  });

  it('rejects launch (not only start) before the record is written', async () => {
    const home = makeDir('ad-svc-home-');
    const cwd = makeDir('ad-svc-cwd-');
    const adapter = fixtureAdapter('claude', { events: successEvents(), enforcementRemedy: REMEDY });
    const { service } = makeService(home, adapter);

    const outcome = await service.launch(request(cwd, { client: 'claude' }));
    expect(outcome).toEqual({ kind: 'rejected', code: 'profile_unsupported', message: REMEDY });
    expect(adapter.starts).toEqual([]);
    expect(fs.existsSync(path.join(home, 'runs'))).toBe(false);
  });

  it('mints a fresh token per launch, stores only its hash, and passes it to the adapter', async () => {
    const home = makeDir('ad-svc-home-');
    const cwd = makeDir('ad-svc-cwd-');
    const adapter = fixtureAdapter('codex', { events: successEvents() });
    const { service } = makeService(home, adapter);

    const first = await service.start(request(cwd));
    const second = await service.start(request(cwd));
    if (first.kind !== 'finished' || second.kind !== 'finished') {
      throw new Error('expected finished runs');
    }
    const [tokenA, tokenB] = adapter.starts.map((start) => start.runToken);
    expect(tokenA).toMatch(/^[0-9a-f]{64}$/);
    expect(tokenB).toMatch(/^[0-9a-f]{64}$/);
    expect(tokenA).not.toBe(tokenB);

    for (const [outcome, token] of [[first, tokenA], [second, tokenB]] as const) {
      const meta = readRunMeta(runPaths(home, outcome.runId).metaPath);
      if (!meta.ok) throw new Error(meta.reason);
      expect(meta.meta.runTokenHash).toMatch(/^[0-9a-f]{64}$/);
      expect(meta.meta.runTokenHash).toBe(hashRunToken(token as string));
      // The plaintext token appears nowhere in the run directory.
      const dir = path.join(home, 'runs', outcome.runId);
      for (const file of fs.readdirSync(dir)) {
        expect(fs.readFileSync(path.join(dir, file), 'utf8')).not.toContain(token as string);
      }
    }
  });

  it('keeps server-side denials recorded mid-run across the terminal write', async () => {
    const home = makeDir('ad-svc-home-');
    const cwd = makeDir('ad-svc-cwd-');
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const adapter = fixtureAdapter('codex', { events: successEvents(), hold });
    const { service } = makeService(home, adapter);

    const pending = service.start(request(cwd, { tools: 'edit' }));
    const runId = await vi.waitFor(async () => {
      const runs = service.list(10);
      expect(runs).toHaveLength(1);
      return runs[0].runId;
    });
    // The MCP server process appends while the service holds its own meta.
    const metaPath = runPaths(home, runId).metaPath;
    expect(
      appendRunDenial(metaPath, {
        at: new Date().toISOString(),
        client: 'codex',
        profile: 'edit',
        source: 'agent-deck',
        kind: 'mcp_tool',
        target: 'switch_deck',
        reason: 'not allowed for worker profile "edit"',
      }),
    ).toBe(true);

    release();
    const outcome = await pending;
    if (outcome.kind !== 'finished') throw new Error(JSON.stringify(outcome));
    expect(outcome.state).toBe('ended');
    const meta = readRunMeta(metaPath);
    if (!meta.ok) throw new Error(meta.reason);
    expect(meta.meta.denials?.map((denial) => denial.target)).toEqual(['switch_deck']);
    const status = service.status(runId);
    expect(status.found && status.info).toMatchObject({ effectiveProfile: 'edit' });
    expect(status.found && status.info.denials).toHaveLength(1);
  });

  it('mints a token for a custom log path and resolves it through the token pointer', async () => {
    const home = makeDir('ad-svc-home-');
    const cwd = makeDir('ad-svc-cwd-');
    const customLog = path.join(makeDir('ad-svc-log-'), 'custom.jsonl');
    const adapter = fixtureAdapter('codex', { events: successEvents() });
    const { service } = makeService(home, adapter);

    const outcome = await service.start(request(cwd), { logPath: customLog });
    if (outcome.kind !== 'finished') throw new Error(JSON.stringify(outcome));
    expect(outcome.state).toBe('ended');
    const token = adapter.starts[0].runToken;
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    const metaPath = metaPathForLog(customLog);
    const meta = readRunMeta(metaPath);
    if (!meta.ok) throw new Error(meta.reason);
    expect(meta.meta.runTokenHash).toBe(hashRunToken(token as string));
    // The pointer makes the custom location discoverable server-side.
    const found = findRunMetaByTokenHash(home, hashRunToken(token as string));
    expect(found?.metaPath).toBe(metaPath);
    expect(found?.meta.runId).toBe(outcome.runId);
    expect(fs.readFileSync(runTokenPointerPath(home, hashRunToken(token as string)), 'utf8')).not.toContain(
      token as string,
    );
  });

  it('records a yielded denial event on the run with source client', async () => {
    const home = makeDir('ad-svc-home-');
    const cwd = makeDir('ad-svc-cwd-');
    const adapter = fixtureAdapter('codex', {
      events: [
        { kind: 'text', text: 'working', sessionId: 'ses_1' },
        { kind: 'denial', target: 'rm -rf /tmp/x', reason: 'read-only shell', denialKind: 'shell', sessionId: 'ses_1' },
        { kind: 'result', subtype: 'success', result: 'done', sessionId: 'ses_1' },
      ],
    });
    const { service } = makeService(home, adapter);

    const outcome = await service.start(request(cwd, { tools: 'readonly' }));
    if (outcome.kind !== 'finished') throw new Error(JSON.stringify(outcome));
    expect(outcome.state).toBe('ended');
    const meta = readRunMeta(runPaths(home, outcome.runId).metaPath);
    if (!meta.ok) throw new Error(meta.reason);
    expect(meta.meta.denials).toHaveLength(1);
    expect(meta.meta.denials?.[0]).toMatchObject({
      client: 'codex',
      profile: 'readonly',
      source: 'client',
      kind: 'shell',
      target: 'rm -rf /tmp/x',
      reason: 'read-only shell',
    });
    expect(meta.meta.denials?.[0].at).toMatch(ISO_TS);
    // Denials are status, not events: no log line is written for them.
    expect(readJsonl(outcome.logPath).map((line) => line.t)).toEqual(['text', 'result', 'end']);
    const status = service.status(outcome.runId);
    expect(status.found && status.info).toMatchObject({
      effectiveProfile: 'readonly',
      denials: meta.meta.denials,
    });
  });
});

describe('worker model (NOT-767)', () => {
  it('passes claude-fable-5-2 to the SDK and separates requested from client-reported model', async () => {
    const home = makeDir('ad-svc-model-');
    const cwd = makeDir('ad-svc-model-cwd-');
    let lastModel: string | undefined;
    const query: RunQueryFn = async function* (params) {
      lastModel = params.options.model;
      yield { type: 'system', subtype: 'init', session_id: THREAD, model: 'claude-fable-5-2-resolved' };
      yield {
        type: 'assistant',
        session_id: THREAD,
        message: { content: [{ type: 'text', text: '◆ api · 1 MCP · 0 keys · 2 playbooks' }] },
      };
      yield { type: 'result', subtype: 'success', session_id: THREAD, result: 'done' };
    };
    const service = createAgentRunService({
      homeDir: home,
      resolveDeck: async (ref) => (ref === DECK.name || ref === DECK.id ? { ...DECK } : null),
      resolveDeckBinding: async () => ({ deckId: DECK.id, deckName: DECK.name }),
      claudeProbe: async () => ({ ok: true }),
      createAdapter: (client) => createRunAdapter(client, { claude: { query } }),
    });
    const outcome = await service.start(request(cwd, { client: 'claude', model: 'claude-fable-5-2' }));
    if (outcome.kind !== 'finished') throw new Error(outcome.message);
    expect(lastModel).toBe('claude-fable-5-2');
    expect(readMeta(outcome.metaPath)).toMatchObject({
      model: 'claude-fable-5-2',
      actualModel: 'claude-fable-5-2-resolved',
    });
    const status = service.status(outcome.runId);
    expect(status.found && status.info).toMatchObject({
      model: 'claude-fable-5-2',
      actualModel: 'claude-fable-5-2-resolved',
    });
  });

  it('rejects unsupported models and codex resume overrides before spawn', async () => {
    const home = makeDir('ad-svc-model-rej-');
    const cwd = makeDir('ad-svc-model-rej-cwd-');
    const { service, calls } = codexService(home);
    const bad = await service.start(request(cwd, { model: 'not-listed' }));
    expect(bad).toMatchObject({ kind: 'rejected', code: 'model_unsupported' });
    expect(calls).toHaveLength(0);
    await startOrigin(service, cwd, 'readonly');
    const resumeOverride = await service.start(
      request(cwd, { model: 'gpt-6.2-sol-high', resumeId: THREAD, prompt: 'again' }),
    );
    expect(resumeOverride).toMatchObject({ kind: 'rejected', code: 'model_resume_rejected' });
    expect(calls).toHaveLength(1);
  });

  it('puts codex model override on fresh start argv only', async () => {
    const home = makeDir('ad-svc-model-codex-');
    const cwd = makeDir('ad-svc-model-codex-cwd-');
    const { service, calls } = codexService(home);
    const outcome = await service.start(request(cwd, { model: 'gpt-6.2-sol-high' }));
    if (outcome.kind !== 'finished') throw new Error(outcome.message);
    expect(calls).toHaveLength(1);
    expect(calls[0].argv).toContain('model="gpt-6.2-sol-high"');
  });

  it('puts cursor and muse model overrides on start argv', () => {
    expect(
      buildCursorArgv({ tools: 'readonly', prompt: 'hi', model: 'composer-2.5' }),
    ).toEqual(expect.arrayContaining(['--model', 'composer-2.5']));
    expect(buildMuseArgv({ tools: 'readonly', prompt: 'hi', model: 'muse-wonder-1.0-high' })).toEqual(
      expect.arrayContaining(['--model', 'muse-wonder-1.0-high']),
    );
  });

  it('survives a new service instance over the same home and keeps legacy runs readable', async () => {
    const home = makeDir('ad-svc-model-restart-');
    const cwd = makeDir('ad-svc-model-restart-cwd-');
    const adapter = fixtureAdapter('claude', {
      events: [
        { kind: 'reported_model', model: 'claude-fable-5-2-seen', sessionId: THREAD },
        ...successEvents(THREAD),
      ],
    });
    const { service } = makeService(home, adapter);
    const outcome = await service.start(request(cwd, { client: 'claude', model: 'claude-fable-5-2' }));
    if (outcome.kind !== 'finished') throw new Error(outcome.message);
    const runId = outcome.runId;

    const restarted = makeService(home, adapter).service;
    const status = restarted.status(runId);
    expect(status.found && status.info).toMatchObject({
      model: 'claude-fable-5-2',
      actualModel: 'claude-fable-5-2-seen',
    });

    const legacyRunId = 'run-20260101T000000-dead01';
    const legacyPaths = runPaths(home, legacyRunId);
    fs.mkdirSync(path.dirname(legacyPaths.metaPath), { recursive: true });
    writeRunMeta(legacyPaths.metaPath, {
      runId: legacyRunId,
      deck: DECK.id,
      client: 'claude',
      tools: 'readonly',
      cwd,
      pid: DEAD_PID,
      startedAt: new Date().toISOString(),
      state: 'ended',
    });
    const legacy = collectRunStatus(legacyRunId, home);
    expect(legacy.found && legacy.info).toMatchObject({ runId: legacyRunId, state: 'ended' });
    expect(legacy.found && legacy.info).not.toHaveProperty('model');
    expect(legacy.found && legacy.info).not.toHaveProperty('actualModel');
  });
});

describe('runner executor forwarding (NOT-1279)', () => {
  /**
   * Fake Runner: the NOT-1272 fixture transport (the library's own service
   * double) behind a recording wrapper transport. The wrapper can drop the
   * next submit reply (accept-then-timeout), hide the Runner, and finish a
   * job with a synthesized terminal event — everything else is the real
   * library protocol between the real submit client and the fixture.
   */
  function fakeRunner() {
    const NOW = 1_700_000_000_000;
    const fixture = createFixtureTransport({ now: () => NOW });
    type ProtocolMessage = {
      id: string;
      type: string;
      payload?: {
        jobId?: string;
        job?: { id?: string; grantId?: string };
        replyTo?: string;
        auth?: { ownerId?: string; grantId?: string; reference?: string };
      };
    };
    const calls = {
      submit: [] as string[],
      status: [] as string[],
      resume: [] as string[],
      cancel: [] as string[],
      auth: [] as Array<{ type: string; grantId: string; reference: string; jobGrantId?: string }>,
    };
    const handlers = new Set<(message: unknown) => void>();
    const finished = new Set<string>();
    let hidden = false;
    let suppressNextSubmit = false;
    let suppressedReplyTo: string | null = null;
    let fixtureSubscribed = false;
    let responseCounter = 0;
    const emit = (message: unknown): void => {
      for (const handler of [...handlers]) {
        handler(message);
      }
    };
    const protocolEvent = (
      jobId: string,
      seq: number,
      kind: string,
      payload: Record<string, unknown>,
    ): Record<string, unknown> => ({
      contractVersion: '1.0.0',
      eventId: `evt-${jobId}-${seq}`,
      jobId,
      attemptId: `attempt-${jobId}`,
      nodeId: 'node-dealer-1',
      seq,
      ts: NOW + seq * 1000,
      fencingToken: 1,
      kind,
      payload,
    });
    const completedReply = (request: ProtocolMessage): unknown => {
      const jobId = request.payload?.jobId ?? '';
      const status = {
        contractVersion: '1.0.0',
        jobId,
        status: 'completed',
        reason: null,
        seq: 3,
        ts: NOW + 3000,
      };
      const payload: Record<string, unknown> =
        request.type === 'job.resume'
          ? {
              jobId,
              events: [
                protocolEvent(jobId, 2, 'log', { stream: 'stdout', text: 'runner text' }),
                protocolEvent(jobId, 3, 'terminal', { status: 'completed' }),
              ],
              afterSeq: 3,
              status,
            }
          : { jobId, status };
      return {
        protocol: 'agent-runner',
        version: '0.1.0',
        type: 'job.result',
        id: `fake-runner-resp-${++responseCounter}`,
        ts: NOW,
        payload: { ...payload, replyTo: request.id },
      };
    };
    const transport: RunnerSubmitTransport = {
      send(message) {
        const request = message as ProtocolMessage;
        const jobId = request.payload?.job?.id ?? request.payload?.jobId ?? '';
        if (request.payload?.auth) {
          calls.auth.push({
            type: request.type,
            grantId: request.payload.auth.grantId ?? '',
            reference: request.payload.auth.reference ?? '',
            jobGrantId: request.payload.job?.grantId,
          });
        }
        if (request.type === 'job.request') {
          calls.submit.push(jobId);
        } else if (request.type === 'job.status') {
          calls.status.push(jobId);
        } else if (request.type === 'job.resume') {
          calls.resume.push(jobId);
        } else if (request.type === 'job.cancel') {
          calls.cancel.push(jobId);
        }
        if (hidden) {
          return Promise.reject(new Error('runner unreachable'));
        }
        if (request.type === 'job.request' && suppressNextSubmit) {
          suppressNextSubmit = false;
          suppressedReplyTo = request.id;
        }
        if (finished.has(jobId) && (request.type === 'job.status' || request.type === 'job.resume')) {
          queueMicrotask(() => emit(completedReply(request)));
          return Promise.resolve(message);
        }
        return fixture.send(message);
      },
      onMessage(handler) {
        handlers.add(handler);
        if (!fixtureSubscribed) {
          fixtureSubscribed = true;
          fixture.onMessage((message: unknown) => {
            const replyTo = (message as ProtocolMessage).payload?.replyTo;
            if (replyTo && replyTo === suppressedReplyTo) {
              suppressedReplyTo = null;
              return;
            }
            emit(message);
          });
        }
        return () => {
          handlers.delete(handler);
        };
      },
    };
    const executor = (
      options: { authReference?: string; timeoutMs?: number; grantProvider?: RunnerGrantProvider } = {},
    ) =>
      createSubmitRunnerExecutor({
        transport,
        ownerId: 'owner-deck-1',
        grantId: 'grant-deck-readonly-1',
        authReference: options.authReference ?? 'grant-ref-deck-readonly-1',
        ...(options.grantProvider ? { grantProvider: options.grantProvider } : {}),
        timeoutMs: options.timeoutMs ?? 250,
        now: () => NOW,
      });
    return {
      calls,
      executor,
      suppressNextSubmit(): void {
        suppressNextSubmit = true;
      },
      setHidden(next: boolean): void {
        hidden = next;
      },
      finish(jobId: string): void {
        finished.add(jobId);
      },
    };
  }

  it('forwards through the shared submit client, reconciles an uncertain submit by key, and keeps local fallback', async () => {
    const home = makeDir('ad-svc-runner-home-');
    const cwd = makeDir('ad-svc-runner-cwd-');
    const adapter = fixtureAdapter('codex', { events: successEvents('ses_local') });
    const verifyIsolation = vi.fn(() => ({ ok: true as const }));
    const flag = { on: true };
    const runner = fakeRunner();
    // Provider-backed transport (the production wiring): every submit
    // resolves its credential through the provider, bound to that run.
    const issuedForRun: Array<{ runId: string; deckId: string; cwd: string; tools: string }> = [];
    const transport = runner.executor({
      grantProvider: {
        issueForRun(input) {
          issuedForRun.push({ runId: input.runId, deckId: input.deckId, cwd: input.cwd, tools: input.tools });
          return { grantId: 'grant-deck-readonly-1', authReference: 'grant-ref-deck-readonly-1' };
        },
        credentialForRun: () => null,
      },
    });
    const badTransport = runner.executor({ authReference: 'wrong-ref' });
    // Virtual time: the poller parks in runnerSleep until the test releases
    // it — the 60 s poll cadence never elapses in real time.
    const sleepers: Array<() => void> = [];
    const runnerSleep = (): Promise<void> =>
      new Promise((resolve) => {
        sleepers.push(resolve);
      });
    const flushTurns = async (turns: number): Promise<void> => {
      for (let i = 0; i < turns; i += 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }
    };
    const releasePolls = async (count: number): Promise<void> => {
      for (let i = 0; i < count; i += 1) {
        for (let guard = 0; guard < 100 && sleepers.length === 0; guard += 1) {
          await new Promise((resolve) => setImmediate(resolve));
        }
        const release = sleepers.shift();
        if (!release) {
          throw new Error('runner poller did not park in runnerSleep');
        }
        release();
        await flushTurns(3);
      }
    };
    const { service, createAdapter } = makeService(home, adapter, {
      workerMemoryLimits: { high: '2500M', max: '3G' },
      verifyWorkerMemoryIsolation: verifyIsolation,
      runnerExecutor: transport,
      runnerExecutorEnabled: () => flag.on,
      runnerPollMs: 60_000,
      runnerSleep,
    });
    const submitInput = (runId: string) => ({
      runId,
      submitKey: runId,
      deckId: DECK.id,
      deckName: DECK.name,
      client: 'codex' as const,
      cwd,
      prompt: 'brief',
      tools: 'readonly' as const,
    });

    // Refusal taxonomy (library-defined, never HTTP-status-defined): local
    // validation refuses before send, and a wrong grant reference draws the
    // service's pre-acceptance owner_unauthorized refusal. Only these may
    // fall back locally.
    await expect(transport.submit({ ...submitInput('run-invalid'), prompt: '' })).rejects.toBeInstanceOf(
      RunnerPreSubmitError,
    );
    await expect(badTransport.submit(submitInput('run-wrong-grant'))).rejects.toBeInstanceOf(
      RunnerPreSubmitError,
    );
    // A renewed credential is picked up by the next operation (resolved
    // per operation, never captured at executor construction): the
    // submit presents the issued pair, the following read presents the
    // rotated reference the provider handed back.
    const renewingTransport = runner.executor({
      grantProvider: {
        issueForRun: () => ({ grantId: 'grant-deck-readonly-1', authReference: 'grant-ref-deck-readonly-1' }),
        credentialForRun: () => ({ grantId: 'grant-deck-readonly-1', authReference: 'grant-ref-renewed-1' }),
      },
    });
    await renewingTransport.submit(submitInput('run-renew'));
    const authBeforeRenewal = runner.calls.auth.length;
    await expect(renewingTransport.getRun('run-renew')).rejects.toThrow();
    expect(runner.calls.auth.slice(authBeforeRenewal)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ grantId: 'grant-deck-readonly-1', reference: 'grant-ref-renewed-1' }),
      ]),
    );
    // The store-backed provider (production factory) mints a real
    // NOT-1268 grant bound to run/workspace/deck/profile, keeps it while
    // comfortably valid, and renews it (same id, rotated bearer, later
    // expiry) once inside the renewal margin.
    let grantClock = 1_700_000_000_000;
    const grantDb = new Database(':memory:');
    try {
      const grantStore = new ClientGrantStore(grantDb, undefined, () => grantClock);
      const storeProvider = createStoreRunnerGrantProvider(grantStore, {
        issuer: 'local-dispatcher',
        submitter: 'owner-deck-1',
        now: () => grantClock,
      });
      const bound = await storeProvider.issueForRun(submitInput('run-bound'));
      expect(grantStore.getGrant(bound.grantId)).toMatchObject({
        grantKind: 'runner',
        runId: 'run-bound',
        workspaceRoot: cwd,
        defaultDeck: DECK.id,
        profile: 'readonly',
        submitter: 'owner-deck-1',
        issuer: 'local-dispatcher',
      });
      expect(bound.authReference).toMatch(/^adg_ag_/);
      expect(await storeProvider.credentialForRun('run-bound', bound)).toBeNull();
      grantClock += 4 * 60_000 + 30_000;
      const renewed = await storeProvider.credentialForRun('run-bound', bound);
      expect(renewed?.grantId).toBe(bound.grantId);
      expect(renewed?.authReference).not.toBe(bound.authReference);
      expect(Date.parse(renewed!.expiresAt!)).toBeGreaterThan(Date.parse(bound.expiresAt!));
    } finally {
      grantDb.close();
    }
    // Production host wiring supplies the transport itself; incomplete
    // Runner env refuses before send (confirmed pre-submit).
    const runnerEnvVars = [
      'AGENT_DECK_RUNNER_URL',
      'AGENT_DECK_RUNNER_OWNER_ID',
      'AGENT_DECK_RUNNER_GRANT_ID',
      'AGENT_DECK_RUNNER_GRANT_REFERENCE',
    ] as const;
    const savedEnv = runnerEnvVars.map((name) => [name, process.env[name]] as const);
    for (const name of runnerEnvVars) {
      delete process.env[name];
    }
    try {
      const deps = backendAgentRunDeps({} as never, makeDir('ad-svc-runner-host-'));
      expect(deps.runnerExecutor).toBeDefined();
      await expect(deps.runnerExecutor!.submit(submitInput('run-host'))).rejects.toBeInstanceOf(
        RunnerPreSubmitError,
      );
      await expect(createRunnerExecutorFromEnv({}).submit(submitInput('run-env'))).rejects.toBeInstanceOf(
        RunnerPreSubmitError,
      );
    } finally {
      for (const [name, value] of savedEnv) {
        if (value === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = value;
        }
      }
    }

    // The Runner accepts, then the submit reply is lost: the library client
    // times out (fake timers), and reconciliation by submit key recovers
    // the same Deck run id — no local spawn, isolation, or Deck wake.
    runner.suppressNextSubmit();
    const wakeTarget = 'a'.repeat(64);
    const launchPromise = service.launch(request(cwd, { wakeTarget }));
    vi.useFakeTimers();
    try {
      await vi.advanceTimersByTimeAsync(250);
    } finally {
      vi.useRealTimers();
    }
    const launched = await launchPromise;
    if (launched.kind !== 'launched') {
      throw new Error(launched.message);
    }
    const routedId = launched.runId;
    expect(runner.calls.submit).toContain(routedId);
    expect(runner.calls.resume).toContain(routedId);
    expect(runner.calls.status).toContain(routedId);
    expect(createAdapter).not.toHaveBeenCalled();
    expect(adapter.starts).toEqual([]);
    expect(verifyIsolation).not.toHaveBeenCalled();
    expect(listRunWakes(home)).toEqual([]);
    expect(service.record(routedId)).toMatchObject({
      executorRoute: 'runner',
      runnerSubmitKey: routedId,
      runnerRunId: routedId,
      state: 'running',
    });
    // The submit minted this run's own scoped grant (bound to run,
    // workspace, deck, profile) and bound the job + envelope to it.
    expect(issuedForRun).toContainEqual({ runId: routedId, deckId: DECK.id, cwd, tools: 'readonly' });
    expect(runner.calls.auth).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'job.request',
          grantId: 'grant-deck-readonly-1',
          reference: 'grant-ref-deck-readonly-1',
          jobGrantId: 'grant-deck-readonly-1',
        }),
      ]),
    );
    expect(service.record(routedId)).not.toHaveProperty('wakeTarget');
    expect(service.events(routedId)?.events).toEqual([]);
    expect(service.liveRunIds()).toContain(routedId);

    // Flag flips off: get/drain still follow the persisted route; the
    // Runner finish is mirrored by one virtual poll.
    flag.on = false;
    runner.finish(routedId);
    await releasePolls(1);
    await expect(launched.completion).resolves.toMatchObject({
      kind: 'finished',
      runId: routedId,
      state: 'ended',
    });
    const routedStatus = service.status(routedId);
    expect(routedStatus.found && routedStatus.info).toMatchObject({ state: 'ended', executorRoute: 'runner' });
    expect(service.events(routedId)?.events.map((entry) => entry.event.t)).toEqual(['text', 'result', 'end']);
    expect(service.liveRunIds()).not.toContain(routedId);

    // Temporary Runner silence must never invent a terminal outcome: many
    // absent polls leave the accepted run `running` and drain-visible, a
    // cancel attempt reports not-cancelable, and once the Runner answers,
    // cancel routes.
    flag.on = true;
    const launchedSilent = await service.launch(request(cwd));
    if (launchedSilent.kind !== 'launched') {
      throw new Error(launchedSilent.message);
    }
    const silentId = launchedSilent.runId;
    expect(service.record(silentId)).toMatchObject({
      executorRoute: 'runner',
      runnerRunId: silentId,
      state: 'running',
    });
    const pollsBefore = runner.calls.resume.length + runner.calls.status.length;
    runner.setHidden(true);
    await releasePolls(12);
    expect(runner.calls.resume.length + runner.calls.status.length).toBeGreaterThan(pollsBefore + 10);
    expect(service.record(silentId)).toMatchObject({ executorRoute: 'runner', state: 'running' });
    expect(service.liveRunIds()).toContain(silentId);
    const silentStatus = service.status(silentId);
    expect(silentStatus.found && silentStatus.info.state).toBe('running');
    expect(await service.cancel(silentId)).toEqual({ kind: 'not_cancelable' });
    expect(service.record(silentId)).toMatchObject({ state: 'running' });
    expect(service.liveRunIds()).toContain(silentId);
    runner.setHidden(false);
    expect(await service.cancel(silentId)).toEqual({ kind: 'canceled' });
    expect(runner.calls.cancel).toContain(silentId);
    await expect(launchedSilent.completion).resolves.toMatchObject({ state: 'canceled' });
    expect(adapter.starts).toEqual([]);

    // Cancel stays routed after the flag flips off, still zero local spawns.
    const launched2 = await service.launch(request(cwd));
    if (launched2.kind !== 'launched') {
      throw new Error(launched2.message);
    }
    flag.on = false;
    expect(service.liveRunIds()).toContain(launched2.runId);
    expect(await service.cancel(launched2.runId)).toEqual({ kind: 'canceled' });
    expect(runner.calls.cancel).toContain(launched2.runId);
    await expect(launched2.completion).resolves.toMatchObject({ state: 'canceled' });
    const canceledStatus = service.status(launched2.runId);
    expect(canceledStatus.found && canceledStatus.info.state).toBe('canceled');
    // The terminal event arrived with the cancel snapshot: no synthesized duplicate.
    expect(service.events(launched2.runId)?.events.map((entry) => entry.event.t)).toEqual(['canceled']);
    expect(issuedForRun).toContainEqual({ runId: launched2.runId, deckId: DECK.id, cwd, tools: 'readonly' });
    expect(adapter.starts).toEqual([]);
    expect(createAdapter).not.toHaveBeenCalled();

    // A confirmed pre-submit refusal (wrong grant) is the local fallback:
    // isolation plus exactly one queued Deck wake, and the already-run
    // beforeStart gate is not run a second time.
    const badService = makeService(home, adapter, {
      workerMemoryLimits: { high: '2500M', max: '3G' },
      verifyWorkerMemoryIsolation: verifyIsolation,
      runnerExecutor: badTransport,
      runnerExecutorEnabled: () => true,
      runnerPollMs: 60_000,
      runnerSleep,
    }).service;
    const localWake = 'b'.repeat(64);
    const beforeStart = vi.fn(async () => ({ ok: true as const }));
    const local = await badService.start(request(cwd, { wakeTarget: localWake }), { beforeStart });
    expect(beforeStart).toHaveBeenCalledTimes(1);
    if (local.kind !== 'finished') {
      throw new Error(local.message);
    }
    expect(local).toMatchObject({ state: 'ended', sessionId: 'ses_local' });
    expect(adapter.starts).toHaveLength(1);
    expect(adapter.starts[0].workerMemory?.unit).toBe(`agent-deck-worker-${local.runId}.service`);
    expect(verifyIsolation).toHaveBeenCalled();
    expect(service.record(local.runId)).toMatchObject({
      wakeTarget: localWake,
      workerUnit: `agent-deck-worker-${local.runId}.service`,
      state: 'ended',
    });
    expect(service.record(local.runId)).not.toHaveProperty('executorRoute');
    expect(listRunWakes(home)).toEqual([local.runId]);

    // Flag off: plain local run, no new Runner submit.
    const submitsBefore = runner.calls.submit.length;
    const plain = await service.start(request(cwd));
    if (plain.kind !== 'finished') {
      throw new Error(plain.message);
    }
    expect(plain).toMatchObject({ state: 'ended' });
    expect(runner.calls.submit).toHaveLength(submitsBefore);
    expect(adapter.starts).toHaveLength(2);

    // A status-only terminal snapshot (no events at all, as when resume
    // is unavailable and the transport falls back to status) still
    // finalizes WITH its terminal log event — never a terminal state
    // public readers can see but no event proves.
    const bareStates = new Map<string, RunnerRunState>();
    const bareTransport: RunnerExecutorTransport = {
      async submit(input) {
        return { runId: input.runId, state: 'running', sessionId: null, events: [] };
      },
      async lookupBySubmitKey(key) {
        const state = bareStates.get(key);
        return state ? { runId: key, state, sessionId: null, events: [] } : null;
      },
      async getRun(runId) {
        const state = bareStates.get(runId);
        return state ? { runId, state, sessionId: null, events: [] } : null;
      },
      async cancelRun() {
        return null;
      },
    };
    const bareService = makeService(home, adapter, {
      runnerExecutor: bareTransport,
      runnerExecutorEnabled: () => true,
      runnerPollMs: 60_000,
      runnerSleep,
    }).service;
    // Released pollers may sit ahead of this run's in the shared queue
    // (parked sleepers from already-cancelled runs); release until the
    // completion settles instead of assuming exactly one turn.
    const releaseUntilSettled = async (promise: Promise<unknown>): Promise<void> => {
      let settled = false;
      void promise.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      for (let guard = 0; guard < 10 && !settled; guard += 1) {
        await releasePolls(1);
      }
    };
    const bareEnded = await bareService.launch(request(cwd));
    if (bareEnded.kind !== 'launched') {
      throw new Error(bareEnded.message);
    }
    bareStates.set(bareEnded.runId, 'ended');
    await releaseUntilSettled(bareEnded.completion);
    await expect(bareEnded.completion).resolves.toMatchObject({ state: 'ended' });
    expect(bareService.events(bareEnded.runId)?.events.map((entry) => entry.event.t)).toEqual(['result', 'end']);
    const bareFailed = await bareService.launch(request(cwd));
    if (bareFailed.kind !== 'launched') {
      throw new Error(bareFailed.message);
    }
    bareStates.set(bareFailed.runId, 'error');
    await releaseUntilSettled(bareFailed.completion);
    await expect(bareFailed.completion).resolves.toMatchObject({ state: 'error', failure: 'Runner run failed' });
    expect(bareService.events(bareFailed.runId)?.events.map((entry) => entry.event.t)).toEqual(['error']);
    const bareCanceled = await bareService.launch(request(cwd));
    if (bareCanceled.kind !== 'launched') {
      throw new Error(bareCanceled.message);
    }
    bareStates.set(bareCanceled.runId, 'canceled');
    await releaseUntilSettled(bareCanceled.completion);
    await expect(bareCanceled.completion).resolves.toMatchObject({ state: 'canceled' });
    expect(bareService.events(bareCanceled.runId)?.events.map((entry) => entry.event.t)).toEqual(['canceled']);

    // A fresh service over the same home reads every record back: routed
    // runs keep their route, local runs stay local.
    const restarted = makeService(home, adapter, {
      runnerExecutor: transport,
      runnerExecutorEnabled: () => flag.on,
      runnerPollMs: 60_000,
      runnerSleep,
    }).service;
    expect(restarted.record(routedId)).toMatchObject({ executorRoute: 'runner', state: 'ended' });
    expect(restarted.record(silentId)).toMatchObject({ executorRoute: 'runner', state: 'canceled' });
    expect(restarted.record(launched2.runId)).toMatchObject({ executorRoute: 'runner', state: 'canceled' });
    const restartedLocal = restarted.status(local.runId);
    expect(restartedLocal.found && restartedLocal.info.state).toBe('ended');
    const restartedPlain = restarted.status(plain.runId);
    expect(restartedPlain.found && restartedPlain.info.state).toBe('ended');
    expect(restarted.record(bareEnded.runId)).toMatchObject({ executorRoute: 'runner', state: 'ended' });
    expect(restarted.events(bareEnded.runId)?.events.map((entry) => entry.event.t)).toEqual(['result', 'end']);
    expect(restarted.record(bareFailed.runId)).toMatchObject({ executorRoute: 'runner', state: 'error' });
    expect(restarted.events(bareCanceled.runId)?.events.map((entry) => entry.event.t)).toEqual(['canceled']);
  });

  it('reconciles Runner runs only in the awaited startup pass, exactly once', async () => {
    const home = makeDir('ad-svc-runner-reconcile-home-');
    const cwd = makeDir('ad-svc-runner-reconcile-cwd-');
    const adapter = fixtureAdapter('codex', { events: successEvents() });
    const runId = 'run-20260102T000000-rec001';
    const paths = runPaths(home, runId);
    fs.mkdirSync(path.dirname(paths.metaPath), { recursive: true });
    writeRunMeta(paths.metaPath, {
      runId,
      deck: DECK.id,
      client: 'codex',
      tools: 'readonly',
      cwd,
      pid: DEAD_PID,
      startedAt: new Date().toISOString(),
      state: 'running',
      executorRoute: 'runner',
      runnerRunId: runId,
      runnerSubmitKey: runId,
    });
    // Gated transport: the one refresh parks until the test releases it,
    // so a pass that starts early is observable before it can finish.
    let releaseFetch!: (snapshot: RunnerRunSnapshot | null) => void;
    const gate = new Promise<RunnerRunSnapshot | null>((resolve) => {
      releaseFetch = resolve;
    });
    let fetches = 0;
    const transport: RunnerExecutorTransport = {
      async submit(input) {
        return { runId: input.runId, state: 'running', sessionId: null, events: [] };
      },
      async lookupBySubmitKey() {
        fetches += 1;
        return gate;
      },
      async getRun() {
        fetches += 1;
        return gate;
      },
      async cancelRun() {
        return null;
      },
    };
    const { service } = makeService(home, adapter, {
      runnerExecutor: transport,
      runnerExecutorEnabled: () => true,
      runnerPollMs: 60_000,
      runnerSleep: () => new Promise(() => {}),
    });
    // Route startup order: the synchronous pass runs first. It must not
    // start a Runner refresh — a fire-and-forget pass would register the
    // run mid-read, make the awaited pass below skip it, and discard the
    // terminal reconciliation it eventually returns.
    expect(service.reconcile()).toEqual([]);
    expect(fetches).toBe(0);
    const awaited = service.reconcileRunnerRuns();
    releaseFetch({ runId, state: 'ended', sessionId: 'ses_runner', events: [] });
    await expect(awaited).resolves.toEqual([{ runId, state: 'ended', orphanSignaled: false }]);
    expect(fetches).toBe(1);
    expect(service.record(runId)).toMatchObject({ executorRoute: 'runner', state: 'ended' });
    // Exactly once: a second awaited pass returns nothing and refetches nothing.
    await expect(service.reconcileRunnerRuns()).resolves.toEqual([]);
    expect(fetches).toBe(1);
  });
});

describe('agent-run module boundary (NOT-479)', () => {
  it('imports only node built-ins and its own modules', () => {
    const dir = __dirname;
    for (const file of fs.readdirSync(dir).filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))) {
      const source = fs.readFileSync(path.join(dir, file), 'utf8');
      for (const match of source.matchAll(/from '([^']+)'/g)) {
        expect(match[1], `${file} imports ${match[1]}`).toMatch(/^(node:|\.\/)/);
      }
    }
  });
});
