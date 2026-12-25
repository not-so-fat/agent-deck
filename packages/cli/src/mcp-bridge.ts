/**
 * First-party stdio ↔ streamable-HTTP bridge (NOT-101).
 *
 * The MCP server keeps transport sessions in memory, so every restart — upgrade,
 * crash recovery, `agent-deck stop && agent-deck start` — invalidates them. The
 * spec's answer is that the server replies 404 to an unknown `Mcp-Session-Id` and
 * the client re-initializes; `supergateway`, the bridge we used to shell out to,
 * never implemented that half and stayed wedged until someone killed it by hand.
 *
 * This bridge owns the recovery: it caches the client's `initialize` handshake and
 * replays it against the server when a session goes missing, then retries the
 * request that failed. The stdio client upstream never sees the gap.
 *
 * Retained transport (NOT-566/567/572): native HTTP hosts (Codex, Claude
 * Code, Cursor, Muse) connect over pure MCP and no longer use this bridge;
 * the stdio host that still connects through `agent-deck mcp-launch`
 * (Claude Desktop) keeps it.
 */
import {
  AGENT_DECK_BRIDGE_LIVENESS_HEADER,
  AGENT_DECK_BRIDGE_LIVENESS_V1,
  AGENT_DECK_DECK_ID_HEADER,
  AGENT_DECK_HOST_SESSION_ID_HEADER,
  AGENT_DECK_RECOVERED_SESSION_HEADER,
  AGENT_DECK_STANDING_ADMIN_HEADER,
  resolveAgentDeckHome,
} from '@agent-deck/shared';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { resolveHostSessionId } from './host-session';

/**
 * NOT-1439: the box admin secret, read synchronously (env override
 * first, then the secret file — the same precedence the daemon
 * verifies with) so bridge requests can prove it when the launch
 * headers carry neither a key nor the standing-admin header. Null
 * when no usable secret exists; nothing is created here.
 */
function readBoxAdminSecretSync(): string | null {
  const fromEnv = process.env.AGENT_DECK_ADMIN_SECRET?.trim();
  if (fromEnv && fromEnv.length >= 32) {
    return fromEnv;
  }
  try {
    const trimmed = readFileSync(
      path.join(resolveAgentDeckHome(), 'admin-secret'),
      'utf8',
    ).trim();
    return trimmed.length >= 32 ? trimmed : null;
  } catch {
    return null;
  }
}

/** JSON-RPC message as it crosses the bridge — we route on shape, not on schema. */
type JsonRpcMessage = {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: unknown;
};

export type McpBridgeOptions = {
  url: string;
  /** Sent on every request — the server re-validates the launch deck each call. */
  headers: Record<string, string>;
  /**
   * Re-read the folder assignment before replaying a handshake. It can have moved
   * to another deck — or another endpoint — while we were connected (an approved
   * workspace-default switch, `agent-deck use`), and the values we launched with
   * would otherwise reconnect us to the deck and server we started on.
   */
  resolveTarget?: () => Promise<{ url?: string; headers?: Record<string, string> } | undefined>;
  stdin: Readable;
  stdout: Writable;
  /** Diagnostics only; never stdout, which carries the protocol. */
  log?: (message: string) => void;
  /** Backoff between failed server→client stream reconnects. */
  streamRetryDelayMs?: number;
  /** How long `run()` waits for in-flight requests after the host closes stdin. */
  drainTimeoutMs?: number;
  /**
   * Cadence of the bridge-owned liveness heartbeat (NOT-191). After the
   * handshake succeeds the bridge sends an internal MCP `ping` on this
   * cadence so an idle-but-connected session stays visible without tool
   * activity. `0` disables the heartbeat (legacy behavior). Tests inject a
   * short value with fake timers.
   */
  heartbeatIntervalMs?: number;
  /** Random jitter added to every heartbeat delay. `0` disables jitter. */
  heartbeatJitterMs?: number;
  /** Bound on one heartbeat ping before it counts as failed (backoff). */
  heartbeatTimeoutMs?: number;
  /** Bound on the best-effort session-close `DELETE` during shutdown. */
  deleteTimeoutMs?: number;
  /** Random source for heartbeat jitter (tests inject a constant). */
  random?: () => number;
  /** Clock for the shutdown drain deadline (tests inject a fake clock). */
  now?: () => number;
  fetchImpl?: typeof fetch;
  /**
   * Observe a completed MCP tool call. It runs after the result has been handed to
   * the host and never delays it, so a follow-up that hangs cannot withhold the
   * result. `source.mcpUrl` is the endpoint that produced the result, which can
   * differ from the launch URL once the assignment has moved the bridge.
   */
  onToolResult?: (
    toolName: string,
    result: unknown,
    source: { mcpUrl: string },
  ) => Promise<void> | void;
};

const SESSION_HEADER = 'mcp-session-id';
const MCP_ACCEPT = 'application/json, text/event-stream';

const DEFAULT_DRAIN_TIMEOUT_MS = 2_000;

/**
 * NOT-191: bridge-owned liveness heartbeat. A live-but-idle host sends no
 * tool calls, so without a pulse its session would expire out of the
 * live-display registry while still connected. The ping is an ordinary MCP
 * request the SDK answers with `{}`, consumed inside the bridge — the host
 * never sees it on stdout. Five minutes keeps well inside the 30-minute
 * display lease with room for a missed beat.
 */
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 5 * 60_000;
export const DEFAULT_HEARTBEAT_JITTER_MS = 30_000;
export const DEFAULT_HEARTBEAT_TIMEOUT_MS = 10_000;
/** Consecutive ping failures back the delay off multiplicatively up to this factor. */
const HEARTBEAT_BACKOFF_MAX_FACTOR = 4;
/** Bound on the clean-shutdown session-close `DELETE` — never hangs the host. */
export const DEFAULT_CLOSE_DELETE_TIMEOUT_MS = 2_000;

/**
 * Pre-NOT-101 servers answered an unknown session with 400 + this JSON-RPC message
 * instead of 404. Treat it as session-invalid so a new bridge recovers against an
 * older backend that a user has not upgraded yet.
 */
const LEGACY_SESSION_INVALID_MESSAGE = 'no valid session id provided';

