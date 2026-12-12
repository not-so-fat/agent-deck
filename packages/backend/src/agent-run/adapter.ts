/**
 * Client adapters for the host-local agent run service (NOT-404, NOT-479).
 *
 * All client-specific launching lives behind {@link ClientAdapter}; the run,
 * log, and status code only sees normalized events. New clients plug in by
 * adding an adapter plus a registry entry in `service.ts` — the run record
 * and status paths need no changes.
 *
 * Tool profiles (`readonly`/`edit`) and meta.json stay owned by the shared run
 * service: adapters receive the profile name and map it to client flags.
 */
import type { RunDenialKind, RunResumeOrigin } from './records';
import type { WorkerMemoryLimits } from './worker-memory';

/** Tool profiles live in the shared definition (NOT-669); re-exported here. */
export { RUN_TOOL_PROFILES, type RunToolsProfile } from './profiles';
import os from 'node:os';

import { RUN_TOOL_PROFILES, type RunToolsProfile } from './profiles';

/**
 * Agent user's home for worker file-write scopes. Never throws: an
 * unresolvable home is the empty string, which every scope check fails
 * closed on (no writable root or scope dir ever covers it).
 */
export function defaultWorkerHomeDir(): string {
  try {
    return os.homedir();
  } catch {
    return '';
  }
}

/** Clients with a working adapter. */
export const RUN_SUPPORTED_CLIENTS = ['claude', 'codex', 'cursor', 'muse'] as const;
export type RunClient = (typeof RUN_SUPPORTED_CLIENTS)[number];

/** Clients with a ticket but no adapter yet (separate tickets, blocked by NOT-404). */
export const RUN_FUTURE_CLIENTS = [] as const;

export function isSupportedRunClient(value: string): value is RunClient {
  return (RUN_SUPPORTED_CLIENTS as readonly string[]).includes(value);
}

export function isFutureRunClient(value: string): boolean {
  return (RUN_FUTURE_CLIENTS as readonly string[]).includes(value);
}

export function missingRunClientMessage(): string {
  return '--client is required: pass --client claude, --client codex, --client cursor, or --client muse';
}

export function runClientMessage(client: string): string {
  if (isFutureRunClient(client)) {
    return `Client adapter "${client}" is not available yet (supported clients: claude, codex, cursor, muse)`;
  }
  return `--client must be one of: claude, codex, cursor, muse (got "${client}")`;
}

/**
 * Normalized session event. Adapters map client-specific streams onto this
 * envelope; only the envelope is shared (text/tool names stay client-native).
 * `sessionId` carries the client session id (Claude session id, Codex
 * thread id) whenever the adapter learns it. A `success` result carries the
 * final assistant answer as a string for claude, codex, and muse; token
 * usage, when the client reports it, travels in `usage`, never in `result`.
 */
export type NormalizedEvent =
  | { kind: 'text'; text: string; sessionId?: string }
  | { kind: 'tool'; name: string; sessionId?: string }
  | {
      kind: 'result';
      subtype: string;
      result: unknown;
      usage?: unknown;
      sessionId?: string;
      /** NOT-767: authoritative client-reported effective model for this result. */
      reportedModel?: string;
    }
  | { kind: 'notice'; message: string; sessionId?: string }
  /**
   * NOT-767: authoritative client-reported effective model (e.g. Claude
   * `system/init`), distinct from the leader's requested `model`.
   */
  | { kind: 'reported_model'; model: string; sessionId?: string }
  /**
   * NOT-669: a client-reported profile denial (the client refused an action
   * its own profile mapping forbids). The run service records it on the run
   * as a `source: "client"` denial. `denialKind` is never `"mcp_tool"` —
   * that kind is reserved for Agent Deck's own server-side enforcement.
   */
  | { kind: 'denial'; target: string; reason: string; denialKind: RunDenialKind; sessionId?: string };

/**
 * Which tool profiles a client can enforce on a fresh start and on a resume
 * (NOT-481 capability discovery). Mirrors each adapter's `planStart` gates;
 * `same_profile_provenance` means a resume continues only a session an Agent
 * Deck run on this host started with the same client, deck, cwd, and tools.
 */
export type RunClientProfiles = {
  start: readonly RunToolsProfile[];
  resume: readonly RunToolsProfile[];
  resumeRequires: 'none' | 'same_profile_provenance';
};

export const RUN_CLIENT_PROFILES: Record<RunClient, RunClientProfiles> = {
  // A resumed SDK session must never keep another profile's permissions (NOT-672).
  claude: { start: RUN_TOOL_PROFILES, resume: RUN_TOOL_PROFILES, resumeRequires: 'same_profile_provenance' },
  // `codex exec resume` accepts no sandbox flag, so resume keeps the origin run's sandbox.
  codex: { start: RUN_TOOL_PROFILES, resume: RUN_TOOL_PROFILES, resumeRequires: 'same_profile_provenance' },
  cursor: { start: RUN_TOOL_PROFILES, resume: RUN_TOOL_PROFILES, resumeRequires: 'none' },
  muse: { start: RUN_TOOL_PROFILES, resume: RUN_TOOL_PROFILES, resumeRequires: 'none' },
};

/**
 * Process ownership for one run (NOT-481). When present, an adapter spawns
 * its client as the leader of a new process group and reports the group id,
 * so cancellation can stop the client and everything it started — and
 * nothing else. In-process clients (the Claude SDK) honor `signal` instead.
 * The CLI omits this, so foreground runs keep receiving the terminal's ^C.
 */
