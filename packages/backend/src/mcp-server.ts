import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { LATEST_PROTOCOL_VERSION, isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import {
  AGENT_DECK_BRIDGE_LIVENESS_HEADER,
  AGENT_DECK_BRIDGE_LIVENESS_V1,
  AGENT_DECK_CORRELATION_HEADER,
  AGENT_DECK_DECK_ID_HEADER,
  AGENT_DECK_HOST_SESSION_ID_HEADER,
  AGENT_DECK_PLAYBOOK_PIN_HEADER,
  AGENT_DECK_RECOVERED_SESSION_HEADER,
  AGENT_DECK_RUN_TOKEN_HEADER,
  AGENT_DECK_STANDING_ADMIN_HEADER,
  AGENT_DECK_WORKSPACE_HEADER,
  countDeckCards,
  ensureGitExcluded,
  formatDisplayLine,
  readDefaultDeckState,
  resolveAgentDeckHome,
} from '@agent-deck/shared';
import express, { Request, Response } from 'express';
import { mkdirSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import type { Server as HttpServer } from 'node:http';
import Database from 'better-sqlite3';
import { getAgentDeckVersion } from './lib/version';
import { resolveDatabasePath } from './lib/paths';
import { resolveLiveDisplayStaleMs } from './scope/live-display-registry';
import {
  ClientGrantStore,
  RUNNER_GRANT_CREDENTIAL_TOOLS,
  RUNNER_GRANT_KIND,
  RUNNER_GRANT_WORKSPACE_TOOLS,
  parseGrantToken,
  principalAllowsDeck,
  resolveGrantDeck,
} from './auth/client-grants';
import { BackendApiError, parseBackendErrorBody } from './lib/backend-api-error';
import { formatMcpToolError } from './mcp-tools/policy';
import {
  tryAppendRunDenial,
  type RunDenial,
  findRunMetaByTokenHash,
  readRunMeta,
  hashRunToken,
  isRunTokenFormat,
  mcpToolDenialReason,
  WORKER_PROFILES,
  type RunToolsProfile,
} from './agent-run';
import {
  McpSessionBindingStore,
  resolveDeckBindingSource,
  type HeaderRebind,
  type WorkerSessionIdentity,
} from './mcp-session-binding';
import { registerMcpTools, type McpToolInputSchema } from './mcp-tools/register';
import { createSdkElicitationProvider } from './mcp-tools/elicitation';
import { McpToolProfile, resolveMcpToolProfile } from './mcp-tools/profile';
import {
  skipDeckHeaderAuth,
  unassignedDeckMessage,
} from './mcp-unassigned';
import {
  healUseManifest,
  isStubSyncEnabled,
  readUseManifest,
  stubSyncChanged,
  syncPlaybookStubs,
  type StubBindSyncResult,
  type PlaybookStubInput,
} from './playbooks/stub-sync';
import { RequestLimiter } from './auth/request-limiter';
import { AuditStore, auditDeckTarget, type AuditActor } from './audit/store';
import { validateAssignmentWorkspace } from './deck-assignment-validation';

function readWorkspaceRootHeader(req: Request): string | undefined {
  const raw = req.headers[AGENT_DECK_WORKSPACE_HEADER];
  const value = typeof raw === 'string' ? raw.trim() : '';
  return value || undefined;
}

function readLaunchDeckHeader(req: Request): string | undefined {
  const raw = req.headers[AGENT_DECK_DECK_ID_HEADER];
  const value = typeof raw === 'string' ? raw.trim() : '';
  return value || undefined;
}

/**
 * NOT-562: resolve the deck assigned to a folder for workspace-header-only
 * hosts (pure MCP, no launcher). Reads ONLY `<folder>/.agent-deck/use.json`
 * — the same file the launcher reads today, on the same loopback — via the
 * shared `readUseManifest`. Returns undefined when the file is missing,
 * unreadable, corrupt, or not a v3 manifest, so the caller keeps the
 * existing unassigned flow.
 *
 * NOT-604: also returns the saved `deckName` so the unassigned reply can
 * name a deleted deck. The name is display-only; the id selects the deck.
 */
function resolveUseManifestDeck(workspaceRoot: string): { deckId: string; deckName: string } | undefined {
  const manifest = readUseManifest(workspaceRoot);
  const deckId = manifest?.deckId?.trim();
  if (!deckId) {
    return undefined;
  }
  return { deckId, deckName: manifest?.deckName?.trim() ?? '' };
}

/**
 * NOT-600: the user default deck (`$AGENT_DECK_HOME/default-deck.json`),
 * consulted only when no launch deck header and no folder assignment
 * resolve. Empty when no default is set — a dangling default (deck
 * deleted) still resolves here and degrades to the unassigned flow at
 * bind time, like a dangling manifest.
 *
 * NOT-606: also surfaces the saved `deckName` and the unreadable-file
 * path, so the unassigned reply can name a missing or unreadable default
 * instead of behaving as if no default was ever set.
 */
function resolveUserDefaultDeck(): {
  deckId?: string;
  deckName?: string;
  unreadablePath?: string;
} {
  const state = readDefaultDeckState();
  if (state.status === 'ok') {
    return { deckId: state.deck.deckId, deckName: state.deck.deckName };
  }
  if (state.status === 'unreadable') {
    return { unreadablePath: state.path };
  }
  return {};
}

/**
 * Opaque run-correlation id for launch-selected sessions (NOT-304).
 * Returned unvalidated — the binding store normalizes and adopt-once
 * semantics keep it observability-only: it can never select a deck, grant
 * access, change mode, or participate in authorization.
 */
function readCorrelationIdHeader(req: Request): string | undefined {
  const raw = req.headers[AGENT_DECK_CORRELATION_HEADER];
  const value = typeof raw === 'string' ? raw.trim() : '';
  return value || undefined;
}

/**
 * Pinned playbook version for one run's MCP session (NOT-537). Returned
 * unvalidated — the binding store normalizes and adopt-once semantics keep
 * it from ever selecting a deck, granting access, changing mode, or
 * participating in authorization.
 */
function readPlaybookPinHeader(req: Request): string | undefined {
  const raw = req.headers[AGENT_DECK_PLAYBOOK_PIN_HEADER];
  const value = typeof raw === 'string' ? raw.trim() : '';
  return value || undefined;
}

/**
 * NOT-513: host-side session id for status-line self-match (Claude Code sends
 * its `CLAUDE_CODE_SESSION_ID` via the bridge on every request). Returned
 * unvalidated — the binding store normalizes with the same opaque-token
 * rule as the correlation id, and it is display-routing metadata only: it
 * can never select a deck, grant access, change mode, or participate in auth.
 */
function readHostSessionIdHeader(req: Request): string | undefined {
  const raw = req.headers[AGENT_DECK_HOST_SESSION_ID_HEADER];
  const value = typeof raw === 'string' ? raw.trim() : '';
  return value || undefined;
}

/** NOT-669: deferred denial recording — retry cadence and budget (~15 s, past the 10 s stale-lock window). */
const WORKER_DENIAL_RECORD_RETRY_MS = 50;
const WORKER_DENIAL_RECORD_MAX_ATTEMPTS = 300;

/**
 * NOT-669: the run's worker token, when the request carries one. Returned
 * unvalidated — verification resolves it against the run records, and an
 * invalid or expired token is rejected (unlike the metadata headers above,
 * this one participates in authorization). Never logged.
 */
function readRunTokenHeader(req: Request): string | undefined {
  const raw = req.headers[AGENT_DECK_RUN_TOKEN_HEADER];
  const value = typeof raw === 'string' ? raw.trim() : '';
  return value || undefined;
}

/**
 * NOT-703: the box's admin secret, when a launch client presents it for
 * standing deck-admin. Returned unvalidated — the backend verifies it
 * against the admin secret — and forwarded only for bearer-free launch
 * binds without a run token (never for workers or grant principals).
 * Never logged, never echoed.
 */
function readStandingAdminSecretHeader(req: Request): string | undefined {
  const raw = req.headers[AGENT_DECK_STANDING_ADMIN_HEADER];
  const value = typeof raw === 'string' ? raw : '';
  return value || undefined;
}

/**
 * NOT-703: the `standingAdminSecret` connect-deck body field for a
 * bearer-free launch bind. Present only when the request carries the
 * standing-admin header and no run-token header.
 */
function standingAdminSecretField(req: Request): { standingAdminSecret: string } | Record<string, never> {
  if (readRunTokenHeader(req)) {
    return {};
  }
  const secret = readStandingAdminSecretHeader(req);
  return secret ? { standingAdminSecret: secret } : {};
}

/**
 * NOT-191: whether the request comes from a heartbeat-capable bridge. The
 * marker rides every request the new bridge sends (handshake, tool calls,
 * pulses, stream, close); legacy clients never send it, so absence means
 * "unknown/legacy" and keeps the server-owned keep-alive touch.
 */
function hasBridgeLivenessHeader(req: Request): boolean {
  const raw = req.headers[AGENT_DECK_BRIDGE_LIVENESS_HEADER];
  return typeof raw === 'string' && raw.trim() === AGENT_DECK_BRIDGE_LIVENESS_V1;
}

type McpSession = {
  transport: StreamableHTTPServerTransport;
  server: McpServer;
};

/** Backend `/mcp/connect-deck` reply for local launch binds. */
type LaunchConnectResponseBody = {
  success?: boolean;
  error?: string;
  error_code?: string;
  data?: {
    sessionId: string;
    deckId: string;
    deckName?: string;
    mode: 'normal' | 'agent-admin';
    /** NOT-634: present when the bind named a recovered session id. */
    sessionOverride?: boolean;
  };
};

/** NOT-634: `clientInfo.name` from an initialize body, for recovery logs only. */
function readInitializeClientName(body: unknown): string | undefined {
  const messages = Array.isArray(body) ? body : [body];
  for (const message of messages) {
    if (!message || typeof message !== 'object' || !isInitializeRequest(message)) {
      continue;
    }
    const name = (message.params as { clientInfo?: { name?: unknown } }).clientInfo?.name;
    if (typeof name === 'string' && name.trim()) {
      return name.trim().slice(0, 80);
    }
  }
  return undefined;
}

/**
 * NOT-634: the approved session deck of a presented pre-restart session id
 * was deleted. Answered explicitly — never a silent header / folder pin /
 * default-deck fallback.
 */
class SessionDeckMissingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SessionDeckMissingError';
  }
}

/**
 * NOT-634: a grant client presented its pre-restart session id, but its
 * grant (now revoked / expired) or allowlist no longer permits the approved
 * session deck. Answered as the uniform 401 / 403 — never a fallback bind.
 */
class SessionRecoveryDeniedError extends Error {
  constructor(readonly reason: 'grant-required' | 'out-of-scope') {
    super(reason);
    this.name = 'SessionRecoveryDeniedError';
  }
}

type GrantPrincipal = Extract<import('./auth/client-grants').ClientPrincipal, { kind: 'grant' }>;

/**
 * NOT-318: hosted-mode flag. When `AGENT_DECK_MCP_REQUIRE_BEARER=1`, every
 * `/mcp` request requires a valid per-agent grant secret, regardless of
 * peer address. Peer-address detection is explicitly rejected as the
 * trigger (TLS-terminating proxies forward internet traffic over
 * loopback), and `X-Forwarded-*` headers are never trusted for auth.
 * The local launcher never sets this flag, so loopback sessions stay
 * bearer-free with zero config change.
 */
export const MCP_REQUIRE_BEARER_ENV_VAR = 'AGENT_DECK_MCP_REQUIRE_BEARER';
export const MCP_INITIALIZE_RATE_LIMIT = 30;
export const MCP_INITIALIZE_RATE_WINDOW_MS = 60_000;

export function isBearerGrantRequired(raw: string | undefined = process.env[MCP_REQUIRE_BEARER_ENV_VAR]): boolean {
  return raw === '1' || raw?.trim().toLowerCase() === 'true';
}

/**
 * NOT-1284: listener modes. `owner` is the existing loopback surface
 * (launcher sessions, run-token workers, and — when
 * `AGENT_DECK_MCP_REQUIRE_BEARER` is set — any authenticated grant).
 * `worker` is a separate, run-token-only surface for remote runners:
 * every request must present a valid scoped runner-grant bearer
 * (NOT-1268) and nothing else — no bearer-free launch bind, no legacy
 * agent grant, no deck-ID-only header, and no standing-admin header —
 * enforced before any session is created.
 */
export type McpListenerMode = 'owner' | 'worker';

/** NOT-1284: explicit tailnet bind for the worker listener (default off). */
export const MCP_WORKER_HOST_ENV_VAR = 'AGENT_DECK_MCP_WORKER_HOST';
export const MCP_WORKER_PORT_ENV_VAR = 'AGENT_DECK_MCP_WORKER_PORT';
/**
 * Published contract port for the tailnet worker listener consumed by
 * agent-runner HTTP skills (docs/WORKER_MCP_HTTP_CONTRACT.md): when an
 * operator sets only `AGENT_DECK_MCP_WORKER_HOST` to the VPS tailnet
 * address, the surface listens on TCP 2211 at path `/mcp`.
 */
export const MCP_WORKER_DEFAULT_PORT = 2211;

export type McpWorkerListenerConfig = { host: string; port: number };

/**
 * NOT-1284: the worker surface binds tailnet addresses only — an
 * allowlist, so loopback, wildcard, LAN, public, and arbitrary DNS
 * names all fail closed. Supported literals: Tailscale CGNAT IPv4
 * (100.64.0.0/10), Tailscale ULA IPv6 (fd7a:115c:a1e0::/48, brackets
 * optional), and MagicDNS names under `*.ts.net`.
 */
function isTailnetHost(host: string): boolean {
  const value = host.trim().toLowerCase();
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value);
  if (ipv4) {
    const octets = ipv4.slice(1).map(Number);
    return (
      octets.every((octet) => octet <= 255) &&
      octets[0] === 100 &&
      octets[1] >= 64 &&
      octets[1] <= 127
    );
  }
  const ipv6 = value.startsWith('[') && value.endsWith(']') ? value.slice(1, -1) : value;
  if (ipv6 === 'fd7a:115c:a1e0' || ipv6.startsWith('fd7a:115c:a1e0:')) {
    return true;
  }
  return (
    /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(value) &&
    value.endsWith('.ts.net')
  );
}

/**
 * NOT-1284: resolve the optional worker-listener bind. Default off:
 * without an explicit `AGENT_DECK_MCP_WORKER_HOST` there is no worker
 * surface at all. A non-tailnet host or an invalid port also resolves
 * to null (fail closed — the owner loopback keeps serving).
 */
export function resolveMcpWorkerListenerConfig(
  env: NodeJS.ProcessEnv = process.env,
): McpWorkerListenerConfig | null {
  const host = env[MCP_WORKER_HOST_ENV_VAR]?.trim();
  if (!host || !isTailnetHost(host)) {
    return null;
  }
  // Bracketed IPv6 literals bind unbracketed.
  const boundHost = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  const rawPort = env[MCP_WORKER_PORT_ENV_VAR]?.trim();
  if (!rawPort) {
    return { host: boundHost, port: MCP_WORKER_DEFAULT_PORT };
  }
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    return null;
  }
  return { host: boundHost, port };
}

/** Extract the bearer secret without ever logging or echoing it. */
function readBearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (typeof header !== 'string') {
    return null;
  }
  const match = /^Bearer (.+)$/.exec(header.trim());
  const token = match?.[1]?.trim();
  return token || null;
}

/**
 * NOT-1268: why `toolName` is outside a runner grant's scope, or null when
 * the grant may call it. Fail closed in layers: credential tools are
 * denied for every runner grant (an explicit allowlist cannot re-enable
 * them), then workspace-rebinding tools — `bind_workspace` accepts an
 * arbitrary `workspaceRoot` and rewrites the live session binding (with
 * stub synchronization), so it is denied for every runner grant even
 * though the `edit` worker profile allows it for local worker sessions;
 * the grant's workspace is bound immutably at issuance. Then the grant's
 * own allowlist when present, then the bound worker profile. Legacy
 * agent grants carry no profile and are untouched.
 */
function runnerGrantToolDenial(
  scope: { profile?: RunToolsProfile | string | null; allowedTools?: string[] | null },
  toolName: string,
): string | null {
  const profile = scope.profile;
  if (!profile) {
    return null;
  }
  if (RUNNER_GRANT_CREDENTIAL_TOOLS.includes(toolName)) {
    return `Tool "${toolName}" is a credential tool and is never available to a runner grant`;
  }
  if (RUNNER_GRANT_WORKSPACE_TOOLS.includes(toolName)) {
    return `Tool "${toolName}" rebinds a session workspace and is never available to a runner grant`;
  }
  if (scope.allowedTools && !scope.allowedTools.includes(toolName)) {
    return `Tool "${toolName}" is not in this runner grant's allowlist`;
  }
  return mcpToolDenialReason(profile as RunToolsProfile, toolName);
}

/** NOT-1268: tool names across a single or batched JSON-RPC `tools/call` body. */
function readToolsCallNames(body: unknown): string[] {
  const messages = Array.isArray(body) ? body : [body];
  const names: string[] = [];
  for (const message of messages) {
    if (!message || typeof message !== 'object') {
      continue;
    }
    const record = message as { method?: unknown; params?: { name?: unknown } };
    if (record.method === 'tools/call' && typeof record.params?.name === 'string') {
      names.push(record.params.name);
    }
  }
  return names;
}

/** NOT-1268: scalar JSON-RPC id of a single (non-batched) request, else null. */
function readJsonRpcId(body: unknown): string | number | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return null;
  }
  const id = (body as { id?: unknown }).id;
  return typeof id === 'string' || typeof id === 'number' ? id : null;
}

/** Audit/log-safe tool name: registered names only, never raw request text. */
function auditToolTarget(toolName: string): string {
  return /^[a-z][a-z0-9_]*$/.test(toolName) ? toolName : 'invalid-tool-name';
}

/**
 * NOT-309: keep-alive touch cadence for idle-but-connected MCP sessions.
 * Every MCP tool call already bumps `lastActivityAt` (debounced POST touch),
 * but a session with an open transport and no tool calls sends no HTTP POSTs
 * (the SSE stream is a GET), so without a keep-alive it would expire out of
 * the live-display registry while still connected. Override via
 * `AGENT_DECK_MCP_LIVE_TOUCH_KEEPALIVE_MS` (`0` disables); the default is
 * also clamped under a third of the stale bound so a shortened
 * `LIVE_DISPLAY_STALE_MS` never outruns it.
 *
 * Both processes must see the same `LIVE_DISPLAY_STALE_MS`: the MCP server
 * runs separately (mcp-index) and resolves the bound from its own
 * environment, so shortening it only on the backend leaves the keep-alive
 * at 5 minutes and idle sessions expire. Export it for both processes.
 */
export const DEFAULT_LIVE_TOUCH_KEEPALIVE_MS = 5 * 60_000;
export const LIVE_TOUCH_KEEPALIVE_ENV_VAR = 'AGENT_DECK_MCP_LIVE_TOUCH_KEEPALIVE_MS';

/**
 * NOT-191: idle retention for MCP transport sessions. A session with no
 * client traffic — no tool calls, no heartbeat pulse — is closed and fully
 * cleaned once it has been idle this long. Twenty-four hours keeps a laptop
 * asleep overnight recoverable (the bridge re-initializes on wake) while
 * still reclaiming transports abandoned by crashed hosts. Kept separate
 * from the 30-minute live-display lease on purpose: the display is what the
 * status line reads, the transport is just retained state.
 */
export const DEFAULT_TRANSPORT_IDLE_TTL_MS = 24 * 60 * 60_000;
/**
 * NOT-959: shorter idle retention for sessions that send no heartbeat and
 * whose whole binding the next request rebuilds from its own headers. The
 * 24-hour window above kept abandoned one-shot sessions (about 0.5 MB each)
 * for a day. Only sessions that pass the eligibility check in
 * `unpulsedIdleExpiry` take this TTL. Everything else keeps the 24-hour
 * window: bridge sessions with a heartbeat, headerless leader chats (bound
 * by `bind_workspace`, which a re-initialize would lose), session-only deck
 * switches, admin sessions, and workers whose run is still live.
 * `AGENT_DECK_MCP_TRANSPORT_IDLE_TTL_MS` overrides it (`0` disables the
 * short expiry). It never exceeds the 24-hour retention.
 */
export const DEFAULT_UNPULSED_TRANSPORT_IDLE_TTL_MS = 2 * 60 * 60_000;
export const UNPULSED_TRANSPORT_IDLE_TTL_ENV_VAR = 'AGENT_DECK_MCP_TRANSPORT_IDLE_TTL_MS';
/**
 * NOT-959: tools whose effect lives on the session and that header
 * recovery cannot rebuild: a session-only deck switch, an admin
 * lease, or runs the leader follows. A session that ever called one stays
 * outside the short sweep for its whole life. This is deliberately
 * conservative: an approval can land after the call returns, so the local
 * binding cannot prove that nothing changed.
 */
const SHORT_TTL_PROTECTING_TOOLS: ReadonlySet<string> = new Set([
  'switch_deck',
  'request_admin_elevation',
  'exit_admin_mode',
  'start_run',
  'cancel_run',
]);
/** Cadence of the idle-transport sweep. */
export const DEFAULT_TRANSPORT_SWEEP_INTERVAL_MS = 60_000;
/**
 * NOT-191: bound on concurrent live-display unregisters, shared by the idle
 * sweep and server shutdown so a mass expiry cannot fan out into hundreds of
 * simultaneous backend calls.
 */
export const DEFAULT_UNREGISTER_CONCURRENCY = 8;

export function resolveLiveTouchKeepAliveMs(raw: string | undefined, staleMs: number): number {
  const fallback =
    staleMs > 0
      ? Math.max(1, Math.min(DEFAULT_LIVE_TOUCH_KEEPALIVE_MS, Math.floor(staleMs / 3)))
      : DEFAULT_LIVE_TOUCH_KEEPALIVE_MS;
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed) || parsed < 0) {
    return fallback;
  }
  return Math.floor(parsed);
}