/**
 * Tools that bind this session to a deck. A session override does not
 * survive a restart, so the deck a replayed handshake lands on is whatever the
 * launch headers say — which is why we track what the client bound to and refuse
 * to replay a request across a deck change. (NOT-214: switch_bound_deck is
 * retired — it changes nothing, so it is not tracked here. Deck moves go
 * through switch_deck + human approval, which commit server-side.)
 */
const DECK_REBINDING_TOOLS = new Set(['bind_workspace']);

/** Read-only tool that reports the deck a session actually acts on. */
const SESSION_BINDING_TOOL = 'get_session_binding';

/**
 * Requests whose answer depends on which deck the session acts on. While a
 * recovery has moved the session off the deck the client bound, these are the
 * ones that must not go out unannounced.
 */
const DECK_SCOPED_METHODS = new Set(['tools/call', 'resources/read']);

export function isSessionInvalidResponse(status: number, body: string): boolean {
  if (status === 404) {
    return true;
  }
  return status === 400 && body.toLowerCase().includes(LEGACY_SESSION_INVALID_MESSAGE);
}

function isInitializeRequest(message: JsonRpcMessage): boolean {
  return message.method === 'initialize';
}

function isInitializedNotification(message: JsonRpcMessage): boolean {
  return message.method === 'notifications/initialized';
}

/** A message with an `id` and a `method` expects a response; everything else does not. */
function isRequest(message: JsonRpcMessage): boolean {
  return typeof message.method === 'string' && message.id !== undefined && message.id !== null;
}

/**
 * A call that chooses or reports the session's deck. These are how a client gets
 * out of a deck mismatch, so they are never the calls we hold back.
 */
function isBindingCall(message: JsonRpcMessage): boolean {
  const tool = readToolCallName(message);
  return tool !== undefined && (DECK_REBINDING_TOOLS.has(tool) || tool === SESSION_BINDING_TOOL);
}

/** A call that moves the session to another deck, as opposed to just reporting it. */
function isDeckRebindingCall(message: JsonRpcMessage): boolean {
  const tool = readToolCallName(message);
  return tool !== undefined && DECK_REBINDING_TOOLS.has(tool);
}

function readToolCallName(message: JsonRpcMessage): string | undefined {
  if (message.method !== 'tools/call') {
    return undefined;
  }
  const name = (message.params as { name?: unknown } | undefined)?.name;
  return typeof name === 'string' ? name : undefined;
}

/**
 * Deck id out of an MCP tool result — the binding tools answer with one JSON
 * document in a text content block.
 */
export function readDeckIdFromToolResult(result: unknown): string | undefined {
  const payload = result as
    | { isError?: boolean; content?: Array<{ type?: string; text?: string }> }
    | undefined;
  if (!payload || payload.isError || !Array.isArray(payload.content)) {
    return undefined;
  }
  for (const item of payload.content) {
    if (item?.type !== 'text' || typeof item.text !== 'string') {
      continue;
    }
    try {
      const parsed = JSON.parse(item.text) as Record<string, unknown>;
      const deckId = parsed.effective_deck_id ?? parsed.deck_id;
      if (typeof deckId === 'string' && deckId) {
        return deckId;
      }
    } catch {
      // Prose, not a binding payload.
    }
  }
  return undefined;
}

/** Header maps arrive with whatever casing the launcher wrote. */
function readHeader(headers: Record<string, string>, name: string): string | undefined {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) {
      return value;
    }
  }
  return undefined;
}

/** Pull JSON-RPC payloads out of an SSE body (`data:` lines, blank-line delimited). */
export function parseSseMessages(chunk: string): JsonRpcMessage[] {
  const messages: JsonRpcMessage[] = [];
  for (const line of chunk.split(/\r?\n/)) {
    if (!line.startsWith('data:')) {
      continue;
    }
    const payload = line.slice('data:'.length).trim();
    if (!payload) {
      continue;
    }
    try {
      messages.push(JSON.parse(payload) as JsonRpcMessage);
    } catch {
      // A partial frame — the caller re-feeds the remainder with the next chunk.
    }
  }
  return messages;
}

export class McpStdioHttpBridge {
  private readonly options: McpBridgeOptions;
  private readonly fetchImpl: typeof fetch;
  private readonly log: (message: string) => void;

  private sessionId: string | undefined;
  /**
   * Bumped every time the session id changes — including to `undefined`. A reply
   * is only about the session it was sent on, and after a recovery the id alone
   * cannot say that (the replacement may reuse a value we once held).
   */
  private sessionGeneration = 0;
  /** MCP endpoint as it stands now — re-read from the assignment on recovery. */
  private url: string;
  /** Launch headers as they stand now — re-read from the assignment on recovery. */
  private launchHeaders: Record<string, string>;
  /** The deck the client is working against: launch deck, or whatever it bound to. */
  private boundDeckId: string | undefined;
  /**
   * In-flight `bind_workspace` calls: request id → the session
   * generation the call went out on. A binding result only describes the session that
   * answered it, so one that arrives after a restart must not be read as the deck the
   * replacement session is on.
   */
  private readonly pendingDeckRebinds = new Map<string, number>();
  /**
   * The deck the *client* asked for, if it ever did. Only a client that bound a deck
   * itself can be surprised by a reconnect landing somewhere else — a client that
   * simply took the folder assignment gets whatever that assignment says now.
   */
  private clientChosenDeckId: string | undefined;
  /**
   * Set when a recovery moved the session off the deck the client chose. Held until
   * it binds again: reporting the gap on the one request that happened to be in
   * flight is not enough, because the call the client sends next would go to the
   * new deck with nothing to show for it.
   */
  private deckAwaitingRebind: { chosen: string } | undefined;
  /**
   * A session lost to a restart that the server still counts as stranded. Held
   * across failed recovery attempts so the handshake that finally lands can name
   * it — dropping it would leave that client unresolved on the server forever.
   */
  private unresolvedSessionId: string | undefined;
  private bindingProbeSeq = 0;
  /** The client's own handshake, replayed verbatim when a session disappears. */
  private cachedInitialize: JsonRpcMessage | undefined;
  private cachedInitialized: JsonRpcMessage | undefined;
  /**
   * Whether the `initialize` result the client actually received declared
   * `capabilities.tools.listChanged` — i.e. the host knows the tool list can
   * change under it. Recorded when that result passes through the bridge; a
   * recovery notifies only on this basis (NOT-235).
   */
  private clientHandlesToolListChanged = false;
  private streamAbort: AbortController | undefined;
  private closed = false;
  /**
   * NOT-191: set when shutdown begins — before the drain in `run()`, or in
   * `close()` for a direct shutdown. The heartbeat and every recovery path
   * bail out once this is set, so a tick firing (or a ping in flight) around
   * the shutdown `DELETE` can never re-initialize a replacement session that
   * would then sit abandoned until the lease/TTL sweep.
   */
  private shuttingDown = false;
  private recovering: Promise<boolean> | undefined;
  /** The in-flight `initialize` exchange; later messages wait for it, not for each other. */
  private handshake: Promise<void> | undefined;
  /** Every dispatched client message, so stdin closing can drain instead of cutting them off. */
  private readonly inFlight = new Set<Promise<void>>();
  /** How many times we re-initialized after a restart — otherwise invisible, so the tests read it. */
  private recoveryCount = 0;
  /**
   * NOT-191 heartbeat state. The timer is a single self-rescheduling chain —
   * one tick at a time, so a slow ping can never overlap the next — and it
   * deliberately stays out of `inFlight`: a pulse must neither delay shutdown
   * nor hold a session-close `DELETE` back.
   */
  private heartbeatTimer: NodeJS.Timeout | undefined;
  private heartbeatSeq = 0;
  private heartbeatFailures = 0;
  private heartbeatAbort: AbortController | undefined;
  /** The shutdown `DELETE` goes out at most once, however `close()` is reached. */
  private closeDeleteSent = false;

