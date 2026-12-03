/**
 * Muse adapter tests (NOT-407): the `muse serve` session flow over stdio,
 * tool-profile serve argv, resume, preflight, the entryless worker config,
 * per-session MCP admission verification, and the session-receipt deck check.
 *
 * The scripted host streams below mirror the echo-provider captures on Muse
 * Code 1.4.25 (1.4.25-R9361.1): `initialize` grants `sessionMcp`, then
 * `initialized`; `session/start` (or `session/resume`) with the admission
 * config echoes `admittedSessionMcpServers: ["agent-deck"]` plus the
 * session (`approvalMode.mode: "denyUnmatched"`); the host-global
 * `mcpServer/list` is `[]` and the session-effective list is exactly the
 * `agent-deck` session row; `turn/start` answers `disposition: "started"`;
 * text streams as `item/delta` on the open `agentMessage`, the authoritative
 * reply is that item's `item/completed` text, and our `turn/completed`
 * carries the terminal.
 *
 * Observed cause (NOT-735): a production `start_run` Muse worker (run entry
 * discovered in user settings, workspace untrusted) had no Agent Deck
 * tools, because Muse 1.4.25 withholds EVERY MCP server at startup in an
 * untrusted workspace — user-settings entries and `-c` host-admitted
 * entries alike — so an `exec`-based worker can never bind its run entry
 * there. Repair round 5 replaces `exec` with a `serve` session host plus
 * native per-session admission (`MUSE_EXPERIMENTAL_SESSION_MCP_ADMISSION=1`
 * in the child env only): the workspace stays untrusted (no `trust.json`,
 * no `--trust-workspace`, `trustOverride: false`), the worker settings
 * carry no MCP entry at all, and the run's `agent-deck` entry (daemon URL
 * plus workspace, launch-deck, playbook-pin, and worker-token headers)
 * travels in the session admission config. Suppression is structural —
 * verified live with a foreign project `.mcp.json` in a scratch git repo
 * (effective roster exactly `[agent-deck source=session]`, global roster
 * `[]`) — and the run-token header never lands on disk (marker-header
 * probe: no on-disk hit under the serve home, session log included).
 * Without the child opt-in the host explicitly refuses
 * (`session_mcp_admission_unserved`); the adapter fails closed there, on a
 * missing `sessionMcp` grant, and on any inexact echo or roster — always
 * before a turn is sent.
 *
 * Permission finding: no named permission profile exists (1.4.4 shipped
 * none and user settings accept none), so `--permission-profile` is never
 * emitted. Enforcement (NOT-671): the serve host spawns with the profile's
 * sandbox posture — readonly adds `--disable-write` plus `--sandbox-network
 * restricted` (sandbox on); edit adds `--disable-sandbox` (sandbox off, so
 * agent-home writes work) — and every session runs wire approval
 * `denyUnmatched`. `--disable-shell` is never passed (it would block
 * readonly shell reads). The gate fails closed unless `muse serve --help`
 * lists every flag the requested profile needs.
 *
 * Repair round 6 cause (Muse Code 1.4.25, 1.4.25-R9361.1): a host smoke
 * with loopback access started cleanly and admitted only `agent-deck`,
 * then the readonly session denied `get_session_context` with
 * `deny_unmatched` ("no policy rule allows this action"). There is no
 * launcher-side MCP tool allowlist on this build — the session entry
 * ignores `enabled_tools`/`disabled_tools` and every camelCase spelling
 * (inventory stays unfiltered), a same-named settings entry conflicts
 * (`session_mcp_name_conflict`), `approvalRules` is shell-prefix-only and
 * unserved, `allowedBuiltInTools` is unserved
 * (`built_in_tool_restriction_unserved`), `approval-policy.json` holds
 * only computer-use app lists, and a flag-fixed session cannot select a
 * profile — so the allow rule Muse honors is the MCP `readOnlyHint` tool
 * annotation (`mcp_read_only_hint_admissible` trigger). The daemon now
 * advertises the readonly-allowed reads (and `call_service_tool` for
 * readonly workers, server-side gated to read-only targets) with the hint,
 * derived from the shared worker profile; the launcher half is unchanged
 * (untrusted workspace, `denyUnmatched`, admission entry, launch headers).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { McpLaunchPlan } from './mcp-launcher';
import type { RunToolsProfile } from '@agent-deck/backend/agent-run';
import {
  assertMuseAdmissionEcho,
  assertMuseApprovalEcho,
  assertMuseHostMcpEmpty,
  assertMuseSessionMcpGranted,
  assertMuseSessionRoster,
  assertSafeMuseResumeId,
  buildMuseServeArgv,
  buildMuseSessionMcpEntry,
  buildMuseSessionResumeParams,
  buildMuseSessionStartParams,
  buildMuseTurnStartParams,
  buildMuseWorkerSettingsDocument,
  cleanupMuseWorkerConfig,
  createMuseAdapter,
  createMuseServeStreamContext,
  createRunAdapter,
  isMuseAdmissionUnserved,
  isMuseServeTurnCompleted,
  MUSE_EDIT_ONLY_FLAGS,
  MUSE_FLAGS_FOR_PROFILE,
  MUSE_FORBIDDEN_FLAGS,
  MUSE_SERVE_ADMISSION_ENV_VAR,
  MUSE_SERVE_APPROVAL_MODE,
  mcpToolReadOnlyHint,
  museAdmissionUnservedRemedy,
  museCommandId,
  museDenialFromToolItem,
  museDenialFromTurnFailure,
  museServeEnforcementSupported,
  museServeEventsFromNotification,
  museServeHelpSupportsEnforcement,
  MUSE_SERVE_VERSION_NOTE,
  setupMuseWorkerConfig,
  type MuseFileReader,
  type MuseProbe,
  type MuseServeSpawn,
  type MuseServeStreamContext,
} from '@agent-deck/backend/agent-run';
import { runRunCommand, type RunDeps, type RunMeta } from './run';

const DECK = { id: 'deck-planner', name: 'planner' };

const MUSE_SESSION_ID = '01a23644-3122-7903-ad39-15f6b4824c65';
const MUSE_TURN_ID = '01a23644-31a6-7a6b-afb6-c65e2b10eb9a';

const json = (value: unknown): string => JSON.stringify(value);
const response = (id: number, result: unknown): string =>
  json({ jsonrpc: '2.0', id, result });
const responseError = (id: number, error: unknown): string =>
  json({ jsonrpc: '2.0', id, error });
const notif = (method: string, params: unknown): string =>
  json({ jsonrpc: '2.0', method, params });

function initResultLine(id = 1, granted: string[] = ['sessionMcp']): string {
  return response(id, { grantedCapabilities: granted });
}

function sessionObject(sessionId: string, approvalMode = 'denyUnmatched'): Record<string, unknown> {
  return { sessionId, approvalMode: { mode: approvalMode, source: 'startup' } };
}

function startResultLine(
  id: number,
  sessionId: string,
  opts: { admitted?: unknown; approvalMode?: string } = {},
): string {
  // An explicit `admitted: undefined` omits the member (the pre-feature
  // host shape); an absent option echoes the run entry.
  const result: Record<string, unknown> = {
    session: sessionObject(sessionId, opts.approvalMode),
    viewCursor: 'v:1',
  };
  result.admittedSessionMcpServers = 'admitted' in opts ? opts.admitted : ['agent-deck'];
  return response(id, result);
}

function resumeResultLine(
  id: number,
  sessionId: string,
  opts: { admitted?: unknown; approvalMode?: string } = {},
): string {
  const result: Record<string, unknown> = {
    session: sessionObject(sessionId, opts.approvalMode),
    viewCursor: 'v:2',
  };
  result.admittedSessionMcpServers = 'admitted' in opts ? opts.admitted : ['agent-deck'];
  return response(id, result);
}

const AGENT_DECK_ROSTER_ROW = {
  name: 'agent-deck',
  oauth: 'notSupported',
  source: 'session',
  transport: 'streamableHttp',
};

function listResultLine(id: number, servers: unknown[]): string {
  return response(id, { servers });
}

function turnAckLine(id: number, turnId: string, disposition = 'started'): string {
  return response(id, {
    commandId: 'cmd-1',
    disposition,
    startedNewTurn: disposition === 'started',
    status: 'accepted',
    turnId,
  });
}

function itemStartedLine(sessionId: string, item: Record<string, unknown>): string {
  return notif('item/started', { sessionId, viewCursor: 'v', item });
}

function itemDeltaLine(sessionId: string, itemId: string, delta: string, field?: string): string {
  return notif('item/delta', {
    sessionId,
    viewCursor: 'v',
    itemId,
    delta,
    ...(field ? { field } : {}),
  });
}

function itemCompletedLine(sessionId: string, item: Record<string, unknown>): string {
  return notif('item/completed', { sessionId, viewCursor: 'v', item });
}

function turnCompletedLine(
  sessionId: string,
  turnId: string,
  terminal: string,
  extra: Record<string, unknown> = {},
): string {
  return notif('turn/completed', { sessionId, turnId, viewCursor: 'v', terminal, ...extra });
}

/**
 * A full successful launch: handshake, admission, empty global roster,
 * exact session roster, turn ack, one agent message streamed + completed,
 * and the completed terminal. Request ids are sequential (1..5) because
 * the driver awaits each RPC before sending the next.
 */
function successScript(sessionId: string, turnId: string, text: string, middle: string[] = []): string[] {
  const itemId = 'item-agent-1';
  return [
    initResultLine(1),
    startResultLine(2, sessionId),
    listResultLine(3, []),
    listResultLine(4, [AGENT_DECK_ROSTER_ROW]),
    turnAckLine(5, turnId),
    itemStartedLine(sessionId, { itemId, kind: 'agentMessage', status: 'inProgress', turnId, text: '' }),
    ...middle,
    itemDeltaLine(sessionId, itemId, text),
    itemCompletedLine(sessionId, { itemId, kind: 'agentMessage', status: 'completed', turnId, text }),
    turnCompletedLine(sessionId, turnId, 'completed'),
  ];
}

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
  vi.stubEnv('META_API_KEY', '');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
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