/**
 * NOT-959: resolve the short unpulsed idle TTL from
 * `AGENT_DECK_MCP_TRANSPORT_IDLE_TTL_MS`. Blank or invalid values keep the
 * 2-hour default. `0` disables the short expiry, so eligible sessions fall
 * back to the 24-hour retention.
 */
export function resolveUnpulsedTransportIdleTtlMs(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') {
    return DEFAULT_UNPULSED_TRANSPORT_IDLE_TTL_MS;
  }
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_UNPULSED_TRANSPORT_IDLE_TTL_MS;
  }
  return Math.floor(parsed);
}

/**
 * Clients that were connected to a previous process (NOT-101). Transport sessions
 * live in memory only, so every restart — upgrade, crash, `agent-deck stop/start` —
 * orphans them. We keep a bounded tally so `/health` (and `agent-deck status`) can
 * say "clients are talking to sessions this process never issued" instead of
 * reporting a clean "running" while every tool call fails.
 *
 * The tally separates two very different states. `recoveredSessions` counts stale
 * sessions whose client came back and re-initialized (our bridge names the session
 * it lost on the replayed handshake); `unresolvedSessions` is what is left — the
 * clients that are still stranded, which is the only number worth warning about.
 */
type StaleSessionStats = {
  count: number;
  distinctSessions: number;
  recoveredSessions: number;
  unresolvedSessions: number;
  lastSessionId?: string;
  firstAt?: string;
  lastAt?: string;
  /** Last attempt from a session nobody has re-initialized away from. */
  lastUnresolvedAt?: string;
};

export class AgentDeckMCPServer {
  /** Cap on remembered stale session ids — the tally is diagnostics, not a ledger. */
  private static readonly STALE_SESSION_SAMPLE_LIMIT = 200;

  private port: number;
  private host: string;
  private app: express.Application;
  private httpServer: HttpServer | null = null;
  private backendUrl: string;
  private toolProfile: McpToolProfile;
  private sessions = new Map<string, McpSession>();
  /** Set only while registerTools/registerResources run for a new session server. */
  private mcpServerForRegistration: McpServer | undefined;
  /** Per-session workspace + optional deck override (see mcp-session-binding.ts). */
  private sessionBinding: McpSessionBindingStore;
  /** Session badge from the backend registry (POST /api/scope/live-display response). */
  private badgeBySession = new Map<string, string>();
  private lastTouchAtMs = new Map<string, number>();
  /** NOT-309: keep-alive timer proving idle-but-connected sessions still live. */
  private liveTouchKeepAliveTimer: NodeJS.Timeout | null = null;
  /**
   * NOT-191: session cleanups in flight, keyed by MCP session id. Doubles as
   * the re-entrancy guard — `transport.onclose` and the sweep/stop paths all
   * funnel through `startCleanupSession`, and a second call for the same id
   * joins the first instead of unregistering twice. Resolves to whether the
   * live-display unregister succeeded (for aggregate batch summaries).
   */
  private cleanupTasks = new Map<string, Promise<boolean>>();
  /** NOT-191: clock for activity/TTL bookkeeping (tests inject a fake clock). */
  private readonly nowFn: () => number;
  /** NOT-191: idle bound for transport retention (24h default; `0` disables). */
  private readonly transportIdleTtlMs: number;
  /** NOT-959: short idle bound for eligible unpulsed sessions (`0` disables). */
  private readonly unpulsedTransportIdleTtlMs: number;
  /**
   * NOT-959: sessions that called a tool in {@link SHORT_TTL_PROTECTING_TOOLS}
   * and so stay outside the short sweep (they keep the 24-hour window).
   */
  private shortTtlProtectedSessions = new Set<string>();
  /**
   * NOT-959: idle-expired session id → the header binding it had. A later
   * request on that id may recover only onto exactly this deck and
   * workspace — never a folder pin, default deck, or other headers. Bounded
   * oldest-first like the other per-id diagnostics.
   */
  private idleExpiredRebinds = new Map<string, HeaderRebind>();
  private retirementDb?: Database.Database;
  /** NOT-191: cadence of the idle-transport sweep (`0` disables the timer). */
  private readonly transportSweepIntervalMs: number;
  /** NOT-191: bound on concurrent live-display unregisters (sweep + shutdown). */
  private readonly unregisterConcurrency: number;
  /** NOT-191: bound on one live-display unregister (option or env override). */
  private readonly unregisterTimeoutMsValue: number;
  /** NOT-191: keep-alive override (tests); otherwise the env resolution wins. */
  private readonly liveTouchKeepAliveMsOverride: number | undefined;
  /** NOT-638: switch_deck elicitation timers (tests); production uses the defaults. */
  private readonly deckSwitchToolCallWaitMs: number | undefined;
  private readonly deckSwitchFormLifetimeMs: number | undefined;
  /** NOT-669: run-record home override (tests); production resolves the Agent Deck home lazily. */
  private readonly runHomeDirOverride: string | undefined;
  /**
   * NOT-191: last real client traffic per session — tool calls, handshakes,
   * stream connects, heartbeat pulses. Server-generated keep-alive touches
   * never write here, so they cannot extend transport retention.
   */
  private lastClientActivityAtMs = new Map<string, number>();
  /** NOT-191: sessions whose bridge owns the heartbeat (no server touch needed). */
  private heartbeatCapableSessions = new Set<string>();
  /**
   * NOT-191: POST requests currently in flight per session — from the start
   * of follow-up authentication until the transport answered (NOT-959).
   */
  private inFlightRequests = new Map<string, number>();
  /**
   * NOT-191: sessions whose `DELETE` arrived while a host request was in
   * flight. The close is deferred — never executed under running work — and
   * runs when the last in-flight request lands or the next sweep finds the
   * session idle.
   */
  private pendingSessionClose = new Set<string>();
  /** NOT-191: idle-transport sweep timer. */
  private transportSweepTimer: NodeJS.Timeout | null = null;
  /** NOT-191: re-entrancy guard so a slow sweep never overlaps the next tick. */
  private transportSweepRunning = false;
  /** NOT-191: unregister semaphore state; `unregisterPeak` is read by tests. */
  private unregisterActive = 0;
  private unregisterPeak = 0;
  private unregisterWaiters: Array<() => void> = [];
  /** Changes on every process start — how a client detects it outlived the server. */
  private readonly instanceId = randomUUID();
  private readonly startedAt = new Date().toISOString();
  private staleSessionCount = 0;
  /**
   * Pre-restart session id → whether its client has since come back: by
   * re-initializing (our bridge names the session it lost on the replayed
   * handshake) or by server-side recovery from rebindable headers (NOT-569).
   */
  private staleSessionsById = new Map<string, { recovered: boolean; lastAt: string }>();
  /**
   * NOT-569: stale pre-restart session id → live recovered session id.
   * Hosts that never re-initialize after a 404 (observed: Cursor, Muse)
   * keep sending the old id; once a request on it is recovered from
   * deck-resolving headers, the alias keeps serving later requests on that
   * id. Bounded with the same oldest-first discipline as the stale tally
   * and the closed set — diagnostics/routing, not a ledger.
   *
   * NOT-634: stale id → (principal → live id), never the presented id
   * alone — see {@link recoveryAliasOwner}. A bearer-free launch recovery
   * and a grant recovery of the same stale id are separate aliases, so one
   * principal's recovered session is never served to another.
   */
  private recoveredSessionAlias = new Map<string, Map<string, string>>();
  /**
   * Sessions this process issued and then closed. A late request on one of them is
   * an ordinary end-of-session race, not a client left behind by a restart, and
   * tallying it would make `agent-deck status` warn about a restart that never
   * happened.
   */
  private closedSessionIds = new Set<string>();
  private staleSessionFirstAt: string | undefined;
  private staleSessionLastAt: string | undefined;
  private staleSessionLastId: string | undefined;

  private get server(): McpServer {
    if (!this.mcpServerForRegistration) {
      throw new Error('Internal: MCP server not in registration context');
    }
    return this.mcpServerForRegistration;
  }

  /** NOT-1284: owner loopback surface vs separate runner-only worker surface. */
  private readonly listenerMode: McpListenerMode;

  /** Injected grant store (tests). `undefined` means "resolve lazily". */
  private grantStoreOverride: ClientGrantStore | null | undefined;
  /** Lazily opened grant store for hosted mode (shared backend database file). */
  private grantStoreCache: ClientGrantStore | null = null;
  private auditStoreOverride: AuditStore | null | undefined;
  private auditStoreCache: AuditStore | null = null;
  private sharedSecurityDb: Database.Database | null = null;
  private readonly initializeLimiter: RequestLimiter;

  constructor(
    port: number = 3001,
    backendUrl: string = 'http://localhost:8000',
    toolProfile?: McpToolProfile,
    host: string = '127.0.0.1',
    options?: {
      /**
       * NOT-1284: `owner` (default) is the existing loopback surface;
       * `worker` accepts only scoped runner-grant bearers — see
       * {@link McpListenerMode}.
       */
      listenerMode?: McpListenerMode;
      grantStore?: ClientGrantStore | null;
      auditStore?: AuditStore | null;
      now?: () => number;
      /** NOT-191: idle bound for transport retention (`0` disables TTL expiry). */
      transportIdleTtlMs?: number;
      /**
       * NOT-959: short idle bound for eligible unpulsed sessions (overrides
       * `AGENT_DECK_MCP_TRANSPORT_IDLE_TTL_MS`; `0` disables).
       */
      unpulsedTransportIdleTtlMs?: number;
      /** NOT-191: idle-sweep cadence (`0` disables the timer). */
      transportSweepIntervalMs?: number;
      /** NOT-191: bound on concurrent live-display unregisters. */
      unregisterConcurrency?: number;
      /** NOT-191: bound on one live-display unregister (overrides the env var). */
      unregisterTimeoutMs?: number;
      /** NOT-191: live-touch keep-alive cadence (overrides the env var). */
      liveTouchKeepAliveMs?: number;
      /** NOT-638: switch_deck tool-call wait override (tests). */
      deckSwitchToolCallWaitMs?: number;
      /** NOT-638: switch_deck form lifetime override (tests). */
      deckSwitchFormLifetimeMs?: number;
      /** NOT-669: Agent Deck home holding the run records (tests); otherwise resolved from the environment. */
      homeDir?: string;
    },
  ) {
    this.port = port;
    this.backendUrl = backendUrl;
    this.toolProfile = toolProfile ?? resolveMcpToolProfile();
    this.host = host;
    this.listenerMode = options?.listenerMode ?? 'owner';
    this.runHomeDirOverride = options?.homeDir;
    this.grantStoreOverride = options?.grantStore;
    this.auditStoreOverride = options?.auditStore;
    this.initializeLimiter = new RequestLimiter(MCP_INITIALIZE_RATE_WINDOW_MS, options?.now);
    this.nowFn = options?.now ?? Date.now;
    this.transportIdleTtlMs = options?.transportIdleTtlMs ?? DEFAULT_TRANSPORT_IDLE_TTL_MS;
    this.unpulsedTransportIdleTtlMs =
      options?.unpulsedTransportIdleTtlMs ??
      resolveUnpulsedTransportIdleTtlMs(process.env[UNPULSED_TRANSPORT_IDLE_TTL_ENV_VAR]);
    this.transportSweepIntervalMs =
      options?.transportSweepIntervalMs ?? DEFAULT_TRANSPORT_SWEEP_INTERVAL_MS;
    this.unregisterConcurrency = options?.unregisterConcurrency ?? DEFAULT_UNREGISTER_CONCURRENCY;
    this.unregisterTimeoutMsValue =
      options?.unregisterTimeoutMs ?? AgentDeckMCPServer.unregisterTimeoutMs();
    this.liveTouchKeepAliveMsOverride = options?.liveTouchKeepAliveMs;
    this.deckSwitchToolCallWaitMs = options?.deckSwitchToolCallWaitMs;
    this.deckSwitchFormLifetimeMs = options?.deckSwitchFormLifetimeMs;

    this.app = express();
    this.app.use(
      process.env.AGENT_DECK_HOSTED_MODE === '1'
        ? express.json({ limit: 1024 * 1024 })
        : express.json(),
    );
    this.setupRoutes();

    this.sessionBinding = new McpSessionBindingStore({
      workspace: process.env.AGENT_DECK_WORKSPACE,
      deckId: process.env.AGENT_DECK_DECK_ID,
    });
  }

  /**
   * NOT-318: grant metadata store. An injected store (tests) wins; otherwise
   * the shared backend database file is opened lazily — only when a bearer
   * is presented or hosted mode requires one, so loopback-only processes
   * and existing tests never touch the database file.
   */
  private getGrantStore(): ClientGrantStore | null {
    if (this.grantStoreOverride !== undefined) {
      return this.grantStoreOverride;
    }
    if (this.grantStoreCache) {
      return this.grantStoreCache;
    }
    try {
      const dbPath = resolveDatabasePath();
      this.sharedSecurityDb ??= new Database(dbPath);
      this.grantStoreCache = new ClientGrantStore(this.sharedSecurityDb);
      return this.grantStoreCache;
    } catch {
      return null;
    }
  }

  private getAuditStore(): AuditStore | null {
    if (this.auditStoreOverride !== undefined) return this.auditStoreOverride;
    if (this.auditStoreCache) return this.auditStoreCache;
    try {
      const dbPath = resolveDatabasePath();
      this.sharedSecurityDb ??= new Database(dbPath);
      this.auditStoreCache = new AuditStore(this.sharedSecurityDb);
      return this.auditStoreCache;
    } catch {
      return null;
    }
  }

  /**
   * NOT-318: authenticate one bearer token to a grant principal. Every
   * failure mode (missing store, malformed, unknown id, secret mismatch,
   * expired, revoked) returns null — the caller answers one uniform 401
   * with no oracle. Touches `lastUsedAt`; never logs or returns the secret.
   */
  private authenticateGrant(
    token: string | null,
  ): Extract<import('./auth/client-grants').ClientPrincipal, { kind: 'grant' }> | null {
    if (!token) {
      return null;
    }
    const store = this.getGrantStore();
    if (!store) {
      return null;
    }
    return store.authenticateToken(token);
  }

  /** Actual listening port (resolves OS-assigned `port: 0` after `start()`). */
  getPort(): number {
    return this.port;
  }

  /** NOT-1284: true on the separate runner-only worker surface. */
  private get isWorkerListener(): boolean {
    return this.listenerMode === 'worker';
  }

  /**
   * NOT-1284: authenticate the request's bearer as a scoped runner grant
   * (worker surface). Missing, malformed, forged, expired, revoked, and
   * legacy agent grants all return null — one uniform 401, no oracle.
   */
  private authenticateWorkerPrincipal(req: Request): GrantPrincipal | null {
    const principal = this.authenticateGrant(readBearerToken(req));
    return principal && principal.grantKind === RUNNER_GRANT_KIND ? principal : null;
  }

  /**
   * NOT-1284: the worker surface never accepts standing-admin elevation,
   * even alongside a valid runner bearer — the header is a launch-bind
   * credential for the owner loopback only and must never be forwarded
   * or honored here. Answers the uniform 401 before any session work.
   * Returns whether the request was rejected.
   */
  private rejectWorkerStandingAdmin(req: Request, res: Response): boolean {
    if (!this.isWorkerListener || !readStandingAdminSecretHeader(req)) {
      return false;
    }
    const presented = parseGrantToken(readBearerToken(req) ?? '');
    console.warn(
      '[agent-deck] Worker listener rejected standing-admin header (request denied):',
      `grantId=${presented?.grantId ?? 'none'}`,
    );
    this.sendGrantRequired(res);
    return true;
  }

  /**
   * One McpServer per transport session. Tools/resources close over `sessionId`
   * so concurrent requests cannot steal another session's backend authority.
   */
  private async createMcpServer(sessionId: string): Promise<McpServer> {
    const unassigned = this.sessionBinding.isUnassigned(sessionId);
    let instructions: string | undefined;
    if (unassigned) {
      instructions = unassignedDeckMessage(
        this.sessionBinding.getUnassignedMissingDeckName(sessionId),
        this.sessionBinding.getUnassignedDefaultDeckIssue(sessionId),
      );
    } else {
      instructions = await this.resolveInitializeInstructions(sessionId);
    }
    this.mcpServerForRegistration = new McpServer(
      {
        name: "agent-deck-server",
        version: getAgentDeckVersion(),
      },
      instructions ? { instructions } : undefined,
    );
    this.setupTools(sessionId);
    if (!unassigned) {
      this.setupResources(sessionId);
    }
    const server = this.mcpServerForRegistration;
    this.mcpServerForRegistration = undefined;
    return server;
  }

  /**
   * NOT-375: initialize-time server instructions for an assigned deck.
   * The bound deck's non-empty operating instructions ride the initialize
   * response as a bootstrap hint where the SDK/host surfaces them; empty
   * instructions omit the field. This value is frozen at connect time and
   * never updates after a hot deck switch — `get_session_context` is the
   * authoritative live read. Any failure here falls back to no instructions
   * rather than failing the handshake; the bootstrap tool call surfaces the
   * underlying deck error instead.
   */
  private async resolveInitializeInstructions(sessionId: string): Promise<string | undefined> {
    const binding = this.sessionBinding.getBinding(sessionId);
    if (!binding.deckId && !binding.runtimeSessionId) {
      return undefined;
    }
    try {
      const deck = await this.callBackendAPI('/api/scope/deck', {}, sessionId);
      const value = deck?.operatingInstructions;
      return typeof value === 'string' && value.length > 0 ? value : undefined;
    } catch {
      return undefined;
    }
  }

  private async fetchDeck(
    deckId: string,
    sessionId: string,
  ): Promise<{ id: string; name: string }> {
    const deck = await fetch(`${this.backendUrl}/api/decks/${deckId}`, {
      headers: this.sessionBinding.getAgentHeaders(sessionId),
    });
    const body = (await deck.json()) as {
      success: boolean;
      error?: string;
      error_code?: string;
      data?: { id: string; name: string };
    };
    if (!deck.ok || !body.success || !body.data?.id) {
      throw parseBackendErrorBody(
        JSON.stringify(body),
        deck.status,
      );
    }
    return body.data;
  }

  private async buildBindingPayload(sessionId: string) {
    const snapshot = this.sessionBinding.getBinding(sessionId);
    const deck = snapshot.deckId
      ? await this.fetchDeck(snapshot.deckId, sessionId)
      : await this.callBackendAPI('/api/scope/deck', {}, sessionId);
    const badge = this.badgeBySession.get(sessionId);
    const cardCounts = deck ? countDeckCards(deck) : { mcp: 0, credentials: 0, playbooks: 0 };
    // NOT-669 repair: a worker session never learns its backend runtime
    // session id — it is the credential for direct backend dispatch, and a
    // worker that holds it could reach worker-denied routes past the MCP
    // enforcement layer. Workers need nothing it gates (every MCP tool
    // resolves authority from the MCP session), so only leaders receive it.
    const worker = this.sessionBinding.getWorkerSession(sessionId);
    return {
      workspaceRoot: snapshot.workspaceRoot,
      deck_id: (deck?.id ?? snapshot.deckId) as string,
      deck_name: deck?.name as string,
      deck_source: resolveDeckBindingSource(snapshot),
      session_deck_override: this.sessionBinding.hasSessionDeckOverride(sessionId),
      mode: snapshot.mode ?? 'normal',
      ...(worker ? {} : { runtime_session_id: snapshot.runtimeSessionId }),
      badge,
      display_summary: formatDisplayLine(deck?.name ?? null, cardCounts, { badge }),
    };
  }