  constructor(options: McpBridgeOptions) {
    this.options = options;
    this.url = options.url;
    this.launchHeaders = { ...options.headers };
    this.boundDeckId = readHeader(this.launchHeaders, AGENT_DECK_DECK_ID_HEADER);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.log = options.log ?? ((message) => process.stderr.write(`${message}\n`));
  }

  getSessionId(): string | undefined {
    return this.sessionId;
  }

  getRecoveryCount(): number {
    return this.recoveryCount;
  }

  /** The deck this bridge believes its session acts on — diagnostics and tests. */
  getBoundDeckId(): string | undefined {
    return this.boundDeckId;
  }

  /** Resolves when stdin ends (the host closed the server). */
  async run(): Promise<void> {
    const reader = createInterface({ input: this.options.stdin });
    try {
      for await (const line of reader) {
        const trimmed = line.trim();
        if (!trimmed) {
          continue;
        }
        let message: JsonRpcMessage;
        try {
          message = JSON.parse(trimmed) as JsonRpcMessage;
        } catch {
          this.log('[agent-deck] bridge: dropping non-JSON line from client');
          continue;
        }
        // Deliberately not awaited: a slow tool call must not hold back the
        // cancellation, ping, or unrelated request the client sends next.
        this.dispatch(message);
      }
    } finally {
      reader.close();
      // NOT-191: a clean host shutdown closes the server-side transport
      // session too — but only once every in-flight host request has landed.
      // When the drain times out the session is left for the lease/TTL sweep
      // rather than deleted under running work. The pulse stops before the
      // drain, not after the DELETE: a tick in that window would otherwise
      // see the deleted session 404 and re-initialize a replacement that no
      // host shutdown would ever close.
      this.shuttingDown = true;
      this.stopHeartbeat();
      const drained = await this.drain();
      if (drained) {
        await this.sendCloseDelete();
      } else {
        this.log(
          '[agent-deck] bridge: skipping session close notification — requests still in flight',
        );
      }
      this.close();
    }
  }

  /**
   * Start one client message and keep it tracked. Nothing here may reject: an
   * escaping error would tear down `run()` and, with it, the whole bridge process
   * — the exact failure mode a restart is supposed to be recoverable from.
   */
  private dispatch(message: JsonRpcMessage): void {
    const task = this.forwardFromClient(message).catch((error) => {
      this.failRequest(message, `bridge error: ${describeError(error)}`);
    });
    this.inFlight.add(task);
    void task.then(() => this.inFlight.delete(task));
  }

  /**
   * Give in-flight exchanges a bounded chance to finish once stdin is gone.
   * Returns whether the drain completed — `run()` only sends the session-close
   * `DELETE` on a full drain, never under running work.
   */
  private async drain(): Promise<boolean> {
    const timeoutMs = this.options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
    const now = this.options.now ?? Date.now;
    const deadline = now() + timeoutMs;
    while (this.inFlight.size > 0) {
      const remaining = deadline - now();
      if (remaining <= 0) {
        this.log(`[agent-deck] bridge: ${this.inFlight.size} request(s) still open at shutdown`);
        return false;
      }
      const timer = deadlineTimer(remaining);
      try {
        await Promise.race([Promise.all([...this.inFlight]), timer.expired]);
      } finally {
        timer.cancel();
      }
    }
    return true;
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.shuttingDown = true;
    this.stopHeartbeat();
    // Best effort and once-only: `run()` already sent it on a drained
    // shutdown, and a direct `close()` with work in flight skips it — the
    // lease/TTL sweep reclaims that session instead.
    void this.sendCloseDelete();
    this.streamAbort?.abort();
    this.streamAbort = undefined;
  }

