/**
 * Muse `serve`-host session driver for `agent-deck run` (NOT-735 repair round 5).
 *
 * The worker runs untrusted and its ONLY Agent Deck connection is a
 * per-session MCP admission: the adapter spawns `muse serve` over stdio,
 * requests the `sessionMcp` capability, and starts (or resumes) one session
 * whose `config` admits exactly the run's `agent-deck` entry. Verified
 * against Muse Code 1.4.25 (1.4.25-R9361.1) with `--provider echo`:
 *
 * - Handshake: `initialize` with `clientInfo` name/version and
 *   `capabilities: {experimentalApi: true, requestedCapabilities:
 *   ["sessionMcp"]}` is granted `["sessionMcp"]`; then the `initialized`
 *   notification. The child env carries
 *   `MUSE_EXPERIMENTAL_SESSION_MCP_ADMISSION=1` — without it the host
 *   refuses admission with `session_mcp_admission_unserved` (fail-closed
 *   signal for unsupported builds).
 * - `session/start` takes a UUIDv7 `commandId`, the `workspaceRoot`, the
 *   wire approval mode `denyUnmatched` (no prompt can occur), and
 *   `config: {admitSessionMcpServers: true, mcpServers: {"agent-deck":
 *   {transport: "streamableHttp", url, headers}}}`. The result echoes
 *   `admittedSessionMcpServers: ["agent-deck"]` plus the session (whose
 *   `approvalMode.mode` echoes `denyUnmatched`). `session/resume` takes
 *   the same admission `config` and echoes the same admission.
 * - Suppression is structural, not scanned: the workspace stays untrusted
 *   (no `trust.json`, no `--trust-workspace`), so startup withholds every
 *   configured server — the host-global `mcpServer/list` is `[]` — while
 *   the session-effective `mcpServer/list` is exactly `[{name:
 *   "agent-deck", source: "session", transport: "streamableHttp"}]`, even
 *   with a foreign project `.mcp.json` in a scratch git repo. The driver
 *   enforces the exact echo and both rosters before sending a turn.
 * - The run-token header never lands on disk: a marker header survived
 *   session start plus a turn with no on-disk hit under the serve home
 *   (session log included), so token isolation holds.
 * - `turn/start` sends the prompt as `input: [{type: "text", text}]` and
 *   answers `disposition: "started"` with a `turnId`. Text streams as
 *   `item/delta` (`field` absent/`"text"`) on the open `agentMessage`;
 *   the authoritative reply is that item's `item/completed` `text`.
 *   Tool calls open as `toolCall` items (`tool`, verbatim `args`,
 *   `failureReason`/`failureKind` on failure); `turn/completed` carries
 *   the `terminal` (`completed`/`failed`/`cancelled`) with `reason` and
 *   `error`, and `session/tokenUsage` carries token usage.
 * - Notifications interleave with responses (`session/started` arrives
 *   before the `session/start` response), so the connection demultiplexes
 *   one stdout reader into pending requests plus a notification queue.
 *
 * Sandbox posture is fixed at spawn (`muse serve` takes the same profile
 * flags `muse exec` did): readonly passes `--disable-write` plus
 * `--sandbox-network restricted` (sandbox ON); edit passes
 * `--disable-sandbox` (sandbox OFF so agent-home writes work). Approval
 * is wire-selected (`denyUnmatched`), never a flag. Resume reuses the
 * host session store (durable sessions under the shared data home), so a
 * resumed run spawns a fresh host and re-admits the same entry.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import readline from 'node:readline';

import {
  formatRunPlaybookPin,
  type NormalizedEvent,
  type RunPlaybookPin,
  type RunProcessControl,
  type RunToolsProfile,
} from './adapter';

/** MSP client name: machine identifier (`[a-z0-9_]+`), telemetry only. */
export const MUSE_MSP_CLIENT_NAME = 'agent_deck_worker';

/** MSP client version (telemetry only; the run record carries provenance). */
export const MUSE_MSP_CLIENT_VERSION = '1.0';

/** The sessionMCP capability the handshake requests and requires. */
export const MUSE_SESSION_MCP_CAPABILITY = 'sessionMcp';

/** Wire approval mode: deny anything unmatched — no prompt can occur. */
export const MUSE_SERVE_APPROVAL_MODE = 'denyUnmatched';

/**
 * Child-only opt-in for per-session MCP admission. Set in the serve child's
 * env alone (never globally): without it this build refuses admission with
 * `session_mcp_admission_unserved`.
 */
