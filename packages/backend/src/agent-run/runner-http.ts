/**
 * NOT-1279 repair: the production HTTP Runner transport behind the reversible
 * executor flag (`AGENT_DECK_RUNNER_EXECUTOR=1`).
 *
 * The shared submit library (NOT-1272) is not merged into this tree, so the
 * production hosts (backend `agent-run-api/host.ts`, CLI `run.ts`) wire this
 * transport instead of relying on test-only dependency injection. It speaks
 * a small REST contract to the Runner service at `AGENT_DECK_RUNNER_URL`:
 *
 * - `POST /runs` — submit, `Idempotency-Key: <submitKey>` header (the Deck
 *   run id); a `409` replay returns the already-accepted snapshot.
 * - `GET /runs/:runId` — one run by Runner-side id.
 * - `GET /runs/by-submit-key/:submitKey` — reconciliation after an uncertain
 *   submit.
 * - `POST /runs/:runId/cancel` — cancel one run.
 *
 * Failure taxonomy (see `./runner.ts`): only a *confirmed* non-acceptance
 * may throw {@link RunnerPreSubmitError} and fall back locally — a refused
 * connection/DNS failure before any connection, an invalid/missing base
 * URL, or an HTTP 4xx refusal. Timeouts, mid-flight failures and 5xx are
 * uncertain: the service reconciles by submit key and never falls back.
 */
import {
  RunnerPreSubmitError,
  RunnerSubmitUncertainError,
  RUNNER_TERMINAL_STATES,
  type RunnerExecutorTransport,
  type RunnerRunSnapshot,
  type RunnerRunState,
  type RunnerSubmitInput,
} from './runner';

export const RUNNER_URL_ENV_VAR = 'AGENT_DECK_RUNNER_URL';
export const RUNNER_TOKEN_ENV_VAR = 'AGENT_DECK_RUNNER_TOKEN';
export const RUNNER_TIMEOUT_ENV_VAR = 'AGENT_DECK_RUNNER_TIMEOUT_MS';

/** Default per-request budget; a timeout is uncertain, never pre-submit. */
export const DEFAULT_RUNNER_HTTP_TIMEOUT_MS = 30_000;

export type HttpRunnerExecutorConfig = {
  /** Runner base URL, e.g. `https://runner.example:8443`. Empty = unconfigured. */
  baseUrl: string;
  /** Bearer token presented when the Runner requires one. */
  token?: string;
  /** Per-request timeout in ms. Defaults to {@link DEFAULT_RUNNER_HTTP_TIMEOUT_MS}. */
  timeoutMs?: number;
  /** Fetch seam (tests); defaults to the global `fetch`. */
  fetch?: typeof fetch;
};

/** Parse one Runner snapshot body; returns null when the shape is not a snapshot. */
function parseSnapshot(body: unknown): RunnerRunSnapshot | null {
  if (!body || typeof body !== 'object') {
    return null;
  }
  const record = body as Record<string, unknown>;
  const states: readonly string[] = ['starting', 'running', ...RUNNER_TERMINAL_STATES];
  if (
    typeof record.runId !== 'string' ||
    !record.runId ||
    typeof record.state !== 'string' ||
    !states.includes(record.state)
  ) {
    return null;
  }
  return {
    runId: record.runId,
    state: record.state as RunnerRunState,
    sessionId: typeof record.sessionId === 'string' ? record.sessionId : null,
    ...(typeof record.startedAt === 'string' ? { startedAt: record.startedAt } : {}),
    ...(Array.isArray(record.events) ? { events: record.events as RunnerRunSnapshot['events'] } : {}),
  };
}

