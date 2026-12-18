/**
 * Claude adapter for `agent-deck run` (NOT-404).
 *
 * Moved verbatim out of the CLI run.ts (NOT-400): same SDK `query()` params, same
 * message mapping, same missing-SDK remedy. No behavior change.
 *
 * Worker-profile enforcement (NOT-672, policy in `claude-policy.ts`): every
 * start and resume runs isolated (`settingSources: []`, no skills), under
 * `default` mode (every unsettled call goes to `canUseTool`) with the profile's explicit allow/ask/deny rules as flag-layer
 * settings. `allow` pre-approves exact tools only; shell (both profiles)
 * and file writes (edit) route through `ask` to the `canUseTool` host gate
 * deciding from the same policy, so no call executes without its per-call
 * verdict. The per-run inline `agent-deck` entry (worker headers,
 * `strictMcpConfig`) is the only server unless the owner lists extras
 * (NOT-1192), which merge beside it as stdio servers gated by the same
 * profile policy. Client-reported
 * denials — streaming `permission_denied` frames and the authoritative
 * `result.permission_denials` list — become `denial` normalized events the
 * run service records with the effective profile. Resume re-applies the
 * requested profile's options and additionally requires trusted
 * same-profile provenance (a resumed SDK session must never keep another
 * profile's permissions).
 *
 * NOT-748: the brief goes in as SDK streaming input, held open until the
 * session's real end (a `result` with no live background task), so every
 * turn — including turns woken by background Bash/Monitor work long after
 * the first result — still reaches `canUseTool`; see
 * `createClaudeWorkerInput`.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import os from 'node:os';

import {
  defaultWorkerHomeDir,
  formatRunPlaybookPin,
  type AdapterStartArgs,
  type ClientAdapter,
  type NormalizedEvent,
  type RunPlaybookPin,
  type RunToolsProfile,
} from './adapter';
import { runWorkerEnv } from './worker-env';
import {
  extraMcpAttachNotice,
  extraMcpClaudeEntries,
  loadWorkerExtraMcpServers,
  type WorkerExtraMcpLoad,
} from './worker-extra-mcp-servers';
import {
  WORKER_MEMORY_LIMIT_EXCEEDED,
  workerWasOomKilled,
  wrapWorkerCommand,
} from './worker-memory';
import {
  CLAUDE_WORKER_MCP_SERVER,
  CLAUDE_WORKER_PERMISSION_MODE,
  CLAUDE_WORKER_SETTING_SOURCES,
  CLAUDE_WORKER_SKILLS,
  claudeAllowedToolsForProfile,
  claudeDenialKindForTool,
  claudeDenialTargetForInput,
  claudeSettingsForProfile,
  decideClaudeToolCall,
} from './claude-policy';

/** Minimal structural view of the SDK `query()` surface (the SDK loads lazily). */
export type RunQueryMessage = {
  type?: string;
  subtype?: string;
  session_id?: string;
  result?: unknown;
  /**
   * Assistant message content blocks. A `permission_denied` system message
   * instead carries a plain-text `message` (see below).
   */
  message?:
    | {
        content?: Array<{ type?: string; text?: string; name?: string; id?: string; input?: unknown }>;
      }
    | string;
  /** `system`/`permission_denied` frame fields (NOT-672 denial events). */
  tool_name?: string;
  tool_use_id?: string;
  decision_reason?: string;
  /**
   * Authoritative per-result denial records (NOT-672 denial events): the
   * SDK's `SDKPermissionDenial` shape (`tool_name`, `tool_use_id`,
   * `tool_input`).
   */
  permission_denials?: Array<{ tool_name?: string; tool_use_id?: string; tool_input?: unknown }>;
  /** NOT-767: `system/init` carries the effective model for the turn. */
  model?: string;
  /**
   * `system`/`background_tasks_changed` level signal (NOT-748): every live
   * background task after the change (REPLACE semantics).
   */
  tasks?: Array<{ task_id?: string; ambient?: boolean }>;
  /**
   * `system`/`session_state_changed` (NOT-748): the CLI's authoritative turn
   * state. Only emitted when the worker env sets
   * {@link CLAUDE_WORKER_SESSION_STATE_ENV}.
   */
  state?: string;
};

/**
 * Worker env flag (NOT-748) that makes the CLI forward
 * `system`/`session_state_changed` frames (`running` / `requires_action` /
 * `idle`): the authoritative signal that a (wake) turn has started, emitted
 * before any model output.
 */