  /**
   * NOT-191: bounded best-effort MCP session close. The server keeps
   * transport sessions in memory and only drops them on `DELETE` (or the
   * idle sweep), so without this a clean host shutdown would leave its
   * binding visible until the display lease ran out. Never throws, never
   * sends twice, and never sends while a host request is in flight.
   */
  private async sendCloseDelete(): Promise<void> {
    if (this.closeDeleteSent || !this.sessionId || this.inFlight.size > 0) {
      return;
    }
    this.closeDeleteSent = true;
    const timeoutMs = this.options.deleteTimeoutMs ?? DEFAULT_CLOSE_DELETE_TIMEOUT_MS;
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), timeoutMs);
    try {
      await this.fetchImpl(this.url, {
        method: 'DELETE',
        headers: this.requestHeaders(),
        signal: abort.signal,
      });
    } catch (error) {
      this.log(`[agent-deck] bridge: session close notification failed: ${describeError(error)}`);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * NOT-191: start (or restart) the bridge-owned liveness heartbeat. Called
   * once the handshake has produced a session id; ticks pause while a
   * recovery owns the session and resume on whatever session it won.
   */
  private startHeartbeat(): void {
    this.stopHeartbeat();
    if (this.closed || this.shuttingDown) {
      return;
    }
    if ((this.options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS) <= 0) {
      return;
    }
    this.heartbeatFailures = 0;
    this.scheduleHeartbeat(this.nextHeartbeatDelayMs());
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearTimeout(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    this.heartbeatAbort?.abort();
    this.heartbeatAbort = undefined;
  }

  private nextHeartbeatDelayMs(): number {
    const base = this.options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    const jitterMs = this.options.heartbeatJitterMs ?? DEFAULT_HEARTBEAT_JITTER_MS;
    const backoff = Math.min(base * 2 ** this.heartbeatFailures, base * HEARTBEAT_BACKOFF_MAX_FACTOR);
    const random = this.options.random ?? Math.random;
    return backoff + Math.floor(random() * Math.max(0, jitterMs));
  }

  private scheduleHeartbeat(delayMs: number): void {
    if (this.closed || this.shuttingDown) {
      return;
    }
    if (this.heartbeatTimer) {
      clearTimeout(this.heartbeatTimer);
    }
    this.heartbeatTimer = setTimeout(() => {
      this.heartbeatTimer = undefined;
      void this.runHeartbeat();
    }, delayMs);
    this.heartbeatTimer.unref?.();
  }

  /**
   * One heartbeat tick. The ping goes out on the current session and its
   * answer is consumed here — never written to host stdout. A 404 takes the
   * same session-expired recovery path as a host request, so an idle bridge
   * survives a backend restart without host activity; anything else that
   * fails just backs off and tries again later. The next tick is always
   * rescheduled, so one bad beat can never silently stop the pulse.
   */
  private async runHeartbeat(): Promise<void> {
    try {
      await this.runHeartbeatOnce();
    } catch (error) {
      this.log(`[agent-deck] bridge: heartbeat failed: ${describeError(error)}`);
      this.heartbeatFailures += 1;
    }
    if (!this.closed && !this.shuttingDown) {
      this.scheduleHeartbeat(this.nextHeartbeatDelayMs());
    }
  }

  private async runHeartbeatOnce(): Promise<void> {
    if (this.closed || this.shuttingDown) {
      return;
    }
    const sessionId = this.sessionId;
    if (!sessionId) {
      return;
    }
    if (this.recovering || this.handshake) {
      // A recovery owns the session right now; its handshake is proof of
      // life enough, and a ping on the half-open session would only race it.
      return;
    }
    // Namespaced like the binding probe so it can never collide with a host
    // request id; the answer is read here and never forwarded upstream.
    this.heartbeatSeq += 1;
    const id = `agent-deck-bridge/heartbeat-${this.heartbeatSeq}`;
    const timeoutMs = this.options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
    const abort = new AbortController();
    this.heartbeatAbort = abort;
    const timer = setTimeout(() => abort.abort(), timeoutMs);
    try {
      const response = await this.fetchImpl(this.url, {
        method: 'POST',
        headers: this.requestHeaders(),
        body: JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' }),
        signal: abort.signal,
      });
      const bodyText = await readBodyText(response);
      if (isSessionInvalidResponse(response.status, bodyText ?? '')) {
        if (this.closed || this.shuttingDown) {
          // The ping was already in flight when shutdown began — most
          // likely it landed after the session-close DELETE. Recovering
          // now would mint a session nobody will ever close.
          return;
        }
        this.log(
          `[agent-deck] bridge: heartbeat found MCP session ${sessionId} expired ` +
            `(HTTP ${response.status}) — re-initializing.`,
        );
        const recovered = await this.ensureRecovered(sessionId);
        this.heartbeatFailures = recovered ? 0 : this.heartbeatFailures + 1;
        return;
      }
      if (!response.ok) {
        this.log(`[agent-deck] bridge: heartbeat ping returned HTTP ${response.status}`);
        this.heartbeatFailures += 1;
        return;
      }
      this.captureSessionId(response);
      this.heartbeatFailures = 0;
    } catch (error) {
      this.log(`[agent-deck] bridge: heartbeat ping failed: ${describeError(error)}`);
      this.heartbeatFailures += 1;
    } finally {
      clearTimeout(timer);
      if (this.heartbeatAbort === abort) {
        this.heartbeatAbort = undefined;
      }
    }
  }

  /**
   * Hand a message to the client. `sentOnGeneration` is the session generation the
   * response came back on — absent for anything the bridge writes itself.
   */
  private writeToClient(message: JsonRpcMessage, sentOnGeneration?: number): void {
    const outgoing = this.noteDeckRebinding(message, sentOnGeneration) ?? message;
    this.options.stdout.write(`${JSON.stringify(outgoing)}\n`);
  }

  /**
   * Follow the client's own binding calls. `bind_workspace` moves the session to a
   * deck the launch headers know nothing about, so this is the only place the
   * bridge can learn which deck a later request expects to act on.
   *
   * Returns a replacement message when the binding answer belongs to a session a
   * restart has since taken away: the deck it names is not where the bridge is now,
   * and letting the success through would leave the client acting on the wrong deck
   * believing it had bound.
   */
  private noteDeckRebinding(
    message: JsonRpcMessage,
    sentOnGeneration: number | undefined,
  ): JsonRpcMessage | undefined {
    if (message.id === undefined || message.id === null) {
      return undefined;
    }
    const id = String(message.id);
    const sentAt = this.pendingDeckRebinds.get(id);
    if (sentAt === undefined || sentAt !== sentOnGeneration) {
      // Not a binding call of ours, or a reply superseded by a later attempt on
      // the same id — the attempt that is still outstanding owns the answer.
      return undefined;
    }
    this.pendingDeckRebinds.delete(id);
    const deckId = readDeckIdFromToolResult(message.result);
    if (!deckId) {
      // An error or a payload naming no deck: nothing to record either way.
      return undefined;
    }

    // Whichever session answered, the client has told us which deck it wants — so
    // a later recovery landing elsewhere is a change it needs to hear about.
    this.clientChosenDeckId = deckId;

    if (sentOnGeneration === this.sessionGeneration) {
      this.boundDeckId = deckId;
      // The client has chosen a deck on the current session, so whatever the last
      // recovery moved it away from is settled.
      this.deckAwaitingRebind = undefined;
      return undefined;
    }

    if (this.boundDeckId === deckId) {
      // The replacement session happens to sit on the deck it asked for; the
      // binding stands even though the session that set it is gone.
      this.deckAwaitingRebind = undefined;
      return undefined;
    }

    // Latched, not merely reported: the client believes it is on `deckId`, so every
    // deck-scoped call it sends next would land on the replacement's deck unnoticed.
    this.deckAwaitingRebind = { chosen: deckId };
    const reason =
      `${deckChangeNotice(this.boundDeckId, deckId)} — the binding was applied to a session ` +
      `that no longer exists; ${rebindInstruction(deckId)} again`;
    this.log(`[agent-deck] bridge: ${reason}`);
    return {
      jsonrpc: '2.0',
      id: message.id,
      error: { code: -32001, message: `agent-deck bridge: ${reason}` },
    };
  }

  /**
   * NOT-1439: the standing-admin proof for this bridge's requests. The
   * launcher already presents it in the launch headers; when it does
   * not (and no Bearer key is present), read the box secret so the
   * connection is not refused for showing neither proof.
   */
  private standingAdminHeader(): Record<string, string> {
    if (
      readHeader(this.launchHeaders, AGENT_DECK_STANDING_ADMIN_HEADER) !== undefined ||
      readHeader(this.launchHeaders, 'authorization') !== undefined
    ) {
      return {};
    }
    const secret = readBoxAdminSecretSync();
    return secret ? { [AGENT_DECK_STANDING_ADMIN_HEADER]: secret } : {};
  }

  private requestHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      ...this.launchHeaders,
      ...this.standingAdminHeader(),
      'Content-Type': 'application/json',
      Accept: MCP_ACCEPT,
      // NOT-191: marks this bridge as heartbeat-capable so the server can
      // tell the client-owned pulse apart from legacy clients. Older servers
      // ignore unknown headers.
      [AGENT_DECK_BRIDGE_LIVENESS_HEADER]: AGENT_DECK_BRIDGE_LIVENESS_V1,
    };
    if (this.sessionId) {
      headers[SESSION_HEADER] = this.sessionId;
    }
    // NOT-513: host-side session id for status-line self-match (Claude Code
    // sets it for every session child). Rides every request — handshake,
    // tool calls, pulses — so the server adopts it whenever it first shows
    // up. Read fresh per call: the env is fixed for the process lifetime,
    // and older servers ignore unknown headers.
    const hostSessionId = resolveHostSessionId();
    if (hostSessionId) {
      headers[AGENT_DECK_HOST_SESSION_ID_HEADER] = hostSessionId;
    }
    return headers;
  }

  private async post(
    message: JsonRpcMessage,
    extraHeaders?: Record<string, string>,
  ): Promise<Response> {
    return this.fetchImpl(this.url, {
      method: 'POST',
      headers: { ...this.requestHeaders(), ...extraHeaders },
      body: JSON.stringify(message),
    });
  }

  private async forwardFromClient(message: JsonRpcMessage): Promise<void> {
    if (isInitializeRequest(message)) {
      this.cachedInitialize = message;
      // A fresh handshake supersedes any session we were holding — and with it the
      // deck that session had landed on. The new one binds from the launch headers,
      // and the client makes its own binding choices on top of that, so a refusal
      // latched against the old session must not outlive it.
      this.setSessionId(undefined);
      this.boundDeckId = readHeader(this.launchHeaders, AGENT_DECK_DECK_ID_HEADER);
      this.clientChosenDeckId = undefined;
      this.deckAwaitingRebind = undefined;
      // Re-recorded when the new handshake's result passes through below.
      this.clientHandlesToolListChanged = false;
      // Assigned before the first await so a message read on the very next line
      // already sees the gate and waits for the session id.
      const handshake = this.deliver(message, { allowRecovery: false });
      this.handshake = handshake;
      try {
        await handshake;
      } finally {
        if (this.handshake === handshake) {
          this.handshake = undefined;
        }
      }
      return;
    }

    if (isInitializedNotification(message)) {
      this.cachedInitialized = message;
    }

    await this.awaitSession();
    if (this.refuseUntilRebound(message)) {
      return;
    }
    await this.deliver(message, { allowRecovery: true });
  }

  /**
   * Refuse a deck-scoped call while the session sits on a deck the client never
   * chose. The binding tools themselves go through — they are how it gets out.
   */
  private refuseUntilRebound(message: JsonRpcMessage): boolean {
    if (this.deckAwaitingRebind === undefined) {
      return false;
    }
    if (!message.method || !DECK_SCOPED_METHODS.has(message.method)) {
      return false;
    }
    if (isBindingCall(message)) {
      return false;
    }
    const { chosen } = this.deckAwaitingRebind;
    this.failRequest(
      message,
      `${deckChangeNotice(this.boundDeckId, chosen)} — the call was not sent; ` +
        `${rebindInstruction(chosen)} first`,
    );
    return true;
  }

  /**
   * Hold a message only for the two exchanges that own the session id — the
   * handshake and a restart recovery. Everything else goes out concurrently, so
   * one long tool call cannot block the cancellation that would end it.
   */
  private async awaitSession(): Promise<void> {
    // Waiting on one gate can admit the other (a recovery can start while the
    // handshake is still running), so loop until neither is outstanding.
    while (this.handshake || this.recovering) {
      await settled(this.handshake);
      await settled(this.recovering);
    }
  }

  /** POST one client message, recovering once if the session went away. */
  private async deliver(
    message: JsonRpcMessage,
    { allowRecovery }: { allowRecovery: boolean },
  ): Promise<void> {
    // The session this particular request went out on. Concurrent requests can
    // come back stale one after another; without this we would re-initialize once
    // per response and throw away the session the first recovery just won.
    const sentWithSession = this.sessionId;
    const sentWithGeneration = this.sessionGeneration;
    // ...and the endpoint it went to, which a later recovery may repoint.
    const sentToUrl = this.url;
    // ...and the deck it was meant for. A replayed handshake re-binds from the
    // launch headers, which can land on a different deck than the one the client
    // bound this session to; a retry then applies the call to the wrong deck.
    const sentWithDeck = this.boundDeckId;
    // Recorded per attempt, not per request: a retry after recovery goes out on
    // the new session, and its answer is the one that describes where we are.
    if (isRequest(message) && isDeckRebindingCall(message)) {
      this.pendingDeckRebinds.set(String(message.id), sentWithGeneration);
    }
    let response: Response;
    try {
      response = await this.post(message);
    } catch (error) {
      this.failRequest(message, `transport error: ${describeError(error)}`);
      return;
    }

    // `undefined` means the status line arrived but the body never finished —
    // a restart that lands between the two. Status alone still classifies a 404.
    const bodyText = await readBodyText(response);

    if (allowRecovery && isSessionInvalidResponse(response.status, bodyText ?? '')) {
      this.log(
        `[agent-deck] bridge: MCP session ${sentWithSession ?? '(none)'} is no longer valid ` +
          `(HTTP ${response.status}) — the server restarted. Re-initializing.`,
      );
      if (!(await this.ensureRecovered(sentWithSession))) {
        this.failRequest(message, 'MCP server restarted and re-initialization failed');
        return;
      }
      // Recovery replays the handshake itself — retrying it would send the new
      // session a duplicate `initialized`.
      if (isInitializedNotification(message)) {
        return;
      }
      if (this.boundDeckId !== sentWithDeck && !isBindingCall(message)) {
        // The session is healthy again, but on another deck. Replaying here could
        // apply a mutation to a deck the client never chose, so hand the gap back
        // instead: the client re-binds and decides whether to send this again.
        // A binding call is exempt — it is the client doing exactly that.
        this.failRequest(
          message,
          `${deckChangeNotice(this.boundDeckId, sentWithDeck)} — the request was not retried; ` +
            `${rebindInstruction(sentWithDeck)} and send it again`,
        );
        return;
      }
      // The recovery may have latched a refusal that was not in force when this
      // request went out — a binding answer from the lost session can land while
      // the handshake is running, and it names a deck the replacement is not on.
      if (this.refuseUntilRebound(message)) {
        return;
      }
      await this.deliver(message, { allowRecovery: false });
      return;
    }

    if (!response.ok) {
      const detail = (bodyText ?? '').trim();
      this.failRequest(message, `MCP server returned HTTP ${response.status}: ${detail}`);
      return;
    }

    if (bodyText === undefined) {
      // The server accepted the request before the connection died, so the call
      // may well have run. Replaying it could double-apply a mutation, so report
      // the gap to the client and let it decide; the bridge stays up and the next
      // request re-initializes through the normal 404 path.
      this.failRequest(
        message,
        'connection to the MCP server was interrupted while reading the response ' +
          '(the server may have restarted mid-call) — the request was not retried ' +
          'automatically because it may already have been applied',
      );
      return;
    }

    this.captureSessionId(response);
    this.emitResponseBody(response, bodyText, sentWithGeneration, message, sentToUrl);

    if (isInitializeRequest(message)) {
      this.startServerStream();
      // The handshake produced a session id (captured above), so the idle
      // pulse can start — it keeps proving life until `close()` stops it.
      this.startHeartbeat();
    }
  }

  /** Every session change goes through here, so the generation cannot drift. */
  private setSessionId(sessionId: string | undefined): void {
    if (this.sessionId === sessionId) {
      return;
    }
    this.sessionId = sessionId;
    this.sessionGeneration += 1;
  }

  private captureSessionId(response: Response): void {
    const sessionId = response.headers.get(SESSION_HEADER);
    if (sessionId) {
      this.setSessionId(sessionId);
    }
  }

  private emitResponseBody(
    response: Response,
    bodyText: string,
    sentOnGeneration: number | undefined,
    request: JsonRpcMessage,
    sentToUrl: string,
  ): void {
    const messages = decodeJsonRpcMessages(response, bodyText);
    if (!messages) {
      this.log('[agent-deck] bridge: dropping non-JSON response from MCP server');
      return;
    }
    if (isInitializeRequest(request)) {
      // The replayed handshake in runRecovery never comes through here — it is
      // posted directly and its response swallowed — so this records exactly the
      // `initialize` results the client received.
      this.noteInitializeResult(request, messages);
    }
    for (const message of messages) {
      this.writeToClient(message, sentOnGeneration);
      // Only after the host has the result, and never awaited: a follow-up that
      // never settles must not be able to hold the result back.
      void this.notifyToolResult(request, message, sentToUrl);
    }
  }

  /**
   * Remember whether the `initialize` result the client just received declared
   * `capabilities.tools.listChanged`. The server advertises it (the MCP SDK's
   * `registerTool` path sets it), so a host that saw it knows a
   * `notifications/tools/list_changed` may arrive later.
   */
  private noteInitializeResult(request: JsonRpcMessage, messages: JsonRpcMessage[]): void {
    for (const message of messages) {
      if (message.id !== request.id) {
        continue;
      }
      const result = message.result as { capabilities?: { tools?: { listChanged?: unknown } } } | undefined;
      this.clientHandlesToolListChanged = result?.capabilities?.tools?.listChanged === true;
    }
  }

  /**
   * Production hosts all reach Agent Deck through this bridge. Keep host-neutral
   * side effects (such as opening an approval page) here instead of teaching each
   * IDE how to interpret one tool's response.
   */
  private async notifyToolResult(
    request: JsonRpcMessage,
    response: JsonRpcMessage,
    sentToUrl: string,
  ): Promise<void> {
    const toolName = readToolCallName(request);
    if (
      !toolName ||
      !this.options.onToolResult ||
      response.id !== request.id ||
      response.error !== undefined ||
      response.result === undefined
    ) {
      return;
    }
    try {
      await this.options.onToolResult(toolName, response.result, { mcpUrl: sentToUrl });
    } catch (error) {
      // The host already has the result, including its approval URL, so a
      // browser-launch failure remains recoverable instead of breaking the tool.
      this.log(
        `[agent-deck] bridge: ${toolName} follow-up failed: ${describeError(error)}`,
      );
    }
  }

  /**
   * Recover the session a request was sent on — once, no matter how many of its
   * siblings come back stale. A second handshake for the same invalidation would
   * discard a session that is already working and leave the first one orphaned on
   * the server, where it shows up as another stranded client.
   */
  private async ensureRecovered(sentWithSession: string | undefined): Promise<boolean> {
    if (this.closed || this.shuttingDown) {
      // Shutdown owns the session now: a replacement would outlive the
      // close DELETE (or the drain that decided to skip it) and sit
      // abandoned until the lease/TTL sweep.
      return false;
    }
    if (this.recovering) {
      // Someone is already re-initializing; that handshake is this one's answer.
      return this.recovering;
    }
    if (this.sessionId && this.sessionId !== sentWithSession) {
      // A recovery finished while this request was in flight. Retry on its session.
      return true;
    }
    return this.recover();
  }

  /**
   * Replay the cached handshake against the restarted server. Its responses are
   * swallowed — the client already completed its handshake and would reject a
   * second `initialize` result for an id it no longer has outstanding.
   */
  private async recover(): Promise<boolean> {
    this.recovering ??= this.runRecovery().finally(() => {
      this.recovering = undefined;
    });
    return this.recovering;
  }

  private async runRecovery(): Promise<boolean> {
    if (this.closed || this.shuttingDown) {
      return false;
    }
    const initialize = this.cachedInitialize;
    if (!initialize) {
      this.log('[agent-deck] bridge: cannot re-initialize — no initialize request seen yet');
      return false;
    }

    this.streamAbort?.abort();
    this.streamAbort = undefined;
    if (this.sessionId) {
      // A session we still hold is the one we are about to lose. With none in
      // hand we are retrying an earlier failed recovery, so keep naming the
      // session that one never resolved.
      this.unresolvedSessionId = this.sessionId;
    }
    const lostSessionId = this.unresolvedSessionId;
    this.setSessionId(undefined);

    // The folder assignment may have moved to another deck while we were up; the
    // handshake has to go out with the binding that is current now.
    await this.refreshLaunchTarget();
    if (this.closed || this.shuttingDown) {
      // Shutdown began while the recovery was still preparing — stop before
      // the handshake mints a session nobody will close.
      return false;
    }

    let response: Response;
    try {
      // Naming the lost session lets the server mark it recovered instead of
      // reporting this client as stranded forever (a wedged supergateway sends no
      // such header and stays unresolved, which is the case operators need to see).
      response = await this.post(
        initialize,
        lostSessionId ? { [AGENT_DECK_RECOVERED_SESSION_HEADER]: lostSessionId } : undefined,
      );
    } catch (error) {
      this.log(`[agent-deck] bridge: re-initialize failed: ${describeError(error)}`);
      return false;
    }

    if (!response.ok) {
      this.log(`[agent-deck] bridge: re-initialize rejected with HTTP ${response.status}`);
      return false;
    }

    this.captureSessionId(response);
    if ((await readBodyText(response)) === undefined) {
      // A handshake we could not read to the end is not a session we can trust —
      // drop it so the next request takes the 404 path and recovers cleanly.
      this.setSessionId(undefined);
      this.log('[agent-deck] bridge: re-initialize response was cut off; will retry');
      return false;
    }
    if (!this.sessionId) {
      this.log('[agent-deck] bridge: re-initialize returned no session id');
      return false;
    }

    if (this.cachedInitialized) {
      try {
        const ack = await this.post(this.cachedInitialized);
        await readBodyText(ack);
      } catch (error) {
        this.log(`[agent-deck] bridge: initialized notification failed: ${describeError(error)}`);
      }
    }

    // The replacement exists, so the server has been told which session it stands
    // in for and nothing is left unresolved for this client.
    this.unresolvedSessionId = undefined;
    this.recoveryCount += 1;

    // Only a deck the client bound itself can be lost here. Following the folder
    // assignment somewhere else is the reconnect working as intended, and latching
    // on it would wedge every host that never calls `bind_workspace`.
    this.boundDeckId = await this.resolveSessionDeck();
    // Read the client's choice *after* the probe, never before it. A binding answer
    // from the session we just lost can land during any of the awaits above, and it
    // is a later statement of what the client wants than anything snapshotted
    // earlier — reading a stale `undefined` here would clear the refusal that answer
    // just latched and let the next mutation through on the wrong deck.
    const chosen = this.clientChosenDeckId;
    if (chosen === undefined || this.boundDeckId === chosen) {
      // Either the client never chose, or a later restart put us back where it was.
      this.deckAwaitingRebind = undefined;
    } else {
      // Latched, not just reported: every deck-scoped call waits for the client to
      // bind again, so none of them lands on this deck by accident.
      this.deckAwaitingRebind = { chosen };
      this.log(
        `[agent-deck] bridge: ${deckChangeNotice(this.boundDeckId, chosen)} — deck-scoped ` +
          'requests are refused until the client binds again.',
      );
    }

    this.log(`[agent-deck] bridge: reconnected with MCP session ${this.sessionId}`);
    this.notifyToolsListChanged();
    this.startServerStream();
    return true;
  }

  /**
   * Tell the host its cached tool list may be stale (NOT-235). A session that
   * outlives a backend upgrade would otherwise keep calling tools the new
   * backend no longer has. Only after a recovery — never on the first connect —
   * and only when the `initialize` result the client received declared
   * `capabilities.tools.listChanged`, so hosts that never opted in see nothing
   * new on the wire.
   */
  private notifyToolsListChanged(): void {
    if (!this.clientHandlesToolListChanged) {
      this.log(
        '[agent-deck] bridge: not sending notifications/tools/list_changed — ' +
          'the initialize result the client received did not declare capabilities.tools.listChanged',
      );
      return;
    }
    this.writeToClient({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
  }

  private async refreshLaunchTarget(): Promise<void> {
    if (!this.options.resolveTarget) {
      return;
    }
    try {
      const target = await this.options.resolveTarget();
      if (target?.headers) {
        this.launchHeaders = { ...target.headers };
      }
      if (target?.url) {
        // The assignment can name a different MCP endpoint than the one we
        // launched against; replaying to the old one would reconnect nowhere.
        this.url = target.url;
      }
    } catch (error) {
      this.log(
        `[agent-deck] bridge: could not re-read the folder assignment (${describeError(error)}); ` +
          'reconnecting with the values we launched with',
      );
    }
  }

  /**
   * Ask the recovered session which deck it actually acts on. A session deck
   * override is gone after a restart, so this is the answer to compare a pending
   * request against — and the launch header is only the fallback for a server
   * that does not expose the binding tool.
   */
  private async resolveSessionDeck(): Promise<string | undefined> {
    const headerDeck = readHeader(this.launchHeaders, AGENT_DECK_DECK_ID_HEADER);
    this.bindingProbeSeq += 1;
    // Namespaced so it can never collide with a client's own request id; the
    // answer is read here and never forwarded upstream.
    const id = `agent-deck-bridge/binding-${this.bindingProbeSeq}`;
    try {
      const response = await this.post({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name: SESSION_BINDING_TOOL, arguments: {} },
      });
      const bodyText = await readBodyText(response);
      if (!response.ok || bodyText === undefined) {
        return headerDeck;
      }
      for (const message of decodeJsonRpcMessages(response, bodyText) ?? []) {
        if (String(message.id) === id) {
          return readDeckIdFromToolResult(message.result) ?? headerDeck;
        }
      }
    } catch (error) {
      this.log(`[agent-deck] bridge: could not read the new session binding: ${describeError(error)}`);
    }
    return headerDeck;
  }

  private failRequest(message: JsonRpcMessage, reason: string): void {
    this.log(`[agent-deck] bridge: ${reason}`);
    if (message.id !== undefined && message.id !== null) {
      // No result is coming, so this call tells us nothing about the deck.
      this.pendingDeckRebinds.delete(String(message.id));
    }
    if (!isRequest(message)) {
      // Notifications have no reply channel; the log line is all we can offer.
      return;
    }
    this.writeToClient({
      jsonrpc: '2.0',
      id: message.id,
      error: { code: -32001, message: `agent-deck bridge: ${reason}` },
    });
  }

  /**
   * Server→client stream (`GET /mcp`). Reconnects on drop; a 404 here is the same
   * restart signal as on POST, so it recovers through the same path.
   */
  private startServerStream(): void {
    if (this.closed || !this.sessionId) {
      return;
    }
    this.streamAbort?.abort();
    const abort = new AbortController();
    this.streamAbort = abort;
    void this.consumeServerStream(abort);
  }

  private async consumeServerStream(abort: AbortController): Promise<void> {
    const sessionId = this.sessionId;
    // A response that arrives over this stream belongs to the session that opened
    // it, the same way a POST reply belongs to the session it was sent on.
    const generation = this.sessionGeneration;
    // NOT-513: same host-session id as requestHeaders() (the inline headers
    // here skip that helper for the stream Accept type).
    const hostSessionId = resolveHostSessionId();
    try {
      const response = await this.fetchImpl(this.url, {
        method: 'GET',
        headers: {
          ...this.launchHeaders,
          ...this.standingAdminHeader(),
          Accept: 'text/event-stream',
          [SESSION_HEADER]: sessionId!,
          [AGENT_DECK_BRIDGE_LIVENESS_HEADER]: AGENT_DECK_BRIDGE_LIVENESS_V1,
          ...(hostSessionId ? { [AGENT_DECK_HOST_SESSION_ID_HEADER]: hostSessionId } : {}),
        },
        signal: abort.signal,
      });

      if (isSessionInvalidResponse(response.status, await peekBody(response))) {
        if (!abort.signal.aborted) {
          // Same rule as on POST: only re-initialize if this stream's session is
          // still the current one, otherwise a POST already recovered it.
          await this.ensureRecovered(sessionId);
        }
        return;
      }

      if (!response.ok || !response.body) {
        // 405 means this server has no server→client stream; stay POST-only.
        return;
      }

      const decoder = new TextDecoder();
      let buffer = '';
      // Node's fetch body is async-iterable at runtime; the DOM lib types it as
      // a ReadableStream only.
      const stream = response.body as unknown as AsyncIterable<Uint8Array>;
      for await (const chunk of stream) {
        buffer += decoder.decode(chunk, { stream: true });
        const lastBreak = buffer.lastIndexOf('\n');
        if (lastBreak === -1) {
          continue;
        }
        const complete = buffer.slice(0, lastBreak + 1);
        buffer = buffer.slice(lastBreak + 1);
        for (const message of parseSseMessages(complete)) {
          this.writeToClient(message, generation);
        }
      }
    } catch {
      // Abort or socket reset — the retry below decides whether to come back.
    }

    if (abort.signal.aborted || this.closed || this.sessionId !== sessionId) {
      return;
    }
    await delay(this.options.streamRetryDelayMs ?? 1_000);
    if (!abort.signal.aborted && !this.closed && this.sessionId === sessionId) {
      this.startServerStream();
    }
  }
}