/** Node connection/DNS failure codes prove no connection was ever established. */
function isConnectionRefused(error: unknown): boolean {
  const cause = (error as { cause?: unknown } | null)?.cause;
  const code = (cause as { code?: unknown } | null)?.code;
  return code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'ENETUNREACH';
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Create the HTTP Runner transport. An empty/invalid `baseUrl` yields a
 * transport whose submits fail *confirmed pre-submit* (so the flag-on host
 * falls back locally, explicitly) and whose reads fail closed as errors the
 * poller treats as absent — never as a terminal Runner outcome.
 */
export function createHttpRunnerExecutor(config: HttpRunnerExecutorConfig): RunnerExecutorTransport {
  const doFetch = config.fetch ?? fetch;
  const timeoutMs = config.timeoutMs ?? DEFAULT_RUNNER_HTTP_TIMEOUT_MS;
  let baseUrl = '';
  let configError: string | null = null;
  try {
    const parsed = new URL(config.baseUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`unsupported protocol ${parsed.protocol}`);
    }
    baseUrl = parsed.toString().replace(/\/+$/, '');
  } catch {
    configError = config.baseUrl.trim()
      ? `invalid ${RUNNER_URL_ENV_VAR} value; Runner forwarding is not configured`
      : `${RUNNER_URL_ENV_VAR} is not configured; Runner forwarding is unavailable`;
  }

  const headers = (extra?: Record<string, string>): Record<string, string> => ({
    accept: 'application/json',
    ...(config.token ? { authorization: `Bearer ${config.token}` } : {}),
    ...extra,
  });

  const request = async (
    path: string,
    init: { method: string; submitKey?: string; body?: unknown },
  ): Promise<{ status: number; body: unknown }> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    try {
      const response = await doFetch(`${baseUrl}${path}`, {
        method: init.method,
        headers: headers({
          ...(init.submitKey ? { 'idempotency-key': init.submitKey } : {}),
          ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
        }),
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
        signal: controller.signal,
      });
      const text = await response.text();
      let body: unknown = null;
      if (text) {
        try {
          body = JSON.parse(text) as unknown;
        } catch {
          body = null;
        }
      }
      return { status: response.status, body };
    } finally {
      clearTimeout(timer);
    }
  };

  const requireSnapshot = (label: string, status: number, body: unknown): RunnerRunSnapshot => {
    const snapshot = parseSnapshot(body);
    if (!snapshot) {
      throw new RunnerSubmitUncertainError(`${label} returned HTTP ${status} without a run snapshot`);
    }
    return snapshot;
  };

  const readSnapshot = async (label: string, path: string): Promise<RunnerRunSnapshot | null> => {
    if (configError) {
      throw new Error(configError);
    }
    const { status, body } = await request(path, { method: 'GET' });
    if (status === 404) {
      return null;
    }
    if (status < 200 || status >= 300) {
      throw new Error(`${label} failed with HTTP ${status}`);
    }
    return parseSnapshot(body);
  };

  return {
    async submit(input: RunnerSubmitInput): Promise<RunnerRunSnapshot> {
      if (configError) {
        throw new RunnerPreSubmitError(configError);
      }
      let outcome: { status: number; body: unknown };
      try {
        outcome = await request('/runs', { method: 'POST', submitKey: input.submitKey, body: input });
      } catch (error) {
        if (isAbort(error)) {
          throw new RunnerSubmitUncertainError(
            `Runner submit timed out after ${timeoutMs} ms; acceptance is possible: ${errorText(error)}`,
          );
        }
        if (isConnectionRefused(error)) {
          throw new RunnerPreSubmitError(`Runner unreachable before submit: ${errorText(error)}`);
        }
        throw new RunnerSubmitUncertainError(`Runner submit outcome is uncertain: ${errorText(error)}`);
      }
      if (outcome.status >= 200 && outcome.status < 300) {
        return requireSnapshot('Runner submit', outcome.status, outcome.body);
      }
      if (outcome.status === 409) {
        // Idempotent replay: the Runner already accepted this submit key.
        return requireSnapshot('Runner submit replay', outcome.status, outcome.body);
      }
      if (outcome.status >= 400 && outcome.status < 500) {
        throw new RunnerPreSubmitError(`Runner refused the submit before acceptance (HTTP ${outcome.status})`);
      }
      throw new RunnerSubmitUncertainError(`Runner submit outcome is uncertain (HTTP ${outcome.status})`);
    },
    lookupBySubmitKey(submitKey: string): Promise<RunnerRunSnapshot | null> {
      return readSnapshot('Runner lookup by submit key', `/runs/by-submit-key/${encodeURIComponent(submitKey)}`);
    },
    getRun(runId: string): Promise<RunnerRunSnapshot | null> {
      return readSnapshot('Runner get run', `/runs/${encodeURIComponent(runId)}`);
    },
    async cancelRun(runId: string): Promise<RunnerRunSnapshot | null> {
      if (configError) {
        throw new Error(configError);
      }
      const { status, body } = await request(`/runs/${encodeURIComponent(runId)}/cancel`, { method: 'POST' });
      if (status === 404) {
        return null;
      }
      if (status < 200 || status >= 300) {
        throw new Error(`Runner cancel failed with HTTP ${status}`);
      }
      return parseSnapshot(body);
    },
  };
}

/**
 * The production transport from the environment. Always returns a transport:
 * with `AGENT_DECK_RUNNER_EXECUTOR=1` but no `AGENT_DECK_RUNNER_URL`, submits
 * fail confirmed pre-submit and the service takes its local fallback path —
 * the flag never silently pretends a run was forwarded.
 */
export function createRunnerExecutorFromEnv(env: NodeJS.ProcessEnv = process.env): RunnerExecutorTransport {
  const timeoutRaw = Number(env[RUNNER_TIMEOUT_ENV_VAR]);
  return createHttpRunnerExecutor({
    baseUrl: env[RUNNER_URL_ENV_VAR] ?? '',
    token: env[RUNNER_TOKEN_ENV_VAR]?.trim() || undefined,
    ...(Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? { timeoutMs: timeoutRaw } : {}),
  });
}
