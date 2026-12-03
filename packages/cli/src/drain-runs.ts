/**
 * `agent-deck drain-runs` (NOT-750): let daemon-managed Agent Runs finish
 * before a planned restart.
 *
 *   agent-deck drain-runs --timeout <seconds> [--hold <seconds>]
 *   agent-deck drain-runs --release
 *
 * Talks to the local daemon over its host-only channel (admin-secret bearer,
 * always http://127.0.0.1:<backend port>, redirects refused). Acquisition
 * closes run admission on both launch surfaces (grant API and MCP `start_run`) and then waits — never canceling — until no live,
 * finishing, or in-flight launch remains. Success (exit 0) leaves admission
 * closed until the daemon stops (or the bounded hold expires), so the caller
 * stops the daemon next. Timeout exits 1 with the remaining run ids and the
 * daemon reopens admission. `--release` reopens admission after a failed
 * install. Explicit `agent-deck stop` never waits for a drain.
 */
import { randomBytes } from 'node:crypto';

import {
  AgentRunDrainStatusSchema,
  type AgentRunDrainStatus,
} from '@agent-deck/shared';

import { readAdminSecret } from './admin-secret';
import { readCliBackendPort } from './defaults';

const DEFAULT_POLL_MS = 1000;
/** Extra wait past the server deadline before the CLI gives up and releases. */
const CLIENT_GRACE_MS = 30_000;
const REQUEST_TIMEOUT_MS = 10_000;

export type DrainRunsArgs =
  | { kind: 'drain'; timeoutSec: number; holdSec?: number }
  | { kind: 'release' }
  | { kind: 'help' };

export function parseDrainRunsArgs(args: string[]): DrainRunsArgs | { error: string } {
  let timeoutSec: number | undefined;
  let holdSec: number | undefined;
  let releaseFlag = false;
  const seconds = (flag: string, raw: string | undefined): number | { error: string } => {
    if (raw === undefined || !/^\d+$/.test(raw)) {
      return { error: `${flag} needs a whole number of seconds` };
    }
    return Number(raw);
  };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      return { kind: 'help' };
    }
    if (arg === '--release') {
      releaseFlag = true;
    } else if (arg === '--timeout') {
      const value = seconds('--timeout', args[++i]);
      if (typeof value !== 'number') return value;
      timeoutSec = value;
    } else if (arg === '--hold') {
      const value = seconds('--hold', args[++i]);
      if (typeof value !== 'number') return value;
      holdSec = value;
    } else {
      return { error: `Unknown option: ${arg}` };
    }
  }
  if (releaseFlag) {
    if (timeoutSec !== undefined || holdSec !== undefined) {
      return { error: '--release takes no other options' };
    }
    return { kind: 'release' };
  }
  if (timeoutSec === undefined) {
    return { error: 'Missing --timeout <seconds> (or --release)' };
  }
  return { kind: 'drain', timeoutSec, ...(holdSec !== undefined ? { holdSec } : {}) };
}

export function printDrainRunsUsage(write: (line: string) => void = console.log): void {
  write(`Usage:
  agent-deck drain-runs --timeout <seconds> [--hold <seconds>]
    Close Agent Run admission and wait for daemon-managed runs to finish
    (nothing is canceled). Exit 0: drained, admission stays closed until the
    daemon stops. Exit 1: timeout (remaining run ids printed; admission reopens).
  agent-deck drain-runs --release
    Reopen run admission (for example after a failed install).`);
}

/**
 * The only production target for the drain channel: the IPv4 loopback literal
 * plus the configured backend port. `AGENT_DECK_HOST` is deliberately ignored —
 * the admin-secret bearer must never leave this host.
 */
export function drainBackendUrl(): string {
  return `http://127.0.0.1:${readCliBackendPort()}`;
}

export type DrainRunsDeps = {
  /** Test-only override; production always uses {@link drainBackendUrl}. */
  backendUrl?: string;
  fetch?: typeof fetch;
  readSecret?: () => Promise<string | null>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  pollMs?: number;
  log?: (line: string) => void;
  error?: (line: string) => void;
  /** Register an interrupt handler; returns an unregister function. */
  onInterrupt?: (handler: () => void) => () => void;
};

type Resolved = Required<Omit<DrainRunsDeps, 'backendUrl'>> & { backendUrl: string };