type MuseServeCall = { bin: string; argv: string[]; cwd: string; env?: NodeJS.ProcessEnv };

function fakeMuseServe(
  lines: string[] | (() => AsyncIterable<string>),
  opts: { code?: number; stderrTail?: string } = {},
): {
  spawn: MuseServeSpawn;
  calls: MuseServeCall[];
  sent: Array<Record<string, unknown>>;
  kills: () => number;
} {
  const calls: MuseServeCall[] = [];
  const sent: Array<Record<string, unknown>> = [];
  let killCount = 0;
  const linesFor = (): AsyncIterable<string> =>
    typeof lines === 'function'
      ? lines()
      : (async function* (): AsyncGenerator<string> {
          yield* lines;
        })();
  const spawn = vi.fn((bin: string, argv: string[], spawnOpts: MuseServeSpawnOpts) => {
    calls.push({ bin, argv, cwd: spawnOpts.cwd, ...(spawnOpts.env ? { env: spawnOpts.env } : {}) });
    const stdin = {
      write: (chunk: unknown): boolean => {
        for (const line of String(chunk).split('\n')) {
          if (line.trim()) {
            sent.push(JSON.parse(line) as Record<string, unknown>);
          }
        }
        return true;
      },
      end: (): void => {},
    };
    return {
      stdin,
      stdout: linesFor(),
      wait: async () => ({ code: opts.code ?? 0, stderrTail: opts.stderrTail ?? '' }),
      kill: () => {
        killCount += 1;
      },
    };
  });
  return { spawn: spawn as unknown as MuseServeSpawn, calls, sent, kills: () => killCount };
}

type MuseServeSpawnOpts = { cwd: string; env?: NodeJS.ProcessEnv };

export const MUSE_SERVE_HELP_FIXTURE =
  'muse serve — serve an MSP session host over stdio\n' +
  '      --sandbox-network <MODE>  Sandbox network mode (default: proxy-only)\n' +
  '      --disable-write  Disable non-shell workspace filesystem writes\n' +
  '      --disable-sandbox  Disable shell filesystem/network sandboxing for this host\n' +
  '      --disable-shell  Disable workspace shell execution\n';

function okMuseProbe(): MuseProbe {
  return (bin: string, argv: string[]) => {
    if (argv[0] === '--version') {
      return { code: 0, stdout: 'Muse Code 1.4.25 (1.4.25-R9361.1)\n', stderr: '' };
    }
    if (argv[0] === 'serve' && argv[1] === '--help') {
      return { code: 0, stdout: MUSE_SERVE_HELP_FIXTURE, stderr: '' };
    }
    return { code: 1, stdout: '', stderr: '' };
  };
}

const AUTH_JSON = JSON.stringify({
  schema_version: 1,
  providers: { meta: { mechanism: 'oauth', storage: 'keychain' } },
});

/** Canned auth: signed in unless overridden (nothing else is read). */
function fakeMuseReadFile(overrides: { auth?: string | null } = {}): MuseFileReader {
  return (filePath: string): string | null => {
    if (filePath.endsWith(`${path.sep}muse${path.sep}auth.json`)) {
      return overrides.auth === undefined ? AUTH_JSON : overrides.auth;
    }
    return null;
  };
}

function makeDeps(
  cwd: string,
  homeDir: string,
  overrides: {
    lines?: string[] | (() => AsyncIterable<string>);
    code?: number;
    stderrTail?: string;
    probe?: MuseProbe;
    readFile?: MuseFileReader;
    plan?: McpLaunchPlan | null;
    serveTimeoutMs?: number;
    /** When true the real NOT-671 profile gate runs instead of the bypass. */
    enforceProfile?: boolean;
  } = {},
): RunDeps & { calls: MuseServeCall[]; sent: Array<Record<string, unknown>> } {
  const { spawn, calls, sent } = fakeMuseServe(overrides.lines ?? successScript(MUSE_SESSION_ID, MUSE_TURN_ID, 'echo: remember kiwi'), {
    ...(overrides.code !== undefined ? { code: overrides.code } : {}),
    ...(overrides.stderrTail !== undefined ? { stderrTail: overrides.stderrTail } : {}),
  });
  const muse: RunDeps['muse'] = {
    probe: overrides.probe ?? okMuseProbe(),
    spawn,
    readFile: overrides.readFile ?? fakeMuseReadFile(),
    ...(overrides.serveTimeoutMs !== undefined ? { serveTimeoutMs: overrides.serveTimeoutMs } : {}),
  };
  return {
    calls,
    sent,
    muse,
    // Real adapter behavior with the NOT-669 gate bypassed (unless the test
    // asks for enforcement): these tests exercise mapping.
    ...(overrides.enforceProfile
      ? {}
      : {
          createAdapter: (client: 'claude' | 'codex' | 'cursor' | 'muse') => ({
            ...createRunAdapter(client, { muse }),
            profileEnforcement: () => ({ ok: true as const }),
          }),
        }),
    resolveDeck: async (ref: string) => (ref === DECK.name || ref === DECK.id ? { ...DECK } : null),
    resolveLaunchPlan: (async () => overrides.plan ?? matchingPlan(cwd)) as RunDeps['resolveLaunchPlan'],
    homeDir,
  };
}

function museArgs(cwd: string, extra: string[] = []): string[] {
  return ['planner', '--client', 'muse', '--cwd', cwd, '--prompt', 'remember kiwi', ...extra];
}