export const MUSE_SERVE_ADMISSION_ENV_VAR = 'MUSE_EXPERIMENTAL_SESSION_MCP_ADMISSION';

/** Per-RPC deadline for the bounded launch (handshake through turn ack). */
export const MUSE_SERVE_RPC_TIMEOUT_MS = 30_000;

/**
 * readonly: `--disable-write` blocks non-shell workspace file writes and
 * `--sandbox-network restricted` blocks outbound mutations, while the
 * sandbox (ON) confines shell filesystem access — shell reads and web reads
 * stay available. `--disable-shell` is deliberately NOT passed: it would
 * block shell reads too.
 */
export const MUSE_READONLY_FLAGS: readonly string[] = [
  '--disable-write',
  '--sandbox-network',
  'restricted',
];

/**
 * edit: the filesystem sandbox stays OFF so workspace AND agent-home
 * writes work (the client sandbox fails `$HOME` writes with `Read-only
 * file system`, violating the shared edit contract). No
 * `--sandbox-network`: with the sandbox off there is no sandbox network
 * mode to select — shell, network, and web run unrestricted, while
 * mutating Agent Deck operations stay gated server-side (NOT-669).
 */
export const MUSE_EDIT_FLAGS: readonly string[] = ['--disable-sandbox'];

export const MUSE_FLAGS_FOR_PROFILE: Record<RunToolsProfile, readonly string[]> = {
  readonly: MUSE_READONLY_FLAGS,
  edit: MUSE_EDIT_FLAGS,
};

/**
 * Pure serve argv builder (everything after the `muse` binary):
 * `serve <profile flags>`. No `--provider` (production uses the
 * host-configured provider), no approval flag (wire-selected
 * `denyUnmatched`), and never `--trust-workspace` — the worker workspace
 * stays untrusted.
 */
export function buildMuseServeArgv(args: { tools: RunToolsProfile }): string[] {
  return ['serve', ...MUSE_FLAGS_FOR_PROFILE[args.tools]];
}

/**
 * Help-text markers the installed `muse` must list for the requested profile
 * (NOT-671): `--disable-write` and `--sandbox-network` for readonly
 * (sandbox ON, writes blocked, network restricted) or `--disable-sandbox`
 * for edit (sandbox OFF so home writes work). Approval is wire-selected
 * (`denyUnmatched`, echoed back on session start), so `serve --help` needs
 * no approval marker — each profile verifies exactly the flags it passes.
 */
export function museServeHelpSupportsEnforcement(
  helpText: string,
  tools: RunToolsProfile,
): boolean {
  return tools === 'edit'
    ? helpText.includes('--disable-sandbox')
    : helpText.includes('--disable-write') && helpText.includes('--sandbox-network');
}

/**
 * Enforcement is structural AND verified: the flags must exist in
 * `muse serve --help` output, and the profile gate fails closed when the
 * installed muse does not list them, so a run never silently proceeds under
 * default permissions. Help text, not a model call.
 */
export function museServeEnforcementSupported(
  probe: (
    bin: string,
    argv: string[],
    opts?: { scratchDir?: string },
  ) => { code: number; stdout: string; stderr: string },
  bin: string,
  tools: RunToolsProfile,
  opts?: { scratchDir?: string },
): boolean {
  const help = probe(bin, ['serve', '--help'], opts);
  if (help.code !== 0) {
    return false;
  }
  return museServeHelpSupportsEnforcement(`${help.stdout}\n${help.stderr}`, tools);
}

/**
 * Header names the run's session MCP entry sends. Literals (not
 * `@agent-deck/shared` — this module imports node built-ins and siblings
 * only, NOT-479); they must match `AGENT_DECK_WORKSPACE_HEADER` /
 * `AGENT_DECK_PLAYBOOK_PIN_HEADER` / `AGENT_DECK_DECK_ID_HEADER` /
 * `AGENT_DECK_RUN_TOKEN_HEADER`.
 */
export const MUSE_WORKER_WORKSPACE_HEADER = 'x-agent-deck-workspace';
export const MUSE_WORKER_PLAYBOOK_PIN_HEADER = 'x-agent-deck-playbook-pin';
export const MUSE_WORKER_LAUNCH_DECK_HEADER = 'x-agent-deck-deck-id';
export const MUSE_WORKER_RUN_TOKEN_HEADER = 'x-agent-deck-run-token';

/**
 * MCP endpoint the session entry preserves. Malformed values fall back to
 * the defaults rather than breaking a run.
 */