function resolve(deps: DrainRunsDeps): Resolved {
  return {
    backendUrl: (deps.backendUrl ?? drainBackendUrl()).replace(/\/$/, ''),
    fetch: deps.fetch ?? fetch,
    readSecret: deps.readSecret ?? readAdminSecret,
    sleep: deps.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms))),
    now: deps.now ?? Date.now,
    pollMs: deps.pollMs ?? DEFAULT_POLL_MS,
    log: deps.log ?? ((line) => console.log(line)),
    error: deps.error ?? ((line) => console.error(line)),
    onInterrupt:
      deps.onInterrupt ??
      ((handler) => {
        process.once('SIGINT', handler);
        process.once('SIGTERM', handler);
        return () => {
          process.off('SIGINT', handler);
          process.off('SIGTERM', handler);
        };
      }),
  };
}

type Reply = { status: number; body: { data?: unknown; error?: string; error_code?: string } };

/** Nothing is listening on the loopback port: the daemon is not running. */
class DaemonUnreachable extends Error {}
/** Any other transport failure (redirect refused, timeout, reset): fail closed. */
class DrainRequestFailed extends Error {}

function isConnectionRefused(error: unknown): boolean {
  for (let current: unknown = error, depth = 0; current && depth < 5; depth += 1) {
    if ((current as { code?: unknown }).code === 'ECONNREFUSED') {
      return true;
    }
    const nested = (current as { errors?: unknown }).errors;
    if (Array.isArray(nested) && nested.some(isConnectionRefused)) {
      return true;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

function describeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message : '';
  return cause && cause !== message ? `${message}: ${cause}` : message;
}

async function request(d: Resolved, secret: string, method: 'GET' | 'POST', path: string, payload?: unknown): Promise<Reply> {
  let response: Response;
  try {
    response = await d.fetch(`${d.backendUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${secret}`,
        ...(payload !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
      // Never follow a redirect: it would replay the admin-secret bearer to
      // whatever host the Location names.
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    if (isConnectionRefused(error)) {
      throw new DaemonUnreachable(describeError(error));
    }
    throw new DrainRequestFailed(describeError(error));
  }
  if (response.status >= 300 && response.status < 400) {
    // Defensive: a fetch that ignored `redirect: 'error'` must still not count as success.
    throw new DrainRequestFailed(`unexpected redirect (HTTP ${response.status})`);
  }
  let body: Reply['body'] = {};
  try {
    body = (await response.json()) as Reply['body'];
  } catch {
    // Non-JSON error page.
  }
  return { status: response.status, body };
}

function statusOf(reply: Reply): AgentRunDrainStatus | null {
  const parsed = AgentRunDrainStatusSchema.safeParse(reply.body.data);
  return parsed.success ? parsed.data : null;
}

function describeFailure(reply: Reply): string {
  if (reply.status === 401 || reply.status === 403) {
    return 'the daemon refused the host operator credentials (admin secret) for the drain channel';
  }
  return reply.body.error ?? `HTTP ${reply.status}`;
}

export async function runDrainRuns(args: string[], deps: DrainRunsDeps = {}): Promise<number> {
  const parsed = parseDrainRunsArgs(args);
  const d = resolve(deps);
  if ('error' in parsed) {
    d.error(`[agent-deck] ${parsed.error}`);
    printDrainRunsUsage(d.error);
    return 1;
  }
  if (parsed.kind === 'help') {
    printDrainRunsUsage(d.log);
    return 0;
  }

  const secret = await d.readSecret();
  if (!secret) {
    d.error('[agent-deck] No admin secret on this host (~/.agent-deck/admin-secret); start Agent Deck first.');
    return 1;
  }

  try {
    if (parsed.kind === 'release') {
      const reply = await request(d, secret, 'POST', '/api/agent-run-drain/release', {});
      const status = statusOf(reply);
      if (reply.status !== 200 || !status) {
        d.error(`[agent-deck] Release failed: ${describeFailure(reply)}`);
        return 1;
      }
      d.log('Run admission is open.');
      return 0;
    }
    return await drain(d, secret, parsed.timeoutSec, parsed.holdSec);
  } catch (error) {
    if (error instanceof DaemonUnreachable) {
      if (parsed.kind === 'release') {
        d.log('Agent Deck is not running; nothing to release.');
        return 0;
      }
      d.log('Agent Deck is not running; no daemon-managed runs to drain.');
      return 0;
    }
    if (error instanceof DrainRequestFailed) {
      d.error(`[agent-deck] The drain channel request failed: ${error.message}`);
      return 1;
    }
    throw error;
  }
}

/** A fresh client-side acquisition token (matches the daemon's `drain_<32 hex>` format). */
export function newDrainId(): string {
  return `drain_${randomBytes(16).toString('hex')}`;
}

const RELEASE_ATTEMPTS = 3;

async function drain(d: Resolved, secret: string, timeoutSec: number, holdSec?: number): Promise<number> {
  // The acquisition token is chosen before the request, so every failure
  // after this point — including a lost or unparseable acquisition response
  // — can release exactly this drain and never another operator's. The
  // daemon retires a released id, so a delayed acquisition that lands after
  // the release is refused instead of closing admission.
  const drainId = newDrainId();
  const releaseOurs = async (): Promise<string> => {
    for (let attempt = 0; attempt < RELEASE_ATTEMPTS; attempt += 1) {
      try {
        const reply = await request(d, secret, 'POST', '/api/agent-run-drain/release', { drainId });
        const status = statusOf(reply);
        if (reply.status === 200 && status && status.drainId !== drainId) {
          return 'own drain released';
        }
      } catch {
        // An unconfirmed response leaves the same cleanup safe to retry.
      }
      if (attempt + 1 < RELEASE_ATTEMPTS) {
        await d.sleep(d.pollMs);
      }
    }
    return `cleanup unconfirmed for ${drainId}; check the daemon before restarting`;
  };

  let acquired: Reply;
  try {
    acquired = await request(d, secret, 'POST', '/api/agent-run-drain', {
      timeoutSec,
      drainId,
      ...(holdSec !== undefined ? { holdSec } : {}),
    });
  } catch (error) {
    if (error instanceof DrainRequestFailed) {
      // The daemon may have accepted the acquisition before the response was lost.
      d.error(`[agent-deck] The drain channel request failed (${error.message}); ${await releaseOurs()}.`);
      return 1;
    }
    throw error;
  }
  const first = statusOf(acquired);
  if (acquired.status === 409) {
    d.error(
      `[agent-deck] Another run drain is already active (${first?.drainId ?? 'unknown'}, ${first?.state ?? 'unknown'}). ` +
        'Wait for it, or run `agent-deck drain-runs --release` if it was abandoned.',
    );
    return 1;
  }
  if (acquired.status !== 200 || !first || first.drainId !== drainId) {
    d.error(`[agent-deck] Could not start the drain: ${describeFailure(acquired)}; ${await releaseOurs()}.`);
    return 1;
  }

  let interrupted = false;
  const unregister = d.onInterrupt(() => {
    interrupted = true;
  });
  try {
    const giveUpAt = d.now() + timeoutSec * 1000 + CLIENT_GRACE_MS;
    let status: AgentRunDrainStatus = first;
    if (status.state === 'draining') {
      d.log(`Draining ${status.remaining.length} run(s); admission is closed. Waiting up to ${timeoutSec}s ...`);
    }
    for (;;) {
      if (status.state === 'held' && status.drainId === drainId) {
        d.log(
          `Drained: no daemon-managed runs remain. Run admission stays closed until the daemon stops` +
            `${status.holdExpiresAt ? ` (or until ${status.holdExpiresAt})` : ''}.`,
        );
        return 0;
      }
      if (status.drainId !== drainId) {
        const outcome = status.lastOutcome?.drainId === drainId ? status.lastOutcome : null;
        if (outcome?.result === 'timeout') {
          d.error(`[agent-deck] Drain timed out after ${timeoutSec}s; run admission reopened. Still running:`);
          for (const runId of outcome.remaining) {
            d.error(`  ${runId}`);
          }
        } else {
          d.error(`[agent-deck] Drain ended without completing (${outcome?.result ?? 'superseded'}); run admission is not held.`);
        }
        return 1;
      }
      if (interrupted) {
        d.error(`[agent-deck] Interrupted; ${await releaseOurs()}.`);
        return 130;
      }
      if (d.now() > giveUpAt) {
        d.error(`[agent-deck] Drain did not settle; ${await releaseOurs()}. Still running: ${status.remaining.join(', ') || '(none)'}`);
        return 1;
      }
      await d.sleep(d.pollMs);
      const reply = await request(d, secret, 'GET', '/api/agent-run-drain');
      const next = statusOf(reply);
      if (reply.status !== 200 || !next) {
        d.error(`[agent-deck] Lost the drain status: ${describeFailure(reply)}; ${await releaseOurs()}.`);
        return 1;
      }
      status = next;
    }
  } catch (error) {
    if (error instanceof DaemonUnreachable && interrupted === false) {
      // The daemon went away mid-drain (stopped by someone else): nothing to hold.
      d.error(`[agent-deck] The daemon stopped answering during the drain (${error.message}).`);
      return 1;
    }
    if (error instanceof DrainRequestFailed) {
      d.error(`[agent-deck] The drain channel request failed (${error.message}); ${await releaseOurs()}.`);
      return 1;
    }
    throw error;
  } finally {
    unregister();
  }
}