/**
 * JSON-RPC messages out of a response body, whichever framing the server chose.
 * `undefined` means the body was not JSON at all — the caller logs that; an empty
 * array is a legitimately empty body (202 Accepted for a notification).
 */
function decodeJsonRpcMessages(response: Response, bodyText: string): JsonRpcMessage[] | undefined {
  if (!bodyText.trim()) {
    return [];
  }
  if ((response.headers.get('content-type') ?? '').includes('text/event-stream')) {
    return parseSseMessages(bodyText);
  }
  try {
    const parsed = JSON.parse(bodyText) as JsonRpcMessage | JsonRpcMessage[];
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return undefined;
  }
}

/**
 * Read a response body, distinguishing "empty" from "the connection died before
 * the body finished". `fetch` resolves as soon as the headers land, so a server
 * that restarts mid-response rejects here — and an unhandled rejection at this
 * point used to take the whole bridge process down with it.
 */
async function readBodyText(response: Response): Promise<string | undefined> {
  try {
    return await response.text();
  } catch {
    return undefined;
  }
}

async function peekBody(response: Response): Promise<string> {
  if (response.ok) {
    return '';
  }
  return (await readBodyText(response)) ?? '';
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** A timer we can cancel, so shutdown is not held open by its own deadline. */
function deadlineTimer(ms: number): { expired: Promise<void>; cancel: () => void } {
  let handle: NodeJS.Timeout | undefined;
  const expired = new Promise<void>((resolve) => {
    handle = setTimeout(resolve, ms);
  });
  return {
    expired,
    cancel: () => {
      if (handle) {
        clearTimeout(handle);
      }
    },
  };
}

/** Await a gate without adopting its failure — the caller has its own error path. */
function settled(promise: Promise<unknown> | undefined): Promise<void> {
  return promise ? promise.then(noop, noop) : Promise.resolve();
}

function noop(): void {
  // Intentionally empty.
}

/** One phrasing of "this session is not on the deck you bound", used on both paths. */
function deckChangeNotice(currentDeck: string | undefined, chosenDeck: string | undefined): string {
  return (
    `the MCP server restarted and the new session is bound to deck ${currentDeck ?? '(none)'}, ` +
    `not ${chosenDeck ?? '(none)'}`
  );
}

/**
 * The way out, naming the deck to bind back to. Without the id an agent tends to
 * reach for the first deck in the sentence — the one it must not act on.
 */
function rebindInstruction(chosenDeck: string | undefined): string {
  return chosenDeck
    ? `re-bind with bind_workspace(deckId: "${chosenDeck}")`
    : 're-bind with bind_workspace';
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