export function museWorkerEndpoint(
  env: NodeJS.ProcessEnv = process.env,
): { port: string; host: string } {
  const port = env.AGENT_DECK_MCP_PORT?.trim() ?? '';
  const host = env.AGENT_DECK_HOST?.trim() ?? '';
  return {
    port: /^\d{1,5}$/.test(port) && Number(port) >= 1 && Number(port) <= 65535 ? port : '1110',
    host: host ? host : '127.0.0.1',
  };
}

export type MuseSessionMcpEntryInput = {
  workspaceRoot: string;
  playbookPin?: RunPlaybookPin;
  launchDeckId?: string;
  runToken?: string;
};

/**
 * The run's `agent-deck` session MCP server for `session/start` and
 * `session/resume` (NOT-671 identity, NOT-735 admission): the daemon URL
 * plus the workspace header, the playbook pin, the launch deck header,
 * and/or the worker token header when the run has them. The closed
 * `SessionMcpServerConfig` union spells the transport `streamableHttp`
 * (unlike the `type: "http"` file shape); the mode defaults to required,
 * so an unreachable daemon fails the turn loudly instead of running the
 * worker without its Agent Deck tools.
 */
export function buildMuseSessionMcpEntry(
  input: MuseSessionMcpEntryInput,
  endpoint: { port: string; host: string } = museWorkerEndpoint(),
): Record<string, unknown> {
  const headers: Record<string, string> = {
    [MUSE_WORKER_WORKSPACE_HEADER]: input.workspaceRoot,
    ...(input.playbookPin
      ? { [MUSE_WORKER_PLAYBOOK_PIN_HEADER]: formatRunPlaybookPin(input.playbookPin) }
      : {}),
    ...(input.launchDeckId ? { [MUSE_WORKER_LAUNCH_DECK_HEADER]: input.launchDeckId } : {}),
    ...(input.runToken ? { [MUSE_WORKER_RUN_TOKEN_HEADER]: input.runToken } : {}),
  };
  return {
    transport: 'streamableHttp',
    url: `http://${endpoint.host}:${endpoint.port}/mcp`,
    headers,
  };
}

/**
 * A UUIDv7 command id (the `session/*` and `turn/*` idempotency handle):
 * unix-millis time order plus random bits, version and variant set.
 */
export function museCommandId(nowMs: number = Date.now()): string {
  const raw = randomBytes(16);
  const timeBytes = Buffer.alloc(8);
  timeBytes.writeBigUInt64BE(BigInt(Math.max(0, Math.floor(nowMs))), 0);
  timeBytes.copy(raw, 0, 2, 8);
  raw[6] = (raw[6] & 0x0f) | 0x70;
  raw[8] = (raw[8] & 0x3f) | 0x80;
  const hex = raw.toString('hex');
  return (
    `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-` +
    `${hex.slice(16, 20)}-${hex.slice(20, 32)}`
  );
}

/**
 * `session/start` params: the run cwd as workspace root, wire approval
 * `denyUnmatched`, and the admission config carrying ONLY the run's
 * `agent-deck` entry. No trust choice is spelled — the session stays
 * untrusted, so project MCP stays withheld and only the admitted entry
 * loads.
 */
export function buildMuseSessionStartParams(args: {
  commandId: string;
  workspaceRoot: string;
  entry: Record<string, unknown>;
}): Record<string, unknown> {
  return {
    commandId: args.commandId,
    workspaceRoot: args.workspaceRoot,
    approvalMode: MUSE_SERVE_APPROVAL_MODE,
    config: {
      admitSessionMcpServers: true,
      mcpServers: { 'agent-deck': args.entry },
    },
  };
}

/**
 * `session/resume` params: the previous session id plus the same admission
 * config as start, so a resumed worker re-binds its run entry (the echo
 * and roster checks below apply to resume results too).
 */
export function buildMuseSessionResumeParams(args: {
  commandId: string;
  sessionId: string;
  entry: Record<string, unknown>;
}): Record<string, unknown> {
  return {
    commandId: args.commandId,
    sessionId: args.sessionId,
    config: {
      admitSessionMcpServers: true,
      mcpServers: { 'agent-deck': args.entry },
    },
  };
}

/**
 * `turn/start` params: the prompt travels as one text part, so a
 * dash-leading prompt can never be parsed as a host option.
 */