  private async registerLiveDisplay(sessionId: string): Promise<void> {
    const snapshot = this.sessionBinding.getBinding(sessionId);
    // A deck bind is what makes a session live; the workspace may be absent
    // (header/auto-bound sessions surface in the dashboard without a folder).
    const deck = await this.callBackendAPI('/api/scope/deck', {}, sessionId);
    if (!deck?.id || !deck?.name) {
      return;
    }

    const clientName = this.sessions.get(sessionId)?.server.server.getClientVersion()?.name;
    // NOT-513: undefined values are dropped by JSON.stringify, so sessions
    // without an adopted host id register exactly the previous body.
    const hostSessionId = this.sessionBinding.getHostSessionId(sessionId);
    const result = await this.callBackendAPI(
      '/api/scope/live-display',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mcpSessionId: sessionId,
          workspaceRoot: snapshot.workspaceRoot,
          deckId: deck.id,
          deckName: deck.name,
          source: resolveDeckBindingSource(snapshot),
          clientName,
          hostSessionId,
          cardCounts: countDeckCards(deck),
          updatedAt: new Date().toISOString(),
        }),
      },
      sessionId,
    );
    if (result && typeof result.badge === 'string') {
      this.badgeBySession.set(sessionId, result.badge);
    }
  }

  private static readonly TOUCH_DEBOUNCE_MS = 5_000;

  /** NOT-191: injected clock for activity/TTL bookkeeping. */
  private nowMs(): number {
    return this.nowFn();
  }

  /**
   * NOT-191: record real client traffic — a tool call, handshake, stream
   * connect, or heartbeat pulse — as transport activity, and adopt the
   * bridge-liveness capability whenever the marker is present. Called only
   * for authenticated requests on a live session; server-generated
   * keep-alive touches never come through here, so they cannot extend the
   * transport idle TTL. A client pulse also refreshes the display lease via
   * the per-request `touchLiveDisplay` at the same call sites.
   */
  private noteClientActivity(sessionId: string, req: Request): void {
    this.lastClientActivityAtMs.set(sessionId, this.nowMs());
    if (hasBridgeLivenessHeader(req)) {
      this.heartbeatCapableSessions.add(sessionId);
    }
  }

  /**
   * NOT-513: adopt the host-side session id the bridge sent for status-line
   * self-match. Adopt-once inside the store; invalid values are dropped, and
   * the id is display-routing metadata only — never deck, auth, or mode.
   */
  private adoptHostSessionId(sessionId: string, req: Request): void {
    const hostSessionId = readHostSessionIdHeader(req);
    if (hostSessionId) {
      this.sessionBinding.setHostSessionId(sessionId, hostSessionId);
    }
  }

  /**
   * NOT-537: adopt the pinned playbook version the launcher sent for this
   * run. Adopt-once inside the store — the first valid
   * `<playbookId>=<versionId>` value sticks and later changes are ignored —
   * and invalid values are dropped, never coerced.
   */
  private adoptPlaybookPin(sessionId: string, req: Request): void {
    const pin = readPlaybookPinHeader(req);
    if (pin) {
      this.sessionBinding.setPlaybookPin(sessionId, pin);
    }
  }

  /**
   * NOT-669: the home holding the run records. Resolved lazily so requests
   * that never carry a worker token never touch the store resolution (which
   * refuses the real store under a test runner).
   */
  private resolveRunHomeDir(): string {
    return this.runHomeDirOverride ?? resolveAgentDeckHome();
  }

  /**
   * NOT-669: resolve a presented worker token against the run records.
   * `invalid` names no run; `expired` names a run that already reached a
   * terminal state. The token itself is never logged.
   */
  private verifyRunToken(
    token: string,
  ): { ok: true; identity: WorkerSessionIdentity } | { ok: false; reason: 'invalid' | 'expired' } {
    if (!isRunTokenFormat(token)) {
      return { ok: false, reason: 'invalid' };
    }
    let found: ReturnType<typeof findRunMetaByTokenHash>;
    try {
      found = findRunMetaByTokenHash(this.resolveRunHomeDir(), hashRunToken(token));
    } catch {
      return { ok: false, reason: 'invalid' };
    }
    if (!found) {
      return { ok: false, reason: 'invalid' };
    }
    if (found.meta.state !== 'running') {
      return { ok: false, reason: 'expired' };
    }
    return {
      ok: true,
      identity: { runId: found.runId, profile: found.meta.tools, client: found.meta.client, metaPath: found.metaPath },
    };
  }

  private sendRunTokenInvalid(res: Response, reason: 'invalid' | 'expired'): void {
    res.status(401).json({
      jsonrpc: '2.0',
      error: {
        code: -32001,
        message:
          reason === 'expired'
            ? 'RUN_TOKEN_EXPIRED: the run this worker token belongs to has finished; reconnect without it or start a new run'
            : 'RUN_TOKEN_INVALID: no live run matches this worker token',
      },
      id: null,
    });
  }

  /**
   * NOT-669: bind a verified worker identity to the session (adopt-once in
   * the store). A session that already has one keeps it whatever the
   * request carries — the identity can never be dropped by omitting the
   * header or replaced by another token. An invalid or expired token fails
   * the request with 401 and the transport is kept, so a correct token on
   * the next attempt can succeed. Returns whether the request may proceed.
   * Sessions without a token header — leaders — pass through untouched.
   */
  private adoptWorkerSession(sessionId: string, req: Request, res: Response): boolean {
    if (this.sessionBinding.getWorkerSession(sessionId)) {
      return true;
    }
    const token = readRunTokenHeader(req);
    if (!token) {
      return true;
    }
    const verified = this.verifyRunToken(token);
    if (!verified.ok) {
      console.warn('[agent-deck] Worker token rejected (transport kept).');
      this.sendRunTokenInvalid(res, verified.reason);
      return false;
    }
    // Persist before adoption, including the wire id of a recovered worker.
    const wireId = req.headers['mcp-session-id'];
    if (!this.blockGenericRecovery(sessionId, ...(typeof wireId === 'string' ? [wireId] : []))) {
      res.status(503).end();
      return false;
    }
    this.sessionBinding.setWorkerSession(sessionId, verified.identity);
    return true;
  }

  /**
   * NOT-669/NOT-1268: the `readonly` profile's per-call gate for
   * `call_service_tool` — only a target service tool annotated
   * `readOnlyHint: true` may run. Shared by worker-token sessions and
   * runner-grant sessions, which carry the same profile semantics.
   */
  private async checkReadOnlyAnnotatedServiceTool(
    sessionId: string,
    profile: RunToolsProfile,
    args: readonly unknown[],
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    const input = (args[0] ?? {}) as { serviceId?: unknown; toolName?: unknown };
    const serviceId = typeof input.serviceId === 'string' ? input.serviceId : '';
    const toolName = typeof input.toolName === 'string' ? input.toolName : '';
    if (!serviceId || !toolName) {
      return { ok: false, reason: `Tool "call_service_tool" needs a serviceId and toolName under worker profile "${profile}"` };
    }
    let tools: Array<{ name?: unknown; annotations?: { readOnlyHint?: unknown } | null }>;
    try {
      tools = (await this.callBackendAPI(
        `/api/services/${encodeURIComponent(serviceId)}/tools`,
        {},
        sessionId,
      )) as Array<{ name?: unknown; annotations?: { readOnlyHint?: unknown } | null }>;
    } catch {
      return {
        ok: false,
        reason: `Tool "call_service_tool" for "${toolName}" is not allowed for worker profile "${profile}": the service tool list is unavailable`,
      };
    }
    const target = (Array.isArray(tools) ? tools : []).find((tool) => tool?.name === toolName);
    if (target?.annotations?.readOnlyHint !== true) {
      return {
        ok: false,
        reason: `Tool "call_service_tool" for "${toolName}" is not allowed for worker profile "${profile}": the target service tool is not annotated readOnlyHint`,
      };
    }
    return { ok: true };
  }

  /**
   * NOT-669: enforce a worker session's effective profile on one tool call,
   * before the handler runs — so a denied call never elicits, never opens a
   * pending approval, and never reaches the backend (except the read-only
   * annotation lookup below, which performs no mutation). Leaders
   * (sessions with no worker identity) are not enforced here at all.
   */
  private async checkWorkerToolCall(
    sessionId: string,
    worker: WorkerSessionIdentity,
    name: string,
    args: readonly unknown[],
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    const profile: RunToolsProfile = worker.profile;
    const denialReason = mcpToolDenialReason(profile, name);
    if (denialReason) {
      return { ok: false, reason: denialReason };
    }
    if (name === 'call_service_tool' && WORKER_PROFILES[profile].mcpCallServiceTool === 'read-only-annotated') {
      return this.checkReadOnlyAnnotatedServiceTool(sessionId, profile, args);
    }
    return { ok: true };
  }

  /**
   * NOT-669: record a server-side denial on the worker's run. Best effort:
   * the call was already denied, so a recording failure is logged and never
   * thrown. The denial goes to the record path the token lookup resolved
   * (custom-`--log` runs live outside the runs root), and a `false` return
   * is logged loudly — the tool stayed denied, but the record missed it.
   * The plaintext token never appears here — only the run id the verified
   * identity carries.
   */
  private recordWorkerDenial(worker: WorkerSessionIdentity, tool: string, reason: string): void {
    const denial = {
      at: new Date().toISOString(),
      client: worker.client,
      profile: worker.profile,
      source: 'agent-deck' as const,
      kind: 'mcp_tool' as const,
      target: tool,
      reason,
    };
    this.tryRecordWorkerDenial(worker, denial, 0);
  }

  /**
   * NOT-669 repair round 4: record off the response-critical path. Each
   * attempt is a single non-blocking lock try; while another writer holds
   * the record lock, retries run on timers (the event loop and the denied
   * response are never blocked) until the stale-lock window has passed.
   */
  private tryRecordWorkerDenial(worker: WorkerSessionIdentity, denial: RunDenial, attempt: number): void {
    let outcome: 'recorded' | 'missing' | 'busy';
    try {
      outcome = tryAppendRunDenial(worker.metaPath, denial, 0);
    } catch (error) {
      console.warn('[agent-deck] Failed to record a worker denial:', error instanceof Error ? error.message : error);
      return;
    }
    if (outcome === 'busy' && attempt < WORKER_DENIAL_RECORD_MAX_ATTEMPTS) {
      const timer = setTimeout(
        () => this.tryRecordWorkerDenial(worker, denial, attempt + 1),
        WORKER_DENIAL_RECORD_RETRY_MS,
      );
      timer.unref?.();
      return;
    }
    if (outcome !== 'recorded') {
      console.warn(
        `[agent-deck] Worker denial for tool "${denial.target}" on run "${worker.runId}" was enforced but not recorded: the run record is ${outcome === 'missing' ? 'missing' : 'still locked'}.`,
      );
    }
  }

  /**
   * NOT-669: the single enforcement choke point every registered tool flows
   * through. A denied worker call returns immediately with the structured
   * `PROFILE_DENIED` error and a denial on the run — no elicitation, no
   * pending approval, no handler run.
   */
  private async invokeToolWithWorkerEnforcement(
    sessionId: string,
    name: string,
    handler: (...args: any[]) => Promise<any>,
    args: any[],
  ): Promise<any> {
    // NOT-959: marked before the call runs — an approval can land after it
    // returns, so the attempt alone moves the session out of the short sweep.
    if (SHORT_TTL_PROTECTING_TOOLS.has(name) && this.sessions.has(sessionId)) {
      this.shortTtlProtectedSessions.add(sessionId);
    }
    const worker = this.sessionBinding.getWorkerSession(sessionId);
    if (worker) {
      const verdict = await this.checkWorkerToolCall(sessionId, worker, name, args);
      if (verdict.ok) {
        return handler(...args);
      }
      this.recordWorkerDenial(worker, name, verdict.reason);
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify({ code: 'PROFILE_DENIED', profile: worker.profile, tool: name, reason: verdict.reason }),
          },
        ],
        isError: true,
      };
    }
    // NOT-1268 defense in depth: a runner-grant session is profile-gated
    // here too, so no registration path can bypass the transport-level
    // follow-up check. Denials are audited by grant id + tool name only.
    const runnerScope = this.sessionBinding.getGrantScope(sessionId);
    if (runnerScope?.profile) {
      const profile = runnerScope.profile;
      let denial = runnerGrantToolDenial(runnerScope, name);
      if (!denial && name === 'call_service_tool' && WORKER_PROFILES[profile].mcpCallServiceTool === 'read-only-annotated') {
        const verdict = await this.checkReadOnlyAnnotatedServiceTool(sessionId, profile, args);
        if (!verdict.ok) {
          denial = verdict.reason;
        }
      }
      if (denial) {
        this.getAuditStore()?.append({
          actor: runnerScope.grantId as AuditActor,
          event: 'grant.tool_denied',
          targetId: auditToolTarget(name),
          outcome: 'denied',
          reasonCode: 'profile_denied',
        });
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify({ code: 'PROFILE_DENIED', profile, tool: name, reason: denial }),
            },
          ],
          isError: true,
        };
      }
    }
    return handler(...args);
  }

  /**
   * Fire-and-forget lastActivityAt bump; only for sessions this process
   * registered (badge-holding). `force` bypasses the per-request debounce —
   * the keep-alive already runs on a minutes-long cadence, so debouncing it
   * would only delay proof of life.
   *
   * NOT-309 repair round 2: when the backend reports `found: false` the
   * entry was swept while this transport stayed open (host sleep longer
   * than the stale bound, then a status-line read on wake). Re-register so
   * the live session returns to the status line without a reconnect. An
   * explicit `found === false` is required — older backends answer `{}` and
   * must not trigger a re-register storm.
   */
  private touchLiveDisplay(sessionId: string, force = false): void {
    if (!this.badgeBySession.has(sessionId)) {
      return;
    }
    const now = this.nowMs();
    if (
      !force &&
      now - (this.lastTouchAtMs.get(sessionId) ?? 0) < AgentDeckMCPServer.TOUCH_DEBOUNCE_MS
    ) {
      return;
    }
    this.lastTouchAtMs.set(sessionId, now);
    void this.callBackendAPI(
      `/api/scope/live-display/${encodeURIComponent(sessionId)}/touch`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ at: new Date(now).toISOString() }),
      },
      sessionId,
    )
      .then((result) => {
        // Guard against the close race: a keep-alive touch in flight when
        // transport.onclose sends DELETE answers found:false after the entry
        // is gone. Re-registering then would resurrect a closed session, so
        // only re-register while the transport is still open.
        if (result && result.found === false && this.sessions.has(sessionId)) {
          void this.registerLiveDisplay(sessionId).catch(() => {});
        }
      })
      .catch(() => {});
  }

  private static readonly UNREGISTER_TIMEOUT_MS = 3_000;

  /** Override via AGENT_DECK_MCP_UNREGISTER_TIMEOUT_MS (tests use a short value). */
  private static unregisterTimeoutMs(): number {
    const raw = process.env.AGENT_DECK_MCP_UNREGISTER_TIMEOUT_MS;
    if (!raw) {
      return AgentDeckMCPServer.UNREGISTER_TIMEOUT_MS;
    }
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0
      ? parsed
      : AgentDeckMCPServer.UNREGISTER_TIMEOUT_MS;
  }

  /**
   * NOT-309: keep the registry fresh for sessions with an open transport but
   * no tool calls. Only badge-holding (registered) sessions are touched; the
   * backend ignores touches for sessions it never saw, so unassigned or
   * half-initialized sessions are harmless no-ops by construction.
   *
   * NOT-191: heartbeat-capable sessions are skipped — their bridge owns the
   * pulse now, and a server-generated touch here is what used to defeat the
   * stale sweep for abandoned bridges. Legacy/unknown sessions keep the
   * compatibility touch, but it never counts as transport activity.
   */
  private touchAllLiveDisplays(): void {
    for (const sessionId of this.sessions.keys()) {
      if (this.heartbeatCapableSessions.has(sessionId)) {
        continue;
      }
      this.touchLiveDisplay(sessionId, true);
    }
  }

  private startLiveDisplayKeepAlive(): void {
    this.stopLiveDisplayKeepAlive();
    const staleMs = resolveLiveDisplayStaleMs(process.env.LIVE_DISPLAY_STALE_MS);
    const intervalMs =
      this.liveTouchKeepAliveMsOverride ??
      resolveLiveTouchKeepAliveMs(process.env[LIVE_TOUCH_KEEPALIVE_ENV_VAR], staleMs);
    if (intervalMs <= 0) {
      return;
    }
    const timer = setInterval(() => {
      this.touchAllLiveDisplays();
    }, intervalMs);
    timer.unref?.();
    this.liveTouchKeepAliveTimer = timer;
  }

  private stopLiveDisplayKeepAlive(): void {
    if (this.liveTouchKeepAliveTimer) {
      clearInterval(this.liveTouchKeepAliveTimer);
      this.liveTouchKeepAliveTimer = null;
    }
  }

  /**
   * NOT-191: one live-display unregister, bounded and silent. Returns whether
   * it succeeded; failures aggregate into a single batch summary at the sweep
   * and shutdown call sites instead of one stack trace per session. Runs
   * while the session binding still resolves — `runCleanupSession` clears it
   * only after this returns.
   */
  private async unregisterLiveDisplayQuiet(sessionId: string): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.unregisterTimeoutMsValue);
    timer.unref?.();
    try {
      await this.callBackendAPI(
        `/api/scope/live-display/${encodeURIComponent(sessionId)}`,
        { method: 'DELETE', signal: controller.signal },
        sessionId,
        { quiet: true },
      );
      return true;
    } catch {
      // Best effort when an MCP session closes (includes abort on hung backend).
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * NOT-191: run `fn` under the shared unregister semaphore so the idle
   * sweep and server shutdown together never exceed the bound, however many
   * sessions expire at once.
   */
  private async withUnregisterSlot<T>(fn: () => Promise<T>): Promise<T> {
    const limit = Math.max(1, this.unregisterConcurrency);
    while (this.unregisterActive >= limit) {
      await new Promise<void>((resolve) => {
        this.unregisterWaiters.push(resolve);
      });
    }
    this.unregisterActive += 1;
    this.unregisterPeak = Math.max(this.unregisterPeak, this.unregisterActive);
    try {
      return await fn();
    } finally {
      this.unregisterActive -= 1;
      const next = this.unregisterWaiters.shift();
      next?.();
    }
  }

  /**
   * NOT-191: one aggregate line for a batch of unregisters — attempted,
   * succeeded, failed — logged only when something failed. A clean batch
   * stays silent; a failing one never logs per-session stacks.
   */
  private logUnregisterSummary(reason: string, results: boolean[]): void {
    const failed = results.filter((ok) => !ok).length;
    if (failed === 0) {
      return;
    }
    console.warn(
      `[agent-deck] live-display unregister (${reason}): ` +
        `attempted=${results.length} succeeded=${results.length - failed} failed=${failed}`,
    );
  }

  /**
   * NOT-191 session cleanup. Every transport/session end funnels through
   * here — `transport.onclose` (clean `DELETE`), the idle sweep, deferred
   * closes, and server shutdown — so no path can strand part of a session's
   * state. Removes the transport/server entry, unregisters the live display
   * under the shared concurrency bound, then disconnects the trusted
   * runtime session (revoking nothing reusable — the grant row stays valid
   * for the next handshake), and finally clears the binding, badge, touch,
   * activity, capability, and in-flight bookkeeping. The unregister runs
   * before the disconnect because it authenticates with the runtime session
   * the disconnect revokes. Idempotent per session id: a second call joins
   * the first.
   */
  private startCleanupSession(
    sessionId: string,
    opts: { closeTransport: boolean },
  ): Promise<boolean> {
    const existing = this.cleanupTasks.get(sessionId);
    if (existing) {
      return existing;
    }
    if (this.closedSessionIds.has(sessionId)) {
      return Promise.resolve(true);
    }
    const task = this.runCleanupSession(sessionId, opts);
    this.cleanupTasks.set(sessionId, task);
    const release = () => {
      if (this.cleanupTasks.get(sessionId) === task) {
        this.cleanupTasks.delete(sessionId);
      }
    };
    void task.then(release, release);
    return task;
  }

  private async runCleanupSession(
    sessionId: string,
    opts: { closeTransport: boolean },
  ): Promise<boolean> {
    // Synchronous prefix — no awaits before the maps below are updated, so a
    // request interleaving at any later await already sees the session gone.
    const session = this.sessions.get(sessionId);
    this.sessions.delete(sessionId);
    this.rememberClosedSession(sessionId);
    // Only another short expiry permits continued use of the original wire id.
    const canResume = this.idleExpiredRebinds.has(sessionId);
    // NOT-569: drop recovery aliases pointing at the cleaned session, so a
    // later request on a stale id re-recovers from headers instead of
    // resolving to a dead session.
    for (const [staleId, byOwner] of this.recoveredSessionAlias) {
      for (const [owner, liveId] of byOwner) {
        if (liveId === sessionId) {
          byOwner.delete(owner);
          if (!canResume && this.idleExpiredRebinds.has(staleId)) {
            this.forgetIdleExpired(staleId);
          }
        }
      }
      if (byOwner.size === 0) {
        this.recoveredSessionAlias.delete(staleId);
      }
    }
    this.pendingSessionClose.delete(sessionId);
    this.lastClientActivityAtMs.delete(sessionId);
    this.heartbeatCapableSessions.delete(sessionId);
    this.shortTtlProtectedSessions.delete(sessionId);
    this.inFlightRequests.delete(sessionId);

    if (opts.closeTransport && session) {
      try {
        // The transport's `onclose` re-enters `startCleanupSession`, which
        // joins this run via `cleanupTasks` instead of cleaning twice.
        await session.transport.close();
      } catch {
        // Best effort — the maps above are already consistent.
      }
    }

    // Best effort, before the binding is cleared: the live-display DELETE
    // authenticates through the runtime session header, and the disconnect
    // below revokes that session — so the unregister must run first, while
    // the session is still valid. (Disconnect is a public endpoint keyed by
    // mcpSessionId, so it needs no valid session of its own.)
    let unregistered: boolean;
    try {
      unregistered = await this.withUnregisterSlot(() =>
        this.unregisterLiveDisplayQuiet(sessionId),
      );
    } catch {
      unregistered = false;
    }

    try {
      await this.disconnectTrustedSession(sessionId);
    } catch {
      // Best-effort cleanup.
    }

    this.sessionBinding.clearSession(sessionId);
    this.badgeBySession.delete(sessionId);
    this.lastTouchAtMs.delete(sessionId);
    return unregistered;
  }

  /**
   * NOT-959: the header binding that lets this session take the short
   * unpulsed idle TTL, or `undefined` when it must keep the 24-hour window.
   * A session qualifies only when a later request with the same headers
   * rebuilds the same binding on the server, without the client
   * re-initializing:
   * - it sends no bridge heartbeat (bridges keep their existing policy);
   * - it never called a tool whose effect lives on the session (session-only
   *   switch, admin elevation, run start/cancel);
   * - it was bound from an explicit launch deck header, and its deck,
   *   workspace, and normal mode still equal that binding. This excludes
   *   headerless leader chats bound with `bind_workspace`, folder-pin and
   *   default-deck sessions, grants, and approved session decks;
   * - a worker session's run is no longer running, so the worker token is
   *   already dead and no run or wake depends on the transport. A worker
   *   expires without a recovery record: its id stays closed (404), since a
   *   rebuilt session would lack the worker identity.
   */
  private unpulsedIdleExpiry(sessionId: string): HeaderRebind | undefined {
    if (this.heartbeatCapableSessions.has(sessionId) || this.shortTtlProtectedSessions.has(sessionId)) {
      return undefined;
    }
    const rebind = this.sessionBinding.getMatchingHeaderRebind(sessionId);
    if (!rebind) {
      return undefined;
    }
    const worker = this.sessionBinding.getWorkerSession(sessionId);
    if (worker) {
      const read = readRunMeta(worker.metaPath);
      if (!read.ok || read.meta.state === 'running') {
        return undefined;
      }
    }
    return rebind;
  }

  /** NOT-959: remember an idle-expired id's header binding (bounded, oldest first). */
  private rememberIdleExpired(sessionId: string, rebind: HeaderRebind): void {
    this.idleExpiredRebinds.delete(sessionId);
    if (this.idleExpiredRebinds.size >= AgentDeckMCPServer.IDLE_EXPIRED_REBIND_LIMIT) {
      // A live alias still needs its original header guard.
      const oldest = Array.from(this.idleExpiredRebinds.keys()).find(
        (id) => !this.recoveredSessionAlias.has(id),
      );
      if (oldest !== undefined) {
        this.idleExpiredRebinds.delete(oldest);
      }
    }
    this.idleExpiredRebinds.set(sessionId, rebind);
  }

  /**
   * NOT-959: whether `req` presents exactly the header binding `sessionId`
   * idle-expired with — the same explicit deck header and the workspace a
   * launch bind would resolve from these headers (header, else the process
   * workspace env, as `authenticateLaunchDeck` does for a fresh session).
   * Ids that were not idle-expired always match (restart recovery keeps its
   * NOT-569 rules).
   */
  private idleExpiredHeadersMatch(req: Request, sessionId: string): boolean {
    const expired = this.idleExpiredRebinds.get(sessionId);
    if (!expired) {
      return true;
    }
    // Resolved like `SessionBinding.setWorkspace`, so `/w/` and `/w` match.
    const workspaceRoot =
      readWorkspaceRootHeader(req) ?? (process.env.AGENT_DECK_WORKSPACE?.trim() || undefined);
    const resolved = workspaceRoot ? path.resolve(workspaceRoot) : undefined;
    return readLaunchDeckHeader(req) === expired.deckId && resolved === expired.workspaceRoot;
  }

  /**
   * NOT-959: the client ended an idle-expired id (DELETE via its recovery
   * alias). Consume the recovery record and every alias of that id, so the
   * id stays closed like any other client-deleted session instead of being
   * rebuilt by the next matching request.
   */
  private forgetIdleExpired(sessionId: string): void {
    this.idleExpiredRebinds.delete(sessionId);
    this.recoveredSessionAlias.delete(sessionId);
    this.rememberClosedSession(sessionId);
  }

  // A cache miss cannot distinguish a restart from an evicted worker or
  // expired launch. Keep only SHA-256 digests on disk, never tokens, deck
  // ids or paths. A live route or exact idle binding takes precedence.
  private retirementStore(): Database.Database {
    if (!this.retirementDb) {
      const home = this.resolveRunHomeDir();
      mkdirSync(home, { recursive: true, mode: 0o700 });
      const db = new Database(path.join(home, 'mcp-retired.sqlite'));
      try {
        db.exec('CREATE TABLE IF NOT EXISTS retired (digest BLOB PRIMARY KEY) WITHOUT ROWID');
        this.retirementDb = db;
      } catch (error) {
        db.close();
        throw error;
      }
    }
    return this.retirementDb;
  }

  private blockGenericRecovery(...ids: string[]): boolean {
    try {
      const db = this.retirementStore();
      const insert = db.prepare('INSERT OR IGNORE INTO retired VALUES (?)');
      db.transaction(() => {
        for (const id of ids) insert.run(createHash('sha256').update(id).digest());
      })();
      return true;
    } catch {
      console.warn('[agent-deck] Cannot persist MCP session retirement.');
      return false;
    }
  }

  private genericRecoveryBlocked(id: string): boolean {
    if (this.closedSessionIds.has(id)) return true;
    try {
      return Boolean(this.retirementStore().prepare('SELECT 1 FROM retired WHERE digest = ?')
        .get(createHash('sha256').update(id).digest()));
    } catch {
      return true;
    }
  }

  /** NOT-959: cap on remembered idle-expired header bindings (~100 bytes each). */
  private static readonly IDLE_EXPIRED_REBIND_LIMIT = 10_000;

  /**
   * NOT-191: close every session that is idle past the transport TTL or has
   * a deferred close pending — unless a host request is in flight, in which
   * case it waits for the next sweep. Unregisters run concurrently under the
   * shared bound and their failures collapse into one summary line.
   *
   * NOT-959: eligible unpulsed sessions (see `unpulsedIdleExpiry`) expire at
   * the short TTL instead, and their header binding is remembered so the
   * next request on the id recovers onto exactly that binding.
   */
  private async sweepIdleTransports(): Promise<void> {
    if (this.transportSweepRunning) {
      return;
    }
    this.transportSweepRunning = true;
    try {
      const now = this.nowMs();
      const candidates: string[] = [];
      for (const sessionId of this.sessions.keys()) {
        if (this.cleanupTasks.has(sessionId) || this.closedSessionIds.has(sessionId)) {
          continue;
        }
        if ((this.inFlightRequests.get(sessionId) ?? 0) > 0) {
          continue;
        }
        if (this.pendingSessionClose.has(sessionId)) {
          candidates.push(sessionId);
          continue;
        }
        if (this.transportIdleTtlMs <= 0) {
          continue;
        }
        const lastActivity = this.lastClientActivityAtMs.get(sessionId);
        if (lastActivity === undefined) {
          continue;
        }
        // `>=`: a session idle for exactly the TTL is already past retention.
        const idleMs = now - lastActivity;
        if (idleMs >= this.transportIdleTtlMs) {
          // 24-hour expiry keeps the existing NOT-191 contract: the id stays
          // closed and the client re-initializes after a 404.
          candidates.push(sessionId);
          continue;
        }
        const shortTtlMs = this.unpulsedTransportIdleTtlMs;
        if (shortTtlMs > 0 && idleMs >= shortTtlMs) {
          const rebind = this.unpulsedIdleExpiry(sessionId);
          if (rebind) {
            // An ended worker expires closed: no recovery record, so the
            // id can never come back without its worker identity.
            if (!this.sessionBinding.getWorkerSession(sessionId)) {
              if (!this.blockGenericRecovery(sessionId)) continue;
              this.rememberIdleExpired(sessionId, rebind);
            }
            candidates.push(sessionId);
          }
        }
      }
      if (candidates.length === 0) {
        return;
      }
      const results = await Promise.all(
        candidates.map((sessionId) =>
          this.startCleanupSession(sessionId, { closeTransport: true }),
        ),
      );
      this.logUnregisterSummary('transport-sweep', results);
    } finally {
      this.transportSweepRunning = false;
    }
  }

  private startTransportSweep(): void {
    this.stopTransportSweep();
    if (this.transportSweepIntervalMs <= 0) {
      return;
    }
    const timer = setInterval(() => {
      void this.sweepIdleTransports().catch(() => {});
    }, this.transportSweepIntervalMs);
    timer.unref?.();
    this.transportSweepTimer = timer;
  }

  private stopTransportSweep(): void {
    if (this.transportSweepTimer) {
      clearInterval(this.transportSweepTimer);
      this.transportSweepTimer = null;
    }
  }

  /**
   * NOT-191: run one POST inside the per-session in-flight guard. A session
   * with work in flight is never expired or deleted; when the last request
   * lands, a deferred close runs immediately instead of waiting for the
   * sweep. (The long-lived GET stream is deliberately not counted — it stays
   * open for the session's whole life, so counting it would pin every
   * session against the TTL forever.)
   */
  private async handleTransportPost(sessionId: string, req: Request, res: Response): Promise<void> {
    await this.withInFlightRequest(sessionId, async () => {
      try {
        const session = this.sessions.get(sessionId);
        if (session) {
          await session.transport.handleRequest(req, res, req.body);
        }
      } finally {
        // NOT-959: the reply just reached the client, so idle time restarts
        // from completion — a call held open past either TTL is never
        // followed by an immediate expiry on the next sweep.
        if (this.sessions.has(sessionId) && this.lastClientActivityAtMs.has(sessionId)) {
          this.lastClientActivityAtMs.set(sessionId, this.nowMs());
        }
      }
    });
  }

  /**
   * NOT-191/NOT-959: count `work` as in flight on `sessionId` — the sweep
   * skips the session and a DELETE defers — and run a deferred close once
   * the last in-flight request lands. Nests: follow-up authentication and
   * the transport call each hold one count.
   */
  private async withInFlightRequest<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
    this.inFlightRequests.set(sessionId, (this.inFlightRequests.get(sessionId) ?? 0) + 1);
    try {
      return await work();
    } finally {
      const remaining = (this.inFlightRequests.get(sessionId) ?? 1) - 1;
      if (remaining <= 0) {
        this.inFlightRequests.delete(sessionId);
        if (this.pendingSessionClose.has(sessionId)) {
          this.pendingSessionClose.delete(sessionId);
          void this.startCleanupSession(sessionId, { closeTransport: true });
        }
      } else {
        this.inFlightRequests.set(sessionId, remaining);
      }
    }
  }

  private async callBackendAPI(
    endpoint: string,
    init: RequestInit = {},
    sessionId: string,
    opts?: { quiet?: boolean },
  ): Promise<any> {
    try {
      const headers = this.sessionBinding.getAgentHeaders(sessionId);
      const response = await fetch(`${this.backendUrl}${endpoint}`, {
        ...init,
        headers: {
          ...headers,
          ...(init.headers ?? {}),
        },
      });
      if (!response.ok) {
        const text = await response.text();
        throw parseBackendErrorBody(text, response.status);
      }
      const body = await response.json();

      // Unwrap ApiResponse shape { success, data?, error? }
      if (typeof body === 'object' && body !== null && 'success' in body) {
        if (body.success) {
          // Some endpoints return the raw data (legacy); fallback to body if data missing
          return 'data' in body ? body.data : body;
        }
        const message = 'error' in body ? String(body.error) : 'Unknown backend error';
        const errorCode =
          'error_code' in body && body.error_code ? (body.error_code as BackendApiError['errorCode']) : undefined;
        throw new BackendApiError(
          message,
          response.ok ? 400 : response.status,
          errorCode,
        );
      }

      // Fallback: return as-is if not wrapped
      return body;
    } catch (error) {
      // NOT-191: quiet mode keeps best-effort teardown (unregister) from
      // logging one stack trace per session; batch callers log one summary.
      if (!opts?.quiet) {
        console.error(`Failed to call backend API ${endpoint}:`, error);
      }
      throw error;
    }
  }

  private async getBoundDeckId(sessionId: string): Promise<string> {
    const deck = await this.callBackendAPI('/api/scope/deck', {}, sessionId);
    if (!deck?.id) {
      throw new Error('No bound deck — call bind_workspace (optionally with deckId) first');
    }
    return deck.id as string;
  }

  private toolResult(data: unknown) {
    return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
  }

  private toolError(error: unknown) {
    return formatMcpToolError(error);
  }

  /** Avoid TS2589 when registering many MCP tools (SDK overload recursion). */
  private registerTool(
    name: string,
    config: { title: string; description: string; inputSchema: McpToolInputSchema },
    handler: (...args: any[]) => Promise<any>,
  ): void {
    (this.server as { registerTool: (...args: unknown[]) => unknown }).registerTool(
      name,
      config,
      handler,
    );
  }

  private async syncWorkspaceOnBind(
    workspaceRoot: string,
    deck: { id: string; name: string },
    sessionId: string,
  ): Promise<StubBindSyncResult | null> {
    if (!isStubSyncEnabled()) {
      return null;
    }

    const summaries = (await this.callBackendAPI(
      '/api/playbooks/summaries',
      {},
      sessionId,
    )) as PlaybookStubInput[];
    const stubs = syncPlaybookStubs(workspaceRoot, summaries ?? []);
    const manifestPath = healUseManifest(workspaceRoot, deck);
    ensureGitExcluded(workspaceRoot);

    await this.callBackendAPI(
      '/api/scope/deck-workspace',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspaceRoot, deckId: deck.id }),
      },
      sessionId,
    );

    return {
      stubs,
      host_reload_required: stubSyncChanged(stubs),
      manifestPath,
    };
  }

  private setupTools(sessionId: string) {
    this.setupToolsOnServer(this.server, sessionId, {
      unassigned: this.sessionBinding.isUnassigned(sessionId),
      skipExisting: false,
    });
  }

  /**
   * NOT-597: register tools on one session server. Initial registration
   * (`skipExisting: false`) runs in the registration context; late
   * promotion of an unassigned session reuses the same host with
   * `skipExisting: true` so the already-registered bootstrap reads
   * (promotion-aware) stay while the full tool list is added without a
   * reload. `tools/list` reads the live registry, so the next list
   * includes the newly registered tools.
   */
  private setupToolsOnServer(
    elicitingServer: McpServer,
    sessionId: string,
    opts: { unassigned: boolean; skipExisting: boolean },
  ): void {
    // NOT-1284: a runner-grant session must not ADVERTISE the tools its
    // grant denies. Filtering here — at registration, with the same
    // `runnerGrantToolDenial` predicate the transport and invoke-time
    // checks enforce — keeps admin, credential, workspace-rebinding, and
    // otherwise out-of-profile/out-of-allowlist tools out of `tools/list`,
    // not merely rejected when called. The grant scope is bound before
    // the session server is created on every runner path (fresh grant
    // initialize and recovered-grant initialize alike). Legacy agent
    // grants carry no profile and owner/local sessions are untouched, so
    // loopback behavior is unchanged; the call-time checks remain as
    // defense in depth for denied names that are never registered.
    const runnerScope = this.sessionBinding.getGrantScope(sessionId);
    const registerTool = (
      name: string,
      config: { title: string; description: string; inputSchema: McpToolInputSchema },
      handler: (...args: any[]) => Promise<any>,
    ): void => {
      if (runnerScope?.profile && runnerGrantToolDenial(runnerScope, name)) {
        return;
      }
      // NOT-669: every tool — runtime, editing, legacy, run, unassigned —
      // flows through the worker enforcement choke point, so a tool added
      // on any registration path is still gated on worker sessions.
      const enforced = (...args: any[]): Promise<any> =>
        this.invokeToolWithWorkerEnforcement(sessionId, name, handler, args);
      try {
        (elicitingServer as { registerTool: (...args: unknown[]) => unknown }).registerTool(
          name,
          config,
          enforced,
        );
      } catch (error) {
        if (
          opts.skipExisting &&
          error instanceof Error &&
          error.message.includes('already registered')
        ) {
          return;
        }
        throw error;
      }
    };
    registerMcpTools({
      registerTool,
      profile: this.toolProfile,
      unassigned: opts.unassigned,
      getSessionId: () => sessionId,
      getMode: () => this.sessionBinding.getMode(sessionId) ?? 'normal',
      refreshRuntimeSession: () => this.refreshRuntimeSession(sessionId),
      getAgentHeaders: () => this.sessionBinding.getAgentHeaders(sessionId),
      getBoundDeckId: () => this.getBoundDeckId(sessionId),
      callBackendAPI: (endpoint, init) => this.callBackendAPI(endpoint, init ?? {}, sessionId),
      fetchDeck: (deckId) => this.fetchDeck(deckId, sessionId),
      buildBindingPayload: (id) => this.buildBindingPayload(id),
      registerLiveDisplay: (id) => this.registerLiveDisplay(id),
      syncWorkspaceOnBind: (workspaceRoot, deck) =>
        this.syncWorkspaceOnBind(workspaceRoot, deck, sessionId),
      sessionBinding: this.sessionBinding,
      badgeBySession: this.badgeBySession,
      backendUrl: this.backendUrl,
      toolResult: (data) => this.toolResult(data),
      toolError: (error) => this.toolError(error),
      tryPromoteUnassignedSession: (id) => this.tryPromoteUnassignedSession(id),
      // NOT-213: host-native approval form for this session. Capability
      // detection reads the capabilities the client reported at initialize;
      // elicitation itself goes through the session server so the host UI
      // answers. Timeouts/errors degrade to the browser fallback downstream.
      // NOT-638: switch_deck passes the form lifetime (time left until the
      // request expires) as the SDK timeout plus an AbortSignal, so the form
      // outlives the 5-minute tool-call wait and a late answer still applies.
      elicitation: createSdkElicitationProvider(elicitingServer.server, {
        ...(this.deckSwitchToolCallWaitMs !== undefined
          ? { toolCallWaitMs: this.deckSwitchToolCallWaitMs }
          : {}),
        ...(this.deckSwitchFormLifetimeMs !== undefined
          ? { formLifetimeMs: this.deckSwitchFormLifetimeMs }
          : {}),
      }),
    });
  }

  /**
   * NOT-597: promote an unassigned session whose assignment was approved
   * elsewhere. Polls the consumed-assignment record by MCP session id;
   * on a hit, validates the folder again, records the trusted binding,
   * registers the full tool list on the live server, and registers the
   * live display — the same session then serves the deck without a
   * reload. Returns whether the session is now bound. Never throws for
   * poll-level failures: those mean "still unassigned".
   */
  private async tryPromoteUnassignedSession(sessionId: string): Promise<boolean> {
    try {
      if (!this.sessionBinding.isUnassigned(sessionId)) {
        return true;
      }
      const response = await fetch(
        `${this.backendUrl}/api/trusted-session/deck-assignment/by-mcp/${encodeURIComponent(sessionId)}`,
        { headers: { Accept: 'application/json' } },
      );
      if (!response.ok) {
        return false;
      }
      const body = (await response.json()) as {
        success?: boolean;
        data?: {
          runtimeSessionId?: unknown;
          deckId?: unknown;
          workspaceRoot?: unknown;
        };
      };
      const data = body?.data;
      if (!body?.success || !data) {
        return false;
      }
      const runtimeSessionId =
        typeof data.runtimeSessionId === 'string' ? data.runtimeSessionId.trim() : '';
      const deckId = typeof data.deckId === 'string' ? data.deckId.trim() : '';
      const validated = validateAssignmentWorkspace(data.workspaceRoot);
      if (!runtimeSessionId || !deckId || !validated.ok) {
        return false;
      }
      this.sessionBinding.promoteUnassignedToAssignment(sessionId, {
        runtimeSessionId,
        deckId,
        workspaceRoot: validated.workspaceRoot,
      });
      const live = this.sessions.get(sessionId);
      if (live) {
        try {
          this.setupToolsOnServer(live.server, sessionId, {
            unassigned: false,
            skipExisting: true,
          });
        } catch {
          // Best effort: the binding is committed; the bootstrap reads
          // are promotion-aware and return the deck even if the late
          // tool registration partially failed.
        }
      }
      try {
        await this.registerLiveDisplay(sessionId);
      } catch {
        // Best effort; the binding is already committed.
      }
      return true;
    } catch {
      return false;
    }
  }


  private setupResources(sessionId: string) {
    this.server.resource("bound_deck_summary", "agent-deck://bound-deck/summary", {
      description: "One-line summary of the workspace-bound deck for status display",
      mimeType: "text/plain",
    }, async () => {
      try {
        const deck = await this.callBackendAPI('/api/scope/deck', {}, sessionId);
        const summary = formatDisplayLine(deck?.name ?? null, countDeckCards(deck ?? {}));

        return {
          contents: [{
            uri: "agent-deck://bound-deck/summary",
            mimeType: "text/plain",
            text: summary,
          }],
        };
      } catch (error) {
        return {
          contents: [{
            uri: "agent-deck://bound-deck/summary",
            mimeType: "text/plain",
            text: formatDisplayLine(null, { mcp: 0, credentials: 0, playbooks: 0 }),
          }],
        };
      }
    });

    this.server.resource("bound_deck_services", "agent-deck://bound-deck/services", {
      description: "MCP services on the workspace-bound deck",
      mimeType: "application/json"
    }, async () => {
      try {
        const deck = await this.callBackendAPI('/api/scope/deck', {}, sessionId);
        const services = deck?.services ?? [];
        
        return {
          contents: [{
            uri: "agent-deck://bound-deck/services",
            mimeType: "application/json",
            text: JSON.stringify(services, null, 2)
          }]
        };
      } catch (error) {
        return {
          contents: [{
            uri: "agent-deck://bound-deck/services",
            mimeType: "application/json",
            text: JSON.stringify({ error: `Failed to get bound deck services: ${error}` }, null, 2)
          }]
        };
      }
    });

    this.server.resource("active_deck_services", "agent-deck://active-deck/services", {
      description: "Deprecated — use agent-deck://bound-deck/services",
      mimeType: "application/json"
    }, async () => {
      try {
        const deck = await this.callBackendAPI('/api/scope/deck', {}, sessionId);
        const services = deck?.services ?? [];
        
        return {
          contents: [{
            uri: "agent-deck://active-deck/services",
            mimeType: "application/json",
            text: JSON.stringify(services, null, 2)
          }]
        };
      } catch (error) {
        return {
          contents: [{
            uri: "agent-deck://active-deck/services",
            mimeType: "application/json",
            text: JSON.stringify({ error: `Failed to get bound deck services: ${error}` }, null, 2)
          }]
        };
      }
    });

    this.server.resource("bound_deck_credentials", "agent-deck://bound-deck/credentials", {
      description: "API key metadata on the workspace-bound deck",
      mimeType: "application/json"
    }, async () => {
      try {
        const credentials = await this.callBackendAPI('/api/credentials', {}, sessionId);

        return {
          contents: [{
            uri: "agent-deck://bound-deck/credentials",
            mimeType: "application/json",
            text: JSON.stringify(credentials, null, 2)
          }]
        };
      } catch (error) {
        return {
          contents: [{
            uri: "agent-deck://bound-deck/credentials",
            mimeType: "application/json",
            text: JSON.stringify({ error: `Failed to get bound deck credentials: ${error}` }, null, 2)
          }]
        };
      }
    });

    this.server.resource("active_deck_credentials", "agent-deck://active-deck/credentials", {
      description: "Deprecated — use agent-deck://bound-deck/credentials",
      mimeType: "application/json"
    }, async () => {
      try {
        const credentials = await this.callBackendAPI('/api/credentials', {}, sessionId);

        return {
          contents: [{
            uri: "agent-deck://active-deck/credentials",
            mimeType: "application/json",
            text: JSON.stringify(credentials, null, 2)
          }]
        };
      } catch (error) {
        return {
          contents: [{
            uri: "agent-deck://active-deck/credentials",
            mimeType: "application/json",
            text: JSON.stringify({ error: `Failed to get bound deck credentials: ${error}` }, null, 2)
          }]
        };
      }
    });

    this.server.resource("bound_deck", "agent-deck://bound-deck", {
      description: "Deck bound to this MCP session",
      mimeType: "application/json"
    }, async () => {
      try {
        const deck = await this.callBackendAPI('/api/scope/deck', {}, sessionId);
        
        return {
          contents: [{
            uri: "agent-deck://bound-deck",
            mimeType: "application/json",
            text: JSON.stringify(deck, null, 2)
          }]
        };
      } catch (error) {
        return {
          contents: [{
            uri: "agent-deck://bound-deck",
            mimeType: "application/json",
            text: JSON.stringify({ error: `Failed to get bound deck: ${error}` }, null, 2)
          }]
        };
      }
    });

    this.server.resource("active_deck", "agent-deck://active-deck", {
      description: "Deprecated — use agent-deck://bound-deck",
      mimeType: "application/json"
    }, async () => {
      try {
        const deck = await this.callBackendAPI('/api/scope/deck', {}, sessionId);
        
        return {
          contents: [{
            uri: "agent-deck://active-deck",
            mimeType: "application/json",
            text: JSON.stringify(deck, null, 2)
          }]
        };
      } catch (error) {
        return {
          contents: [{
            uri: "agent-deck://active-deck",
            mimeType: "application/json",
            text: JSON.stringify({ error: `Failed to get bound deck: ${error}` }, null, 2)
          }]
        };
      }
    });

    // Register resource for all decks
    this.server.resource("decks", "agent-deck://decks", {
      description: "List of all available decks",
      mimeType: "application/json"
    }, async () => {
      try {
        const decks = await this.callBackendAPI('/api/decks', {}, sessionId);
        
        return {
          contents: [{
            uri: "agent-deck://decks",
            mimeType: "application/json",
            text: JSON.stringify(decks, null, 2)
          }]
        };
      } catch (error) {
        return {
          contents: [{
            uri: "agent-deck://decks",
            mimeType: "application/json",
            text: JSON.stringify({ error: `Failed to get decks: ${error}` }, null, 2)
          }]
        };
      }
    });
  }

  private setupRoutes() {
    this.app.post('/mcp', async (req: Request, res: Response) => {
      await this.handleMcpPost(req, res);
    });

    this.app.get('/mcp', async (req: Request, res: Response) => {
      await this.handleMcpSessionRequest(req, res);
    });

    this.app.delete('/mcp', async (req: Request, res: Response) => {
      await this.handleMcpSessionRequest(req, res);
    });

    // Health check endpoint. The worker surface is reachable from remote
    // tailnet peers without authentication, so it must not disclose the
    // loopback backend URL (dashboard/control API origin) — owner only.
    this.app.get('/health', (req: Request, res: Response) => {
      res.json({
        status: 'ok',
        service: 'agent-deck-mcp-server',
        listener: this.listenerMode,
        ...(this.isWorkerListener ? {} : { backendUrl: this.backendUrl }),
        toolProfile: this.toolProfile,
        instanceId: this.instanceId,
        startedAt: this.startedAt,
        liveSessions: this.sessions.size,
        staleSessions: this.getStaleSessionStats(),
      });
    });

    // Backend connectivity check — owner loopback only. The worker
    // (tailnet) surface serves MCP + /health exclusively; it never acts
    // as a proxy to, or oracle for, the dashboard/control backend.
    if (!this.isWorkerListener) {
      this.app.get('/backend-status', async (req: Request, res: Response) => {
        try {
          const response = await fetch(`${this.backendUrl}/health`);
          const backendStatus = await response.json();
          res.json({
            mcpServer: 'ok',
            backend: backendStatus,
            connected: response.ok
          });
        } catch (error) {
          res.json({
            mcpServer: 'ok',
            backend: 'unreachable',
            connected: false,
            error: error instanceof Error ? error.message : String(error)
          });
        }
      });
    }
  }

  private getSessionIdHeader(req: Request): string | undefined {
    const value = req.headers['mcp-session-id'];
    return typeof value === 'string' ? value : undefined;
  }

  private getStaleSessionStats(): StaleSessionStats {
    let recoveredSessions = 0;
    let lastUnresolvedAt: string | undefined;
    for (const entry of this.staleSessionsById.values()) {
      if (entry.recovered) {
        recoveredSessions += 1;
        continue;
      }
      if (!lastUnresolvedAt || entry.lastAt > lastUnresolvedAt) {
        lastUnresolvedAt = entry.lastAt;
      }
    }

    return {
      count: this.staleSessionCount,
      distinctSessions: this.staleSessionsById.size,
      recoveredSessions,
      unresolvedSessions: this.staleSessionsById.size - recoveredSessions,
      lastSessionId: this.staleSessionLastId,
      firstAt: this.staleSessionFirstAt,
      lastAt: this.staleSessionLastAt,
      lastUnresolvedAt,
    };
  }

  /**
   * A client that re-initializes after a restart names the session it lost, so we
   * can stop counting it as stranded. Without this the tally only ever grows and
   * `agent-deck status` would warn about clients that recovered on their own
   * seconds earlier.
   *
   * Call this only once the replacement session exists: a handshake that is then
   * rejected (launch-deck auth, a transport that fails to initialize) leaves the
   * client just as stranded as before, and clearing the warning for it would hide
   * exactly the case operators need to see.
   */
  private markStaleSessionRecovered(req: Request): void {
    // Node lower-cases request header names, which is how the constant is written.
    const header = req.headers[AGENT_DECK_RECOVERED_SESSION_HEADER];
    const recoveredId = Array.isArray(header) ? header[0] : header;
    if (!recoveredId) {
      return;
    }
    const entry = this.staleSessionsById.get(recoveredId);
    if (entry) {
      entry.recovered = true;
    }
  }

  /**
   * Answer a request carrying a session id this process never issued (NOT-101).
   *
   * The streamable-HTTP spec says a server MUST reply 404 to an unknown
   * `Mcp-Session-Id`, and that a client seeing 404 MUST re-initialize. The old
   * 400 "Bad Request: No valid session ID provided" was indistinguishable from a
   * malformed request, so bridges parked on it forever instead of reconnecting.
   *
   * Narrow exception (NOT-569): the POST handler tries
   * `tryRecoverStaleSession` before reaching here. A non-initialize request
   * whose headers rebind the folder's deck exactly as an initialize would is
   * served on a recovered session instead — for hosts that never
   * re-initialize (observed: Cursor, Muse). Everything this method still
   * sees keeps the 404 behavior exactly.
   */
  private sendSessionNotFound(sessionId: string, res: Response): void {
    if (this.closedSessionIds.has(sessionId)) {
      // We issued this session and it ended here; the client is not stranded.
      this.sendSessionExpired(sessionId, res);
      return;
    }

    const at = new Date().toISOString();
    const known = this.staleSessionsById.get(sessionId);

    this.staleSessionCount += 1;
    this.staleSessionLastId = sessionId;
    this.staleSessionLastAt = at;
    this.staleSessionFirstAt ??= at;
    if (known) {
      // Note the attempt, but never un-recover: once a client has re-initialized it
      // holds a session of ours and keeps using it. What still arrives on the old id
      // is a request that was already in flight when the restart hit, and the bridge
      // will not handshake again for it — so flipping this back would strand a
      // healthy client in `agent-deck status` with nothing left to clear it.
      known.lastAt = at;
    } else if (this.staleSessionsById.size < AgentDeckMCPServer.STALE_SESSION_SAMPLE_LIMIT) {
      this.staleSessionsById.set(sessionId, { recovered: false, lastAt: at });
    }

    // One line per session id, not per request — a wedged bridge retries forever.
    if (!known) {
      console.warn(
        `[agent-deck] MCP session ${sessionId} is unknown to this process ` +
          `(instance ${this.instanceId}, started ${this.startedAt}). ` +
          'The client connected before the last restart; replying 404 so it re-initializes.',
      );
    }

    this.sendSessionExpired(sessionId, res);
  }

  /** The wire half of a 404: the same answer whether or not the session was tallied. */
  private sendSessionExpired(sessionId: string, res: Response): void {
    res.status(404)
      .set('mcp-session-status', 'expired')
      .json({
        jsonrpc: '2.0',
        error: {
          code: -32001,
          message:
            `Session not found: ${sessionId}. The Agent Deck MCP server restarted ` +
            `(instance ${this.instanceId}, started ${this.startedAt}); re-initialize to get a new session.`,
        },
        id: null,
      });
  }

  /** Remember a session we closed ourselves, keeping the set bounded like the tally. */
  private rememberClosedSession(sessionId: string): void {
    if (this.closedSessionIds.size >= AgentDeckMCPServer.STALE_SESSION_SAMPLE_LIMIT) {
      const oldest = this.closedSessionIds.values().next().value;
      if (oldest !== undefined) {
        this.closedSessionIds.delete(oldest);
      }
    }
    this.closedSessionIds.add(sessionId);
  }

  /**
   * NOT-569: remember a stale → recovered alias, evicting the oldest alias
   * first when full — the same size discipline as the stale tally and the
   * closed set. Eviction drops routing only; the underlying live session
   * keeps its normal idle-TTL retention, and a later request on the evicted
   * stale id simply recovers again.
   */
  private rememberRecoveryAlias(req: Request, staleSessionId: string, liveSessionId: string): void {
    const owner = this.recoveryAliasOwner(req);
    if (!owner) {
      return;
    }
    if (
      !this.recoveredSessionAlias.has(staleSessionId) &&
      this.recoveredSessionAlias.size >= AgentDeckMCPServer.STALE_SESSION_SAMPLE_LIMIT
    ) {
      // Pin live idle recoveries until cleanup. Dropping one could
      // silently replace a switched session with a new launch binding.
      const oldest = Array.from(this.recoveredSessionAlias.keys()).find(
        (id) => !this.idleExpiredRebinds.has(id),
      );
      if (oldest !== undefined) {
        this.recoveredSessionAlias.delete(oldest);
      }
    }
    const byOwner = this.recoveredSessionAlias.get(staleSessionId) ?? new Map<string, string>();
    byOwner.set(owner, liveSessionId);
    this.recoveredSessionAlias.set(staleSessionId, byOwner);
  }

  /**
   * NOT-634: the principal a request presents, as an alias owner key —
   * `grant:<id>` for a bearer that authenticates right now, `local` for a
   * bearer-free request where bearer-free access is allowed, and null
   * otherwise (invalid/revoked bearer, or hosted mode without one), which
   * matches no alias at all.
   */
  private recoveryAliasOwner(req: Request): string | null {
    const bearer = readBearerToken(req);
    if (bearer) {
      const principal = this.authenticateGrant(bearer);
      return principal ? `grant:${principal.grantId}` : null;
    }
    return isBearerGrantRequired() ? null : 'local';
  }

  /**
   * NOT-634: the live session this request's own principal recovered for
   * `staleSessionId`. A live alias owned by another principal is invisible;
   * a dead alias of this principal is dropped so the caller re-recovers.
   */
  private lookupRecoveryAlias(req: Request, staleSessionId: string): string | undefined {
    // NOT-1284: the worker surface never serves a stale id through an alias.
    if (this.isWorkerListener) {
      return undefined;
    }
    // NOT-959: an idle-expired id serves only requests presenting the exact
    // header binding it expired with — on every request, not just the one
    // that rebuilt it. Another local client holding the same stale id (all
    // bearer-free requests share the `local` owner) with a different deck or
    // workspace must never reach — or re-point — the recovered session. The
    // alias itself is kept for the original client.
    if (!this.idleExpiredHeadersMatch(req, staleSessionId)) {
      return undefined;
    }
    const owner = this.recoveryAliasOwner(req);
    const byOwner = owner ? this.recoveredSessionAlias.get(staleSessionId) : undefined;
    const aliased = owner ? byOwner?.get(owner) : undefined;
    if (aliased && this.sessions.has(aliased)) {
      return aliased;
    }
    if (aliased && owner && byOwner) {
      byOwner.delete(owner);
      if (byOwner.size === 0) {
        this.recoveredSessionAlias.delete(staleSessionId);
      }
    }
    return undefined;
  }

  /**
   * NOT-569: count a stale id recovered from headers as recovered in the
   * tally, so `/health` (and `agent-deck status`) stop warning for hosts
   * that recover this way. Mirrors `markStaleSessionRecovered` without
   * needing a replayed handshake: a known entry flips to recovered, an
   * unknown one is recorded as recovered within the same bound. The request
   * counter is untouched — the request was served, not answered 404.
   */
  private markStaleSessionRecoveredById(staleSessionId: string): void {
    const at = new Date().toISOString();
    const known = this.staleSessionsById.get(staleSessionId);
    if (known) {
      known.recovered = true;
      known.lastAt = at;
    } else if (this.staleSessionsById.size < AgentDeckMCPServer.STALE_SESSION_SAMPLE_LIMIT) {
      this.staleSessionsById.set(staleSessionId, { recovered: true, lastAt: at });
    }
  }

  private async refreshRuntimeSession(sessionId: string): Promise<{ mode: 'normal' | 'agent-admin'; deckId: string }> {
    const binding = this.sessionBinding.getBinding(sessionId);
    if (!binding.runtimeSessionId) {
      throw new Error('GRANT_REQUIRED');
    }

    const data = await this.callBackendAPI('/api/trusted-session/runtime-session', {}, sessionId);
    const mode = (data?.mode ?? 'normal') as 'normal' | 'agent-admin';
    const deckId = String(data?.deckId ?? binding.deckId ?? '');

    this.sessionBinding.setTrustedSession(sessionId, {
      runtimeSessionId: binding.runtimeSessionId,
      deckId,
      workspaceRoot: binding.workspaceRoot,
      mode,
    });
    // NOT-634: whether the session sits on its approved session deck
    // (reported as `active_source: "session"`). Display only.
    if (typeof data?.sessionOverride === 'boolean') {
      this.sessionBinding.setApprovedSessionOverride(sessionId, data.sessionOverride);
    }

    return { mode, deckId };
  }

  private sendDeckRequired(res: Response): void {
    res.status(401).json({
      jsonrpc: '2.0',
      error: { code: -32001, message: 'GRANT_REQUIRED' },
      id: null,
    });
  }

  /**
   * NOT-318: the single 401 envelope for every credential failure on a
   * hosted endpoint (missing / malformed / invalid / expired / revoked).
   * Byte-identical every time — including the constant `WWW-Authenticate:
   * Bearer` challenge — so probers learn nothing, and generic HTTP
   * clients stay well-behaved. Never carries grant state or deck detail.
   */
  private sendGrantRequired(res: Response): void {
    res.status(401).set('WWW-Authenticate', 'Bearer').json({
      jsonrpc: '2.0',
      error: { code: -32001, message: 'GRANT_REQUIRED' },
      id: null,
    });
  }

  /**
   * NOT-318: authenticated but outside the grant allowlist. Only reachable
   * post-auth, so it oracles the allowlist solely to the already-
   * authenticated owner. Transport kept.
   */
  private sendOutOfScope(res: Response): void {
    res.status(403).json({
      jsonrpc: '2.0',
      error: { code: -32001, message: 'RESOURCE_OUT_OF_SCOPE' },
      id: null,
    });
  }

  /**
   * NOT-318: bind a fresh MCP session to an authenticated grant principal.
   * Mirrors `authenticateLaunchDeck` (workspace + correlation handling) but
   * resolves through the grant: the deck was already constrained by
   * `resolveGrantDeck`, and the owning grant id is linked on the runtime
   * session so deck-switch creation/approval enforces the same allowlist.
   */
  private async authenticateGrantDeck(
    sessionId: string,
    req: Request,
    principal: GrantPrincipal,
    deckId: string,
    /**
     * NOT-634: the pre-restart session id the client presented. The backend
     * aliases the fresh id to its lineage only when that lineage belongs to
     * this same grant.
     */
    recoverFromMcpSessionId?: string,
  ): Promise<void> {
    const response = await fetch(`${this.backendUrl}/api/trusted-session/mcp/connect-deck`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        deckId,
        mcpSessionId: sessionId,
        grantId: principal.grantId,
        ...(recoverFromMcpSessionId ? { recoverFromMcpSessionId } : {}),
      }),
    });

    const body = (await response.json()) as LaunchConnectResponseBody;

    if (!response.ok || !body.success || !body.data) {
      throw new Error(body.error ?? 'GRANT_DECK_INVALID');
    }
    this.adoptGrantConnect(sessionId, req, principal, body.data);
  }

  /**
   * Record a successful grant connect on the MCP session binding (shared by
   * `authenticateGrantDeck` and NOT-634 override recovery).
   */
  private adoptGrantConnect(
    sessionId: string,
    req: Request,
    principal: GrantPrincipal,
    data: NonNullable<LaunchConnectResponseBody['data']>,
  ): void {
    const existing = this.sessionBinding.getBinding(sessionId);
    // NOT-1268: a runner grant's bound workspace wins over anything the
    // request presents — the session can only ever serve that workspace.
    const workspaceRoot =
      principal.workspaceRoot ??
      readWorkspaceRootHeader(req) ??
      existing.workspaceRoot ??
      (process.env.AGENT_DECK_WORKSPACE?.trim() || undefined);

    this.sessionBinding.setGrantSession(sessionId, {
      grantId: principal.grantId,
      grantKind: principal.grantKind,
      label: principal.label,
      defaultDeck: principal.defaultDeck,
      allowedDecks: principal.allowedDecks,
      runtimeSessionId: data.sessionId,
      deckId: data.deckId,
      workspaceRoot,
      mode: data.mode,
      runId: principal.runId ?? null,
      profile: principal.profile ?? null,
      allowedTools: principal.allowedTools ?? null,
    });

    const correlationId = readCorrelationIdHeader(req);
    if (correlationId) {
      this.sessionBinding.setCorrelationId(sessionId, correlationId);
    }
    this.adoptPlaybookPin(sessionId, req);
  }

  /**
   * NOT-318: revalidate a grant-bound session on every follow-up request.
   * The grant (not a cached decision) is re-resolved per request, so
   * revocation and expiry fail the *next* request closed — no grace
   * window, strictly inside the 60s bound. The deck header is
   * request-only: a header outside the allowlist is denied with 403 and
   * the binding is left untouched; a header for another allowed deck is
   * ignored (deck changes go through human-approved switch_deck, which
   * re-checks the same allowlist). Transport kept on every denial so a
   * correct credential on the next attempt can succeed.
   */
  private async requireGrantFollowUp(sessionId: string, req: Request, res: Response): Promise<boolean> {
    const scope = this.sessionBinding.getGrantScope(sessionId);
    if (!scope) {
      this.sendGrantRequired(res);
      return false;
    }
    const principal = this.authenticateGrant(readBearerToken(req));
    // NOT-1284: on the worker surface only a runner grant may follow up —
    // a legacy agent bearer bound to the same session id never serves.
    if (this.isWorkerListener && principal && principal.grantKind !== RUNNER_GRANT_KIND) {
      console.warn(
        '[agent-deck] Worker listener rejected non-runner grant follow-up (transport kept):',
        `grantId=${principal.grantId}`,
      );
      this.sendGrantRequired(res);
      return false;
    }
    if (!principal || principal.grantId !== scope.grantId) {
      const presented = parseGrantToken(readBearerToken(req) ?? '');
      console.warn(
        '[agent-deck] Grant follow-up auth failed (transport kept):',
        `grantId=${presented?.grantId ?? 'none'}`,
      );
      this.sendGrantRequired(res);
      return false;
    }
    // Renew the backend lease and pick up post-approval deck/mode moves,
    // mirroring the launch follow-up refresh. A backend-revoked session
    // (grant revoked via the owner API) fails closed here as well.
    try {
      await this.refreshRuntimeSession(sessionId);
    } catch {
      console.warn(
        '[agent-deck] Grant session refresh failed (transport kept):',
        `grantId=${principal.grantId}`,
      );
      this.sendGrantRequired(res);
      return false;
    }
    // The unified authorization path: the session principal must allow
    // the requested deck. `principalAllowsDeck` is the same check local
    // launch sessions resolve through (local principals allow all).
    const header = readLaunchDeckHeader(req);
    const boundDeck = this.sessionBinding.getBinding(sessionId).deckId;
    if (header && header !== boundDeck && !principalAllowsDeck(principal, header)) {
      this.getAuditStore()?.append({
        actor: principal.grantId as AuditActor,
        event: 'deck.selection_denied',
        targetId: auditDeckTarget(header),
        outcome: 'denied',
        reasonCode: 'resource_out_of_scope',
      });
      console.warn(
        '[agent-deck] Grant follow-up deck denied (transport kept):',
        `grantId=${principal.grantId}`,
      );
      this.sendOutOfScope(res);
      return false;
    }
    // NOT-1268: a runner grant serves only its bound workspace. A presented
    // workspace outside the binding is denied like an out-of-scope deck,
    // and the session binding is left untouched.
    const presentedWorkspace = readWorkspaceRootHeader(req);
    if (principal.workspaceRoot && presentedWorkspace && presentedWorkspace !== principal.workspaceRoot) {
      this.getAuditStore()?.append({
        actor: principal.grantId as AuditActor,
        event: 'deck.selection_denied',
        targetId: auditDeckTarget(boundDeck ?? ''),
        outcome: 'denied',
        reasonCode: 'workspace_mismatch',
      });
      console.warn(
        '[agent-deck] Grant follow-up workspace denied (transport kept):',
        `grantId=${principal.grantId}`,
      );
      this.sendOutOfScope(res);
      return false;
    }
    // NOT-1268: the live session binding itself must still sit on the
    // grant-bound workspace — a presented-header check alone is not
    // enough, because a call that rewrote the binding (e.g. a prior
    // `bind_workspace`) would then pass headerless follow-ups forever.
    // A moved binding is restored to the bound workspace and the request
    // denied; `bind_workspace` is additionally denied outright above.
    if (principal.workspaceRoot) {
      const liveWorkspace = this.sessionBinding.getBinding(sessionId).workspaceRoot;
      if (liveWorkspace && path.resolve(liveWorkspace) !== path.resolve(principal.workspaceRoot)) {
        this.sessionBinding.setWorkspace(sessionId, principal.workspaceRoot);
        this.getAuditStore()?.append({
          actor: principal.grantId as AuditActor,
          event: 'deck.selection_denied',
          targetId: auditDeckTarget(boundDeck ?? ''),
          outcome: 'denied',
          reasonCode: 'workspace_mismatch',
        });
        console.warn(
          '[agent-deck] Grant follow-up workspace binding denied (transport kept):',
          `grantId=${principal.grantId}`,
        );
        this.sendOutOfScope(res);
        return false;
      }
    }
    // NOT-1268: runner-grant tool scope is enforced here, before the
    // transport sees the call — a denied credential or out-of-profile tool
    // is never delivered, elicited, or recorded as a payload. Allowed
    // calls (e.g. `get_playbook` on the bound deck, with no local Deck
    // process/pid behind the session) proceed untouched.
    if (principal.profile) {
      for (const toolName of readToolsCallNames(req.body)) {
        const denial = runnerGrantToolDenial(principal, toolName);
        if (!denial) {
          continue;
        }
        this.getAuditStore()?.append({
          actor: principal.grantId as AuditActor,
          event: 'grant.tool_denied',
          targetId: auditToolTarget(toolName),
          outcome: 'denied',
          reasonCode: 'profile_denied',
        });
        console.warn(
          '[agent-deck] Runner grant tool denied (transport kept):',
          `grantId=${principal.grantId}`,
          `tool=${auditToolTarget(toolName)}`,
        );
        res.status(403).json({
          jsonrpc: '2.0',
          error: { code: -32001, message: 'PROFILE_DENIED' },
          id: readJsonRpcId(req.body),
        });
        return false;
      }
    }
    // NOT-1268: a runner session's workspace is the grant-bound one —
    // force it on every follow-up instead of adopting the presented
    // header, so no headerless or tool-driven drift can stick.
    if (principal.workspaceRoot) {
      this.sessionBinding.setWorkspace(sessionId, principal.workspaceRoot);
    } else {
      const workspaceRoot = readWorkspaceRootHeader(req);
      if (workspaceRoot) {
        this.sessionBinding.setWorkspace(sessionId, workspaceRoot);
      }
    }
    const followUpCorrelation = readCorrelationIdHeader(req);
    if (followUpCorrelation) {
      this.sessionBinding.setCorrelationId(sessionId, followUpCorrelation);
    }
    this.adoptPlaybookPin(sessionId, req);
    return true;
  }

  /**
   * NOT-539: the launch-bound execution workspace for `start_run` comes from
   * the launcher only — the workspace header on the initial launch request or
   * the host's AGENT_DECK_WORKSPACE — never from `bind_workspace` or a
   * follow-up request. Read once, at initial launch authentication.
   */
  private readLaunchExecutionWorkspace(req: Request): string | undefined {
    return readWorkspaceRootHeader(req) ?? (process.env.AGENT_DECK_WORKSPACE?.trim() || undefined);
  }

  /**
   * NOT-562: `deckIdOverride` carries a deck resolved somewhere other than
   * the deck header — the folder assignment for workspace-header-only hosts.
   * Omitted callers behave exactly as before (header or GRANT_REQUIRED).
   */
  private async authenticateLaunchDeck(
    sessionId: string,
    req: Request,
    deckIdOverride?: string,
    /**
     * NOT-634: the pre-restart session id the client presented. The fresh
     * session is aliased to its lineage so a later restart still finds an
     * approved session deck approved on this fresh session.
     */
    recoverFromMcpSessionId?: string,
  ): Promise<void> {
    const deckId = deckIdOverride ?? readLaunchDeckHeader(req);
    if (!deckId) {
      throw new Error('GRANT_REQUIRED');
    }

    const existing = this.sessionBinding.getBinding(sessionId);
    // Follow-up after elevated assignment switch (NOT-108): the launcher may still
    // send the old deck header until reconnect. Keep the runtime session and refresh.
    if (this.sessionBinding.isLaunchSession(sessionId) && existing.runtimeSessionId) {
      await this.refreshRuntimeSession(sessionId);
      const workspaceRoot =
        readWorkspaceRootHeader(req) ??
        existing.workspaceRoot ??
        (process.env.AGENT_DECK_WORKSPACE?.trim() || undefined);
      if (workspaceRoot) {
        this.sessionBinding.setWorkspace(sessionId, workspaceRoot);
      }
      // The execution workspace — present or absent — was frozen at initial
      // launch authentication; a follow-up header never grants or moves it.
      // Adopt-once: a launch that arrived without correlation can still
      // attach one; an established value never moves (NOT-304).
      const followUpCorrelation = readCorrelationIdHeader(req);
      if (followUpCorrelation) {
        this.sessionBinding.setCorrelationId(sessionId, followUpCorrelation);
      }
      this.adoptPlaybookPin(sessionId, req);
      return;
    }

    const executionWorkspace = this.readLaunchExecutionWorkspace(req);
    const response = await fetch(`${this.backendUrl}/api/trusted-session/mcp/connect-deck`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        deckId,
        mcpSessionId: sessionId,
        ...(executionWorkspace ? { executionWorkspace } : {}),
        ...(recoverFromMcpSessionId ? { recoverFromMcpSessionId } : {}),
        // NOT-703: launch binds are bearer-free by construction; the field
        // is present only with the header and without a run token.
        ...standingAdminSecretField(req),
      }),
    });

    const body = (await response.json()) as LaunchConnectResponseBody;

    if (!response.ok || !body.success || !body.data) {
      if (body.error_code === 'SESSION_DECK_MISSING') {
        throw new SessionDeckMissingError(body.error ?? 'SESSION_DECK_MISSING');
      }
      throw new Error(body.error ?? 'LAUNCH_DECK_INVALID');
    }

    this.adoptLaunchConnect(sessionId, req, body.data, executionWorkspace);
    if (body.data.sessionOverride) {
      this.sessionBinding.markSessionOverrideRecovery(sessionId);
    }
  }

  /**
   * NOT-634: bind a fresh session to the approved session deck of the
   * pre-restart id the client presented, before any header / folder pin /
   * default-deck resolution. `principal` is the already-authenticated
   * bearer grant (omitted for local bearer-free callers); the backend only
   * restores a lineage owned by that same principal and re-checks the
   * grant's current state and allowlist. Returns the recovered deck id, or
   * undefined when that id has no approved session deck (the caller
   * resolves as before). Throws {@link SessionDeckMissingError} when the
   * approved deck was deleted and {@link SessionRecoveryDeniedError} when
   * the grant no longer permits it — the caller answers both explicitly
   * instead of falling back.
   */
  private async bindRecoveredSessionOverride(
    sessionId: string,
    req: Request,
    presentedSessionId: string,
    principal?: GrantPrincipal,
  ): Promise<string | undefined> {
    const executionWorkspace = principal ? undefined : this.readLaunchExecutionWorkspace(req);
    const response = await fetch(`${this.backendUrl}/api/trusted-session/mcp/connect-deck`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        mcpSessionId: sessionId,
        recoverFromMcpSessionId: presentedSessionId,
        ...(principal ? { grantId: principal.grantId } : {}),
        ...(executionWorkspace ? { executionWorkspace } : {}),
        // NOT-703: never forwarded for grant-principal recovery.
        ...(principal ? {} : standingAdminSecretField(req)),
      }),
    });
    const body = (await response.json()) as LaunchConnectResponseBody;
    if (!response.ok || !body.success || !body.data) {
      if (body.error_code === 'SESSION_DECK_MISSING') {
        throw new SessionDeckMissingError(body.error ?? 'SESSION_DECK_MISSING');
      }
      if (body.error_code === 'NO_SESSION_OVERRIDE') {
        return undefined;
      }
      if (body.error_code === 'RESOURCE_OUT_OF_SCOPE') {
        throw new SessionRecoveryDeniedError('out-of-scope');
      }
      if (body.error_code === 'GRANT_REQUIRED' && principal) {
        throw new SessionRecoveryDeniedError('grant-required');
      }
      throw new Error(body.error ?? 'LAUNCH_DECK_INVALID');
    }
    if (!body.data.sessionOverride) {
      return undefined;
    }
    if (principal) {
      // Defense in depth: the recovered deck must sit inside the grant the
      // bearer authenticated to right now.
      if (!principalAllowsDeck(principal, body.data.deckId)) {
        await this.disconnectTrustedSession(sessionId, req).catch(() => {});
        throw new SessionRecoveryDeniedError('out-of-scope');
      }
      this.adoptGrantConnect(sessionId, req, principal, body.data);
      this.sessionBinding.setApprovedSessionOverride(sessionId, true);
      return body.data.deckId;
    }
    this.adoptLaunchConnect(sessionId, req, body.data, executionWorkspace);
    this.sessionBinding.markSessionOverrideRecovery(sessionId);
    return body.data.deckId;
  }

  /** NOT-634: answer a recovered id whose approved session deck was deleted. */
  private sendSessionDeckMissing(res: Response, message: string): void {
    res.status(409).json({
      jsonrpc: '2.0',
      error: { code: -32001, message: `SESSION_DECK_MISSING: ${message}` },
      id: null,
    });
  }

  /**
   * NOT-634: answer a grant-session recovery that must not fall back
   * (deleted approved deck, revoked/expired grant, deck outside the
   * allowlist). Returns false for any other error so the caller resolves as
   * if no override existed.
   */
  private answerRecoveryFailure(
    res: Response,
    error: unknown,
    presentedSessionId: string,
    body: unknown,
    grantId: string,
  ): boolean {
    if (error instanceof SessionDeckMissingError) {
      console.warn(
        `[agent-deck] MCP request presented pre-restart session ${presentedSessionId} ` +
          `(client ${readInitializeClientName(body) ?? 'unknown'}, grantId=${grantId}); ` +
          'its approved session deck is gone:',
        error.message,
      );
      this.sendSessionDeckMissing(res, error.message);
      return true;
    }
    if (error instanceof SessionRecoveryDeniedError) {
      console.warn(
        `[agent-deck] Grant session recovery denied (no session created): grantId=${grantId}`,
        error.reason,
      );
      if (error.reason === 'out-of-scope') {
        this.sendOutOfScope(res);
      } else {
        this.sendGrantRequired(res);
      }
      return true;
    }
    return false;
  }

  /**
   * Record a successful launch connect on the MCP session binding (shared by
   * `authenticateLaunchDeck` and NOT-634 override recovery).
   */
  private adoptLaunchConnect(
    sessionId: string,
    req: Request,
    data: NonNullable<LaunchConnectResponseBody['data']>,
    executionWorkspace: string | undefined,
  ): void {
    const existing = this.sessionBinding.getBinding(sessionId);
    const workspaceRoot =
      readWorkspaceRootHeader(req) ??
      existing.workspaceRoot ??
      (process.env.AGENT_DECK_WORKSPACE?.trim() || undefined);

    this.sessionBinding.setLaunchSession(sessionId, {
      runtimeSessionId: data.sessionId,
      deckId: data.deckId,
      workspaceRoot,
      mode: data.mode,
    });
    // Freezes presence and absence alike: a launch without workspace metadata
    // keeps returning WORKSPACE_REQUIRED for the session lifetime.
    this.sessionBinding.freezeExecutionWorkspace(sessionId, executionWorkspace);

    // Attach the opaque run-correlation id to this launch-selected session
    // (NOT-304). Adopt-once and validated inside the store: an invalid or
    // later-changed value can never affect deck, workspace, mode, or auth.
    const correlationId = readCorrelationIdHeader(req);
    if (correlationId) {
      this.sessionBinding.setCorrelationId(sessionId, correlationId);
    }
    this.adoptPlaybookPin(sessionId, req);
  }

  private async disconnectTrustedSession(sessionId: string, _req?: Request): Promise<void> {
    if (
      this.sessionBinding.isLaunchSession(sessionId) ||
      this.sessionBinding.isGrantSession(sessionId) ||
      this.sessionBinding.isAssignmentSession(sessionId)
    ) {
      try {
        await fetch(`${this.backendUrl}/api/trusted-session/mcp/disconnect-deck`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ mcpSessionId: sessionId }),
        });
      } catch {
        // best-effort cleanup
      }
    }
  }

  /**
   * Re-validate launch deck on every follow-up MCP HTTP request.
   * Fail closed with 401 for launch sessions that drop the deck header — do not
   * destroy the transport session so a correct credential on the next attempt
   * can succeed. Unassigned sessions (NOT-50) have no deck and stay open.
   * AGENT_DECK_MCP_SKIP_DECK_HEADER=1 only relaxes *missing* deck header (unit tests).
   */
  private async requireFollowUpDeckHeader(sessionId: string, req: Request, res: Response): Promise<boolean> {
    const skipDeckHeader = skipDeckHeaderAuth();

    // Unassigned sessions stay explain-only for their lifetime. A late deck header
    // must not promote them into a trusted launch session mid-flight (NOT-50).
    // NOT-597: the one promotion path is a human-approved assignment —
    // best-effort poll here so tools/list also sees the full list without
    // waiting for the next bootstrap read.
    if (this.sessionBinding.isUnassigned(sessionId)) {
      try {
        await this.tryPromoteUnassignedSession(sessionId);
      } catch {
        // Still unassigned.
      }
      if (this.sessionBinding.isUnassigned(sessionId)) {
        return true;
      }
    }

    // NOT-597: assignment sessions (promoted from unassigned) carry no
    // deck header on follow-ups — the headerless host never sends one.
    // Re-validate through the runtime lease refresh instead, best-effort:
    // an expired lease surfaces as a backend GRANT_REQUIRED on the next
    // tool call, not as an HTTP 401 here.
    if (this.sessionBinding.isAssignmentSession(sessionId)) {
      try {
        await this.refreshRuntimeSession(sessionId);
      } catch {
        // Best effort; the tool call surfaces the backend error.
      }
      const workspaceRoot = readWorkspaceRootHeader(req);
      if (workspaceRoot) {
        this.sessionBinding.setWorkspace(sessionId, workspaceRoot);
      }
      const followUpCorrelation = readCorrelationIdHeader(req);
      if (followUpCorrelation) {
        this.sessionBinding.setCorrelationId(sessionId, followUpCorrelation);
      }
      this.adoptPlaybookPin(sessionId, req);
      return true;
    }

    const launchDeck = readLaunchDeckHeader(req);
    // NOT-562: sessions bound from the folder assignment carry no deck
    // header on follow-ups either, so re-validate through the same launch
    // follow-up (runtime lease refresh) instead of demanding the header.
    // The assignment file is authoritative only at initialize: like a
    // changed deck header (NOT-108), a later use.json edit is sticky for
    // the session lifetime and takes effect when the client re-initializes
    // — a live session is never failed on file drift.
    const useManifestFollowUp =
      !launchDeck &&
      this.sessionBinding.isLaunchSession(sessionId) &&
      this.sessionBinding.isUseManifestSession(sessionId);
    // NOT-600: sessions bound from the user default deck carry no deck
    // header on follow-ups either — re-validate through the same launch
    // follow-up instead of demanding the header. The default file is
    // authoritative only at initialize: like a changed deck header, a
    // later default change is sticky for the session lifetime and takes
    // effect when the client re-initializes.
    const defaultDeckFollowUp =
      !launchDeck &&
      this.sessionBinding.isLaunchSession(sessionId) &&
      this.sessionBinding.isDefaultDeckSession(sessionId);
    // NOT-634: sessions bound by recovering an approved session deck carry
    // no deck header for it either — same launch follow-up refresh.
    const sessionOverrideFollowUp =
      !launchDeck &&
      this.sessionBinding.isLaunchSession(sessionId) &&
      this.sessionBinding.isSessionOverrideRecovery(sessionId);
    if (launchDeck || useManifestFollowUp || defaultDeckFollowUp || sessionOverrideFollowUp) {
      try {
        await this.authenticateLaunchDeck(
          sessionId,
          req,
          launchDeck ?? this.sessionBinding.getBinding(sessionId).deckId,
        );
        return true;
      } catch (error) {
        console.warn(
          '[agent-deck] Follow-up launch-deck auth failed (transport kept):',
          error instanceof Error ? error.message : error,
        );
        this.sendLaunchDeckInvalid(
          res,
          error instanceof Error ? error.message : 'LAUNCH_DECK_INVALID',
        );
        return false;
      }
    }

    if (this.sessionBinding.isLaunchSession(sessionId)) {
      this.sendDeckRequired(res);
      return false;
    }

    if (skipDeckHeader) {
      return true;
    }
    this.sendDeckRequired(res);
    return false;
  }

  private sendLaunchDeckInvalid(res: Response, message: string): void {
    res.status(401).json({
      jsonrpc: '2.0',
      error: { code: -32001, message: `LAUNCH_DECK_INVALID: ${message}` },
      id: null,
    });
  }

  /**
   * Resolve the deck a bearer-free request binds (NOT-562, shared by the
   * initialize path and NOT-569 recovery so the two resolve identically).
   * Strict precedence (NOT-600): an explicit deck header wins, else the
   * folder assignment from `<workspace>/.agent-deck/use.json`, else the
   * user default deck. Anything else is not a deck — recovery refuses it
   * and initialize takes the unassigned flow.
   *
   * NOT-604: the default is resolved whenever no launch header is present,
   * even when a folder assignment exists, so a manifest naming a deleted
   * deck falls through to the default at bind time instead of dead-ending
   * in the unassigned flow. `manifestDeckName` carries the saved display
   * name for the unassigned reply when no usable default binds.
   *
   * NOT-606: `defaultDeckName` and `defaultUnreadablePath` carry the saved
   * default display name and the unreadable-file path for the same reply,
   * so a missing or unreadable default is named when no default applied.
   */
  private resolveHeaderDeck(req: Request): {
    launchDeck: string | undefined;
    workspaceRoot: string | undefined;
    manifestDeck: string | undefined;
    manifestDeckName: string | undefined;
    defaultDeck: string | undefined;
    defaultDeckName: string | undefined;
    defaultUnreadablePath: string | undefined;
    effectiveDeck: string | undefined;
  } {
    const launchDeck = readLaunchDeckHeader(req);
    const workspaceRoot = readWorkspaceRootHeader(req);
    const manifest =
      !launchDeck && workspaceRoot ? resolveUseManifestDeck(workspaceRoot) : undefined;
    const manifestDeck = manifest?.deckId;
    const manifestDeckName = manifest?.deckName || undefined;
    const userDefault = !launchDeck ? resolveUserDefaultDeck() : undefined;
    const defaultDeck = userDefault?.deckId;
    const defaultDeckName = userDefault?.deckName || undefined;
    const defaultUnreadablePath = userDefault?.unreadablePath;
    return {
      launchDeck,
      workspaceRoot,
      manifestDeck,
      manifestDeckName,
      defaultDeck,
      defaultDeckName,
      defaultUnreadablePath,
      effectiveDeck: launchDeck ?? manifestDeck ?? defaultDeck,
    };
  }

  /**
   * NOT-318: initialize with a bearer grant. Authenticates before
   * advertising any `mcp-session-id`: failure answers the uniform 401
   * with no transport or session record created. Success binds the fresh
   * session to the grant-constrained deck (absent header → default;
   * out-of-grant header → 403, no session).
   */
  private async handleGrantInitialize(
    req: Request,
    res: Response,
    bearer: string,
    /** NOT-634: the pre-restart session id the initialize presented, if any. */
    presentedSessionId?: string,
  ): Promise<void> {
    const principal = this.authenticateGrant(bearer);
    if (!principal) {
      const presented = parseGrantToken(bearer);
      console.warn(
        '[agent-deck] Grant initialize auth failed (no session created):',
        `grantId=${presented?.grantId ?? 'none'}`,
      );
      this.sendGrantRequired(res);
      return;
    }
    // NOT-1284: the worker surface is runner-grants only. A legacy agent
    // grant authenticates fine on the owner loopback but is wrong-scope
    // here — same uniform 401, no session, no backend deck connect.
    if (this.isWorkerListener && principal.grantKind !== RUNNER_GRANT_KIND) {
      console.warn(
        '[agent-deck] Worker listener rejected non-runner grant (no session created):',
        `grantId=${principal.grantId}`,
      );
      this.sendGrantRequired(res);
      return;
    }
    // NOT-1284: the worker surface never recovers a presented pre-restart
    // id — no override lookup, no lineage aliasing. The stale id is
    // ignored and the session below is minted fresh from the grant.
    const effectivePresentedSessionId = this.isWorkerListener ? undefined : presentedSessionId;
    if (this.isWorkerListener && presentedSessionId) {
      console.warn(
        '[agent-deck] Worker listener ignored presented pre-restart session id (no recovery):',
        `grantId=${principal.grantId}`,
      );
    }
    // NOT-634: only after the bearer authenticated, a presented pre-restart
    // id owned by this same grant recovers its approved session deck ahead
    // of the deck header / grant default. The backend re-checks the grant's
    // current state and allowlist; denials are answered, never fallen back.
    if (effectivePresentedSessionId) {
      const presentedSessionId = effectivePresentedSessionId;
      const recoveredSessionId = randomUUID();
      let recoveredDeck: string | undefined;
      try {
        recoveredDeck = await this.bindRecoveredSessionOverride(
          recoveredSessionId,
          req,
          presentedSessionId,
          principal,
        );
      } catch (error) {
        this.sessionBinding.clearSession(recoveredSessionId);
        if (this.answerRecoveryFailure(res, error, presentedSessionId, req.body, principal.grantId)) {
          return;
        }
        // Any other failure: resolve as an initialize without an override.
      }
      if (recoveredDeck) {
        console.warn(
          `[agent-deck] MCP initialize presented pre-restart session ${presentedSessionId} ` +
            `(client ${readInitializeClientName(req.body) ?? 'unknown'}, grantId=${principal.grantId}); ` +
            `recovered approved session deck ${recoveredDeck} as ${recoveredSessionId}.`,
        );
        this.getAuditStore()?.append({
          actor: principal.grantId as AuditActor,
          event: 'grant.used',
          targetId: auditDeckTarget(recoveredDeck),
          outcome: 'succeeded',
          reasonCode: null,
        });
        await this.establishTransportSession(req, res, recoveredSessionId);
        return;
      }
    }
    const deckId = resolveGrantDeck(principal, readLaunchDeckHeader(req));
    if (!deckId) {
      this.getAuditStore()?.append({
        actor: principal.grantId as AuditActor,
        event: 'deck.selection_denied',
        targetId: auditDeckTarget(readLaunchDeckHeader(req)!),
        outcome: 'denied',
        reasonCode: 'resource_out_of_scope',
      });
      console.warn(
        '[agent-deck] Grant initialize deck denied (no session created):',
        `grantId=${principal.grantId}`,
      );
      this.sendOutOfScope(res);
      return;
    }
    // NOT-1268: a runner grant presented with a workspace outside its
    // binding never reaches deck connect — no backend session is created.
    const presentedWorkspace = readWorkspaceRootHeader(req);
    if (principal.workspaceRoot && presentedWorkspace && presentedWorkspace !== principal.workspaceRoot) {
      this.getAuditStore()?.append({
        actor: principal.grantId as AuditActor,
        event: 'deck.selection_denied',
        targetId: auditDeckTarget(deckId),
        outcome: 'denied',
        reasonCode: 'workspace_mismatch',
      });
      console.warn(
        '[agent-deck] Grant initialize workspace denied (no session created):',
        `grantId=${principal.grantId}`,
      );
      this.sendOutOfScope(res);
      return;
    }
    const sessionId = randomUUID();
    try {
      await this.authenticateGrantDeck(sessionId, req, principal, deckId, effectivePresentedSessionId);
    } catch (error) {
      console.warn(
        '[agent-deck] Grant deck bind failed before MCP init (no session created):',
        `grantId=${principal.grantId}`,
        error instanceof Error ? error.message : error,
      );
      this.sessionBinding.clearSession(sessionId);
      this.sendGrantRequired(res);
      return;
    }
    this.getAuditStore()?.append({
      actor: principal.grantId as AuditActor,
      event: 'grant.used',
      targetId: auditDeckTarget(deckId),
      outcome: 'succeeded',
      reasonCode: null,
    });
    await this.establishTransportSession(req, res, sessionId);
  }

  /**
   * Serve one follow-up request on a live session. `presentedSessionId` is
   * the id the client sent when it differs from the live session id (a
   * NOT-569 recovery alias): the headers are translated so the transport
   * validates and answers under the live id while the client keeps seeing
   * the id it sent.
   */
  private async serveFollowUp(
    sessionId: string,
    req: Request,
    res: Response,
    presentedSessionId?: string,
  ): Promise<void> {
    // NOT-959: the whole follow-up is in flight — authentication awaits the
    // backend, and a sweep at either TTL boundary must not expire the
    // session underneath a request that is already being processed.
    await this.withInFlightRequest(sessionId, () =>
      this.serveFollowUpInFlight(sessionId, req, res, presentedSessionId),
    );
  }

  private async serveFollowUpInFlight(
    sessionId: string,
    req: Request,
    res: Response,
    presentedSessionId?: string,
  ): Promise<void> {
    // NOT-669: worker identity adopts (and a bad token 401s) before any
    // grant/launch check, on every follow-up — grant sessions included, so
    // a worker token can never be laundered through another auth path.
    if (!this.adoptWorkerSession(sessionId, req, res)) {
      return;
    }
    // Grant-bound sessions revalidate the bearer on every request and
    // never take the trust-the-header launch path: a forged deck header
    // is denied by the grant allowlist, not trusted into a new deck.
    if (this.sessionBinding.isGrantSession(sessionId)) {
      if (!(await this.requireGrantFollowUp(sessionId, req, res))) {
        return;
      }
    } else {
      // Hosted mode has no bearer-free sessions; a non-grant session id
      // is unusable there — fail closed before touching the transport.
      if (isBearerGrantRequired()) {
        this.sendGrantRequired(res);
        return;
      }
      if (!(await this.requireFollowUpDeckHeader(sessionId, req, res))) {
        return;
      }
    }
    // The auth above awaits, so re-check: the sweep skips in-flight
    // sessions, but a transport close (or shutdown) may still have ended it,
    // and answering on a dead transport would hang.
    const live = this.sessions.get(sessionId);
    if (!live) {
      this.sendSessionNotFound(presentedSessionId ?? sessionId, res);
      return;
    }
    this.noteClientActivity(sessionId, req);
    this.touchLiveDisplay(sessionId);
    if (presentedSessionId && presentedSessionId !== sessionId) {
      await this.withPresentedSessionId(sessionId, presentedSessionId, req, res, () =>
        this.handleTransportPost(sessionId, req, res),
      );
    } else {
      await this.handleTransportPost(sessionId, req, res);
    }
  }

  /**
   * NOT-569: run `serve` with the wire session id translated. The request
   * header is rewritten to the live id so the transport's own session
   * validation passes, and every response header write is translated back
   * so the client keeps seeing the id it sent. Both `setHeader` and
   * `writeHead` are covered — the Hono Node adapter answers JSON
   * responses through `writeHead` — and `rawHeaders` is translated too,
   * because that same adapter rebuilds the request headers from the raw
   * pairs without ever reading the parsed `headers` object: without the
   * raw rewrite the transport validates the stale id and answers 404.
   */
  private async withPresentedSessionId<T>(
    liveSessionId: string,
    presentedSessionId: string,
    req: Request,
    res: Response,
    serve: () => Promise<T>,
  ): Promise<T> {
    const headerKey = 'mcp-session-id';
    const previousHeader = req.headers[headerKey];
    req.headers[headerKey] = liveSessionId;
    // The Hono Node adapter (@hono/node-server, inside the SDK Express
    // wrapper) rebuilds the request headers from `rawHeaders`, never
    // reading the parsed `headers` object — translate the raw pairs too,
    // or the transport validates the stale id and answers its own 404.
    const previousRawHeaders = req.rawHeaders;
    if (Array.isArray(previousRawHeaders)) {
      const translated = previousRawHeaders.slice();
      for (let index = 0; index + 1 < translated.length; index += 2) {
        if (translated[index].toLowerCase() === headerKey) {
          translated[index + 1] = liveSessionId;
        }
      }
      req.rawHeaders = translated;
    }
    const resRecord = res as unknown as {
      setHeader: Response['setHeader'];
      writeHead: Response['writeHead'];
    };
    // Pristine refs for an exact restore; bound copies for calling through.
    const pristineSetHeader = resRecord.setHeader;
    const pristineWriteHead = resRecord.writeHead;
    const originalSetHeader = pristineSetHeader.bind(res);
    const originalWriteHead = pristineWriteHead.bind(res);
    resRecord.setHeader = ((name: string, value: number | string | string[]) => {
      if (typeof name === 'string' && name.toLowerCase() === headerKey && value === liveSessionId) {
        return originalSetHeader(name, presentedSessionId);
      }
      return originalSetHeader(name, value);
    }) as Response['setHeader'];
    resRecord.writeHead = ((...args: unknown[]) => {
      // writeHead(status[, statusMessage][, headers]) — translate a headers
      // object in the trailing position without mutating the caller's copy.
      const last = args[args.length - 1];
      if (last && typeof last === 'object' && !Array.isArray(last)) {
        const headers = last as Record<string, unknown>;
        const translated = { ...headers };
        for (const key of Object.keys(translated)) {
          if (key.toLowerCase() === headerKey && translated[key] === liveSessionId) {
            translated[key] = presentedSessionId;
          }
        }
        args[args.length - 1] = translated;
      }
      return (originalWriteHead as (...callArgs: unknown[]) => unknown)(...args);
    }) as Response['writeHead'];
    try {
      return await serve();
    } finally {
      if (previousHeader === undefined) {
        delete req.headers[headerKey];
      } else {
        req.headers[headerKey] = previousHeader;
      }
      if (Array.isArray(previousRawHeaders)) {
        req.rawHeaders = previousRawHeaders;
      }
      resRecord.setHeader = pristineSetHeader;
      resRecord.writeHead = pristineWriteHead;
    }
  }

  private async handleMcpPost(req: Request, res: Response): Promise<void> {
    const sessionIdHeader = this.getSessionIdHeader(req);
    const bearerRequired = isBearerGrantRequired();

    // NOT-1284: the worker surface rejects standing-admin headers before
    // any session lookup, creation, or backend call.
    if (this.rejectWorkerStandingAdmin(req, res)) {
      return;
    }

    // Direct hit, or a NOT-569 recovery alias from a stale pre-restart id.
    // An alias pointing at a dead session is dropped so the request below
    // re-recovers from headers instead of sticking to it. NOT-1284: the
    // worker surface never serves stale ids through an alias.
    if (sessionIdHeader && this.sessions.has(sessionIdHeader)) {
      await this.serveFollowUp(sessionIdHeader, req, res);
      return;
    }
    if (sessionIdHeader && !this.isWorkerListener) {
      // NOT-634: only an alias the request's own principal installed.
      const aliased = this.lookupRecoveryAlias(req, sessionIdHeader);
      if (aliased) {
        await this.serveFollowUp(aliased, req, res, sessionIdHeader);
        return;
      }
    }

    const body = req.body;
    const isInit =
      body &&
      typeof body === 'object' &&
      (isInitializeRequest(body) ||
        (Array.isArray(body) && body.some((message) => isInitializeRequest(message))));

    if (isInit && (process.env.AGENT_DECK_HOSTED_MODE === '1' || this.isWorkerListener)) {
      const principal = this.authenticateGrant(readBearerToken(req));
      const clientKey = principal
        ? `grant:${principal.grantId}`
        : `ip:${req.socket.remoteAddress ?? 'unknown'}`;
      const rate = this.initializeLimiter.consume(clientKey, MCP_INITIALIZE_RATE_LIMIT);
      if (!rate.allowed) {
        res.set('Retry-After', String(rate.retryAfterSeconds));
        res.status(429).json({
          jsonrpc: '2.0',
          error: { code: -32000, message: 'Too many initialize requests' },
          id: null,
        });
        return;
      }
    }

    // NOT-669: an initialize carrying a worker token verifies it before any
    // backend call — an invalid or expired token is rejected with 401 and
    // no runtime session is created. Adoption onto the fresh session id
    // happens in `establishTransportSession`.
    if (isInit) {
      const token = readRunTokenHeader(req);
      if (token) {
        const verified = this.verifyRunToken(token);
        if (!verified.ok) {
          console.warn('[agent-deck] Worker token rejected before MCP init (no session created).');
          this.sendRunTokenInvalid(res, verified.reason);
          return;
        }
      }
    }

    if (!isInit) {
      // NOT-1284: the worker surface runs its runner-grant gate before
      // session existence too — bearerless, legacy, expired, revoked, and
      // forged presentations get the uniform 401, never a 404 oracle.
      if (this.isWorkerListener && !this.authenticateWorkerPrincipal(req)) {
        this.sendGrantRequired(res);
        return;
      }
      // Hosted endpoints run the bearer-grant gate before session
      // existence: an unauthenticated prober gets 401, never the NOT-101
      // 404 body (which echoes the session id plus instance metadata).
      if (bearerRequired && !this.authenticateGrant(readBearerToken(req))) {
        this.sendGrantRequired(res);
        return;
      }
      // A session id we don't know is a restart, not a malformed request — 404 so
      // the client re-initializes. An initialize carrying a stale id falls through
      // and gets a fresh session, which is exactly the recovery we want.
      //
      // NOT-569: before the 404, a bearer-free request whose headers rebind
      // the deck gets one narrow exception — hosts that never re-initialize
      // (observed: Cursor, Muse) are served on a recovered session instead.
      // Anything recovery refuses keeps the NOT-101 404 below.
      if (sessionIdHeader) {
        if (await this.tryRecoverStaleSession(req, res, sessionIdHeader)) {
          return;
        }
        this.sendSessionNotFound(sessionIdHeader, res);
        return;
      }
      res.status(400).json({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Bad Request: No valid session ID provided' },
        id: null,
      });
      return;
    }

    // A presented bearer always resolves as a remote grant — even in local
    // mode — while loopback launcher connections without one keep the
    // existing deck-header path with zero config change.
    // NOT-1284: the worker surface ignores any presented session id on
    // initialize — it never reaches grant recovery or lineage aliasing;
    // a valid runner grant mints a fresh session instead.
    const presentedSessionIdForInit =
      sessionIdHeader && !this.isWorkerListener && !this.genericRecoveryBlocked(sessionIdHeader)
        ? sessionIdHeader
        : undefined;
    const presentedBearer = readBearerToken(req);
    if (presentedBearer) {
      await this.handleGrantInitialize(req, res, presentedBearer, presentedSessionIdForInit);
      return;
    }
    // NOT-1284: the worker surface has no bearer-free initialize — a
    // deck-ID-only, workspace-only, or run-token-only presentation is
    // denied here before any session record exists.
    if (this.isWorkerListener) {
      this.sendGrantRequired(res);
      return;
    }
    if (bearerRequired) {
      this.sendGrantRequired(res);
      return;
    }

    // NOT-634: an initialize presenting a pre-restart session id first
    // recovers that id's approved session deck, ahead of header → folder
    // pin → default deck. Without an approved deck it resolves exactly as
    // before (the fresh id is still aliased to the presented lineage).
    // An initialize without a session id never reaches this branch.
    const presentedSessionId = presentedSessionIdForInit;
    if (presentedSessionId) {
      const recoveredSessionId = randomUUID();
      let recoveredDeck: string | undefined;
      try {
        recoveredDeck = await this.bindRecoveredSessionOverride(
          recoveredSessionId,
          req,
          presentedSessionId,
        );
      } catch (error) {
        this.sessionBinding.clearSession(recoveredSessionId);
        if (error instanceof SessionDeckMissingError) {
          console.warn(
            `[agent-deck] MCP initialize presented pre-restart session ${presentedSessionId} ` +
              `(client ${readInitializeClientName(body) ?? 'unknown'}); its approved session deck is gone:`,
            error.message,
          );
          this.sendSessionDeckMissing(res, error.message);
          return;
        }
        // Any other failure: resolve as an initialize without an override.
      }
      if (recoveredDeck) {
        console.warn(
          `[agent-deck] MCP initialize presented pre-restart session ${presentedSessionId} ` +
            `(client ${readInitializeClientName(body) ?? 'unknown'}); recovered approved session deck ` +
            `${recoveredDeck} as ${recoveredSessionId}.`,
        );
        await this.establishTransportSession(req, res, recoveredSessionId);
        return;
      }
      console.warn(
        `[agent-deck] MCP initialize presented pre-restart session ${presentedSessionId} ` +
          `(client ${readInitializeClientName(body) ?? 'unknown'}); no approved session deck — ` +
          'resolving from deck header, folder pin, or default deck.',
      );
    }

    // NOT-562: workspace-header-only hosts (pure MCP, no launcher) resolve
    // the deck from the folder assignment. An explicit deck header still
    // wins; the manifest is consulted only when it is absent. NOT-600 adds
    // the user default deck as the last resort. Shared with NOT-569
    // recovery so both paths resolve identically.
    const {
      launchDeck,
      workspaceRoot,
      manifestDeck,
      manifestDeckName,
      defaultDeck,
      defaultDeckName,
      defaultUnreadablePath,
      effectiveDeck,
    } = this.resolveHeaderDeck(req);
    const skipDeckHeader = skipDeckHeaderAuth();
    const unassigned = !effectiveDeck && !skipDeckHeader;

    // Authenticate before advertising mcp-session-id.
    const sessionId = randomUUID();
    if (effectiveDeck) {
      try {
        await this.authenticateLaunchDeck(sessionId, req, effectiveDeck, presentedSessionId);
        if (manifestDeck && !launchDeck && effectiveDeck === manifestDeck) {
          this.sessionBinding.markUseManifestSession(sessionId);
        } else if (defaultDeck && !launchDeck && effectiveDeck === defaultDeck) {
          this.sessionBinding.markDefaultDeckSession(sessionId);
        } else if (launchDeck && effectiveDeck === launchDeck) {
          // NOT-959: only an explicit deck header makes the binding
          // rebuildable from the request alone.
          this.sessionBinding.captureHeaderRebind(sessionId);
        }
      } catch (error) {
        // NOT-604: a manifest naming a deleted deck falls through to the
        // user default deck — the session resolves as if the folder had no
        // assignment. Only when the default is absent, identical, or also
        // fails to bind does the session degrade to unassigned (naming the
        // missing deck). NOT-562: the assignment is an opportunistic hint,
        // not a credential, so a bind failure never errors. NOT-600: a
        // dangling user default degrades the same way; the file is left in
        // place and revalidated on every initialize. NOT-606: the unassigned
        // reply also names the missing or unreadable default when that is
        // the reason no default applied. The header path below keeps its
        // fail-closed 401.
        const canFallThroughToDefault =
          manifestDeck && !launchDeck && defaultDeck && defaultDeck !== manifestDeck;
        if (canFallThroughToDefault) {
          try {
            await this.authenticateLaunchDeck(sessionId, req, defaultDeck, presentedSessionId);
            this.sessionBinding.markDefaultDeckSession(sessionId);
          } catch {
            this.sessionBinding.markUnassigned(sessionId);
            if (workspaceRoot) {
              this.sessionBinding.setWorkspace(sessionId, workspaceRoot);
            }
            this.sessionBinding.setUnassignedMissingDeckName(sessionId, manifestDeckName);
            if (defaultDeckName) {
              this.sessionBinding.setUnassignedDefaultDeckIssue(sessionId, {
                kind: 'missing',
                deckName: defaultDeckName,
              });
            }
          }
        } else if ((manifestDeck || defaultDeck) && !launchDeck) {
          this.sessionBinding.markUnassigned(sessionId);
          if (workspaceRoot) {
            this.sessionBinding.setWorkspace(sessionId, workspaceRoot);
          }
          if (manifestDeck) {
            this.sessionBinding.setUnassignedMissingDeckName(sessionId, manifestDeckName);
            if (defaultUnreadablePath) {
              this.sessionBinding.setUnassignedDefaultDeckIssue(sessionId, {
                kind: 'unreadable',
                path: defaultUnreadablePath,
              });
            }
          } else if (defaultDeckName) {
            this.sessionBinding.setUnassignedDefaultDeckIssue(sessionId, {
              kind: 'missing',
              deckName: defaultDeckName,
            });
          }
        } else {
          this.getAuditStore()?.append({
            actor: 'local-launch',
            event: 'deck.selection_denied',
            targetId: auditDeckTarget(launchDeck!),
            outcome: 'denied',
            reasonCode: 'resource_out_of_scope',
          });
          console.warn(
            '[agent-deck] Launch-deck auth failed before MCP init:',
            error instanceof Error ? error.message : error,
          );
          this.sendLaunchDeckInvalid(
            res,
            error instanceof Error ? error.message : 'LAUNCH_DECK_INVALID',
          );
          return;
        }
      }
    } else if (unassigned) {
      this.sessionBinding.markUnassigned(sessionId);
      if (workspaceRoot) {
        this.sessionBinding.setWorkspace(sessionId, workspaceRoot);
      }
      // NOT-606: no deck resolved at all, but a default-deck.json exists
      // that cannot be used — name it instead of behaving as if no default
      // was ever set. With no default file the plain message is unchanged.
      if (defaultUnreadablePath) {
        this.sessionBinding.setUnassignedDefaultDeckIssue(sessionId, {
          kind: 'unreadable',
          path: defaultUnreadablePath,
        });
      }
    }

    await this.establishTransportSession(req, res, sessionId);
  }

  /**
   * NOT-569: narrow exception to the NOT-101 404 rule. In local
   * (non-hosted, bearer-free) mode only, a non-initialize request that
   * carries an unknown session id plus headers resolving to a deck exactly
   * as an initialize would is served on a fresh recovered session instead
   * of answered 404 — for hosts that never re-initialize (observed:
   * Cursor, Muse). Returns whether the request was served; anything
   * refused (no deck-resolving header, unresolvable workspace, an id this
   * process closed itself, any bearer/hosted/grant request, a bind or
   * handshake failure) keeps the NOT-101 404 at the call site.
   *
   * Recovery mints a fresh transport session for the deck, remembers a
   * bounded stale → live alias, performs the MCP initialize handshake on
   * the host's behalf, and serves the request with the wire id translated
   * back to the id the client sent — the client needs no change, and
   * later requests on the same stale id serve from the alias. A bind
   * failure answers 404, never a new 401 surface on follow-up requests.
   */
  private async tryRecoverStaleSession(
    req: Request,
    res: Response,
    staleSessionId: string,
  ): Promise<boolean> {
    // NOT-1284: the worker surface never resurrects a stale session from
    // headers — an unknown id keeps the restart 404 and the runner
    // re-initializes with its bearer to mint a fresh session.
    if (this.isWorkerListener) {
      return false;
    }
    // NOT-959: an id this process idle-expired is rebuilt only onto the
    // exact header binding it had. Any other id this process closed stays
    // closed, so a client DELETE is never resurrected.
    const idleExpired = this.idleExpiredRebinds.get(staleSessionId);
    if (!idleExpired && this.genericRecoveryBlocked(staleSessionId)) {
      return false;
    }
    // NOT-959: refuse a mismatched deck/workspace before binding anything.
    if (idleExpired && !this.idleExpiredHeadersMatch(req, staleSessionId)) {
      return false;
    }
    // Bearer / hosted requests: header-based recovery stays local
    // bearer-free only (grant clients re-initialize). NOT-634 adds one
    // narrow case — an authenticated grant whose presented id carries an
    // approved session deck owned by that same grant.
    const bearer = readBearerToken(req);
    if (bearer || isBearerGrantRequired()) {
      const principal = this.authenticateGrant(bearer);
      if (!principal) {
        return false;
      }
      return this.tryRecoverGrantSessionOverride(req, res, staleSessionId, principal);
    }

    const freshSessionId = randomUUID();
    // NOT-634: the presented id's approved session deck wins over header →
    // folder pin → default deck. A deleted approved deck is answered
    // explicitly (served, so the call site does not 404 into a silent
    // fallback); any other lookup failure resolves from headers as before.
    let overrideDeck: string | undefined;
    try {
      overrideDeck = await this.bindRecoveredSessionOverride(freshSessionId, req, staleSessionId);
    } catch (error) {
      this.sessionBinding.clearSession(freshSessionId);
      if (error instanceof SessionDeckMissingError) {
        if (!this.staleSessionsById.get(staleSessionId)?.recovered) {
          console.warn(
            `[agent-deck] MCP session ${staleSessionId} presented after restart; its approved session deck is gone:`,
            error.message,
          );
        }
        this.sendSessionDeckMissing(res, error.message);
        return true;
      }
    }

    let recoveredDeck: string;
    if (overrideDeck) {
      recoveredDeck = overrideDeck;
    } else {
      const { launchDeck, manifestDeck, defaultDeck, effectiveDeck } = this.resolveHeaderDeck(req);
      if (!effectiveDeck) {
        return false;
      }
      // NOT-959: an idle-expired id needs the same explicit deck header it
      // was bound from. A folder pin, the user default, or another deck
      // header would silently move the client, so it gets a 404 instead.
      if (idleExpired && launchDeck !== idleExpired.deckId) {
        return false;
      }
      // A racing recovery may have installed an alias while headers resolved.
      if (await this.serveFromRecoveryAlias(req, res, staleSessionId)) {
        return true;
      }

      recoveredDeck = effectiveDeck;
      try {
        await this.authenticateLaunchDeck(freshSessionId, req, effectiveDeck, staleSessionId);
        if (manifestDeck && !launchDeck && effectiveDeck === manifestDeck) {
          this.sessionBinding.markUseManifestSession(freshSessionId);
        } else if (defaultDeck && !launchDeck && effectiveDeck === defaultDeck) {
          this.sessionBinding.markDefaultDeckSession(freshSessionId);
        } else if (launchDeck && effectiveDeck === launchDeck) {
          const rebuilt = this.sessionBinding.captureHeaderRebind(freshSessionId);
          // NOT-959: the rebuilt binding must equal the expired one (deck
          // and workspace), or the request never reaches the new session.
          if (
            idleExpired &&
            (!rebuilt ||
              this.sessionBinding.isSessionOverrideRecovery(freshSessionId) ||
              rebuilt.deckId !== idleExpired.deckId ||
              rebuilt.workspaceRoot !== idleExpired.workspaceRoot)
          ) {
            await this.disconnectTrustedSession(freshSessionId, req).catch(() => {});
            this.sessionBinding.clearSession(freshSessionId);
            return false;
          }
        }
      } catch {
        if (idleExpired) {
          // NOT-959: no NOT-604 default-deck fall-through for an expired id.
          this.sessionBinding.clearSession(freshSessionId);
          return false;
        }
        // NOT-604: like initialize, a manifest naming a deleted deck falls
        // through to the user default deck before recovery gives up.
        const canFallThroughToDefault =
          manifestDeck && !launchDeck && defaultDeck && defaultDeck !== manifestDeck;
        if (!canFallThroughToDefault) {
          // Opportunistic: a bind failure falls back to the NOT-101 404 the
          // call site answers — silently, so a retrying host cannot spam one
          // line per request (the 404 path logs first-seen ids already).
          this.sessionBinding.clearSession(freshSessionId);
          return false;
        }
        try {
          await this.authenticateLaunchDeck(freshSessionId, req, defaultDeck, staleSessionId);
          this.sessionBinding.markDefaultDeckSession(freshSessionId);
          recoveredDeck = defaultDeck;
        } catch {
          this.sessionBinding.clearSession(freshSessionId);
          return false;
        }
      }
    }
    const recoveredFrom = this.sessionBinding.isSessionOverrideRecovery(freshSessionId)
      ? 'its approved session deck'
      : 'headers';
    return this.installRecoveredSession(
      req,
      res,
      staleSessionId,
      freshSessionId,
      recoveredDeck,
      recoveredFrom,
      idleExpired ? 'idle-expiry' : 'restart',
    );
  }

  /**
   * NOT-634: stale follow-up from an authenticated bearer grant. Recovers
   * only an approved session deck owned by the same grant (the backend
   * re-checks the grant's current state and allowlist); anything else keeps
   * the restart 404 — grant clients re-initialize as before. A deleted
   * deck, revoked grant, or out-of-allowlist deck is answered explicitly.
   */
  private async tryRecoverGrantSessionOverride(
    req: Request,
    res: Response,
    staleSessionId: string,
    principal: GrantPrincipal,
  ): Promise<boolean> {
    if (await this.serveFromRecoveryAlias(req, res, staleSessionId)) {
      return true;
    }
    const freshSessionId = randomUUID();
    let recoveredDeck: string | undefined;
    try {
      recoveredDeck = await this.bindRecoveredSessionOverride(
        freshSessionId,
        req,
        staleSessionId,
        principal,
      );
    } catch (error) {
      this.sessionBinding.clearSession(freshSessionId);
      return this.answerRecoveryFailure(res, error, staleSessionId, undefined, principal.grantId);
    }
    if (!recoveredDeck) {
      this.sessionBinding.clearSession(freshSessionId);
      return false;
    }
    return this.installRecoveredSession(
      req,
      res,
      staleSessionId,
      freshSessionId,
      recoveredDeck,
      `its approved session deck (grantId=${principal.grantId})`,
    );
  }

  /**
   * Shared NOT-569 tail: given a fresh session already bound (launch or
   * grant), mint its transport, perform the handshake on the host's
   * behalf, install the stale → fresh alias, and serve the request.
   */
  private async installRecoveredSession(
    req: Request,
    res: Response,
    staleSessionId: string,
    freshSessionId: string,
    recoveredDeck: string,
    recoveredFrom: string,
    /** NOT-959: why the presented id is unknown — a restart, or this process's idle sweep. */
    cause: 'restart' | 'idle-expiry' = 'restart',
  ): Promise<boolean> {
    // Adopt a concurrent winner instead of minting a second session.
    if (await this.serveFromRecoveryAlias(req, res, staleSessionId)) {
      await this.disconnectTrustedSession(freshSessionId, req);
      this.sessionBinding.clearSession(freshSessionId);
      return true;
    }

    const server = await this.createMcpServer(freshSessionId);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => freshSessionId,
      enableJsonResponse: true,
      onsessioninitialized: (initializedSessionId) => {
        this.sessions.set(initializedSessionId, { transport, server });
      },
    });
    transport.onclose = () => {
      const closedSessionId = transport.sessionId;
      if (closedSessionId) {
        void this.startCleanupSession(closedSessionId, { closeTransport: false });
      }
    };
    try {
      await server.connect(transport);
      await this.performRecoveryHandshake(transport, req);
    } catch {
      this.sessions.delete(freshSessionId);
      await this.disconnectTrustedSession(freshSessionId, req);
      this.sessionBinding.clearSession(freshSessionId);
      return false;
    }
    if (!this.sessions.has(freshSessionId)) {
      this.sessions.set(freshSessionId, { transport, server });
    }

    // Atomic install: a concurrent recovery may have won during the
    // handshake above — the check and the set below run with no await
    // between them, so exactly one winner installs the alias.
    // Only a winner of this same principal is adopted (NOT-634).
    if (cause === 'idle-expiry' && !this.idleExpiredRebinds.has(staleSessionId)) {
      // NOT-959: the client DELETEd this id while the rebuild handshook.
      await this.startCleanupSession(freshSessionId, { closeTransport: true });
      return false;
    }
    const lateWinner = this.lookupRecoveryAlias(req, staleSessionId);
    if (lateWinner) {
      await this.startCleanupSession(freshSessionId, { closeTransport: true });
      await this.serveFollowUp(lateWinner, req, res, staleSessionId);
      return true;
    }
    // A pre-restart wire id has no verified original header binding.
    if (cause !== 'idle-expiry') this.shortTtlProtectedSessions.add(freshSessionId);
    this.rememberRecoveryAlias(req, staleSessionId, freshSessionId);
    if (cause === 'idle-expiry') {
      // NOT-959: not a restart — keep the stale-session tally out of it.
      // Info-level: expected for every returning one-shot launch session.
      console.log(
        `[agent-deck] MCP session ${staleSessionId} returned after idle expiry; rebound from ${recoveredFrom} ` +
          `as ${freshSessionId} (deck ${recoveredDeck}).`,
      );
    } else {
      this.markStaleSessionRecoveredById(staleSessionId);
      // One line per recovered session id, not per request — the host keeps
      // sending the stale id on every later call.
      console.warn(
        `[agent-deck] MCP session ${staleSessionId} recovered from ${recoveredFrom} as ${freshSessionId} ` +
          `(deck ${recoveredDeck}); the client never re-initialized after the restart.`,
      );
    }
    // NOT-513: adopt the host-side session id before the first live-display
    // register, so the entry carries it from the start.
    this.adoptHostSessionId(freshSessionId, req);
    if (!this.sessionBinding.isUnassigned(freshSessionId)) {
      void this.registerLiveDisplay(freshSessionId).catch(() => {});
    }
    await this.serveFollowUp(freshSessionId, req, res, staleSessionId);
    return true;
  }

  /**
   * NOT-569: serve one request from an installed recovery alias. Returns
   * whether an alias served the request; a dead alias is dropped so the
   * caller re-recovers from headers instead of sticking to it.
   */
  private async serveFromRecoveryAlias(
    req: Request,
    res: Response,
    staleSessionId: string,
  ): Promise<boolean> {
    const aliased = this.lookupRecoveryAlias(req, staleSessionId);
    if (!aliased) {
      return false;
    }
    await this.serveFollowUp(aliased, req, res, staleSessionId);
    return true;
  }

  /**
   * NOT-569: perform the MCP initialize handshake on the host's behalf so
   * the recovered transport is initialized before it serves the request.
   * The host's original handshake died with the previous process, so the
   * client identity is synthetic and marked as such (`agent-deck-recovery`
   * with empty capabilities — form elicitation degrades to the browser
   * fallback on recovered sessions); the protocol version reuses the
   * client's when it sent one. Runs entirely in memory — the host never
   * sees this exchange.
   */
  private async performRecoveryHandshake(
    transport: StreamableHTTPServerTransport,
    req: Request,
  ): Promise<void> {
    const webTransport = (
      transport as unknown as {
        _webStandardTransport: {
          handleRequest: (
            request: globalThis.Request,
            opts?: { parsedBody?: unknown },
          ) => Promise<globalThis.Response>;
        };
      }
    )._webStandardTransport;
    const requestedVersion = req.headers['mcp-protocol-version'];
    const protocolVersion =
      typeof requestedVersion === 'string' && requestedVersion.trim()
        ? requestedVersion.trim()
        : LATEST_PROTOCOL_VERSION;
    const initializeBody = {
      jsonrpc: '2.0',
      id: 'agent-deck-recovery',
      method: 'initialize',
      params: {
        protocolVersion,
        capabilities: {},
        clientInfo: { name: 'agent-deck-recovery', version: '0.0.0' },
      },
    };
    const initializeResponse = await webTransport.handleRequest(
      new globalThis.Request('http://127.0.0.1/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify(initializeBody),
      }),
      { parsedBody: initializeBody },
    );
    await initializeResponse.arrayBuffer();
    if (!initializeResponse.ok || !transport.sessionId) {
      throw new Error(`recovery handshake failed (status ${initializeResponse.status})`);
    }
    const initializedBody = { jsonrpc: '2.0', method: 'notifications/initialized' };
    const initializedResponse = await webTransport.handleRequest(
      new globalThis.Request('http://127.0.0.1/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-session-id': transport.sessionId,
        },
        body: JSON.stringify(initializedBody),
      }),
      { parsedBody: initializedBody },
    );
    await initializedResponse.arrayBuffer();
  }

  /**
   * Shared transport handshake tail: create the per-session MCP server,
   * connect the streamable transport, and register the live session. Runs
   * only after the session is authenticated and bound (launch, grant, or
   * unassigned) — never before.
   */
  private async establishTransportSession(req: Request, res: Response, sessionId: string): Promise<void> {
    // NOT-669: bind a verified worker identity before the transport exists,
    // so the session is a worker session from its first tool call. A bad
    // token answers 401 with no session, like the deck-auth failures above.
    if (!this.adoptWorkerSession(sessionId, req, res)) {
      await this.disconnectTrustedSession(sessionId, req).catch(() => {});
      this.sessionBinding.clearSession(sessionId);
      return;
    }
    const body = req.body;
    const server = await this.createMcpServer(sessionId);
    let sessionEntry: McpSession | undefined;

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => sessionId,
      enableJsonResponse: true,
      onsessioninitialized: (initializedSessionId) => {
        sessionEntry = { transport, server };
        this.sessions.set(initializedSessionId, sessionEntry);
        // Until real-client 404 recovery is verified, protect interactive
        // hosts even when a launcher supplied an explicit deck header.
        if (/claude|codex|cursor|muse/i.test(readInitializeClientName(body) ?? '')) {
          this.shortTtlProtectedSessions.add(initializedSessionId);
        }
      },
    });

    transport.onclose = () => {
      const closedSessionId = transport.sessionId;
      if (closedSessionId) {
        // NOT-191: every close funnels through the unified cleanup — the
        // transport/server entry, trusted runtime session, binding, badge,
        // touch, activity, and live-display row all go together. A sweep or
        // deferred close already running for this id is joined, not doubled.
        void this.startCleanupSession(closedSessionId, { closeTransport: false });
      }
    };

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (error) {
      console.warn(
        '[agent-deck] MCP initialize failed after session auth — revoking runtime session:',
        error instanceof Error ? error.message : error,
      );
      this.sessions.delete(sessionId);
      await this.disconnectTrustedSession(sessionId, req);
      this.sessionBinding.clearSession(sessionId);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: { code: -32603, message: 'MCP initialize failed' },
          id: null,
        });
      }
      return;
    }

    if (transport.sessionId && !this.sessions.has(transport.sessionId)) {
      this.sessions.set(transport.sessionId, { transport, server });
    }

    if (transport.sessionId) {
      // The replacement session is live, so the session this client lost to the
      // restart is genuinely recovered and no longer a stranded client.
      this.markStaleSessionRecovered(req);
      // NOT-191: the handshake is the session's first client activity, and it
      // is also where a heartbeat-capable bridge is first recognized.
      this.noteClientActivity(transport.sessionId, req);
      // NOT-513: adopt the host-side session id before the first live-display
      // register, so the entry carries it from the start.
      this.adoptHostSessionId(transport.sessionId, req);
      if (!this.sessionBinding.isUnassigned(transport.sessionId)) {
        void this.registerLiveDisplay(transport.sessionId).catch(() => {});
      }
    }
  }

  private async handleMcpSessionRequest(req: Request, res: Response): Promise<void> {
    const sessionIdHeader = this.getSessionIdHeader(req);
    const bearerRequired = isBearerGrantRequired();

    // NOT-1284: the worker surface (stream/close included) requires a
    // runner-grant bearer and never accepts standing-admin headers.
    if (this.rejectWorkerStandingAdmin(req, res)) {
      return;
    }
    if (this.isWorkerListener && !this.authenticateWorkerPrincipal(req)) {
      this.sendGrantRequired(res);
      return;
    }

    // Hosted endpoints run the Bearer [REDACTED] before session existence
    // (same no-oracle order as POST): 401 before any 404 metadata.
    if (bearerRequired && !this.authenticateGrant(readBearerToken(req))) {
      this.sendGrantRequired(res);
      return;
    }

    if (!sessionIdHeader) {
      res.status(400).send('Invalid or missing session ID');
      return;
    }

    // Direct hit, or a NOT-569 recovery alias from a stale pre-restart id.
    // GET/DELETE honor an installed alias but never mint a fresh recovery
    // on their own — only POST (tool calls) does that.
    let sessionId: string | undefined;
    let presentedSessionId: string | undefined;
    if (this.sessions.has(sessionIdHeader)) {
      sessionId = sessionIdHeader;
    } else {
      const aliased = this.lookupRecoveryAlias(req, sessionIdHeader);
      if (aliased) {
        sessionId = aliased;
        presentedSessionId = sessionIdHeader;
      }
    }

    const session = sessionId ? this.sessions.get(sessionId) : undefined;
    if (!sessionId || !session) {
      this.sendSessionNotFound(sessionIdHeader, res);
      return;
    }

    // NOT-669: stream/close requests adopt (and a bad token 401s) like any
    // other follow-up.
    if (!this.adoptWorkerSession(sessionId, req, res)) {
      return;
    }

    // Protect the authentication wait, but an open SSE listener is not
    // itself a tool call and must not prevent idle expiry indefinitely.
    const authorized = await this.withInFlightRequest(sessionId, async () => {
      if (this.sessionBinding.isGrantSession(sessionId)) {
        return this.requireGrantFollowUp(sessionId, req, res);
      }
      if (bearerRequired) {
        this.sendGrantRequired(res);
        return false;
      }
      return this.requireFollowUpDeckHeader(sessionId, req, res);
    });
    if (!authorized) return;

    // The auth above awaits — same re-check as the POST path.
    const live = this.sessions.get(sessionId);
    if (!live) {
      this.sendSessionNotFound(sessionId, res);
      return;
    }
    this.noteClientActivity(sessionId, req);
    // NOT-513: adopt-once, so a header that arrives only on later requests
    // (or a re-register after bind_workspace) still lands on the entry.
    this.adoptHostSessionId(sessionId, req);
    if (req.method === 'DELETE' && presentedSessionId && this.idleExpiredRebinds.has(presentedSessionId)) {
      // NOT-959: the client ended the id it holds. Consume its idle-expiry
      // recovery record now (deferred close or not), so the stale wire id
      // stays closed instead of being rebuilt by the next matching POST.
      this.forgetIdleExpired(presentedSessionId);
    }
    if (req.method === 'DELETE' && (this.inFlightRequests.get(sessionId) ?? 0) > 0) {
      // NOT-191: never delete a session under running work. The close is
      // deferred and runs when the last in-flight request lands (or on the
      // next sweep); the 200 acknowledges the request, not the teardown.
      this.pendingSessionClose.add(sessionId);
      res.status(200).end();
      return;
    }
    this.touchLiveDisplay(sessionId);
    if (presentedSessionId) {
      await this.withPresentedSessionId(sessionId, presentedSessionId, req, res, () =>
        live.transport.handleRequest(req, res),
      );
    } else {
      await live.transport.handleRequest(req, res);
    }
  }

  async start() {
    if (this.httpServer) {
      throw new Error('MCP server already started');
    }

    try {
      // Defense in depth behind env resolution (mcp-index): a worker-mode
      // server refuses to listen anywhere but an explicit tailnet address,
      // even when constructed directly. Fail closed — no wildcard or
      // loopback fallback — before any socket is opened.
      if (this.isWorkerListener && !isTailnetHost(this.host)) {
        throw new Error(
          `Worker MCP listener refuses non-tailnet bind host "${this.host}"; ` +
            'set AGENT_DECK_MCP_WORKER_HOST to a tailnet address (100.64.0.0/10, fd7a:115c:a1e0::/48, or *.ts.net)',
        );
      }
      console.log(
        `🚀 Starting Agent Deck MCP Server on port ${this.port === 0 ? '(OS-assigned)' : this.port}...`,
      );
      console.log(`🔗 Backend API URL: ${this.backendUrl}`);

      await new Promise<void>((resolve, reject) => {
        const httpServer = this.app.listen(this.port, this.host, () => {
          const address = httpServer.address();
          if (typeof address === 'object' && address && typeof address.port === 'number') {
            this.port = address.port;
          }
          console.log(`✅ Agent Deck MCP Server is ready to accept connections`);
          console.log(`📋 Available tools:`);
          console.log(`   - bind_workspace: Bind session to workspace + deck (deckId required)`);
          console.log(`   - switch_deck: Request a human-approved deck switch (session or workspace default)`);
          console.log(`   - get_session_context: One-call session bootstrap (workspace + deck + cards)`);
          console.log(`   - get_session_binding: Show session workspace + effective deck`);
          console.log(`   - get_bound_deck: Get session-bound deck`);
          console.log(`   - list_service_tools: List tools for a specific service`);
          console.log(`   - call_service_tool: Call a tool on a service`);
          console.log(`📋 Available resources:`);
          console.log(`   - agent-deck://decks: List of all available decks`);
          console.log(`   - agent-deck://active-deck: The currently active deck`);
          console.log(`   - agent-deck://active-deck/credentials: API keys on the active deck`);
          console.log(`   - agent-deck://active-deck/services: Services in the active deck`);
          console.log(`🌐 Server running on http://${this.host}:${this.port}`);
          console.log(`🔧 MCP endpoint: http://${this.host}:${this.port}/mcp`);
          console.log(`❤️  Health check: http://${this.host}:${this.port}/health`);
          console.log(`🔗 Backend status: http://${this.host}:${this.port}/backend-status`);
          console.log(`📝 Architecture: MCP Server → Backend API → Active Deck Services`);
          resolve();
        });
        httpServer.once('error', reject);
        this.httpServer = httpServer;
      });
      this.startLiveDisplayKeepAlive();
      this.startTransportSweep();

      return this.app;
    } catch (error) {
      this.httpServer = null;
      console.error(`❌ Failed to start MCP server:`, error);
      throw error;
    }
  }

  async stop() {
    try {
      this.stopLiveDisplayKeepAlive();
      this.stopTransportSweep();
      // NOT-191: every open session goes through the unified cleanup, so
      // shutdown removes the same state a clean DELETE would — transport,
      // trusted runtime session, binding, badge, and live-display row.
      // Cleanups run concurrently with unregisters under the shared bound,
      // and their failures collapse into one summary line.
      const sessionIds = [...this.sessions.keys()];
      const results = await Promise.all(
        sessionIds.map((sessionId) =>
          this.startCleanupSession(sessionId, { closeTransport: true }),
        ),
      );
      // Drain cleanups that started outside the snapshot (a close racing
      // shutdown) before tearing down HTTP — otherwise tests close the stub
      // backend and see ECONNRESET console.error noise.
      await Promise.all([...this.cleanupTasks.values()]);
      this.logUnregisterSummary('server-shutdown', results);

      // Release the port too, otherwise a restart on the same port races the old
      // listener and the "did it come back?" probe can't tell the two apart.
      await this.closeHttpServer();
      this.retirementDb?.close();
      this.retirementDb = undefined;
      this.sharedSecurityDb?.close();
      this.sharedSecurityDb = null;
      this.grantStoreCache = null;
      this.auditStoreCache = null;
      console.log(`🛑 MCP server stopped`);
    } catch (error) {
      console.error(`❌ Error stopping MCP server:`, error);
      throw error;
    }
  }

  private async closeHttpServer(): Promise<void> {
    const server = this.httpServer;
    if (!server) {
      return;
    }
    this.httpServer = null;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      // Keep-alive sockets (the SSE stream in particular) never end on their own.
      server.closeAllConnections?.();
    });
  }
}
