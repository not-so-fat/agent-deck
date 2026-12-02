/**
 * Shared ClientAdapter contract (NOT-404), run against the Claude, Codex,
 * Cursor, and Muse adapters with fake client processes: normalized events,
 * session id capture, resume pass-through, tool-profile mapping, preflight
 * failure before start, deck mismatch before start.
 *
 * Every supported client must have a case below (asserted); a new adapter
 * extends the contract by adding a case, without touching run/log/status.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  claudeAllowedToolsForProfile,
  createClaudeAdapter,
  createCodexAdapter,
  createCursorAdapter,
  createMuseAdapter,
  createRunAdapter,
  RUN_SUPPORTED_CLIENTS,
  type AdapterStartArgs,
  type ClientAdapter,
  type CodexProbe,
  type CodexSpawn,
  type CursorProbe,
  type CursorSpawn,
  type MuseFileReader,
  type MuseProbe,
  type MuseServeSpawn,
  type NormalizedEvent,
  type RunClient,
  type RunQueryFn,
  type RunQueryMessage,
} from '@agent-deck/backend/agent-run';

import type { McpLaunchPlan } from './mcp-launcher';
import { runRunCommand, type RunDeps } from './run';

const DECK = { id: 'deck-planner', name: 'planner' };

// Verbatim capture from the owner's Mac (codex-cli 0.157.1, /tmp/smoke/cx1.jsonl):
// thread.started, a mid-stream provider error, one agent_message, turn.completed.
const CODEX_FIXTURE_LINES = fs
  .readFileSync(fileURLToPath(new URL('./run-codex.fixture.jsonl', import.meta.url)), 'utf8')
  .trim()
  .split('\n');
const CODEX_THREAD_ID = (JSON.parse(CODEX_FIXTURE_LINES[0]) as { thread_id: string }).thread_id;

// Reconstructed from the owner's smoke-test facts (see run-cursor.test.ts header).
const CURSOR_FIXTURE_TEXT = fs
  .readFileSync(fileURLToPath(new URL('./run-cursor.fixture.json', import.meta.url)), 'utf8')
  .trim();
const CURSOR_SESSION_ID = (JSON.parse(CURSOR_FIXTURE_TEXT) as { session_id: string }).session_id;

// Scripted `muse serve` session (Muse Code 1.4.25 shapes, see
// run-muse.test.ts): handshake, admission, empty global roster, exact
// session roster, turn ack, one streamed + completed agent message, and the
// completed terminal.
const MUSE_SESSION_ID = '01a23644-3122-7903-ad39-15f6b4824c65';
const MUSE_TURN_ID = '01a23644-31a6-7a6b-afb6-c65e2b10eb9a';
const MUSE_ROSTER_ROW = {
  name: 'agent-deck',
  oauth: 'notSupported',
  source: 'session',
  transport: 'streamableHttp',
};
const MUSE_SERVE_LINES = [
  JSON.stringify({ jsonrpc: '2.0', id: 1, result: { grantedCapabilities: ['sessionMcp'] } }),
  JSON.stringify({
    jsonrpc: '2.0',
    id: 2,
    result: {
      admittedSessionMcpServers: ['agent-deck'],
      session: { sessionId: MUSE_SESSION_ID, approvalMode: { mode: 'denyUnmatched' } },
      viewCursor: 'v:1',
    },
  }),
  JSON.stringify({ jsonrpc: '2.0', id: 3, result: { servers: [] } }),
  JSON.stringify({ jsonrpc: '2.0', id: 4, result: { servers: [MUSE_ROSTER_ROW] } }),
  JSON.stringify({
    jsonrpc: '2.0',
    id: 5,
    result: { commandId: 'cmd', disposition: 'started', startedNewTurn: true, status: 'accepted', turnId: MUSE_TURN_ID },
  }),
  JSON.stringify({
    jsonrpc: '2.0',
    method: 'item/started',
    params: {
      sessionId: MUSE_SESSION_ID,
      viewCursor: 'v',
      item: { itemId: 'item-1', kind: 'agentMessage', status: 'inProgress', turnId: MUSE_TURN_ID },
    },
  }),
  JSON.stringify({
    jsonrpc: '2.0',
    method: 'item/delta',
    params: { sessionId: MUSE_SESSION_ID, viewCursor: 'v', itemId: 'item-1', delta: 'contract hello' },
  }),
  JSON.stringify({
    jsonrpc: '2.0',
    method: 'item/completed',
    params: {
      sessionId: MUSE_SESSION_ID,
      viewCursor: 'v',
      item: { itemId: 'item-1', kind: 'agentMessage', status: 'completed', turnId: MUSE_TURN_ID, text: 'contract hello' },
    },
  }),
  JSON.stringify({
    jsonrpc: '2.0',
    method: 'turn/completed',
    params: { sessionId: MUSE_SESSION_ID, viewCursor: 'v', turnId: MUSE_TURN_ID, terminal: 'completed' },
  }),
];

const CLAUDE_SESSION_ID = 'ses_contract';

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

function claudeSuccessMessages(): RunQueryMessage[] {
  return [
    {
      type: 'assistant',
      session_id: CLAUDE_SESSION_ID,
      message: {
        content: [
          { type: 'text', text: 'contract hello' },
          { type: 'tool_use', name: 'Read' },
        ],
      },
    },
    { type: 'result', subtype: 'success', session_id: CLAUDE_SESSION_ID, result: 'done' },
  ];
}

function fakeClaudeQuery(
  messages: RunQueryMessage[] = claudeSuccessMessages(),
): RunQueryFn & ReturnType<typeof vi.fn> {
  const query = vi.fn(async function* (): AsyncGenerator<RunQueryMessage> {
    yield* messages;
  });
  return query as unknown as RunQueryFn & ReturnType<typeof vi.fn>;
}

function fakeCodexSpawn(
  lines: string[] = CODEX_FIXTURE_LINES,
  code = 0,
): { spawn: CodexSpawn; calls: Array<{ bin: string; argv: string[]; cwd: string }> } {
  const calls: Array<{ bin: string; argv: string[]; cwd: string }> = [];
  const spawn = vi.fn((bin: string, argv: string[], opts: { cwd: string }) => {
    calls.push({ bin, argv, cwd: opts.cwd });
    return {
      stdout: (async function* (): AsyncGenerator<string> {
        yield* lines;
      })(),
      wait: async () => ({ code, stderrTail: '' }),
    };
  });
  return { spawn: spawn as unknown as CodexSpawn, calls };
}

function okCodexProbe(): CodexProbe {
  return (bin: string, argv: string[]) =>
    argv[0] === '--version'
      ? { code: 0, stdout: 'codex-cli 0.157.1\n', stderr: '' }
      : { code: 0, stdout: '', stderr: 'Logged in using ChatGPT\n' };
}

function fakeCursorSpawn(
  stdout: string = CURSOR_FIXTURE_TEXT,
  code = 0,
): { spawn: CursorSpawn; calls: Array<{ bin: string; argv: string[]; cwd: string }> } {
  const calls: Array<{ bin: string; argv: string[]; cwd: string }> = [];
  const spawn = vi.fn((bin: string, argv: string[], opts: { cwd: string }) => {
    calls.push({ bin, argv, cwd: opts.cwd });
    return {
      stdout: (async function* (): AsyncGenerator<string> {
        yield* stdout.split('\n');
      })(),
      wait: async () => ({ code, stderrTail: '' }),
    };
  });
  return { spawn: spawn as unknown as CursorSpawn, calls };
}

function okCursorProbe(): CursorProbe {
  return (bin: string, argv: string[]) =>
    argv[0] === '--version'
      ? { code: 0, stdout: '2026.10.01-e373342\n', stderr: '' }
      : { code: 0, stdout: '{"status":"authenticated","isAuthenticated":true}\n', stderr: '' };
}

function museServeLinesFor(sessionId: string): string[] {
  return MUSE_SERVE_LINES.map((line) => line.replaceAll(MUSE_SESSION_ID, sessionId));
}

function fakeMuseServe(
  lines: string[] = MUSE_SERVE_LINES,
  code = 0,
): {
  spawn: MuseServeSpawn;
  calls: Array<{ bin: string; argv: string[]; cwd: string }>;
  sent: Array<Record<string, unknown>>;
} {
  const calls: Array<{ bin: string; argv: string[]; cwd: string }> = [];
  const sent: Array<Record<string, unknown>> = [];
  const spawn = vi.fn((bin: string, argv: string[], opts: { cwd: string }) => {
    calls.push({ bin, argv, cwd: opts.cwd });
    return {
      stdin: {
        write: (chunk: unknown): boolean => {
          for (const line of String(chunk).split('\n')) {
            if (line.trim()) {
              sent.push(JSON.parse(line) as Record<string, unknown>);
            }
          }
          return true;
        },
        end: (): void => {},
      },
      stdout: (async function* (): AsyncGenerator<string> {
        yield* lines;
      })(),
      wait: async () => ({ code, stderrTail: '' }),
      kill: (): void => {},
    };
  });
  return { spawn: spawn as unknown as MuseServeSpawn, calls, sent };
}

function okMuseProbe(): MuseProbe {
  return (bin: string, argv: string[]) => {
    if (argv[0] === '--version') {
      return { code: 0, stdout: 'Muse Code 1.4.25 (1.4.25-R9361.1)\n', stderr: '' };
    }
    if (argv[0] === 'serve' && argv[1] === '--help') {
      return {
        code: 0,
        stdout:
          'muse serve — serve an MSP session host over stdio\n  --sandbox-network <MODE>  Sandbox network mode\n  --disable-write  Disable non-shell workspace file writes\n  --disable-sandbox  Disable the filesystem sandbox\n',
        stderr: '',
      };
    }
    return { code: 1, stdout: '', stderr: '' };
  };
}

function okMuseReadFile(): MuseFileReader {
  return (filePath: string) => {
    if (filePath.endsWith(`${path.sep}muse${path.sep}auth.json`)) {
      return JSON.stringify({ schema_version: 1, providers: { meta: { mechanism: 'oauth' } } });
    }
    return null;
  };
}

type ClientLaunchRecord =
  | { client: 'claude'; prompt: string; options: Record<string, unknown> }
  | { client: 'codex'; bin: string; argv: string[]; cwd: string }
  | { client: 'cursor'; bin: string; argv: string[]; cwd: string }
  | { client: 'muse'; bin: string; argv: string[]; cwd: string; sent: Array<Record<string, unknown>> };

type ContractCase = {
  id: RunClient;
  adapter: ClientAdapter;
  expectedKinds: Array<NormalizedEvent['kind']>;
  expectedSessionId: string;
  clientInvocations: () => number;
  launch: (overrides?: Partial<AdapterStartArgs>) => Promise<ClientLaunchRecord>;
  runArgs: (cwd: string, extra?: string[]) => string[];
  runDeps: (cwd: string, homeDir: string) => RunDeps;
  clientRunCalls: (deps: RunDeps) => number;
};

function makeClaudeCase(): ContractCase {
  const query = fakeClaudeQuery();
  const adapter = createClaudeAdapter({ query });
  const baseArgs: AdapterStartArgs = { cwd: '/tmp/contract', prompt: 'brief', tools: 'readonly' };
  return {
    id: 'claude',
    adapter,
    expectedKinds: ['text', 'tool', 'result'],
    expectedSessionId: CLAUDE_SESSION_ID,
    clientInvocations: () => query.mock.calls.length,
    launch: async (overrides = {}) => {
      const callIndex = query.mock.calls.length;
      for await (const _event of adapter.start({ ...baseArgs, ...overrides })) {
        // Drain; the launch record is the assertion surface.
      }
      const params = query.mock.calls[callIndex][0] as {
        prompt: string;
        options: Record<string, unknown>;
      };
      return { client: 'claude', prompt: params.prompt, options: params.options };
    },
    runArgs: (cwd, extra = []) => ['planner', '--client', 'claude', '--cwd', cwd, ...extra],
    runDeps: (cwd, homeDir) => {
      const query = fakeClaudeQuery();
      return {
        query,
        // Real adapter behavior with the NOT-669 gate bypassed: the
        // contract covers the adapter mapping, not the sibling-ticket one.
        createAdapter: (client) => ({
          ...createRunAdapter(client, { claude: { query } }),
          profileEnforcement: () => ({ ok: true as const }),
        }),
        resolveDeck: async () => ({ ...DECK }),
        resolveLaunchPlan: async () => matchingPlan(cwd),
        homeDir,
        // The contract covers the adapter, not the NOT-405 CLI preflight;
        // stub the probe passing so the test never depends on machine state.
        claudeProbe: vi.fn(async () => ({ ok: true as const })),
      };
    },
    clientRunCalls: (deps) => (deps.query as unknown as ReturnType<typeof vi.fn>).mock.calls.length,
  };
}

function makeCodexCase(): ContractCase {
  const { spawn, calls } = fakeCodexSpawn();
  const adapter = createCodexAdapter({ probe: okCodexProbe(), spawn, isGitRepo: () => true });
  const baseArgs: AdapterStartArgs = { cwd: '/tmp/contract', prompt: 'brief', tools: 'readonly' };
  return {
    id: 'codex',
    adapter,
    expectedKinds: ['notice', 'text', 'result'],
    expectedSessionId: CODEX_THREAD_ID,
    clientInvocations: () => calls.length,
    launch: async (overrides = {}) => {
      for await (const _event of adapter.start({ ...baseArgs, ...overrides })) {
        // Drain; the launch record is the assertion surface.
      }
      const last = calls.at(-1) ?? { bin: '', argv: [] as string[], cwd: '' };
      return { client: 'codex', bin: last.bin, argv: last.argv, cwd: last.cwd };
    },
    runArgs: (cwd, extra = []) => ['planner', '--client', 'codex', '--cwd', cwd, ...extra],
    runDeps: (cwd, homeDir) => {
      const { spawn: runSpawn } = fakeCodexSpawn();
      const codex = { probe: okCodexProbe(), spawn: runSpawn, isGitRepo: () => true };
      return {
        codex,
        createAdapter: (client) => ({
          ...createRunAdapter(client, { codex }),
          profileEnforcement: () => ({ ok: true as const }),
        }),
        resolveDeck: async () => ({ ...DECK }),
        resolveLaunchPlan: async () => matchingPlan(cwd),
        homeDir,
      };
    },
    clientRunCalls: (deps) =>
      (deps.codex?.spawn as unknown as ReturnType<typeof vi.fn>).mock.calls.length,
  };
}

function makeCursorCase(): ContractCase {
  const { spawn, calls } = fakeCursorSpawn();
  const osHome = makeDir('agent-deck-contract-oshome-');
  const adapter = createCursorAdapter({
    probe: okCursorProbe(),
    spawn,
    readFile: () => null,
    homedir: () => osHome,
  });
  const baseArgs: AdapterStartArgs = {
    cwd: '/tmp/contract',
    prompt: 'brief',
    tools: 'readonly',
    runToken: 'c'.repeat(64),
  };
  return {
    id: 'cursor',
    adapter,
    expectedKinds: ['text', 'result'],
    expectedSessionId: CURSOR_SESSION_ID,
    clientInvocations: () => calls.length,
    launch: async (overrides = {}) => {
      for await (const _event of adapter.start({ ...baseArgs, ...overrides })) {
        // Drain; the launch record is the assertion surface.
      }
      const last = calls.at(-1) ?? { bin: '', argv: [] as string[], cwd: '' };
      return { client: 'cursor', bin: last.bin, argv: last.argv, cwd: last.cwd };
    },
    runArgs: (cwd, extra = []) => ['planner', '--client', 'cursor', '--cwd', cwd, ...extra],
    runDeps: (cwd, homeDir) => {
      const { spawn: runSpawn } = fakeCursorSpawn();
      const cursor = { probe: okCursorProbe(), spawn: runSpawn };
      return {
        cursor,
        createAdapter: (client) => ({
          ...createRunAdapter(client, { cursor }),
          profileEnforcement: () => ({ ok: true as const }),
        }),
        resolveDeck: async () => ({ ...DECK }),
        resolveLaunchPlan: async () => matchingPlan(cwd),
        homeDir,
      };
    },
    clientRunCalls: (deps) =>
      (deps.cursor?.spawn as unknown as ReturnType<typeof vi.fn>).mock.calls.length,
  };
}

function makeMuseCase(): ContractCase {
  const { spawn, calls } = fakeMuseServe();
  const adapter = createMuseAdapter({ probe: okMuseProbe(), spawn, readFile: okMuseReadFile() });
  const baseArgs: AdapterStartArgs = {
    cwd: '/tmp/contract',
    prompt: 'brief',
    tools: 'readonly',
    runToken: 'm'.repeat(64),
  };
  return {
    id: 'muse',
    adapter,
    expectedKinds: ['text', 'result'],
    expectedSessionId: MUSE_SESSION_ID,
    clientInvocations: () => calls.length,
    launch: async (overrides = {}) => {
      // A fresh host per launch so session/resume echoes the requested id.
      const sessionId = overrides.resumeId ?? MUSE_SESSION_ID;
      const fresh = fakeMuseServe(museServeLinesFor(sessionId));
      const freshAdapter = createMuseAdapter({
        probe: okMuseProbe(),
        spawn: fresh.spawn,
        readFile: okMuseReadFile(),
      });
      for await (const _event of freshAdapter.start({ ...baseArgs, ...overrides })) {
        // Drain; the launch record is the assertion surface.
      }
      const last = fresh.calls.at(-1) ?? { bin: '', argv: [] as string[], cwd: '' };
      return { client: 'muse', bin: last.bin, argv: last.argv, cwd: last.cwd, sent: fresh.sent };
    },
    runArgs: (cwd, extra = []) => ['planner', '--client', 'muse', '--cwd', cwd, ...extra],
    runDeps: (cwd, homeDir) => {
      const { spawn: runSpawn } = fakeMuseServe();
      const muse = { probe: okMuseProbe(), spawn: runSpawn, readFile: okMuseReadFile() };
      return {
        muse,
        createAdapter: (client) => ({
          ...createRunAdapter(client, { muse }),
          profileEnforcement: () => ({ ok: true as const }),
        }),
        resolveDeck: async () => ({ ...DECK }),
        resolveLaunchPlan: async () => matchingPlan(cwd),
        homeDir,
      };
    },
    clientRunCalls: (deps) =>
      (deps.muse?.spawn as unknown as ReturnType<typeof vi.fn>).mock.calls.length,
  };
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

function expectWellFormed(event: NormalizedEvent): void {
  switch (event.kind) {
    case 'text':
      expect(typeof event.text).toBe('string');
      expect(event.text.length).toBeGreaterThan(0);
      break;
    case 'tool':
      expect(typeof event.name).toBe('string');
      expect(event.name.length).toBeGreaterThan(0);
      break;
    case 'result':
      expect(typeof event.subtype).toBe('string');
      expect('result' in event).toBe(true);
      break;
    case 'notice':
      expect(typeof event.message).toBe('string');
      expect(event.message.length).toBeGreaterThan(0);
      break;
    case 'denial':
      expect(typeof event.target).toBe('string');
      expect(event.target.length).toBeGreaterThan(0);
      expect(typeof event.reason).toBe('string');
      expect(typeof event.denialKind).toBe('string');
      break;
    default:
      expect.unreachable(`unknown normalized kind: ${JSON.stringify(event)}`);
  }
  if (event.sessionId !== undefined) {
    expect(event.sessionId.length).toBeGreaterThan(0);
  }
}

const CASES = [
  { id: 'claude', make: makeClaudeCase },
  { id: 'codex', make: makeCodexCase },
  { id: 'cursor', make: makeCursorCase },
  { id: 'muse', make: makeMuseCase },
] as const;

describe('adapter contract coverage', () => {
  it('covers every supported client', () => {
    expect(CASES.map((entry) => entry.id)).toEqual([...RUN_SUPPORTED_CLIENTS]);
  });
});

describe.each(CASES)('adapter contract: $id', ({ make }) => {
  it('emits well-formed normalized events in order', async () => {
    const kase = make();

    const events: NormalizedEvent[] = [];
    for await (const event of kase.adapter.start({
      cwd: '/tmp/contract',
      prompt: 'brief',
      tools: 'readonly',
      // Adapters with per-run worker MCP identity (NOT-671) require it.
      runToken: 'contract-run-token',
    })) {
      events.push(event);
    }

    expect(events.map((event) => event.kind)).toEqual(kase.expectedKinds);
    for (const event of events) {
      expectWellFormed(event);
    }
  });

  it('captures the client session id on the result', async () => {
    const kase = make();

    const events: NormalizedEvent[] = [];
    for await (const event of kase.adapter.start({
      cwd: '/tmp/contract',
      prompt: 'brief',
      tools: 'readonly',
      // Adapters with per-run worker MCP identity (NOT-671) require it.
      runToken: 'contract-run-token',
    })) {
      events.push(event);
    }

    const last = events.at(-1);
    expect(last?.kind).toBe('result');
    expect(last).toMatchObject({ sessionId: kase.expectedSessionId });
  });

  it('passes resume through to the client process', async () => {
    const kase = make();

    const record = await kase.launch({ resumeId: 'resume_contract_1' });

    if (record.client === 'claude') {
      expect(record.options['resume']).toBe('resume_contract_1');
    } else if (record.client === 'codex') {
      expect(record.argv[0]).toBe('exec');
      expect(record.argv[1]).toBe('resume');
      // The thread id and prompt are positionals after the `--` terminator,
      // so neither can be parsed as a resume option.
      const sep = record.argv.indexOf('--');
      expect(sep).toBeGreaterThan(0);
      expect(record.argv.slice(sep + 1)).toEqual(['resume_contract_1', 'brief']);
    } else if (record.client === 'cursor') {
      const flag = record.argv.indexOf('--resume');
      expect(flag).toBeGreaterThan(0);
      expect(record.argv[flag + 1]).toBe('resume_contract_1');
      // The prompt is a positional after the `--` terminator, so a
      // dash-leading brief cannot be parsed as a cursor-agent option.
      const sep = record.argv.indexOf('--');
      expect(sep).toBeGreaterThan(flag);
      expect(record.argv.slice(sep + 1)).toEqual(['brief']);
    } else if (record.client === 'muse') {
      expect(record.argv[0]).toBe('serve');
      const resume = record.sent.find((line) => line.method === 'session/resume')?.params as Record<
        string,
        unknown
      >;
      expect(resume?.sessionId).toBe('resume_contract_1');
      // The prompt travels in turn input, so it can never be parsed as a
      // muse option; the serve argv is posture-only.
      const turn = record.sent.find((line) => line.method === 'turn/start')?.params as {
        input: Array<{ type: string; text: string }>;
      };
      expect(turn?.input).toEqual([{ type: 'text', text: 'brief' }]);
      expect(record.argv).not.toContain('brief');
      expect(record.argv).not.toContain('resume_contract_1');
    } else {
      expect.unreachable('unknown client record');
    }
  });

  it('maps the readonly and edit tool profiles', async () => {
    const kase = make();

    const readonlyRecord = await kase.launch({ tools: 'readonly' });
    const editRecord = await kase.launch({ tools: 'edit' });

    if (readonlyRecord.client === 'claude' && editRecord.client === 'claude') {
      expect(readonlyRecord.options['allowedTools']).toEqual([
        ...claudeAllowedToolsForProfile('readonly'),
      ]);
      expect(editRecord.options['allowedTools']).toEqual([...claudeAllowedToolsForProfile('edit')]);
      expect(readonlyRecord.options['permissionMode']).toBe('default');
      expect(readonlyRecord.options['settingSources']).toEqual([]);
      expect(JSON.stringify({ ...editRecord.options, canUseTool: undefined })).not.toContain(
        'bypassPermissions',
      );
    } else if (readonlyRecord.client === 'codex' && editRecord.client === 'codex') {
      expect(readonlyRecord.argv).toContain('-s');
      expect(readonlyRecord.argv).toContain('read-only');
      expect(editRecord.argv).toContain('workspace-write');
      for (const record of [readonlyRecord, editRecord]) {
        expect(record.argv).not.toContain('--dangerously-bypass-approvals-and-sandbox');
      }
    } else if (readonlyRecord.client === 'cursor' && editRecord.client === 'cursor') {
      expect(readonlyRecord.argv).toContain('--trust');
      expect(readonlyRecord.argv).toContain('--plan');
      expect(readonlyRecord.argv).not.toContain('--force');
      expect(readonlyRecord.argv).toContain('enabled');
      expect(readonlyRecord.argv).not.toContain('disabled');
      expect(editRecord.argv).toContain('--trust');
      expect(editRecord.argv).toContain('--force');
      expect(editRecord.argv).not.toContain('--plan');
      expect(editRecord.argv).toContain('disabled');
      expect(editRecord.argv).not.toContain('enabled');
      for (const record of [readonlyRecord, editRecord]) {
        expect(record.argv).toContain('--sandbox');
        expect(record.argv).toContain('--approve-mcps');
        expect(record.argv).not.toContain('--yolo');
      }
    } else if (readonlyRecord.client === 'muse' && editRecord.client === 'muse') {
      expect(readonlyRecord.argv[0]).toBe('serve');
      expect(readonlyRecord.argv).toContain('--disable-write');
      expect(readonlyRecord.argv).toContain('--sandbox-network');
      expect(readonlyRecord.argv).toContain('restricted');
      expect(readonlyRecord.argv).not.toContain('--disable-sandbox');
      expect(editRecord.argv[0]).toBe('serve');
      expect(editRecord.argv).toContain('--disable-sandbox');
      expect(editRecord.argv).not.toContain('--sandbox-network');
      expect(editRecord.argv).not.toContain('--disable-write');
      for (const record of [readonlyRecord, editRecord]) {
        // Approval is wire-selected denyUnmatched, never an argv flag.
        expect(record.argv).not.toContain('--approval-mode');
        const start = record.sent.find((line) => line.method === 'session/start')?.params as Record<
          string,
          unknown
        >;
        expect(start?.approvalMode).toBe('denyUnmatched');
        for (const forbidden of [
          '--yolo',
          '--trust-workspace',
          '--disable-approval',
          '--permission-profile',
          '--disable-shell',
          '--disable-web-tools',
        ]) {
          expect(record.argv).not.toContain(forbidden);
        }
      }
    } else {
      expect.unreachable('mixed client records');
    }
  });

  it('preflight failure exits non-zero before the client starts', async () => {
    const cwd = makeDir('agent-deck-contract-cwd-');
    const homeDir = makeDir('agent-deck-contract-home-');
    const kase = make();
    let deps: RunDeps;
    let invocations: () => number;
    if (kase.id === 'claude') {
      const loadQuery = vi.fn(() => {
        throw new Error('contract sdk missing');
      });
      deps = {
        claude: { loadQuery },
        resolveDeck: async () => ({ ...DECK }),
        resolveLaunchPlan: async () => matchingPlan(cwd),
        homeDir,
        // Pass the NOT-405 CLI preflight so the adapter preflight under
        // test is what fails (machine-independent: no real `claude` probe).
        claudeProbe: vi.fn(async () => ({ ok: true as const })),
      };
      invocations = () => loadQuery.mock.calls.length;
      const code = await runRunCommand(kase.runArgs(cwd, ['--prompt', 'brief']), deps);
      expect(code).not.toBe(0);
      expect(errors.join('\n')).toContain('contract sdk missing');
      // Preflight probed once; start never ran, so the loader ran exactly once.
      expect(invocations()).toBe(1);
      return;
    }
    if (kase.id === 'cursor') {
      const { spawn } = fakeCursorSpawn();
      const probe = vi.fn(() => ({ code: 127, stdout: '', stderr: '' }));
      deps = {
        cursor: { probe, spawn },
        resolveDeck: async () => ({ ...DECK }),
        resolveLaunchPlan: async () => matchingPlan(cwd),
        homeDir,
      };
      invocations = () => (spawn as unknown as ReturnType<typeof vi.fn>).mock.calls.length;
      const code = await runRunCommand(kase.runArgs(cwd, ['--prompt', 'brief']), deps);
      expect(code).not.toBe(0);
      expect(errors.join('\n')).toMatch(/cursor-agent CLI not found/);
      expect(invocations()).toBe(0);
      return;
    }
    if (kase.id === 'muse') {
      const { spawn } = fakeMuseServe();
      const probe = vi.fn(() => ({ code: 127, stdout: '', stderr: '' }));
      deps = {
        muse: { probe, spawn, readFile: okMuseReadFile() },
        resolveDeck: async () => ({ ...DECK }),
        resolveLaunchPlan: async () => matchingPlan(cwd),
        homeDir,
      };
      invocations = () => (spawn as unknown as ReturnType<typeof vi.fn>).mock.calls.length;
      const code = await runRunCommand(kase.runArgs(cwd, ['--prompt', 'brief']), deps);
      expect(code).not.toBe(0);
      expect(errors.join('\n')).toMatch(/muse CLI not found/);
      expect(invocations()).toBe(0);
      return;
    }
    const { spawn } = fakeCodexSpawn();
    const probe = vi.fn(() => ({ code: 127, stdout: '', stderr: '' }));
    deps = {
      codex: { probe, spawn, isGitRepo: () => true },
      resolveDeck: async () => ({ ...DECK }),
      resolveLaunchPlan: async () => matchingPlan(cwd),
      homeDir,
    };
    invocations = () => (spawn as unknown as ReturnType<typeof vi.fn>).mock.calls.length;
    const code = await runRunCommand(kase.runArgs(cwd, ['--prompt', 'brief']), deps);
    expect(code).not.toBe(0);
    expect(errors.join('\n')).toMatch(/codex CLI not found/);
    expect(invocations()).toBe(0);
  });

  it('deck mismatch exits non-zero before the client starts', async () => {
    const cwd = makeDir('agent-deck-contract-cwd-');
    const homeDir = makeDir('agent-deck-contract-home-');
    const kase = make();
    const deps = kase.runDeps(cwd, homeDir);
    deps.resolveLaunchPlan = (async () => ({
      ...matchingPlan(cwd),
      deckId: 'deck-other',
      deckName: 'other',
    })) as RunDeps['resolveLaunchPlan'];

    const code = await runRunCommand(kase.runArgs(cwd, ['--prompt', 'brief']), deps);

    expect(code).not.toBe(0);
    expect(errors.join('\n')).toMatch(/mis-bound/);
    expect(kase.clientRunCalls(deps)).toBe(0);
  });

  it('completes a run end to end with the session id in the final line', async () => {
    const cwd = makeDir('agent-deck-contract-cwd-');
    const homeDir = makeDir('agent-deck-contract-home-');
    const kase = make();

    const code = await runRunCommand(kase.runArgs(cwd, ['--prompt', 'brief']), kase.runDeps(cwd, homeDir));

    expect(code).toBe(0);
    expect(logs.at(-1)).toContain(`sessionId ${kase.expectedSessionId}`);
  });
});