export function buildMuseTurnStartParams(args: {
  commandId: string;
  sessionId: string;
  prompt: string;
}): Record<string, unknown> {
  return {
    commandId: args.commandId,
    sessionId: args.sessionId,
    input: [{ type: 'text', text: args.prompt }],
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null;
}

/**
 * Whether a JSON-RPC error is the host's explicit admission refusal: the
 * build does not serve per-session MCP admission (older than the feature
 * or missing the child opt-in). Callers fail closed with the upgrade
 * remedy instead of the raw error.
 */
export function isMuseAdmissionUnserved(error: unknown): boolean {
  const record = asRecord(error);
  const data = record ? asRecord(record.data) : null;
  return data?.reason === 'session_mcp_admission_unserved';
}

/** Remedy for a host that cannot admit the run's session MCP entry. */
export function museAdmissionUnservedRemedy(bin: string): string {
  return (
    `muse session MCP admission unavailable (tried "${bin}"): this build refused the run's ` +
    `per-session agent-deck entry (session_mcp_admission_unserved, verified on ` +
    `${MUSE_SERVE_VERSION_NOTE}). Upgrade Muse Code, then retry. ` +
    `Refusing to run without the worker's Agent Deck tools; no turn was sent.`
  );
}

/** Build the serve profile flags and session admission were verified on. */
export const MUSE_SERVE_VERSION_NOTE = 'Muse Code 1.4.25';

/**
 * The `initialize` result must grant `sessionMcp`: without the grant no
 * later admission echo can be trusted. Throws fail-closed otherwise.
 */
export function assertMuseSessionMcpGranted(result: unknown): void {
  const granted = asRecord(result)?.grantedCapabilities;
  if (!Array.isArray(granted) || !granted.includes(MUSE_SESSION_MCP_CAPABILITY)) {
    throw new Error(
      'muse session MCP admission unavailable: the host did not grant the sessionMcp ' +
        `capability (verified on ${MUSE_SERVE_VERSION_NOTE}). Upgrade Muse Code, then retry. ` +
        'Refusing to run without the worker\'s Agent Deck tools; no turn was sent.',
    );
  }
}

/**
 * The `session/start` (or `session/resume`) result must echo EXACTLY the
 * admitted run entry: `admittedSessionMcpServers: ["agent-deck"]`. An
 * absent echo means a pre-feature host; any other set means the session
 * would run with the wrong tools. Throws fail-closed otherwise.
 */
export function assertMuseAdmissionEcho(admitted: unknown, where: string): void {
  const ok =
    Array.isArray(admitted) && admitted.length === 1 && admitted[0] === 'agent-deck';
  if (!ok) {
    throw new Error(
      `muse MCP isolation unavailable: ${where} admitted ${JSON.stringify(admitted) ?? 'nothing'}, ` +
        'expected exactly ["agent-deck"]. Refusing to run a worker whose Agent Deck tools are ' +
        'unproven; no turn was sent.',
    );
  }
}

/**
 * The started (or resumed) session must echo the wire approval mode
 * `denyUnmatched`: anything else could prompt mid-run. Throws fail-closed
 * otherwise.
 */
export function assertMuseApprovalEcho(session: unknown): void {
  const mode = asRecord(asRecord(session)?.approvalMode)?.mode;
  if (mode !== MUSE_SERVE_APPROVAL_MODE) {
    throw new Error(
      `muse approval unavailable: the session runs approval mode ${JSON.stringify(mode) ?? 'unknown'}, ` +
        `expected "${MUSE_SERVE_APPROVAL_MODE}" (no prompt can occur). Refusing to run; no turn was sent.`,
    );
  }
}

/**
 * The host-global `mcpServer/list` (no session) must be EMPTY: in the
 * untrusted worker nothing may load at startup — no settings entry, no
 * plugin entry, no project entry. Throws fail-closed otherwise.
 */
export function assertMuseHostMcpEmpty(result: unknown): void {
  const servers = asRecord(result)?.servers;
  if (!Array.isArray(servers) || servers.length !== 0) {
    const names = Array.isArray(servers)
      ? servers.map((row) => JSON.stringify(asRecord(row)?.name ?? row)).join(', ')
      : JSON.stringify(servers);
    throw new Error(
      `muse MCP isolation unavailable: the untrusted worker host loaded MCP servers at startup (${names || 'unreadable'}). ` +
        'Refusing to run beside workspace-controlled tools; no turn was sent.',
    );
  }
}

/**
 * The session-effective `mcpServer/list` must be EXACTLY the admitted run
 * entry: one row, `agent-deck` from `session` over `streamableHttp`. Any
 * other row (a project server that slipped startup withhold, a second
 * session entry) or a missing row fails closed. The `oauth` member is not
 * constrained (presence ladder, not identity).
 */
export function assertMuseSessionRoster(result: unknown): void {
  const servers = asRecord(result)?.servers;
  const rows = Array.isArray(servers) ? servers.map((row) => asRecord(row)) : null;
  const ok =
    rows !== null &&
    rows.length === 1 &&
    rows[0]?.name === 'agent-deck' &&
    rows[0]?.source === 'session' &&
    rows[0]?.transport === 'streamableHttp';
  if (!ok) {
    const names =
      rows === null
        ? JSON.stringify(servers)
        : rows.map((row) => JSON.stringify(row?.name ?? row)).join(', ');
    throw new Error(
      `muse MCP isolation unavailable: the session MCP roster is [${names || 'unreadable'}], ` +
        'expected exactly the run entry "agent-deck" (source session). Refusing to run a worker ' +
        'beside unexpected tools; no turn was sent.',
    );
  }
}

/** Client denial kind carried by the `denial` normalized event (never `mcp_tool`). */
export type MuseClientDenialKind = Extract<
  NormalizedEvent,
  { kind: 'denial' }
>['denialKind'];

/** Marks a client-reported refusal in reason/error/status fields. */
export const MUSE_DENIAL_PATTERN = /denied|blocked|sandbox|not allowed|needs approval|approval required/i;

function museDenialKind(message: string): MuseClientDenialKind {
  if (/writ|file|edit|save|mkdir|delete|unlink|director/i.test(message)) {
    return 'file_write';
  }
  if (/command|shell|exec|terminal|bash|script/i.test(message)) {
    return 'shell';
  }
  if (/network|http|fetch|url|request|connect/i.test(message)) {
    return 'network';
  }
  return 'client_tool';
}

export type MuseDenialSignal = {
  target: string;
  reason: string;
  denialKind: MuseClientDenialKind;
};

/**
 * Client-reported refusal on a terminal `toolCall` item (NOT-671): a
 * `failureReason`/`failureKind`/`status` matching {@link MUSE_DENIAL_PATTERN}.
 * Branch on the refusal vocabulary, never on the open status enum. The run
 * service records each signal on the run with the effective profile
 * (`source: "client"`). Never throws.
 */
export function museDenialFromToolItem(item: Record<string, unknown>): MuseDenialSignal | null {
  const failureReason = nonEmptyString(item.failureReason);
  const failureKind = nonEmptyString(item.failureKind);
  const status = nonEmptyString(item.status);
  const reason = failureReason ?? failureKind ?? status;
  if (reason === null || !MUSE_DENIAL_PATTERN.test(reason)) {
    return null;
  }
  const tool = nonEmptyString(item.tool) ?? 'tool';
  const target = tool.slice(0, 200);
  const detail = reason.slice(0, 500);
  return { target, reason: detail, denialKind: museDenialKind(`${target} ${detail}`) };
}

/**
 * Client-reported refusal on a failed/cancelled `turn/completed` (the
 * turn-level twin of {@link museDenialFromToolItem}): `reason` or
 * `error.message` matching {@link MUSE_DENIAL_PATTERN}. Callers invoke it
 * for non-completed terminals only — a completed answer mentioning a
 * refusal stays a plain result. Never throws.
 */
export function museDenialFromTurnFailure(
  params: Record<string, unknown>,
): MuseDenialSignal | null {
  const reason = nonEmptyString(params.reason) ?? nonEmptyString(asRecord(params.error)?.message);
  if (reason === null || !MUSE_DENIAL_PATTERN.test(reason)) {
    return null;
  }
  const kind = nonEmptyString(asRecord(params.error)?.kind);
  const target = (kind ?? 'turn').slice(0, 200);
  const detail = reason.slice(0, 500);
  return { target, reason: detail, denialKind: museDenialKind(`${target} ${detail}`) };
}

/**
 * Streaming context for one turn: the session/turn under test, the open
 * item kinds by item id (delta routing), the authoritative reply (the last
 * completed `agentMessage` text), the streamed text fallback, and the
 * latest token usage for the result event.
 */
export type MuseServeStreamContext = {
  sessionId: string | null;
  turnId: string | null;
  itemKinds: Map<string, string>;
  agentText: string | null;
  streamedText: string;
  usage?: unknown;
};

export function createMuseServeStreamContext(
  sessionId: string,
  turnId: string,
): MuseServeStreamContext {
  return { sessionId, turnId, itemKinds: new Map(), agentText: null, streamedText: '' };
}

function withSession<T extends object>(
  event: T,
  ctx: MuseServeStreamContext,
): T & { sessionId?: string } {
  return ctx.sessionId ? { ...event, sessionId: ctx.sessionId } : event;
}

/**
 * Whether a notification is our turn's terminal record: `turn/completed`
 * for this session and turn. Other turns' completions (a side agent's)
 * never end our stream.
 */
export function isMuseServeTurnCompleted(
  method: string,
  params: Record<string, unknown> | null,
  ctx: MuseServeStreamContext,
): boolean {
  return (
    method === 'turn/completed' &&
    params !== null &&
    params.sessionId === ctx.sessionId &&
    params.turnId === ctx.turnId
  );
}

/**
 * Map one serve-host notification onto normalized events. Text streams as
 * `item/delta` on the open `agentMessage` (`text` events); a `toolCall`
 * `item/started` becomes `tool`; client-reported refusals become `denial`
 * (terminal tool items and non-completed turns only — answer text is never
 * scanned); our `turn/completed` becomes `result` (`success` with the
 * authoritative reply, `failed` with the reason otherwise) carrying token
 * usage when the host reported it. Unknown methods and kinds are ignored
 * so a newer host cannot break the log. Never throws: unparseable params
 * are ignored.
 */
export function museServeEventsFromNotification(
  method: string,
  params: Record<string, unknown> | null,
  ctx: MuseServeStreamContext,
): NormalizedEvent[] {
  if (params === null) {
    return [];
  }
  if (method === 'item/started' || method === 'item/updated') {
    const item = asRecord(params.item);
    if (!item) {
      return [];
    }
    const itemId = nonEmptyString(item.itemId);
    const kind = nonEmptyString(item.kind);
    if (itemId && kind) {
      ctx.itemKinds.set(itemId, kind);
    }
    if (method === 'item/started' && kind === 'toolCall') {
      return [withSession({ kind: 'tool', name: nonEmptyString(item.tool) ?? 'tool' }, ctx)];
    }
    return [];
  }
  if (method === 'item/delta') {
    const delta = nonEmptyString(params.delta);
    if (!delta) {
      return [];
    }
    const field = params.field;
    if (field !== undefined && field !== 'text') {
      return [];
    }
    const itemId = nonEmptyString(params.itemId);
    const kind = itemId ? ctx.itemKinds.get(itemId) : undefined;
    // Route agent text (and deltas for items never announced, for
    // robustness); tool output streams under other fields.
    if (kind !== undefined && kind !== 'agentMessage') {
      return [];
    }
    ctx.streamedText += delta;
    return [withSession({ kind: 'text', text: delta }, ctx)];
  }
  if (method === 'item/completed') {
    const item = asRecord(params.item);
    if (!item) {
      return [];
    }
    const itemId = nonEmptyString(item.itemId);
    const kind = nonEmptyString(item.kind);
    if (itemId && kind) {
      ctx.itemKinds.set(itemId, kind);
    }
    if (kind === 'agentMessage') {
      const text = nonEmptyString(item.text);
      if (text) {
        ctx.agentText = text;
      }
      return [];
    }
    if (kind === 'toolCall') {
      const denial = museDenialFromToolItem(item);
      return denial
        ? [
            withSession(
              {
                kind: 'denial' as const,
                target: denial.target,
                reason: denial.reason,
                denialKind: denial.denialKind,
              },
              ctx,
            ),
          ]
        : [];
    }
    return [];
  }
  if (method === 'session/tokenUsage') {
    ctx.usage = params.usage ?? params;
    return [];
  }
  if (!isMuseServeTurnCompleted(method, params, ctx)) {
    return [];
  }
  const terminal = nonEmptyString(params.terminal);
  if (terminal === 'completed') {
    const result = ctx.agentText ?? (ctx.streamedText ? ctx.streamedText : null);
    return [
      withSession(
        {
          kind: 'result',
          subtype: 'success',
          result,
          ...(ctx.usage !== undefined ? { usage: ctx.usage } : {}),
        },
        ctx,
      ),
    ];
  }
  const reason =
    nonEmptyString(params.reason) ?? nonEmptyString(asRecord(params.error)?.message) ?? null;
  const denial = museDenialFromTurnFailure(params);
  const denialPrefix = denial
    ? [
        withSession(
          {
            kind: 'denial' as const,
            target: denial.target,
            reason: denial.reason,
            denialKind: denial.denialKind,
          },
          ctx,
        ),
      ]
    : [];
  return [
    ...denialPrefix,
    withSession(
      {
        kind: 'result',
        subtype: 'failed',
        result: reason,
        ...(ctx.usage !== undefined ? { usage: ctx.usage } : {}),
      },
      ctx,
    ),
  ];
}

export type MuseServeChild = {
  /** JSON-RPC request sink (newline-delimited). */
  stdin: NodeJS.WritableStream;
  /** Stdout split into lines (without line terminators). */
  stdout: AsyncIterable<string>;
  wait: () => Promise<{ code: number | null; stderrTail: string }>;
  /** Best-effort termination (never throws). */
  kill: () => void;
};

/** `control` (NOT-481): spawn as a new process-group leader and report its id. */
export type MuseServeSpawnOptions = {
  cwd: string;
  control?: RunProcessControl;
  env?: NodeJS.ProcessEnv;
};

export type MuseServeSpawn = (
  bin: string,
  argv: string[],
  opts: MuseServeSpawnOptions,
) => MuseServeChild;

export function defaultMuseServeSpawn(
  bin: string,
  argv: string[],
  opts: MuseServeSpawnOptions,
): MuseServeChild {
  const child = spawn(bin, argv, {
    cwd: opts.cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: opts.control !== undefined,
    ...(opts.env ? { env: opts.env } : {}),
  });
  if (opts.control && child.pid !== undefined) {
    opts.control.onProcessGroup(child.pid);
  }
  let spawnError: Error | null = null;
  child.on('error', (error) => {
    spawnError = error;
    child.stdin?.destroy();
    child.stdout?.destroy();
    child.stderr?.destroy();
  });
  const stderrChunks: Buffer[] = [];
  child.stderr?.on('data', (chunk) => {
    stderrChunks.push(Buffer.from(chunk));
  });

  async function* lines(): AsyncGenerator<string> {
    const rl = readline.createInterface({ input: child.stdout as NodeJS.ReadableStream });
    try {
      for await (const line of rl) {
        yield line;
      }
    } catch {
      // The stream is destroyed when the spawn itself fails; the spawn
      // error below is the actionable failure.
    }
    if (spawnError) {
      throw spawnError;
    }
  }

  // Memoized: the adapter may wait for diagnostics and `close()` waits
  // again, and a second listener attached after `close` fired would hang.
  let waited: Promise<{ code: number | null; stderrTail: string }> | null = null;
  const wait = (): Promise<{ code: number | null; stderrTail: string }> => {
    if (!waited) {
      waited = new Promise((resolve) => {
        let settled = false;
        const done = (code: number | null): void => {
          if (settled) {
            return;
          }
          settled = true;
          resolve({
            code,
            stderrTail: Buffer.concat(stderrChunks).toString('utf8').slice(-2000),
          });
        };
        child.on('close', done);
        child.on('error', () => done(127));
      });
    }
    return waited;
  };

  const kill = (): void => {
    try {
      child.kill();
    } catch {
      // Best effort; the service also kills the process group.
    }
  };

  return { stdin: child.stdin as NodeJS.WritableStream, stdout: lines(), wait, kill };
}

export type MuseServeNotification = {
  method: string;
  params: Record<string, unknown> | null;
};

/**
 * A JSON-RPC error carried by a serve response. `reason` is the typed
 * `error.data.reason` when the host sent one (e.g.
 * `session_mcp_admission_unserved`).
 */
export class MuseServeResponseError extends Error {
  readonly code: number | null;
  readonly reason: string | null;

  constructor(message: string, code: number | null, reason: string | null) {
    super(message);
    this.name = 'MuseServeResponseError';
    this.code = code;
    this.reason = reason;
  }
}

function museServeErrorFromResponse(error: unknown): MuseServeResponseError {
  const record = asRecord(error);
  const message = nonEmptyString(record?.message) ?? 'unknown error';
  const code = typeof record?.code === 'number' ? record.code : null;
  const reason = nonEmptyString(asRecord(record?.data)?.reason);
  return new MuseServeResponseError(message, code, reason);
}

/**
 * Newline JSON-RPC over one serve host's stdio. A single background pump
 * demultiplexes stdout lines into pending requests (by numeric id) and a
 * notification queue — responses and notifications interleave, so neither
 * side may own the reader. Every `request` is bounded by `timeoutMs`;
 * `events` streams notifications until the host ends stdout.
 */
export class MuseServeConnection {
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
  >();

  private readonly queued: MuseServeNotification[] = [];
  private readonly waiters: Array<() => void> = [];
  private pumpDone = false;
  private pumpError: unknown = null;
  private closed = false;

  constructor(
    private readonly child: MuseServeChild,
    private readonly timeoutMs: number = MUSE_SERVE_RPC_TIMEOUT_MS,
  ) {
    void this.pump();
  }

  private wake(): void {
    for (const waiter of this.waiters.splice(0)) {
      waiter();
    }
  }

  private failPending(error: Error): void {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
  }

  private onLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) {
      return;
    }
    let message: unknown;
    try {
      message = JSON.parse(trimmed) as unknown;
    } catch {
      throw new Error(`muse serve sent an unparseable line: ${trimmed.slice(0, 300)}`);
    }
    const record = asRecord(message);
    if (!record) {
      throw new Error(`muse serve sent a non-object line: ${trimmed.slice(0, 300)}`);
    }
    if (typeof record.id === 'number' && this.pending.has(record.id)) {
      const entry = this.pending.get(record.id);
      if (!entry) {
        return;
      }
      this.pending.delete(record.id);
      clearTimeout(entry.timer);
      if (record.error !== undefined) {
        entry.reject(museServeErrorFromResponse(record.error));
      } else {
        entry.resolve(record.result);
      }
      return;
    }
    const method = nonEmptyString(record.method);
    if (method) {
      this.queued.push({ method, params: asRecord(record.params) });
      this.wake();
      return;
    }
    // A response for an unknown id (a timed-out request's late answer):
    // harmless, drop it.
    if (record.id !== undefined) {
      return;
    }
    throw new Error(`muse serve sent a line with no id or method: ${trimmed.slice(0, 300)}`);
  }

  private async pump(): Promise<void> {
    try {
      for await (const line of this.child.stdout) {
        this.onLine(line);
      }
    } catch (error) {
      this.pumpError = error;
    } finally {
      this.pumpDone = true;
      if (this.pumpError) {
        const failure =
          this.pumpError instanceof Error ? this.pumpError : new Error(String(this.pumpError));
        this.failPending(failure);
      } else {
        this.failPending(new Error('muse serve ended stdout before answering'));
      }
      this.wake();
    }
  }

  private nextWait(): Promise<void> {
    return new Promise((resolve) => {
      this.waiters.push(resolve);
    });
  }

  /**
   * Send a request and await its response (bounded by `timeoutMs`).
   * Rejects with {@link MuseServeResponseError} on a host error, on
   * timeout, or when stdout ends first.
   */
  request(method: string, params: unknown): Promise<unknown> {
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`muse serve ${method} timed out after ${this.timeoutMs}ms`));
      }, this.timeoutMs);
      if (typeof timer.unref === 'function') {
        timer.unref();
      }
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(
          new Error(
            `muse serve ${method} write failed: ${String(error instanceof Error ? error.message : error).slice(0, 300)}`,
          ),
        );
      }
    });
  }

  /** Send a notification (no response). Throws when the write fails. */
  notify(method: string, params: unknown): void {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  /**
   * Yield notifications in arrival order until the host ends stdout (or a
   * protocol failure throws). Responses consumed by `request` never appear
   * here; notifications that arrived during a request phase are replayed
   * first.
   */
  async *events(): AsyncGenerator<MuseServeNotification> {
    for (;;) {
      while (this.queued.length > 0) {
        const next = this.queued.shift();
        if (next) {
          yield next;
        }
      }
      if (this.pumpDone) {
        if (this.pumpError) {
          throw this.pumpError instanceof Error
            ? this.pumpError
            : new Error(String(this.pumpError));
        }
        return;
      }
      await this.nextWait();
    }
  }

  /**
   * Best-effort shutdown: end stdin (the host exits on EOF), then wait for
   * exit, terminating the host past a short grace. Never throws and never
   * rejects — cleanup must not mask the run's own outcome.
   */
  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    try {
      this.child.stdin.end();
    } catch {
      // Already broken; the kill below still applies.
    }
    try {
      const graceMs = 5000;
      let grace: NodeJS.Timeout | null = null;
      const timeout = new Promise<'grace'>((resolve) => {
        grace = setTimeout(() => resolve('grace'), graceMs);
        if (typeof grace.unref === 'function') {
          grace.unref();
        }
      });
      const exited = this.child.wait().then(() => 'exited' as const);
      const outcome = await Promise.race([exited, timeout]);
      if (grace) {
        clearTimeout(grace);
      }
      if (outcome === 'grace') {
        this.child.kill();
        await this.child.wait();
      }
    } catch {
      // Cleanup; the run outcome is already decided.
    }
  }
}