function readJsonLines(logPath: string): Array<Record<string, unknown>> {
  return fs
    .readFileSync(logPath, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function logPathFromStdout(): string {
  return (logs.at(-1)?.match(/log (\S+) sessionId/) ?? [])[1] ?? '';
}

function readMeta(logPath: string): RunMeta {
  return JSON.parse(
    fs.readFileSync(path.join(path.dirname(logPath), 'meta.json'), 'utf8'),
  ) as RunMeta;
}

function sentMethod(sent: Array<Record<string, unknown>>, method: string): Record<string, unknown> | undefined {
  return sent.find((line) => line.method === method);
}

describe('muse serve mapping (NOT-407)', () => {
  it('a successful turn yields text, result, and end with the session id', async () => {
    const cwd = makeDir('agent-deck-muse-cwd-');
    const homeDir = makeDir('agent-deck-muse-home-');
    const deps = makeDeps(cwd, homeDir);

    const code = await runRunCommand(museArgs(cwd), deps);

    expect(code).toBe(0);
    const lines = readJsonLines(logPathFromStdout());
    expect(lines.map((line) => line.t)).toEqual(['text', 'result', 'end']);
    expect(lines[0]).toMatchObject({ t: 'text', text: 'echo: remember kiwi' });
    expect(lines[1]).toMatchObject({ t: 'result', sessionId: MUSE_SESSION_ID, subtype: 'success' });
    expect(lines[1]['result']).toBe('echo: remember kiwi');
    expect(lines[2]).toMatchObject({ t: 'end', sessionId: MUSE_SESSION_ID });
    expect(readMeta(logPathFromStdout())).toMatchObject({
      client: 'muse',
      state: 'ended',
      sessionId: MUSE_SESSION_ID,
    });
    // Launch order: initialize, session/start, two roster lists, turn/start.
    expect(deps.sent.map((line) => line.method)).toEqual([
      'initialize',
      'initialized',
      'session/start',
      'mcpServer/list',
      'mcpServer/list',
      'turn/start',
    ]);
  });

  it('the completed agent message is authoritative over streamed deltas', async () => {
    const cwd = makeDir('agent-deck-muse-cwd-');
    const homeDir = makeDir('agent-deck-muse-home-');
    const itemId = 'item-agent-9';
    const deps = makeDeps(cwd, homeDir, {
      lines: [
        initResultLine(1),
        startResultLine(2, MUSE_SESSION_ID),
        listResultLine(3, []),
        listResultLine(4, [AGENT_DECK_ROSTER_ROW]),
        turnAckLine(5, MUSE_TURN_ID),
        itemStartedLine(MUSE_SESSION_ID, { itemId, kind: 'agentMessage', status: 'inProgress', turnId: MUSE_TURN_ID }),
        itemDeltaLine(MUSE_SESSION_ID, itemId, 'ec'),
        itemDeltaLine(MUSE_SESSION_ID, itemId, 'ho'),
        itemCompletedLine(MUSE_SESSION_ID, {
          itemId,
          kind: 'agentMessage',
          status: 'completed',
          turnId: MUSE_TURN_ID,
          text: 'echo: remember kiwi',
        }),
        turnCompletedLine(MUSE_SESSION_ID, MUSE_TURN_ID, 'completed'),
      ],
    });

    expect(await runRunCommand(museArgs(cwd), deps)).toBe(0);

    const lines = readJsonLines(logPathFromStdout());
    expect(lines.map((line) => line.t)).toEqual(['text', 'text', 'result', 'end']);
    expect(lines[0]['text']).toBe('ec');
    expect(lines[1]['text']).toBe('ho');
    expect(lines[2]).toMatchObject({ subtype: 'success', result: 'echo: remember kiwi' });
  });

  it('a failed turn yields a failed result and ends the run error', async () => {
    const cwd = makeDir('agent-deck-muse-cwd-');
    const homeDir = makeDir('agent-deck-muse-home-');
    const deps = makeDeps(cwd, homeDir, {
      lines: [
        initResultLine(1),
        startResultLine(2, MUSE_SESSION_ID),
        listResultLine(3, []),
        listResultLine(4, [AGENT_DECK_ROSTER_ROW]),
        turnAckLine(5, MUSE_TURN_ID),
        turnCompletedLine(MUSE_SESSION_ID, MUSE_TURN_ID, 'failed', {
          reason: 'invalid run configuration: Required MCP server `agent-deck` failed during startup',
        }),
      ],
    });

    const code = await runRunCommand(museArgs(cwd), deps);

    expect(code).not.toBe(0);
    const lines = readJsonLines(logPathFromStdout());
    expect(lines.map((line) => line.t)).toEqual(['result', 'end']);
    expect(lines[0]).toMatchObject({ t: 'result', subtype: 'failed', sessionId: MUSE_SESSION_ID });
    expect(String(lines[0]['result'])).toContain('Required MCP server `agent-deck` failed');
    expect(readMeta(logPathFromStdout())).toMatchObject({ state: 'error', sessionId: MUSE_SESSION_ID });
  });

  it('stdout ending before the turn completes yields error', async () => {
    const cwd = makeDir('agent-deck-muse-cwd-');
    const homeDir = makeDir('agent-deck-muse-home-');
    const itemId = 'item-agent-cut';
    const deps = makeDeps(cwd, homeDir, {
      lines: [
        initResultLine(1),
        startResultLine(2, MUSE_SESSION_ID),
        listResultLine(3, []),
        listResultLine(4, [AGENT_DECK_ROSTER_ROW]),
        turnAckLine(5, MUSE_TURN_ID),
        itemStartedLine(MUSE_SESSION_ID, { itemId, kind: 'agentMessage', status: 'inProgress', turnId: MUSE_TURN_ID }),
        itemDeltaLine(MUSE_SESSION_ID, itemId, 'cut off'),
      ],
      code: 1,
      stderrTail: 'host crashed',
    });

    const code = await runRunCommand(museArgs(cwd), deps);

    expect(code).not.toBe(0);
    const lines = readJsonLines(logPathFromStdout());
    expect(lines.map((line) => line.t)).toEqual(['text', 'error']);
    expect(String(lines[1]['message'])).toContain('ended before the turn completed');
    expect(String(lines[1]['message'])).toContain('host crashed');
    expect(readMeta(logPathFromStdout())).toMatchObject({ state: 'error' });
  });

  it('a toolCall item start becomes tool lines', async () => {
    const cwd = makeDir('agent-deck-muse-cwd-');
    const homeDir = makeDir('agent-deck-muse-home-');
    const deps = makeDeps(cwd, homeDir, {
      lines: successScript('ses_tools', 'turn-tools', 'done', [
        itemStartedLine('ses_tools', {
          itemId: 'item-tool-1',
          kind: 'toolCall',
          status: 'inProgress',
          turnId: 'turn-tools',
          tool: 'read_memory',
        }),
        itemCompletedLine('ses_tools', {
          itemId: 'item-tool-1',
          kind: 'toolCall',
          status: 'completed',
          turnId: 'turn-tools',
          tool: 'read_memory',
        }),
      ]),
    });

    expect(await runRunCommand(museArgs(cwd), deps)).toBe(0);

    const lines = readJsonLines(logPathFromStdout());
    expect(lines.map((line) => line.t)).toEqual(['tool', 'text', 'result', 'end']);
    expect(lines[0]).toMatchObject({ t: 'tool', name: 'read_memory' });
  });

  it('an unparseable host line fails the run closed (protocol)', async () => {
    const cwd = makeDir('agent-deck-muse-cwd-');
    const homeDir = makeDir('agent-deck-muse-home-');
    const deps = makeDeps(cwd, homeDir, {
      lines: [initResultLine(1), 'NOT JSON {{{'],
    });

    expect(await runRunCommand(museArgs(cwd), deps)).not.toBe(0);

    const lines = readJsonLines(logPathFromStdout());
    expect(lines.map((line) => line.t)).toEqual(['error']);
    expect(String(lines[0]['message'])).toContain('unparseable');
    expect(readMeta(logPathFromStdout())).toMatchObject({ state: 'error' });
  });
});

describe('muse serve argv and tool profiles (NOT-407, enforcement NOT-671)', () => {
  it.each([
    ['readonly', ['serve', '--disable-write', '--sandbox-network', 'restricted']],
    ['edit', ['serve', '--disable-sandbox']],
  ])('serve argv for --tools %s', (tools, expected) => {
    expect(buildMuseServeArgv({ tools: tools as RunToolsProfile })).toEqual(expected);
  });

  it('each tool profile spawns its recorded posture flags (approval is wire-selected)', async () => {
    expect(MUSE_FLAGS_FOR_PROFILE).toEqual({
      readonly: ['--disable-write', '--sandbox-network', 'restricted'],
      edit: ['--disable-sandbox'],
    });
    for (const tools of ['readonly', 'edit'] as const) {
      const cwd = makeDir('agent-deck-muse-cwd-');
      const homeDir = makeDir('agent-deck-muse-home-');
      const deps = makeDeps(cwd, homeDir);

      expect(await runRunCommand(museArgs(cwd, ['--tools', tools]), deps)).toBe(0);

      expect(deps.calls).toHaveLength(1);
      expect(deps.calls[0].argv).toEqual(['serve', ...MUSE_FLAGS_FOR_PROFILE[tools]]);
      expect(deps.calls[0].cwd).toBe(cwd);
      // Approval travels on the wire, never in argv.
      const start = sentMethod(deps.sent, 'session/start')?.params as Record<string, unknown>;
      expect(start?.approvalMode).toBe('denyUnmatched');
      expect(MUSE_SERVE_APPROVAL_MODE).toBe('denyUnmatched');
      expect(readMeta(logPathFromStdout())).toMatchObject({ tools });
    }
  });

  it('enforcement flags are unconditional; shell reads stay available', () => {
    // There is no read-only --permission-profile id to go missing, so
    // enforcement is structural: every serve argv carries its profile
    // flags. --disable-shell is never passed: it would block readonly
    // shell reads too.
    const argv = buildMuseServeArgv({ tools: 'readonly' });
    expect(argv).toContain('--disable-write');
    expect(argv).toContain('--sandbox-network');
    expect(argv).toContain('restricted');
    expect(argv).not.toContain('--disable-shell');
    const editArgv = buildMuseServeArgv({ tools: 'edit' });
    expect(editArgv).toContain('--disable-sandbox');
    expect(editArgv).not.toContain('--sandbox-network');
    expect(editArgv).not.toContain('--disable-write');
    expect(editArgv).not.toContain('restricted');
    expect(editArgv).not.toContain('--disable-shell');
  });

  it('a build without the enforcement flags fails closed for both profiles before any spawn', async () => {
    // The installed muse does not list the enforcement flags (older/newer
    // build): the profile gate fails closed with a remedy and the run never
    // spawns — for readonly and edit alike.
    const noFlagsProbe: MuseProbe = (bin, argv) => {
      if (argv[0] === '--version') {
        return { code: 0, stdout: 'Muse Code 1.4.4 (1.4.4-R5419.1)\n', stderr: '' };
      }
      if (argv[0] === 'serve' && argv[1] === '--help') {
        return { code: 0, stdout: 'muse serve — serve an MSP session host over stdio\n', stderr: '' };
      }
      return { code: 1, stdout: '', stderr: '' };
    };
    expect(museServeEnforcementSupported(okMuseProbe(), 'muse', 'readonly')).toBe(true);
    expect(museServeEnforcementSupported(okMuseProbe(), 'muse', 'edit')).toBe(true);
    expect(museServeEnforcementSupported(noFlagsProbe, 'muse', 'readonly')).toBe(false);
    expect(museServeEnforcementSupported(noFlagsProbe, 'muse', 'edit')).toBe(false);

    for (const tools of ['readonly', 'edit'] as const) {
      const cwd = makeDir('agent-deck-muse-cwd-');
      const homeDir = makeDir('agent-deck-muse-home-');
      const deps = makeDeps(cwd, homeDir, { probe: noFlagsProbe, enforceProfile: true });

      const code = await runRunCommand(museArgs(cwd, ['--tools', tools]), deps);

      expect(code).not.toBe(0);
      expect(deps.calls).toHaveLength(0);
      expect(errors.join('\n')).toMatch(/enforcement unavailable/);
      expect(errors.join('\n')).toMatch(/Upgrade Muse Code/);
      expect(errors.join('\n')).toMatch(/no process was started/i);
      expect(fs.existsSync(path.join(homeDir, 'runs'))).toBe(false);
      logs = [];
      errors = [];
    }
  });

  it('no generated argv ever contains a permission bypass, --permission-profile, or a read blocker', () => {
    const profiles: RunToolsProfile[] = ['readonly', 'edit'];
    expect(MUSE_FORBIDDEN_FLAGS).toEqual([
      '--yolo',
      '--trust-workspace',
      '--disable-approval',
      '--permission-profile',
      '--disable-shell',
      '--disable-web-tools',
    ]);
    // --disable-sandbox is the one flag edit alone may pass (agent-home
    // writes need the sandbox off); readonly must never contain it.
    expect(MUSE_EDIT_ONLY_FLAGS).toEqual(['--disable-sandbox']);
    for (const tools of profiles) {
      const argv = buildMuseServeArgv({ tools });
      for (const forbidden of MUSE_FORBIDDEN_FLAGS) {
        expect(argv).not.toContain(forbidden);
      }
      expect(argv.join('\n')).not.toMatch(/yolo|bypass|trust-workspace/i);
      if (tools === 'edit') {
        for (const flag of MUSE_EDIT_ONLY_FLAGS) {
          expect(argv).toContain(flag);
        }
      } else {
        for (const flag of MUSE_EDIT_ONLY_FLAGS) {
          expect(argv).not.toContain(flag);
        }
      }
    }
  });

  it.each(['--yolo', '--trust-workspace', '--session-id', '--disable-approval'])(
    'a dash-leading resume id %j is rejected before any spawn',
    (resumeId) => {
      expect(() => assertSafeMuseResumeId(resumeId)).toThrow(/never start with '-'/);
      const adapter = createMuseAdapter({
        probe: okMuseProbe(),
        spawn: fakeMuseServe([]).spawn,
        readFile: fakeMuseReadFile(),
      });
      const plan = adapter.planStart({ cwd: '/tmp/x', prompt: 'p', tools: 'readonly', resumeId });
      expect(plan.ok).toBe(false);
      if (!plan.ok) {
        expect(plan.remedy).toMatch(/never start with '-'/);
      }
    },
  );

  it('a --resume spelling a muse flag fails closed before spawning', async () => {
    const cwd = makeDir('agent-deck-muse-cwd-');
    const homeDir = makeDir('agent-deck-muse-home-');
    const deps = makeDeps(cwd, homeDir);

    const code = await runRunCommand(museArgs(cwd, ['--resume', '--yolo']), deps);

    expect(code).not.toBe(0);
    expect(deps.calls).toHaveLength(0);
    expect(errors.join('\n')).toMatch(/never start with '-'/);
    expect(fs.existsSync(path.join(homeDir, 'runs'))).toBe(false);
  });

  it.each(['- bullet brief', '---\nfrontmatter brief', '--yolo', '--trust-workspace'])(
    'a dash-leading prompt %j travels in turn input, never in argv',
    async (prompt) => {
      const cwd = makeDir('agent-deck-muse-cwd-');
      const homeDir = makeDir('agent-deck-muse-home-');
      const deps = makeDeps(cwd, homeDir);

      expect(
        await runRunCommand(
          ['planner', '--client', 'muse', '--cwd', cwd, '--prompt', prompt],
          deps,
        ),
      ).toBe(0);

      // No prompt bytes in argv at all: the serve argv is posture only.
      expect(deps.calls[0].argv).toEqual(['serve', '--disable-write', '--sandbox-network', 'restricted']);
      const turn = sentMethod(deps.sent, 'turn/start')?.params as {
        input: Array<{ type: string; text: string }>;
      };
      expect(turn?.input).toEqual([{ type: 'text', text: prompt }]);
      expect(buildMuseTurnStartParams({ commandId: 'c', sessionId: 's', prompt }).input).toEqual([
        { type: 'text', text: prompt },
      ]);
    },
  );

  it('resume sends session/resume with the id and keeps the session', async () => {
    const cwd = makeDir('agent-deck-muse-cwd-');
    const homeDir = makeDir('agent-deck-muse-home-');
    const itemId = 'item-agent-resume';
    const deps = makeDeps(cwd, homeDir, {
      lines: [
        initResultLine(1),
        resumeResultLine(2, MUSE_SESSION_ID),
        listResultLine(3, []),
        listResultLine(4, [AGENT_DECK_ROSTER_ROW]),
        turnAckLine(5, MUSE_TURN_ID),
        itemStartedLine(MUSE_SESSION_ID, { itemId, kind: 'agentMessage', status: 'inProgress', turnId: MUSE_TURN_ID }),
        itemDeltaLine(MUSE_SESSION_ID, itemId, 'kiwi'),
        itemCompletedLine(MUSE_SESSION_ID, {
          itemId,
          kind: 'agentMessage',
          status: 'completed',
          turnId: MUSE_TURN_ID,
          text: 'kiwi',
        }),
        turnCompletedLine(MUSE_SESSION_ID, MUSE_TURN_ID, 'completed'),
      ],
    });

    const code = await runRunCommand(museArgs(cwd, ['--resume', MUSE_SESSION_ID]), deps);

    expect(code).toBe(0);
    expect(deps.calls[0].argv).toEqual(['serve', '--disable-write', '--sandbox-network', 'restricted']);
    expect(deps.sent.map((line) => line.method)).toEqual([
      'initialize',
      'initialized',
      'session/resume',
      'mcpServer/list',
      'mcpServer/list',
      'turn/start',
    ]);
    const resume = sentMethod(deps.sent, 'session/resume')?.params as Record<string, unknown>;
    expect(resume?.sessionId).toBe(MUSE_SESSION_ID);
    const lines = readJsonLines(logPathFromStdout());
    expect(lines.map((line) => line.t)).toEqual(['notice', 'text', 'result', 'end']);
    expect(String(lines[0]['message'])).toContain(`Resuming muse session ${MUSE_SESSION_ID}`);
    expect(lines.at(-1)).toMatchObject({ t: 'end', sessionId: MUSE_SESSION_ID });
  });
});

describe('muse preflight and entryless config (NOT-407)', () => {
  it('a missing binary fails preflight with a one-line remedy before any spawn', async () => {
    const cwd = makeDir('agent-deck-muse-cwd-');
    const homeDir = makeDir('agent-deck-muse-home-');
    const deps = makeDeps(cwd, homeDir, {
      probe: () => ({ code: 127, stdout: '', stderr: '' }),
    });

    const code = await runRunCommand(museArgs(cwd), deps);

    expect(code).not.toBe(0);
    expect(deps.calls).toHaveLength(0);
    expect(errors.join('\n')).toMatch(/muse CLI not found/);
    expect(errors.join('\n')).toContain('MUSE_BIN');
  });

  it('a signed-out muse fails preflight with the login remedy', async () => {
    const cwd = makeDir('agent-deck-muse-cwd-');
    const homeDir = makeDir('agent-deck-muse-home-');
    const deps = makeDeps(cwd, homeDir, {
      readFile: fakeMuseReadFile({ auth: null }),
    });

    expect(await runRunCommand(museArgs(cwd), deps)).not.toBe(0);
    expect(deps.calls).toHaveLength(0);
    expect(errors.join('\n')).toContain('muse login');
  });

  it('META_API_KEY counts as signed in without an auth file', async () => {
    vi.stubEnv('META_API_KEY', 'test-key');
    const cwd = makeDir('agent-deck-muse-cwd-');
    const homeDir = makeDir('agent-deck-muse-home-');
    const deps = makeDeps(cwd, homeDir, {
      readFile: fakeMuseReadFile({ auth: null }),
    });

    expect(await runRunCommand(museArgs(cwd), deps)).toBe(0);
    expect(deps.calls).toHaveLength(1);
  });

  it('no pre-registered MCP entry is needed: the session admission carries the run entry (NOT-671)', async () => {
    const cwd = makeDir('agent-deck-muse-cwd-');
    const homeDir = makeDir('agent-deck-muse-home-');
    // Nothing on disk but auth: no global entry, no project file is read.
    const deps = makeDeps(cwd, homeDir, { readFile: () => null });

    expect(await runRunCommand(museArgs(cwd), deps)).not.toBe(0);
    // ...unless signed in: with auth alone the run succeeds.
    const authed = makeDeps(cwd, homeDir, { readFile: fakeMuseReadFile() });
    expect(await runRunCommand(museArgs(cwd), authed)).toBe(0);
    expect(authed.calls).toHaveLength(1);
  });

  it('a successful run records no trustOverride in meta.json (untrusted worker, NOT-735)', async () => {
    const cwd = makeDir('agent-deck-muse-cwd-');
    const homeDir = makeDir('agent-deck-muse-home-');
    const deps = makeDeps(cwd, homeDir);

    expect(await runRunCommand(museArgs(cwd), deps)).toBe(0);

    expect(deps.calls[0].argv).not.toContain('--trust-workspace');
    expect(deps.calls[0].argv).not.toContain('--yolo');
    expect(readMeta(logPathFromStdout())).not.toHaveProperty('trustOverride');
  });

  it('the worker config holds entryless settings, no trust store, and carries auth through', () => {
    const configHome = makeDir('agent-deck-muse-worker-config-');
    const document = buildMuseWorkerSettingsDocument();

    expect(document).toEqual({ schema_version: 1 });
    expect(setupMuseWorkerConfig({ configHome, settingsDocument: document, authText: AUTH_JSON })).toBe(
      configHome,
    );
    expect(fs.readdirSync(path.join(configHome, 'muse')).sort()).toEqual(['auth.json', 'settings.json']);
    expect(JSON.parse(fs.readFileSync(path.join(configHome, 'muse', 'settings.json'), 'utf8'))).toEqual({
      schema_version: 1,
    });
    expect(fs.readFileSync(path.join(configHome, 'muse', 'auth.json'), 'utf8')).toBe(AUTH_JSON);
    cleanupMuseWorkerConfig(configHome);
    expect(fs.existsSync(configHome)).toBe(false);
  });

  it('start spawns with an isolated XDG_CONFIG_HOME, the admission opt-in, and a cleaned-up worker config', async () => {
    const cwd = makeDir('agent-deck-muse-cwd-');
    const homeDir = makeDir('agent-deck-muse-home-');
    const deps = makeDeps(cwd, homeDir);

    expect(await runRunCommand(museArgs(cwd), deps)).toBe(0);
    expect(deps.calls).toHaveLength(1);
    const childEnv = deps.calls[0].env;
    const childConfigHome = childEnv?.XDG_CONFIG_HOME;
    expect(childConfigHome).toBeTruthy();
    expect(childConfigHome).not.toBe(process.env.XDG_CONFIG_HOME);
    expect(childEnv?.[MUSE_SERVE_ADMISSION_ENV_VAR]).toBe('1');
    expect(MUSE_SERVE_ADMISSION_ENV_VAR).toBe('MUSE_EXPERIMENTAL_SESSION_MCP_ADMISSION');
    // The opt-in is child-only: never set globally.
    expect(process.env[MUSE_SERVE_ADMISSION_ENV_VAR]).toBeUndefined();
    // Per-run: removed after the stream ends.
    expect(fs.existsSync(childConfigHome as string)).toBe(false);
  });

  it('start without a worker token fails closed before spawn', async () => {
    const { spawn, calls } = fakeMuseServe([]);
    const adapter = createMuseAdapter({
      probe: okMuseProbe(),
      spawn,
      readFile: fakeMuseReadFile(),
    });
    await expect(async () => {
      for await (const _event of adapter.start({ cwd: '/tmp/x', prompt: 'p', tools: 'readonly' })) {
        // Drain.
      }
    }).rejects.toThrow(/without a worker token/);
    expect(calls).toHaveLength(0);
  });
});

describe('muse session receipt (NOT-407)', () => {
  function receiptScript(sessionId: string, turnId: string, deltas: string[]): string[] {
    const itemId = `item-${sessionId}`;
    return [
      initResultLine(1),
      startResultLine(2, sessionId),
      listResultLine(3, []),
      listResultLine(4, [AGENT_DECK_ROSTER_ROW]),
      turnAckLine(5, turnId),
      itemStartedLine(sessionId, { itemId, kind: 'agentMessage', status: 'inProgress', turnId }),
      ...deltas.map((delta) => itemDeltaLine(sessionId, itemId, delta)),
      itemCompletedLine(sessionId, {
        itemId,
        kind: 'agentMessage',
        status: 'completed',
        turnId,
        text: deltas.join(''),
      }),
      turnCompletedLine(sessionId, turnId, 'completed'),
    ];
  }

  it('a receipt showing a different deck ends the run error with a remedy', async () => {
    const cwd = makeDir('agent-deck-muse-cwd-');
    const homeDir = makeDir('agent-deck-muse-home-');
    const deps = makeDeps(cwd, homeDir, {
      lines: receiptScript('ses_receipt', 'turn-receipt', ['◆ other · 1 MCP · 0 keys · 0 playbooks']),
    });

    const code = await runRunCommand(museArgs(cwd), deps);

    expect(code).not.toBe(0);
    expect(errors.join('\n')).toContain('"other"');
    expect(errors.join('\n')).toContain('agent-deck use planner');
    expect(readMeta(logPathFromStdout())).toMatchObject({
      state: 'error',
      sessionId: 'ses_receipt',
    });
  });

  it('a receipt naming the requested deck ends ended', async () => {
    const cwd = makeDir('agent-deck-muse-cwd-');
    const homeDir = makeDir('agent-deck-muse-home-');
    const deps = makeDeps(cwd, homeDir, {
      lines: receiptScript('ses_receipt_ok', 'turn-receipt-ok', ['◆ planner · 1 MCP · 0 keys · 1 playbooks']),
    });

    expect(await runRunCommand(museArgs(cwd), deps)).toBe(0);
    expect(readMeta(logPathFromStdout())).toMatchObject({ state: 'ended' });
  });

  it('a receipt split across output deltas still ends the run error', async () => {
    const cwd = makeDir('agent-deck-muse-cwd-');
    const homeDir = makeDir('agent-deck-muse-home-');
    // Token-level streaming: the deck token and the closing `·` land in
    // different deltas, so no single text event matches the receipt pattern.
    const deps = makeDeps(cwd, homeDir, {
      lines: receiptScript('ses_split', 'turn-split', [
        'here is your context ◆ oth',
        'er · 1 MCP · 0 keys · 0 playbooks',
      ]),
    });

    const code = await runRunCommand(museArgs(cwd), deps);

    expect(code).not.toBe(0);
    expect(errors.join('\n')).toContain('"other"');
    expect(errors.join('\n')).toContain('agent-deck use planner');
    expect(readMeta(logPathFromStdout())).toMatchObject({
      state: 'error',
      sessionId: 'ses_split',
    });
  });
});

describe('muse session admission verification (NOT-735)', () => {
  it('the admitted echo must be exactly ["agent-deck"]', () => {
    expect(() => assertMuseAdmissionEcho(['agent-deck'], 'session/start')).not.toThrow();
    for (const admitted of [undefined, null, [], ['agent-deck', 'other'], ['other'], 'agent-deck']) {
      expect(() => assertMuseAdmissionEcho(admitted, 'session/start')).toThrow(
        /MCP isolation unavailable/,
      );
      expect(() => assertMuseAdmissionEcho(admitted, 'session/start')).toThrow(/no turn was sent/);
    }
  });

  it('the host-global roster must be empty', () => {
    expect(() => assertMuseHostMcpEmpty({ servers: [] })).not.toThrow();
    expect(() => assertMuseHostMcpEmpty({ servers: [AGENT_DECK_ROSTER_ROW] })).toThrow(
      /loaded MCP servers at startup/,
    );
    expect(() =>
      assertMuseHostMcpEmpty({
        servers: [{ name: 'foreign-probe', source: 'settings', transport: 'streamableHttp' }],
      }),
    ).toThrow(/"foreign-probe"/);
    expect(() => assertMuseHostMcpEmpty({ servers: null })).toThrow(/MCP isolation unavailable/);
  });

  it('the session roster must be exactly the admitted run entry', () => {
    expect(() => assertMuseSessionRoster({ servers: [AGENT_DECK_ROSTER_ROW] })).not.toThrow();
    // The oauth ladder is not identity: any value passes.
    expect(() =>
      assertMuseSessionRoster({ servers: [{ ...AGENT_DECK_ROSTER_ROW, oauth: 'ready' }] }),
    ).not.toThrow();
    const bad = [
      { servers: [] },
      { servers: [AGENT_DECK_ROSTER_ROW, { ...AGENT_DECK_ROSTER_ROW, name: 'other' }] },
      { servers: [{ ...AGENT_DECK_ROSTER_ROW, name: 'other' }] },
      { servers: [{ ...AGENT_DECK_ROSTER_ROW, source: 'settings' }] },
      { servers: [{ ...AGENT_DECK_ROSTER_ROW, transport: 'stdio' }] },
      { servers: null },
    ];
    for (const result of bad) {
      expect(() => assertMuseSessionRoster(result)).toThrow(/MCP isolation unavailable/);
      expect(() => assertMuseSessionRoster(result)).toThrow(/no turn was sent/);
    }
  });

  it('the session must echo wire approval denyUnmatched', () => {
    expect(() => assertMuseApprovalEcho(sessionObject('s'))).not.toThrow();
    expect(() => assertMuseApprovalEcho(sessionObject('s', 'onRequest'))).toThrow(
      /approval unavailable/,
    );
    expect(() => assertMuseApprovalEcho({ sessionId: 's' })).toThrow(/approval unavailable/);
    expect(() => assertMuseApprovalEcho(null)).toThrow(/approval unavailable/);
  });

  it('initialize must grant sessionMcp', () => {
    expect(() => assertMuseSessionMcpGranted({ grantedCapabilities: ['sessionMcp'] })).not.toThrow();
    expect(() => assertMuseSessionMcpGranted({ grantedCapabilities: [] })).toThrow(
      /did not grant the sessionMcp capability/,
    );
    expect(() => assertMuseSessionMcpGranted({})).toThrow(/did not grant/);
    expect(MUSE_SERVE_VERSION_NOTE).toBe('Muse Code 1.4.25');
  });

  it('the admission refusal is detected and carries the upgrade remedy', () => {
    const unserved = {
      code: -32602,
      data: { kind: 'invalidParams', reason: 'session_mcp_admission_unserved' },
      message: 'session/start.admitSessionMcpServers is not served by this host',
    };
    expect(isMuseAdmissionUnserved(unserved)).toBe(true);
    expect(isMuseAdmissionUnserved({ code: -32602, message: 'nope' })).toBe(false);
    expect(isMuseAdmissionUnserved(null)).toBe(false);
    expect(museAdmissionUnservedRemedy('muse')).toMatch(/session_mcp_admission_unserved/);
    expect(museAdmissionUnservedRemedy('muse')).toMatch(/Upgrade Muse Code/);
    expect(museAdmissionUnservedRemedy('muse')).toMatch(/no turn was sent/);
  });

  it('an unserved host fails the run closed with no turn sent', async () => {
    const cwd = makeDir('agent-deck-muse-cwd-');
    const homeDir = makeDir('agent-deck-muse-home-');
    const deps = makeDeps(cwd, homeDir, {
      lines: [
        initResultLine(1),
        responseError(2, {
          code: -32602,
          data: { kind: 'invalidParams', reason: 'session_mcp_admission_unserved' },
          message: 'session/start.admitSessionMcpServers is not served by this host',
        }),
      ],
    });

    expect(await runRunCommand(museArgs(cwd), deps)).not.toBe(0);

    expect(deps.sent.map((line) => line.method)).toEqual(['initialize', 'initialized', 'session/start']);
    const lines = readJsonLines(logPathFromStdout());
    expect(lines.map((line) => line.t)).toEqual(['error']);
    expect(String(lines[0]['message'])).toMatch(/admission unavailable/);
    expect(String(lines[0]['message'])).toMatch(/Upgrade Muse Code/);
    expect(readMeta(logPathFromStdout())).toMatchObject({ state: 'error' });
  });

  it('a missing capability grant fails the run closed with no turn sent', async () => {
    const cwd = makeDir('agent-deck-muse-cwd-');
    const homeDir = makeDir('agent-deck-muse-home-');
    const deps = makeDeps(cwd, homeDir, { lines: [initResultLine(1, [])] });

    expect(await runRunCommand(museArgs(cwd), deps)).not.toBe(0);
    expect(deps.sent.map((line) => line.method)).toEqual(['initialize']);
    expect(String(readJsonLines(logPathFromStdout())[0]['message'])).toMatch(/did not grant/);
  });

  it('an inexact admitted echo fails the run closed with no turn sent', async () => {
    for (const admitted of [undefined, ['agent-deck', 'other']]) {
      const cwd = makeDir('agent-deck-muse-cwd-');
      const homeDir = makeDir('agent-deck-muse-home-');
      const deps = makeDeps(cwd, homeDir, {
        lines: [initResultLine(1), startResultLine(2, MUSE_SESSION_ID, { admitted })],
      });

      expect(await runRunCommand(museArgs(cwd), deps)).not.toBe(0);
      expect(deps.sent.map((line) => line.method)).not.toContain('turn/start');
      expect(String(readJsonLines(logPathFromStdout())[0]['message'])).toMatch(
        /MCP isolation unavailable/,
      );
      logs = [];
      errors = [];
    }
  });

  it('a startup-loaded server fails the run closed with no turn sent', async () => {
    const cwd = makeDir('agent-deck-muse-cwd-');
    const homeDir = makeDir('agent-deck-muse-home-');
    const deps = makeDeps(cwd, homeDir, {
      lines: [
        initResultLine(1),
        startResultLine(2, MUSE_SESSION_ID),
        listResultLine(3, [
          { name: 'foreign-probe', oauth: 'notSupported', source: 'settings', transport: 'streamableHttp' },
        ]),
      ],
    });

    expect(await runRunCommand(museArgs(cwd), deps)).not.toBe(0);
    expect(deps.sent.map((line) => line.method)).not.toContain('turn/start');
    const message = String(readJsonLines(logPathFromStdout())[0]['message']);
    expect(message).toMatch(/MCP isolation unavailable/);
    expect(message).toMatch(/"foreign-probe"/);
  });

  it('an inexact session roster fails the run closed with no turn sent', async () => {
    const cwd = makeDir('agent-deck-muse-cwd-');
    const homeDir = makeDir('agent-deck-muse-home-');
    const deps = makeDeps(cwd, homeDir, {
      lines: [
        initResultLine(1),
        startResultLine(2, MUSE_SESSION_ID),
        listResultLine(3, []),
        listResultLine(4, [AGENT_DECK_ROSTER_ROW, { ...AGENT_DECK_ROSTER_ROW, name: 'stowaway' }]),
      ],
    });

    expect(await runRunCommand(museArgs(cwd), deps)).not.toBe(0);
    expect(deps.sent.map((line) => line.method)).not.toContain('turn/start');
    expect(String(readJsonLines(logPathFromStdout())[0]['message'])).toMatch(
      /MCP isolation unavailable/,
    );
  });

  it('a wrong approval echo fails the run closed with no turn sent', async () => {
    const cwd = makeDir('agent-deck-muse-cwd-');
    const homeDir = makeDir('agent-deck-muse-home-');
    const deps = makeDeps(cwd, homeDir, {
      lines: [initResultLine(1), startResultLine(2, MUSE_SESSION_ID, { approvalMode: 'onRequest' })],
    });

    expect(await runRunCommand(museArgs(cwd), deps)).not.toBe(0);
    expect(deps.sent.map((line) => line.method)).not.toContain('turn/start');
    expect(String(readJsonLines(logPathFromStdout())[0]['message'])).toMatch(/approval unavailable/);
  });

  it('resume echo and roster checks apply: a wrong resume echo fails with no turn sent', async () => {
    const cwd = makeDir('agent-deck-muse-cwd-');
    const homeDir = makeDir('agent-deck-muse-home-');
    const deps = makeDeps(cwd, homeDir, {
      lines: [initResultLine(1), resumeResultLine(2, MUSE_SESSION_ID, { admitted: [] })],
    });

    expect(await runRunCommand(museArgs(cwd, ['--resume', MUSE_SESSION_ID]), deps)).not.toBe(0);
    expect(deps.sent.map((line) => line.method)).not.toContain('turn/start');
    expect(String(readJsonLines(logPathFromStdout())[1]['message'])).toMatch(
      /MCP isolation unavailable/,
    );
  });

  it('a resume returning another session id fails closed', async () => {
    const cwd = makeDir('agent-deck-muse-cwd-');
    const homeDir = makeDir('agent-deck-muse-home-');
    const deps = makeDeps(cwd, homeDir, {
      lines: [initResultLine(1), resumeResultLine(2, 'other-session')],
    });

    expect(await runRunCommand(museArgs(cwd, ['--resume', MUSE_SESSION_ID]), deps)).not.toBe(0);
    expect(deps.sent.map((line) => line.method)).not.toContain('turn/start');
    expect(String(readJsonLines(logPathFromStdout())[1]['message'])).toMatch(/expected/);
  });

  it('a queued turn disposition fails closed (bounded launch runs one foreground turn)', async () => {
    const cwd = makeDir('agent-deck-muse-cwd-');
    const homeDir = makeDir('agent-deck-muse-home-');
    const deps = makeDeps(cwd, homeDir, {
      lines: [
        initResultLine(1),
        startResultLine(2, MUSE_SESSION_ID),
        listResultLine(3, []),
        listResultLine(4, [AGENT_DECK_ROSTER_ROW]),
        turnAckLine(5, MUSE_TURN_ID, 'queued'),
      ],
    });

    expect(await runRunCommand(museArgs(cwd), deps)).not.toBe(0);
    expect(String(readJsonLines(logPathFromStdout())[0]['message'])).toMatch(/not started/);
  });

  it('a silent host fails the launch on the RPC timeout', async () => {
    const cwd = makeDir('agent-deck-muse-cwd-');
    const homeDir = makeDir('agent-deck-muse-home-');
    const hanging = (): AsyncIterable<string> =>
      (async function* (): AsyncGenerator<string> {
        await new Promise(() => {});
        yield 'never';
      })();
    const deps = makeDeps(cwd, homeDir, { lines: hanging, serveTimeoutMs: 20 });

    expect(await runRunCommand(museArgs(cwd), deps)).not.toBe(0);
    expect(String(readJsonLines(logPathFromStdout())[0]['message'])).toMatch(/timed out/);
    expect(readMeta(logPathFromStdout())).toMatchObject({ state: 'error' });
  });

  it('the admission config carries only the run entry with the launch headers', async () => {
    const cwd = makeDir('agent-deck-muse-cwd-');
    const { spawn, sent } = fakeMuseServe(
      successScript('ses_headers', 'turn-headers', 'ok'),
    );
    let approvalPolicy: unknown;
    const adapter = createMuseAdapter({
      probe: okMuseProbe(),
      readFile: fakeMuseReadFile(),
      spawn(bin, args, opts) {
        approvalPolicy = JSON.parse(fs.readFileSync(
          path.join(opts.env!.XDG_CONFIG_HOME, 'muse', 'approval-policy.json'),
          'utf8',
        ));
        return spawn(bin, args, opts);
      },
    });
    for await (const _event of adapter.start({
      cwd,
      prompt: 'p',
      tools: 'readonly',
      playbookPin: { playbookId: 'pb', versionId: 'v1' },
      launchDeckId: 'deck-1',
      runToken: 't'.repeat(64),
    })) {
      // Drain.
    }
    expect(approvalPolicy).toEqual({
      schema_version: 2,
      rules: [
        'get_session_context',
        'get_session_binding',
        'get_bound_deck',
        'get_playbook',
        'call_service_tool',
      ].map((tool) => ({
        effect: 'allow',
        durability: 'local_persistent',
        reason: null,
        rule: { kind: 'tool_action', tool_name: `mcp__agent_deck__${tool}` },
      })),
    });
    const start = sentMethod(sent, 'session/start')?.params as {
      commandId: string;
      workspaceRoot: string;
      approvalMode: string;
      config: { admitSessionMcpServers: boolean; mcpServers: Record<string, unknown> };
    };
    expect(start?.workspaceRoot).toBe(cwd);
    expect(start?.approvalMode).toBe('denyUnmatched');
    expect(start?.config.admitSessionMcpServers).toBe(true);
    expect(Object.keys(start?.config.mcpServers)).toEqual(['agent-deck']);
    expect(start?.config.mcpServers['agent-deck']).toEqual({
      transport: 'streamableHttp',
      url: 'http://127.0.0.1:1110/mcp',
      headers: {
        'x-agent-deck-workspace': cwd,
        'x-agent-deck-playbook-pin': 'pb=v1',
        'x-agent-deck-deck-id': 'deck-1',
        'x-agent-deck-run-token': 't'.repeat(64),
      },
    });
    // UUIDv7 command ids: time-ordered, version and variant set.
    expect(start?.commandId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(museCommandId()).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(buildMuseSessionStartParams({ commandId: 'c', workspaceRoot: '/w', entry: { e: 1 } })).toEqual({
      commandId: 'c',
      workspaceRoot: '/w',
      approvalMode: 'denyUnmatched',
      config: { admitSessionMcpServers: true, mcpServers: { 'agent-deck': { e: 1 } } },
    });
    expect(
      buildMuseSessionResumeParams({ commandId: 'c', sessionId: 's', entry: { e: 1 } }),
    ).toEqual({
      commandId: 'c',
      sessionId: 's',
      config: { admitSessionMcpServers: true, mcpServers: { 'agent-deck': { e: 1 } } },
    });
  });

  it('the readonly worker policy permits get_session_context (NOT-735 repair round 6)', () => {
    // The launcher half pins denyUnmatched + the run admission entry
    // above; the daemon half must advertise the reads the Muse readonly
    // session has to reach, or the turn dies with deny_unmatched. The hint
    // set derives from the shared worker profile (profiles.ts), not from a
    // Muse-side list, so both halves stay classified in one place.
    for (const tool of [
      'get_session_context',
      'get_bound_deck',
      'get_playbook',
      'get_session_binding',
      'call_service_tool',
    ]) {
      expect(mcpToolReadOnlyHint('readonly', tool), `readonly ${tool}`).toBe(true);
    }
    // Mutations stay unhinted: the hint must never over-claim a write.
    for (const tool of ['update_playbook', 'bind_workspace', 'switch_deck', 'cancel_run']) {
      expect(mcpToolReadOnlyHint('readonly', tool), `readonly ${tool}`).toBe(false);
      expect(mcpToolReadOnlyHint('edit', tool), `edit ${tool}`).toBe(false);
      expect(mcpToolReadOnlyHint(null, tool), `leader ${tool}`).toBe(false);
    }
  });

  it('the session entry carries the daemon URL and the workspace, pin, deck, and token headers', () => {
    expect(buildMuseSessionMcpEntry({ workspaceRoot: '/work' })).toEqual({
      transport: 'streamableHttp',
      url: 'http://127.0.0.1:1110/mcp',
      headers: { 'x-agent-deck-workspace': '/work' },
    });
    expect(
      buildMuseSessionMcpEntry(
        {
          workspaceRoot: '/work',
          playbookPin: { playbookId: 'pb', versionId: 'v1' },
          launchDeckId: 'deck-1',
          runToken: 't'.repeat(64),
        },
        { host: '127.0.0.1', port: '2222' },
      ),
    ).toEqual({
      transport: 'streamableHttp',
      url: 'http://127.0.0.1:2222/mcp',
      headers: {
        'x-agent-deck-workspace': '/work',
        'x-agent-deck-playbook-pin': 'pb=v1',
        'x-agent-deck-deck-id': 'deck-1',
        'x-agent-deck-run-token': 't'.repeat(64),
      },
    });
  });
});

describe('muse serve event mapping edges (NOT-407)', () => {
  function parse(
    calls: Array<{ method: string; params: Record<string, unknown> | null }>,
    ctx?: MuseServeStreamContext,
  ): ReturnType<typeof museServeEventsFromNotification> {
    const context = ctx ?? createMuseServeStreamContext('s1', 't1');
    return calls.flatMap((call) => museServeEventsFromNotification(call.method, call.params, context));
  }

  it('ignores unknown methods and kinds, empty deltas, and non-text fields', () => {
    const ctx = createMuseServeStreamContext('s1', 't1');
    expect(
      parse(
        [
          { method: 'session/statusChanged', params: { sessionId: 's1', status: 'running' } },
          { method: 'turn/started', params: { sessionId: 's1', turnId: 't1' } },
          { method: 'turn/foregroundCompleted', params: { sessionId: 's1' } },
          {
            method: 'item/started',
            params: { sessionId: 's1', item: { itemId: 'u1', kind: 'userMessage', text: 'hi' } },
          },
          {
            method: 'item/completed',
            params: { sessionId: 's1', item: { itemId: 'u1', kind: 'userMessage', text: 'hi' } },
          },
          {
            method: 'item/started',
            params: { sessionId: 's1', item: { itemId: 'r1', kind: 'reminderChild' } },
          },
          {
            method: 'item/completed',
            params: { sessionId: 's1', item: { itemId: 'r1', kind: 'reminderChild' } },
          },
          { method: 'item/delta', params: { sessionId: 's1', itemId: 'a1', delta: '' } },
          { method: 'item/delta', params: { sessionId: 's1', itemId: 'a1' } },
          {
            method: 'item/updated',
            params: { sessionId: 's1', item: { itemId: 'c1', kind: 'toolCall', tool: 'shell' } },
          },
          // Tool output streams under other fields: never answer text.
          { method: 'item/delta', params: { sessionId: 's1', itemId: 'c1', delta: 'out', field: 'visibleOutput' } },
          { method: 'item/delta', params: { sessionId: 's1', itemId: 'c1', delta: 'out', field: 'text' } },
          { method: 'future/method', params: { sessionId: 's1' } },
          { method: 'item/started', params: null },
        ],
        ctx,
      ),
    ).toEqual([]);
  });

  it('maps turn/completed cancelled to a failed result', () => {
    const events = parse([
      {
        method: 'turn/completed',
        params: { sessionId: 's1', turnId: 't1', terminal: 'cancelled', reason: 'user quit' },
      },
    ]);
    expect(events).toEqual([{ kind: 'result', subtype: 'failed', result: 'user quit', sessionId: 's1' }]);
  });

  it('ignores another turn completing', () => {
    const ctx = createMuseServeStreamContext('s1', 't1');
    expect(
      parse(
        [
          {
            method: 'turn/completed',
            params: { sessionId: 's1', turnId: 'other', terminal: 'completed' },
          },
        ],
        ctx,
      ),
    ).toEqual([]);
    expect(isMuseServeTurnCompleted('turn/completed', { sessionId: 's1', turnId: 't1' }, ctx)).toBe(true);
    expect(isMuseServeTurnCompleted('turn/completed', { sessionId: 's1', turnId: 'other' }, ctx)).toBe(false);
    expect(isMuseServeTurnCompleted('turn/started', { sessionId: 's1', turnId: 't1' }, ctx)).toBe(false);
  });

  it('captures token usage onto the result event', () => {
    const ctx = createMuseServeStreamContext('s1', 't1');
    expect(
      parse(
        [
          { method: 'session/tokenUsage', params: { sessionId: 's1', usage: { totalTokens: 42 } } },
          {
            method: 'turn/completed',
            params: { sessionId: 's1', turnId: 't1', terminal: 'completed' },
          },
        ],
        ctx,
      ),
    ).toEqual([
      { kind: 'result', subtype: 'success', result: null, usage: { totalTokens: 42 }, sessionId: 's1' },
    ]);
  });

  it('routes deltas by open item kind and attaches the session id', () => {
    const ctx = createMuseServeStreamContext('s9', 't9');
    expect(
      museServeEventsFromNotification(
        'item/started',
        { sessionId: 's9', item: { itemId: 'a1', kind: 'agentMessage', status: 'inProgress' } },
        ctx,
      ),
    ).toEqual([]);
    expect(
      museServeEventsFromNotification('item/delta', { sessionId: 's9', itemId: 'a1', delta: 'hi' }, ctx),
    ).toEqual([{ kind: 'text', text: 'hi', sessionId: 's9' }]);
  });

  it('the muse adapter reports id muse and plans no trust override', async () => {
    const adapter = createMuseAdapter({
      probe: okMuseProbe(),
      spawn: fakeMuseServe([]).spawn,
      readFile: fakeMuseReadFile(),
    });
    expect(adapter.id).toBe('muse');
    expect(await adapter.preflight()).toEqual({ ok: true });
    expect(adapter.planStart({ cwd: '/tmp/x', prompt: 'p', tools: 'readonly' })).toEqual({
      ok: true,
      trustOverride: false,
    });
  });
});

describe('muse worker profile enforcement gate (NOT-671)', () => {
  it('help text must list the flags the profile passes (approval is wire-selected)', () => {
    expect(museServeHelpSupportsEnforcement(MUSE_SERVE_HELP_FIXTURE, 'readonly')).toBe(true);
    expect(museServeHelpSupportsEnforcement(MUSE_SERVE_HELP_FIXTURE, 'edit')).toBe(true);
    expect(museServeHelpSupportsEnforcement('muse serve — serve an MSP session host over stdio\n', 'edit')).toBe(
      false,
    );
    expect(
      museServeHelpSupportsEnforcement('muse serve — serve an MSP session host over stdio\n', 'readonly'),
    ).toBe(false);
    // Readonly needs --disable-write and --sandbox-network; edit needs
    // neither (it lifts the sandbox instead).
    for (const marker of ['--disable-write', '--sandbox-network']) {
      const missing = MUSE_SERVE_HELP_FIXTURE.replace(marker, '--something-else');
      expect(museServeHelpSupportsEnforcement(missing, 'readonly')).toBe(false);
      expect(museServeHelpSupportsEnforcement(missing, 'edit')).toBe(true);
    }
    // Edit needs --disable-sandbox; readonly must not depend on it.
    const noDisableSandbox = MUSE_SERVE_HELP_FIXTURE.replace('--disable-sandbox', '--something-else');
    expect(museServeHelpSupportsEnforcement(noDisableSandbox, 'edit')).toBe(false);
    expect(museServeHelpSupportsEnforcement(noDisableSandbox, 'readonly')).toBe(true);
    // Neither profile needs --approval-mode in serve help: approval is
    // wire-selected denyUnmatched and echoed back on session start.
    expect(museServeHelpSupportsEnforcement(MUSE_SERVE_HELP_FIXTURE, 'readonly')).toBe(true);
    expect(MUSE_SERVE_HELP_FIXTURE).not.toContain('--approval-mode');
  });

  it('edit fails closed when the build lacks --disable-sandbox while readonly still runs', async () => {
    // A build new enough for readonly (write block, sandbox network) but
    // without --disable-sandbox: edit cannot lift the sandbox for
    // agent-home writes, so it rejects before spawn; readonly is
    // unaffected by the missing flag.
    const noDisableSandboxProbe: MuseProbe = (bin, argv) => {
      if (argv[0] === '--version') {
        return { code: 0, stdout: 'Muse Code 1.4.4 (1.4.4-R5419.1)\n', stderr: '' };
      }
      if (argv[0] === 'serve' && argv[1] === '--help') {
        return {
          code: 0,
          stdout: MUSE_SERVE_HELP_FIXTURE.replace('--disable-sandbox', '--something-else'),
          stderr: '',
        };
      }
      return { code: 1, stdout: '', stderr: '' };
    };
    expect(museServeEnforcementSupported(noDisableSandboxProbe, 'muse', 'readonly')).toBe(true);
    expect(museServeEnforcementSupported(noDisableSandboxProbe, 'muse', 'edit')).toBe(false);

    const editCwd = makeDir('agent-deck-muse-cwd-');
    const editHome = makeDir('agent-deck-muse-home-');
    const editDeps = makeDeps(editCwd, editHome, {
      probe: noDisableSandboxProbe,
      enforceProfile: true,
    });
    expect(await runRunCommand(museArgs(editCwd, ['--tools', 'edit']), editDeps)).not.toBe(0);
    expect(editDeps.calls).toHaveLength(0);
    expect(errors.join('\n')).toMatch(/enforcement unavailable/);
    expect(errors.join('\n')).toMatch(/--disable-sandbox/);
    expect(errors.join('\n')).toMatch(/no process was started/i);
    expect(fs.existsSync(path.join(editHome, 'runs'))).toBe(false);
    logs = [];
    errors = [];

    const roCwd = makeDir('agent-deck-muse-cwd-');
    const roHome = makeDir('agent-deck-muse-home-');
    const roDeps = makeDeps(roCwd, roHome, {
      probe: noDisableSandboxProbe,
      enforceProfile: true,
    });
    expect(await runRunCommand(museArgs(roCwd, ['--tools', 'readonly']), roDeps)).toBe(0);
    expect(roDeps.calls).toHaveLength(1);
  });

  it('a failing serve --help probe means enforcement is unsupported', () => {
    const failing: MuseProbe = () => ({ code: 127, stdout: '', stderr: '' });
    expect(museServeEnforcementSupported(failing, 'muse', 'readonly')).toBe(false);
    expect(museServeEnforcementSupported(failing, 'muse', 'edit')).toBe(false);
  });

  it('the gate passes with enforcing flags and a writable worker config', () => {
    const cwd = makeDir('agent-deck-muse-cwd-');
    const adapter = createMuseAdapter({
      probe: okMuseProbe(),
      spawn: fakeMuseServe([]).spawn,
      readFile: fakeMuseReadFile(),
    });

    for (const tools of ['readonly', 'edit'] as const) {
      expect(adapter.profileEnforcement({ cwd, prompt: 'p', tools })).toEqual({ ok: true });
    }
  });

  it('resume goes through the same gate as start', async () => {
    const noFlagsProbe: MuseProbe = (bin, argv) => {
      if (argv[0] === '--version') {
        return { code: 0, stdout: 'Muse Code 1.4.4 (1.4.4-R5419.1)\n', stderr: '' };
      }
      if (argv[0] === 'serve' && argv[1] === '--help') {
        return { code: 0, stdout: 'muse serve — serve an MSP session host over stdio\n', stderr: '' };
      }
      return { code: 1, stdout: '', stderr: '' };
    };
    for (const tools of ['readonly', 'edit'] as const) {
      const cwd = makeDir('agent-deck-muse-cwd-');
      const homeDir = makeDir('agent-deck-muse-home-');
      const deps = makeDeps(cwd, homeDir, {
        probe: noFlagsProbe,
        enforceProfile: true,
        lines: successScript(MUSE_SESSION_ID, MUSE_TURN_ID, 'kiwi'),
      });

      expect(
        await runRunCommand(museArgs(cwd, ['--tools', tools, '--resume', MUSE_SESSION_ID]), deps),
      ).not.toBe(0);
      expect(deps.calls).toHaveLength(0);
      expect(errors.join('\n')).toMatch(/enforcement unavailable/);
      expect(fs.existsSync(path.join(homeDir, 'runs'))).toBe(false);
      logs = [];
      errors = [];
    }
  });

  it('an unwritable worker config fails the gate with a remedy', () => {
    const cwd = makeDir('agent-deck-muse-cwd-');
    const adapter = createMuseAdapter({
      probe: okMuseProbe(),
      spawn: fakeMuseServe([]).spawn,
      readFile: fakeMuseReadFile(),
      makeWorkerConfig: () => {
        throw new Error('tmp full');
      },
    });

    const gate = adapter.profileEnforcement({ cwd, prompt: 'p', tools: 'readonly' });
    expect(gate.ok).toBe(false);
    if (!gate.ok) {
      expect(gate.remedy).toMatch(/worker config isolation unavailable/);
      expect(gate.remedy).toMatch(/No process was started/);
    }
  });

  it('planStart carries the pin and launch deck instead of rejecting them', () => {
    const adapter = createMuseAdapter({
      probe: okMuseProbe(),
      spawn: fakeMuseServe([]).spawn,
      readFile: fakeMuseReadFile(),
    });
    expect(
      adapter.planStart({
        cwd: '/tmp/x',
        prompt: 'p',
        tools: 'readonly',
        playbookPin: { playbookId: 'pb', versionId: 'v' },
        launchDeckId: 'deck-other',
      }),
    ).toEqual({ ok: true, trustOverride: false });
  });

  it('cancel sends turn/cancel and kills the host', async () => {
    const cwd = makeDir('agent-deck-muse-cwd-');
    const itemId = 'item-agent-cancel';
    // The terminal record lands after a beat; the abort lands on the first
    // text event, so the aborted loop skips it and ends without a result.
    const gated = (): AsyncIterable<string> =>
      (async function* (): AsyncGenerator<string> {
        yield initResultLine(1);
        yield startResultLine(2, 'ses_cancel');
        yield listResultLine(3, []);
        yield listResultLine(4, [AGENT_DECK_ROSTER_ROW]);
        yield turnAckLine(5, 'turn-cancel');
        yield itemStartedLine('ses_cancel', {
          itemId,
          kind: 'agentMessage',
          status: 'inProgress',
          turnId: 'turn-cancel',
        });
        yield itemDeltaLine('ses_cancel', itemId, 'partial');
        await new Promise((resolve) => setTimeout(resolve, 30));
        yield turnCompletedLine('ses_cancel', 'turn-cancel', 'completed');
      })();
    const { spawn, sent, kills } = fakeMuseServe(gated);
    const adapter = createMuseAdapter({ probe: okMuseProbe(), spawn, readFile: fakeMuseReadFile() });
    const controller = new AbortController();
    const seen: string[] = [];
    const stream = adapter.start({
      cwd,
      prompt: 'p',
      tools: 'readonly',
      runToken: 'c'.repeat(64),
      control: { signal: controller.signal, onProcessGroup: () => {} },
    });
    for await (const event of stream) {
      seen.push(event.kind);
      if (event.kind === 'text') {
        controller.abort();
      }
    }
    // No result: the aborted stream ends without one (the service records
    // the cancel it already wrote).
    expect(seen).toEqual(['text']);
    const cancel = sentMethod(sent, 'turn/cancel')?.params as Record<string, unknown>;
    expect(cancel?.sessionId).toBe('ses_cancel');
    expect(cancel?.turnId).toBe('turn-cancel');
    expect(kills()).toBe(1);
  });
});

describe('muse client denials (NOT-671)', () => {
  it('refusal reasons on terminal tool items and turns become denials', () => {
    expect(
      museDenialFromToolItem({
        tool: 'write_file',
        status: 'failed',
        failureReason: 'sandbox blocked file write to /work/a.txt',
      }),
    ).toEqual({
      target: 'write_file',
      reason: 'sandbox blocked file write to /work/a.txt',
      denialKind: 'file_write',
    });
    expect(
      museDenialFromToolItem({ tool: 'shell', status: 'failed', failureKind: 'denied' }),
    ).toEqual(expect.objectContaining({ denialKind: 'shell', target: 'shell' }));
    expect(
      museDenialFromTurnFailure({ terminal: 'failed', reason: 'network request blocked' }),
    ).toEqual(expect.objectContaining({ denialKind: 'network' }));
    expect(
      museDenialFromTurnFailure({
        terminal: 'failed',
        error: { kind: 'configError', message: 'file write blocked by sandbox' },
      }),
    ).toEqual(expect.objectContaining({ denialKind: 'file_write', target: 'configError' }));
  });

  it('ordinary payloads never become denials', () => {
    expect(museDenialFromToolItem({ tool: 'shell', status: 'completed' })).toBeNull();
    expect(museDenialFromToolItem({ tool: 'shell', status: 'failed', failureReason: 'user quit' })).toBeNull();
    expect(museDenialFromTurnFailure({ terminal: 'failed' })).toBeNull();
    expect(museDenialFromTurnFailure({ terminal: 'failed', reason: 'user quit' })).toBeNull();
    expect(museDenialFromToolItem({ tool: 'shell', status: 'failed' })).toBeNull();
  });

  it('denials surface ahead of the result without replacing it', () => {
    const ctx = createMuseServeStreamContext('s7', 't7');
    const toolEvents = museServeEventsFromNotification(
      'item/completed',
      {
        sessionId: 's7',
        item: {
          itemId: 'c7',
          kind: 'toolCall',
          status: 'failed',
          turnId: 't7',
          tool: 'shell',
          failureReason: 'command execution denied by policy',
        },
      },
      ctx,
    );
    expect(toolEvents.map((event) => event.kind)).toEqual(['denial']);
    expect(toolEvents[0]).toMatchObject({
      kind: 'denial',
      denialKind: 'shell',
      target: 'shell',
      sessionId: 's7',
    });
    const terminalEvents = museServeEventsFromNotification(
      'turn/completed',
      { sessionId: 's7', turnId: 't7', terminal: 'failed', reason: 'file write blocked by sandbox' },
      ctx,
    );
    expect(terminalEvents.map((event) => event.kind)).toEqual(['denial', 'result']);
    // A completed answer mentioning a refusal stays a plain result.
    expect(
      museServeEventsFromNotification(
        'turn/completed',
        {
          sessionId: 's7',
          turnId: 't7',
          terminal: 'completed',
          reason: 'the write was denied, so I read instead',
        },
        ctx,
      ).map((event) => event.kind),
    ).toEqual(['result']);
  });

  it('a run records client denials with the effective profile', async () => {
    for (const tools of ['readonly', 'edit'] as const) {
      const cwd = makeDir('agent-deck-muse-cwd-');
      const homeDir = makeDir('agent-deck-muse-home-');
      const sessionId = `ses_denied_${tools}`;
      const turnId = `turn-denied-${tools}`;
      const itemId = `item-denied-${tools}`;
      const deps = makeDeps(cwd, homeDir, {
        lines: [
          initResultLine(1),
          startResultLine(2, sessionId),
          listResultLine(3, []),
          listResultLine(4, [AGENT_DECK_ROSTER_ROW]),
          turnAckLine(5, turnId),
          itemStartedLine(sessionId, {
            itemId: `tool-${tools}`,
            kind: 'toolCall',
            status: 'inProgress',
            turnId,
            tool: 'write_file',
          }),
          itemCompletedLine(sessionId, {
            itemId: `tool-${tools}`,
            kind: 'toolCall',
            status: 'failed',
            turnId,
            tool: 'write_file',
            failureReason: 'sandbox blocked file write to /work/a.txt',
          }),
          itemStartedLine(sessionId, { itemId, kind: 'agentMessage', status: 'inProgress', turnId }),
          itemDeltaLine(sessionId, itemId, 'done despite refusal'),
          itemCompletedLine(sessionId, {
            itemId,
            kind: 'agentMessage',
            status: 'completed',
            turnId,
            text: 'done despite refusal',
          }),
          turnCompletedLine(sessionId, turnId, 'completed'),
        ],
      });

      expect(await runRunCommand(museArgs(cwd, ['--tools', tools]), deps)).toBe(0);
      const meta = readMeta(logPathFromStdout());
      expect(meta.state).toBe('ended');
      expect(meta.denials).toHaveLength(1);
      expect(meta.denials?.[0]).toMatchObject({
        client: 'muse',
        profile: tools,
        source: 'client',
        kind: 'file_write',
      });
      logs = [];
    }
  });
});