export type RunProcessControl = {
  signal: AbortSignal;
  onProcessGroup(pgid: number): void;
};

export type AdapterStartArgs = {
  cwd: string;
  prompt: string;
  tools: RunToolsProfile;
  resumeId?: string;
  /**
   * The trusted run that started `resumeId`, resolved by the run service for
   * clients whose resume cannot re-apply the profile (codex; NOT-484).
   */
  resumedFrom?: RunResumeOrigin;
  control?: RunProcessControl;
  /**
   * Pinned playbook version for this run (NOT-537). Each adapter carries it
   * to its MCP connection through that client's explicit per-run override —
   * a `-c` server definition for Codex, an inline `mcpServers` entry for
   * Claude, the worker home/config's per-run `agent-deck` entry for Cursor
   * and Muse (NOT-671) — because inherited process env never reaches an MCP
   * server started with a restricted env. The pin lives only as long as the
   * run's MCP session.
   */
  playbookPin?: RunPlaybookPin;
  /**
   * Deck the run's MCP session must bind, sent as the launch deck header
   * (`x-agent-deck-deck-id`). Set for every run whose deck came from a
   * trusted caller (an MCP session's live deck). Every adapter carries it
   * through the same per-run MCP override as `playbookPin`, so the worker
   * binds that deck whatever the folder assignment or user default says at
   * connect time.
   */
  launchDeckId?: string;
  /**
   * NOT-669: the run's unguessable worker token (plaintext). Every adapter
   * sends it as `x-agent-deck-run-token` in its per-run MCP override so the
   * MCP server binds the worker session to this run's effective profile.
   * Never logged and never written to the run record — only its hash is
   * stored.
   */
  runToken?: string;
  /**
   * NOT-727: the run's private scratch dir
   * (`<daemonTmp>/agent-deck-run-<runId>`). Every adapter exports it to its
   * worker child as `TMPDIR`/`TMP`/`TEMP`; the run service deletes it at the
   * terminal state. Absent only on direct adapter use outside the service.
   */
  scratchDir?: string;
  /** NOT-767: worker model override; omitted uses each client's default. */
  model?: string;
  /** NOT-837: transient user-service unit and Agent Box supplied limits. */
  workerMemory?: { unit: string; limits: WorkerMemoryLimits };
};

export type AdapterPreflight = { ok: true } | { ok: false; remedy: string };

/**
 * Pure start plan, computed before any model call. `trustOverride` records
 * whether the launch bypasses a client workspace-trust guard (Codex
 * `--skip-git-repo-check`); `{ ok: false }` fails closed with a remedy and
 * the run exits before spawning anything.
 */
export type AdapterStartPlan = { ok: true; trustOverride: boolean } | { ok: false; remedy: string };

/**
 * Pinned playbook version for one run (NOT-537). Same shape as the shared
 * `PlaybookPin`, declared here because agent-run imports nothing outside
 * node built-ins and its own modules (see the module-boundary test).
 */
export type RunPlaybookPin = {
  playbookId: string;
  versionId: string;
};

/**
 * Env var `mcp-launch` reads and turns into the playbook-pin header
 * (NOT-537). The Codex/Claude run adapters no longer use it — their
 * per-run overrides are pure HTTP and carry the pin as a header directly
 * (NOT-566) — but the launcher keeps honoring it for the stdio hosts that
 * still connect through it (Muse, Claude Desktop). Never carried
 * by process inheritance: MCP servers start with a restricted env, so an
 * inherited variable would silently never arrive and the run would read
 * the live playbook.
 */
export const PLAYBOOK_PIN_ENV_VAR = 'AGENT_DECK_PLAYBOOK_PIN';

/** Canonical `<playbookId>=<versionId>` form for the pin env value. */
export function formatRunPlaybookPin(pin: RunPlaybookPin): string {
  return `${pin.playbookId}=${pin.versionId}`;
}

/**
 * NOT-727: run context for `preflight`. The run service allocates the run id
 * and creates the scratch dir before preflight, so run-tied probes export
 * `scratchDir` as the child's `TMPDIR`/`TMP`/`TEMP`. Daemon-level callers
 * (capability discovery) pass nothing — those probes are not tied to a run.
 */
export type AdapterPreflightInput = {
  scratchDir?: string;
};

export type ClientAdapter = {
  readonly id: RunClient;
  /** Binary/auth checks. Must make no model call and spawn no session. */
  preflight(input?: AdapterPreflightInput): Promise<AdapterPreflight>;
  /** Pure per-start plan (sandbox mapping, trust decision, fail-closed gates). */
  planStart(args: AdapterStartArgs): AdapterStartPlan;
  /**
   * NOT-669: whether this adapter can enforce `args.tools` (on a fresh
   * start and on a resume) per the shared `WORKER_PROFILES` definition.
   * The run service evaluates it before any spawn; `{ ok: false }` fails
   * the run with the remedy and no process is spawned. An adapter whose
   * mapping is unproven must answer `false` until it is implemented and
   * verified.
   */
  profileEnforcement(args: AdapterStartArgs): AdapterPreflight;
  /**
   * Stream normalized events for one session. Rejects (or the iterator
   * throws) when the client process fails, so the shared run code marks the
   * run `error`. A stream that ends without a `result` event is also `error`.
   */
  start(args: AdapterStartArgs): AsyncIterable<NormalizedEvent>;
};