export const CLAUDE_WORKER_SESSION_STATE_ENV = { CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1' } as const;

/**
 * Minimal structural view of the SDK's streaming-input `SDKUserMessage`
 * (NOT-748): the worker sends exactly one, carrying the brief.
 */
export type RunQueryUserMessage = {
  type: 'user';
  /**
   * Empty, as the SDK's own string-prompt path writes it: the CLI assigns
   * the session (fresh or `resume`).
   */
  session_id: '';
  message: { role: 'user'; content: string };
  parent_tool_use_id: null;
};

/**
 * The prompt handed to the SDK (NOT-748): a streaming input that yields the
 * brief, then stays open until {@link ClaudeWorkerInput.close}. `text` is
 * the brief itself, for launch records and tests.
 */
export type RunQueryPrompt = AsyncIterable<RunQueryUserMessage> & { readonly text: string };

/** The brief carried by a query prompt (a plain string or a worker input). */
export function claudeQueryPromptText(prompt: string | RunQueryPrompt): string {
  return typeof prompt === 'string' ? prompt : prompt.text;
}

/**
 * How long the input stays open after the last live background task ends
 * with no follow-up turn starting (NOT-748). A finished background task
 * normally wakes the session at once (and the next `result` closes the
 * input); this only bounds the case where no wake turn follows.
 */
export const CLAUDE_WORKER_INPUT_SETTLE_MS = 30_000;

/**
 * Streaming input for one worker session, with its shutdown condition
 * (NOT-748).
 *
 * Root cause: with a single-string prompt the SDK closes the CLI's stdin as
 * soon as it considers the first turn ended (the first `result` once the
 * session is idle, or a 10-minute ceiling after it). Background work (a
 * `run_in_background` Bash, a Monitor) keeps waking the CLI for more turns
 * after that, and every `canUseTool` control request on those turns fails
 * with "Stream closed" — surfacing as `permission_denials` the adapter
 * records as `worker profile "edit" denied Bash`, although the policy
 * allowed the call.
 *
 * The fix keeps stdin open with supported SDK streaming input until a
 * `result` arrives while no background task is live — the session's real
 * end. Every entry of the `background_tasks_changed` snapshot counts,
 * ambient ones included: `ambient` only excludes a task from activity
 * indicators, and a live-update watcher is ambient yet can still wake a
 * turn. A `result` while background work is live keeps the stream alive, so
 * the wake turns that follow still reach `canUseTool` (and its
 * readonly/edit policy). When the last task ends outside a turn, the input
 * closes after {@link CLAUDE_WORKER_INPUT_SETTLE_MS} unless a turn starts
 * first. Turn start is observed from the CLI's authoritative
 * `session_state_changed` `running`/`requires_action` (forwarding enabled by
 * {@link CLAUDE_WORKER_SESSION_STATE_ENV}), from the per-turn `system/init`,
 * or from any turn output — so a wake turn whose model startup is slow is
 * never cut off by the settle timer.
 * Once the input ends, the SDK still waits for the CLI's idle signal before
 * closing stdin and for the subprocess to exit, so the run service's drain
 * to EOF is unchanged.
 */
export type ClaudeWorkerInput = {
  readonly prompt: RunQueryPrompt;
  /** Feed every SDK message through here, in order. */
  observe(message: RunQueryMessage): void;
  /** End the input (idempotent): stream end, cancel, or shutdown condition. */
  close(): void;
  readonly closed: boolean;
};

export function createClaudeWorkerInput(
  text: string,
  options: { settleMs?: number } = {},
): ClaudeWorkerInput {
  const settleMs = options.settleMs ?? CLAUDE_WORKER_INPUT_SETTLE_MS;
  let closed = false;
  let release: () => void = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let liveTasks = new Set<string>();
  // A turn is in flight from the first turn's start until its `result`, and
  // again from any later message that starts a turn until the next result.
  let turnActive = true;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;

  const clearSettle = (): void => {
    if (settleTimer !== undefined) {
      clearTimeout(settleTimer);
      settleTimer = undefined;
    }
  };
  const close = (): void => {
    if (closed) {
      return;
    }
    closed = true;
    clearSettle();
    release();
  };

  const prompt: RunQueryPrompt = {
    text,
    async *[Symbol.asyncIterator]() {
      yield {
        type: 'user',
        session_id: '',
        message: { role: 'user', content: text },
        parent_tool_use_id: null,
      };
      await released;
    },
  };

  return {
    prompt,
    get closed() {
      return closed;
    },
    close,
    observe(message) {
      if (closed) {
        return;
      }
      const turnStarted = (): void => {
        turnActive = true;
        clearSettle();
      };
      const armSettleIfIdle = (): void => {
        if (!turnActive && liveTasks.size === 0 && settleTimer === undefined) {
          settleTimer = setTimeout(close, settleMs);
          settleTimer.unref?.();
        }
      };
      if (message.type === 'result') {
        turnActive = false;
        clearSettle();
        if (liveTasks.size === 0) {
          close();
        }
        return;
      }
      if (message.type === 'system' && message.subtype === 'background_tasks_changed') {
        // Level signal: replace the set with the full live snapshot. Ambient
        // tasks stay in it — `ambient` is display-only, and a live-update
        // watcher can still wake a later turn.
        liveTasks = new Set(
          (message.tasks ?? []).map((task, index) =>
            task && typeof task.task_id === 'string' ? task.task_id : `#${index}`,
          ),
        );
        if (liveTasks.size > 0) {
          clearSettle();
        } else {
          armSettleIfIdle();
        }
        return;
      }
      if (message.type === 'system' && message.subtype === 'session_state_changed') {
        if (message.state === 'running' || message.state === 'requires_action') {
          // Authoritative: a (wake) turn has started, before any model output.
          turnStarted();
        } else if (message.state === 'idle') {
          turnActive = false;
          armSettleIfIdle();
        }
        return;
      }
      if (
        (message.type === 'system' && message.subtype === 'init') ||
        message.type === 'assistant' ||
        message.type === 'user' ||
        message.type === 'stream_event'
      ) {
        // A (wake) turn is running (the CLI emits `init` at every turn
        // start): its `result` decides.
        turnStarted();
      }
    },
  };
}

/**
 * Minimal structural view of the SDK `canUseTool` permission handler (the
 * real signature takes a third options argument, which the worker handler
 * ignores). Returned for every consulted tool call; the SDK executes the
 * call on `allow` (with `updatedInput` when present) and refuses it on
 * `deny`, surfacing a `permission_denied` frame the adapter maps back.
 */
export type RunCanUseTool = (
  toolName: string,
  input: Record<string, unknown>,
) => Promise<
  | { behavior: 'allow'; updatedInput?: Record<string, unknown> }
  | { behavior: 'deny'; message: string }
>;

/** Minimal structural view of the flag-layer worker settings. */
export type RunWorkerSettings = {
  permissions: {
    allow: string[];
    deny: string[];
    ask: string[];
    defaultMode: string;
    additionalDirectories: string[];
  };
};

/**
 * Inline HTTP MCP server for this session (NOT-537). Minimal view of the
 * SDK's `McpHttpServerConfig`: only what a pinned run passes.
 */
export type RunPinHttpMcpServer = {
  type: 'http';
  url: string;
  headers: Record<string, string>;
};

/**
 * Owner-listed stdio MCP server (NOT-1192): the SDK's
 * `McpStdioServerConfig` surface the worker passes for listed extras.
 */
export type RunStdioMcpServer = {
  type: 'stdio';
  command: string;
  args?: string[];
  env?: Record<string, string>;
};

/** Any inline MCP server a worker run connects (agent-deck HTTP + extras). */
export type RunMcpServerConfig = RunPinHttpMcpServer | RunStdioMcpServer;

export type RunQueryOptions = {
  cwd: string;
  resume?: string;
  settingSources: readonly string[];
  permissionMode: string;
  allowedTools: readonly string[];
  /** Aborts the SDK session when the run is canceled (NOT-481). */
  abortController?: AbortController;
  /** Inline MCP servers for this session (NOT-537; owner extras NOT-1192). */
  mcpServers?: Record<string, RunMcpServerConfig>;
  /** Ignore every configured MCP server except `mcpServers` (NOT-537). */
  strictMcpConfig?: boolean;
  /** Flag-layer worker settings: explicit allow/ask/deny, never a human (NOT-672). */
  settings?: RunWorkerSettings;
  /** Tools removed from the model context (NOT-672: always empty — denied tools stay visible so attempts are recorded). */
  disallowedTools?: readonly string[];
  /** Skills enabled for the session (NOT-672: always none on workers). */
  skills?: readonly string[] | 'all';
  /** Extra working directories file tools may touch (NOT-672: home + temp). */
  additionalDirectories?: readonly string[];
  /** Host permission handler deciding from the worker policy (NOT-672). */
  canUseTool?: RunCanUseTool;
  /** Full child env; the SDK REPLACES (not merges) the subprocess env with it. */
  env?: Record<string, string>;
  /** NOT-767: Claude model alias or id for this session. */
  model?: string;
  /** NOT-837: SDK subprocess hook used to enter the per-run transient unit. */
  spawnClaudeCodeProcess?: (options: {
    command: string;
    args: string[];
    cwd?: string;
    env: Record<string, string | undefined>;
    signal: AbortSignal;
  }) => ChildProcessWithoutNullStreams;
};

/**
 * The `canUseTool` handler for one worker run (NOT-672): every consulted
 * call is decided by `decideClaudeToolCall` against the run's profile —
 * synchronously answered, so nothing ever waits on a human. A readonly
 * `git` call the classifier hardens runs with the rewritten command.
 */
export function createClaudeWorkerCanUseTool(input: {
  cwd: string;
  homeDir: string;
  tmpDir: string;
  tools: RunToolsProfile;
  /** Owner-listed extras attached to this run (NOT-1192). */
  extraMcpServers?: WorkerExtraMcpLoad;
}): RunCanUseTool {
  return async (toolName, toolInput) => {
    const verdict = decideClaudeToolCall(
      toolName,
      toolInput,
      {
        profile: input.tools,
        cwd: input.cwd,
        homeDir: input.homeDir,
        tmpDir: input.tmpDir,
        ...(input.extraMcpServers ? { extraMcpServers: input.extraMcpServers } : {}),
      },
    );
    if (verdict.decision === 'allow') {
      return verdict.updatedCommand !== undefined
        ? { behavior: 'allow', updatedInput: { ...toolInput, command: verdict.updatedCommand } }
        : { behavior: 'allow' };
    }
    return { behavior: 'deny', message: verdict.reason };
  };
}

/**
 * Header names the pinned server sends. Literals (not `@agent-deck/shared` —
 * this module imports node built-ins and siblings only, NOT-479); they must
 * match `AGENT_DECK_WORKSPACE_HEADER` / `AGENT_DECK_PLAYBOOK_PIN_HEADER`.
 */
export const CLAUDE_PIN_WORKSPACE_HEADER = 'x-agent-deck-workspace';
export const CLAUDE_PIN_PLAYBOOK_PIN_HEADER = 'x-agent-deck-playbook-pin';
/** Must match `AGENT_DECK_DECK_ID_HEADER`. */
export const CLAUDE_LAUNCH_DECK_HEADER = 'x-agent-deck-deck-id';
/** Must match `AGENT_DECK_RUN_TOKEN_HEADER`. */
export const CLAUDE_RUN_TOKEN_HEADER = 'x-agent-deck-run-token';

/**
 * Inline `agent-deck` MCP server carrying the run's playbook pin (NOT-537),
 * in pure-HTTP form (NOT-566): the daemon resolves the deck from the folder
 * assignment named by the workspace header (NOT-562) and reads the pin
 * header for the playbook version — no launcher process is involved.
 */
export function buildClaudePinMcpServer(
  pin: RunPlaybookPin,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): RunPinHttpMcpServer {
  return buildClaudeRunMcpServer({ cwd, playbookPin: pin }, env);
}

/**
 * The run's inline `agent-deck` server: the workspace header, plus the
 * playbook pin, the launch deck header, and/or the worker token header when
 * the run has them. The launch deck header makes the daemon bind the run's
 * deck directly instead of re-resolving it from the folder assignment or
 * the user default; the worker token header binds the MCP session to the
 * run's effective worker profile (NOT-669).
 */
export function buildClaudeRunMcpServer(
  input: { cwd: string; playbookPin?: RunPlaybookPin; launchDeckId?: string; runToken?: string },
  env: NodeJS.ProcessEnv = process.env,
): RunPinHttpMcpServer {
  const port = env.AGENT_DECK_MCP_PORT?.trim() || '1110';
  const host = env.AGENT_DECK_HOST?.trim() || '127.0.0.1';
  return {
    type: 'http',
    url: `http://${host}:${port}/mcp`,
    headers: {
      [CLAUDE_PIN_WORKSPACE_HEADER]: input.cwd,
      ...(input.playbookPin
        ? { [CLAUDE_PIN_PLAYBOOK_PIN_HEADER]: formatRunPlaybookPin(input.playbookPin) }
        : {}),
      ...(input.launchDeckId ? { [CLAUDE_LAUNCH_DECK_HEADER]: input.launchDeckId } : {}),
      ...(input.runToken ? { [CLAUDE_RUN_TOKEN_HEADER]: input.runToken } : {}),
    },
  };
}

/**
 * The run's full inline MCP map (NOT-1192): the `agent-deck` HTTP server
 * plus every owner-listed stdio extra beside it. With no extras loaded
 * the map is exactly the pre-feature `{ 'agent-deck': … }` entry. The
 * loader rejects an `agent-deck` extra name, so extras can never shadow
 * the authenticated run entry.
 */
export function buildClaudeWorkerMcpServers(
  input: { cwd: string; playbookPin?: RunPlaybookPin; launchDeckId?: string; runToken?: string },
  extraMcpServers?: WorkerExtraMcpLoad,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, RunMcpServerConfig> {
  return {
    [CLAUDE_WORKER_MCP_SERVER]: buildClaudeRunMcpServer(input, env),
    ...(extraMcpServers ? extraMcpClaudeEntries(extraMcpServers) : {}),
  };
}

export type RunQueryFn = (params: {
  /** Always a streaming worker input (NOT-748); see {@link createClaudeWorkerInput}. */
  prompt: RunQueryPrompt;
  options: RunQueryOptions;
}) => AsyncIterable<RunQueryMessage>;

/**
 * Resolve the SDK from `searchPaths` (the CLI passes its own package root,
 * which declares the SDK dependency) or, when omitted, from this module.
 */
export function loadClaudeSdkQuery(searchPaths?: readonly string[]): RunQueryFn {
  try {
    const sdkPath = require.resolve(
      '@anthropic-ai/claude-agent-sdk',
      searchPaths ? { paths: [...searchPaths] } : undefined,
    );
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const sdk = require(sdkPath) as { query?: unknown };
    if (typeof sdk.query !== 'function') {
      throw new Error('unexpected SDK shape');
    }
    return sdk.query as RunQueryFn;
  } catch {
    throw new Error(
      'The Claude Agent SDK is not installed. Reinstall the CLI (`agent-deck upgrade` or `npm install -g @agent-deck/cli@latest`) so @anthropic-ai/claude-agent-sdk is present, then retry.',
    );
  }
}

export type ClaudeAdapterDeps = {
  /** Injected in tests; production lazily requires the Claude Agent SDK. */
  query?: RunQueryFn;
  /** Override the SDK loader (tests use this to fail preflight deterministically). */
  loadQuery?: () => RunQueryFn;
  /** Where the default loader resolves the SDK from (see {@link loadClaudeSdkQuery}). */
  sdkSearchPaths?: readonly string[];
  /** Agent user's home for the edit file-write scope; defaults to `os.homedir()`. */
  homeDir?: string;
  /** OS temp dir for the edit file-write scope; defaults to `os.tmpdir()`. */
  tmpDir?: string;
  /**
   * Owner-listed extra MCP servers loader (NOT-1192); defaults to reading
   * `AGENT_DECK_WORKER_MCP_SERVERS_FILE` from the worker env at spawn.
   * Tests inject a fixed load.
   */
  loadExtraMcpServers?: () => WorkerExtraMcpLoad;
};

export function createClaudeAdapter(deps: ClaudeAdapterDeps = {}): ClientAdapter {
  let cachedQuery: RunQueryFn | undefined = deps.query;
  const loadQuery = deps.loadQuery ?? (() => loadClaudeSdkQuery(deps.sdkSearchPaths));
  const getQuery = (): RunQueryFn => {
    if (!cachedQuery) {
      cachedQuery = loadQuery();
    }
    return cachedQuery;
  };
  const homeDir = deps.homeDir ?? defaultWorkerHomeDir();
  const tmpDir = deps.tmpDir ?? os.tmpdir();

  return {
    id: 'claude',

    async preflight() {
      try {
        getQuery();
        return { ok: true };
      } catch (error) {
        return { ok: false, remedy: error instanceof Error ? error.message : String(error) };
      }
    },

    planStart(args: AdapterStartArgs) {
      // NOT-672: a resumed SDK session must never keep another profile's
      // permissions, so a resume continues only a session an Agent Deck
      // run started with the same profile (provenance resolved by the run
      // service, as for codex). The requested profile's options are still
      // passed on resume and govern wherever the SDK applies them.
      if (args.resumeId !== undefined) {
        const origin = args.resumedFrom;
        if (!origin || origin.sessionId !== args.resumeId) {
          return {
            ok: false,
            remedy:
              `Cannot resume claude session ${args.resumeId}: no trusted Agent Deck run is known to have started it. ` +
              'Resume a sessionId printed by `agent-deck run`, or start a new run.',
          };
        }
        if (origin.tools !== args.tools) {
          return {
            ok: false,
            remedy:
              `Cannot resume claude session ${args.resumeId} with --tools ${args.tools}: run ${origin.runId} started it with ` +
              `--tools ${origin.tools}. Resume with --tools ${origin.tools}, or start a new run.`,
          };
        }
      }
      return { ok: true, trustOverride: false };
    },

    profileEnforcement(args: AdapterStartArgs) {
      // NOT-672: the mapping is implemented (isolated settings, canUseTool-gated default mode,
      // explicit lists and rules, canUseTool, worker-only MCP) and the
      // resume gate re-checks provenance behind planStart.
      if (args.resumeId !== undefined) {
        const origin = args.resumedFrom;
        if (!origin || origin.sessionId !== args.resumeId || origin.tools !== args.tools) {
          return {
            ok: false,
            remedy:
              `Cannot resume claude session ${args.resumeId}: no trusted Agent Deck run is known to have started it with ` +
              `--tools ${args.tools}. Resume a sessionId printed by \`agent-deck run\`, or start a new run.`,
          };
        }
      }
      return { ok: true };
    },

    async *start(args: AdapterStartArgs): AsyncGenerator<NormalizedEvent> {
      const query = getQuery();
      // planStart rejects a resume without a matching resumedFrom.
      if (args.resumeId !== undefined && args.resumedFrom) {
        yield {
          kind: 'notice',
          message:
            `Resuming claude session ${args.resumeId} started by run ${args.resumedFrom.runId}: ` +
            `the requested profile (--tools ${args.tools}) is re-applied to the resumed session.`,
          sessionId: args.resumeId,
        };
      }
      // NOT-1192: owner-listed extra MCP servers, loaded at spawn from the
      // worker env (`AGENT_DECK_WORKER_MCP_SERVERS_FILE`). Unset/missing →
      // agent-deck only, identical to before; invalid file → warning
      // notice + agent-deck only (fail closed, names only, no secrets).
      const extraMcpServers = (
        deps.loadExtraMcpServers ?? (() => loadWorkerExtraMcpServers(runWorkerEnv(args.scratchDir)))
      )();
      for (const warning of extraMcpServers.warnings) {
        yield { kind: 'notice', message: warning };
      }
      const attachNotice = extraMcpAttachNotice(extraMcpServers);
      if (attachNotice) {
        yield { kind: 'notice', message: attachNotice };
      }
      let abortController: AbortController | undefined;
      if (args.control) {
        abortController = new AbortController();
        const controller = abortController;
        if (args.control.signal.aborted) {
          controller.abort();
        } else {
          args.control.signal.addEventListener('abort', () => controller.abort(), { once: true });
        }
      }
      // NOT-537: the run's own pure-HTTP `agent-deck` MCP server (NOT-566)
      // with the pin in the explicit per-server headers (inherited process
      // env never reaches an MCP server started with a restricted env) and
      // `strictMcpConfig` so exactly that one server connects — no
      // same-name merge ambiguity with the configured entry. NOT-669: the
      // same inline server carries the worker token header binding the MCP
      // session to the run's effective profile. NOT-672: the inline server
      // rides on every run, and the session is isolated (`settingSources:
      // []`, no skills), non-interactive (`default` mode, every unsettled call answered by `canUseTool`), explicitly listed
      // (`allowedTools` plus flag-layer allow/ask/deny rules — `allow`
      // pre-approves exact tools only, shell and edit writes route through
      // `ask`), and host-gated (`canUseTool` from the same policy).
      // NOT-748: streaming input instead of a single-string prompt, so the
      // CLI's stdin (and with it every `canUseTool` verdict) stays open
      // across turns woken by background work; see createClaudeWorkerInput.
      const input = createClaudeWorkerInput(args.prompt);
      if (abortController) {
        if (abortController.signal.aborted) {
          input.close();
        } else {
          abortController.signal.addEventListener('abort', () => input.close(), { once: true });
        }
      }
      let workerSystemdOutput = '';
      // Resolves once the launcher's stdio has closed, so its final systemd
      // summary (`Finished with result: oom-kill`) is read before the
      // failure is classified, even when the SDK reports the exit first.
      let launcherClosed: Promise<void> | undefined;
      const launcherOutputDrained = async (): Promise<void> => {
        if (!launcherClosed) return;
        await Promise.race([
          launcherClosed,
          new Promise<void>((resolve) => setTimeout(resolve, 2000).unref?.()),
        ]);
      };
      const spawnContainedClaude = args.workerMemory
        ? (options: {
            command: string;
            args: string[];
            cwd?: string;
            env: Record<string, string | undefined>;
            signal?: AbortSignal;
          }): ChildProcessWithoutNullStreams => {
            // A run canceled before the SDK spawned must not create its unit.
            if (options.signal?.aborted || abortController?.signal.aborted) {
              throw new Error('Run stopped before the worker launched');
            }
            const launch = wrapWorkerCommand(
              options.command,
              options.args,
              args.workerMemory!.unit,
              args.workerMemory!.limits,
              options.env,
            );
            const child = spawn(launch.command, launch.args, {
              ...(options.cwd ? { cwd: options.cwd } : {}),
              env: options.env,
              stdio: ['pipe', 'pipe', 'pipe'],
            });
            child.stderr.on('data', (chunk) => {
              workerSystemdOutput = `${workerSystemdOutput}${String(chunk)}`.slice(-4000);
            });
            launcherClosed = new Promise<void>((resolve) => {
              child.once('close', () => resolve());
              child.once('error', () => resolve());
            });
            return child;
          }
        : undefined;
      const stream = query({
        prompt: input.prompt,
        options: {
          cwd: args.cwd,
          // Replaces (not merges) the subprocess env: a full copy minus the
          // daemon-only secrets, plus the run's scratch dir as TMPDIR/TMP/TEMP.
          // NOT-748: plus session-state forwarding (authoritative turn start).
          env: { ...runWorkerEnv(args.scratchDir), ...CLAUDE_WORKER_SESSION_STATE_ENV },
          ...(args.resumeId ? { resume: args.resumeId } : {}),
          settingSources: [...CLAUDE_WORKER_SETTING_SOURCES],
          permissionMode: CLAUDE_WORKER_PERMISSION_MODE,
          allowedTools: [...claudeAllowedToolsForProfile(args.tools, extraMcpServers)],
          disallowedTools: [],
          skills: [...CLAUDE_WORKER_SKILLS],
          settings: claudeSettingsForProfile(args.tools, { homeDir, tmpDir }, extraMcpServers),
          additionalDirectories: [homeDir, tmpDir],
          canUseTool: createClaudeWorkerCanUseTool({
            cwd: args.cwd,
            homeDir,
            tmpDir,
            tools: args.tools,
            extraMcpServers,
          }),
          ...(abortController ? { abortController } : {}),
          ...(args.model ? { model: args.model } : {}),
          ...(spawnContainedClaude ? { spawnClaudeCodeProcess: spawnContainedClaude } : {}),
          mcpServers: buildClaudeWorkerMcpServers(
            {
              cwd: args.cwd,
              ...(args.playbookPin ? { playbookPin: args.playbookPin } : {}),
              ...(args.launchDeckId ? { launchDeckId: args.launchDeckId } : {}),
              ...(args.runToken ? { runToken: args.runToken } : {}),
            },
            extraMcpServers,
          ),
          strictMcpConfig: true,
        },
      });
      // Denial evidence arrives from three places, richest wins: the refused
      // call's `tool_use` input (captured below by tool_use_id), the
      // authoritative `result.permission_denials[].tool_input`, and — when
      // neither exists — the bare tool name. Advisory `permission_denied`
      // frames carry no input, so they wait for the authoritative record
      // instead of emitting immediately: one denial event per tool_use_id,
      // always with the best-known target. Frames without an authoritative
      // twin flush at the result (ahead of it), or at stream end when no
      // result arrives.
      const toolInputs = new Map<string, { name: string; input: unknown }>();
      const seenDenials = new Set<string>();
      const pendingDenials = new Map<
        string,
        { toolName: string; toolUseId: string | undefined; reason: string; sessionId?: string }
      >();
      const denialKey = (toolUseId: string | undefined, toolName: string): string =>
        toolUseId ? `id:${toolUseId}` : `name:${toolName}`;
      const denialInputFor = (toolUseId: string | undefined): unknown =>
        toolUseId ? toolInputs.get(toolUseId)?.input : undefined;
      try {
        for await (const message of stream) {
          input.observe(message);
          const sessionId =
            typeof message.session_id === 'string' && message.session_id ? message.session_id : undefined;
          const withSession = sessionId ? { sessionId } : {};
          if (message.type === 'system' && message.subtype === 'init' && typeof message.model === 'string') {
            yield { kind: 'reported_model', model: message.model, ...(sessionId ? { sessionId } : {}) };
          } else if (message.type === 'assistant' && typeof message.message === 'object') {
            for (const block of message.message?.content ?? []) {
              if (block.type === 'text' && typeof block.text === 'string') {
                yield { kind: 'text', text: block.text, ...withSession };
              } else if (block.type === 'tool_use' && typeof block.name === 'string') {
                if (typeof block.id === 'string' && block.id && !toolInputs.has(block.id)) {
                  toolInputs.set(block.id, { name: block.name, input: block.input });
                }
                yield { kind: 'tool', name: block.name, ...withSession };
              }
            }
          } else if (message.type === 'system' && message.subtype === 'permission_denied') {
            const toolName = typeof message.tool_name === 'string' ? message.tool_name : 'unknown';
            const toolUseId =
              typeof message.tool_use_id === 'string' ? message.tool_use_id : undefined;
            const key = denialKey(toolUseId, toolName);
            if (!seenDenials.has(key) && !pendingDenials.has(key)) {
              const reason =
                (typeof message.decision_reason === 'string' && message.decision_reason) ||
                (typeof message.message === 'string' && message.message) ||
                `worker profile "${args.tools}" denied ${toolName}`;
              pendingDenials.set(key, {
                toolName,
                toolUseId,
                reason,
                ...(sessionId ? { sessionId } : {}),
              });
            }
          } else if (message.type === 'result') {
            const authoritative = new Map<
              string,
              { toolName: string; toolUseId: string | undefined; input: unknown }
            >();
            for (const denial of message.permission_denials ?? []) {
              const entry =
                typeof denial === 'object' && denial !== null
                  ? (denial as { tool_name?: unknown; tool_use_id?: unknown; tool_input?: unknown })
                  : null;
              const toolName =
                entry && typeof entry.tool_name === 'string' ? entry.tool_name : 'unknown';
              const toolUseId =
                entry && typeof entry.tool_use_id === 'string' ? entry.tool_use_id : undefined;
              const key = denialKey(toolUseId, toolName);
              if (!seenDenials.has(key) && !authoritative.has(key)) {
                authoritative.set(key, { toolName, toolUseId, input: entry?.tool_input });
              }
            }
            // Pending frames first (arrival order), enriched by their
            // authoritative twins; then authoritative-only records.
            for (const [key, pending] of pendingDenials) {
              if (seenDenials.has(key)) {
                continue;
              }
              seenDenials.add(key);
              const twin = authoritative.get(key);
              authoritative.delete(key);
              yield {
                kind: 'denial',
                target: claudeDenialTargetForInput(
                  pending.toolName,
                  twin?.input ?? denialInputFor(pending.toolUseId),
                ),
                reason: pending.reason.slice(0, 500),
                denialKind: claudeDenialKindForTool(pending.toolName),
                ...(pending.sessionId ? { sessionId: pending.sessionId } : {}),
              };
            }
            pendingDenials.clear();
            for (const [key, record] of authoritative) {
              if (seenDenials.has(key)) {
                continue;
              }
              seenDenials.add(key);
              yield {
                kind: 'denial',
                target: claudeDenialTargetForInput(
                  record.toolName,
                  record.input ?? denialInputFor(record.toolUseId),
                ),
                reason: `worker profile "${args.tools}" denied ${record.toolName}`.slice(0, 500),
                denialKind: claudeDenialKindForTool(record.toolName),
                ...(sessionId ? { sessionId } : {}),
              };
            }
            yield {
              kind: 'result',
              subtype: message.subtype ?? '',
              result: message.result,
              ...withSession,
            };
          }
        }
      } catch (error) {
        await launcherOutputDrained();
        if (workerWasOomKilled(workerSystemdOutput)) {
          throw new Error(WORKER_MEMORY_LIMIT_EXCEEDED);
        }
        throw error;
      } finally {
        // The CLI exited (or the consumer stopped): never leave the input open.
        input.close();
      }
      await launcherOutputDrained();
      if (workerWasOomKilled(workerSystemdOutput)) {
        throw new Error(WORKER_MEMORY_LIMIT_EXCEEDED);
      }
      // No result arrived (the stream was cut short): flush whatever was
      // observed so the refusals are still recorded.
      for (const [key, pending] of pendingDenials) {
        if (seenDenials.has(key)) {
          continue;
        }
        seenDenials.add(key);
        yield {
          kind: 'denial',
          target: claudeDenialTargetForInput(pending.toolName, denialInputFor(pending.toolUseId)),
          reason: pending.reason.slice(0, 500),
          denialKind: claudeDenialKindForTool(pending.toolName),
          ...(pending.sessionId ? { sessionId: pending.sessionId } : {}),
        };
      }
    },
  };
}
