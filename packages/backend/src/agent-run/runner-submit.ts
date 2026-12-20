/**
 * NOT-1279: the production Runner transport, built on the NOT-1272 shared
 * submit library (vendored at `./runner-submit/`, see its provenance
 * headers) instead of a Deck-invented REST contract.
 *
 * Deck speaks the library's typed client (`createSubmitClient`): submits
 * are v1 jobs bound to the caller's grant (`job.grantId` + the mode scope
 * from `requiredScopeForMode`), authenticated by the envelope the library
 * builds (`{ ownerId, grantId, reference }`). Production hosts resolve
 * that credential per run through a {@link RunnerGrantProvider} backed
 * by the NOT-1268 grant store: `issueForRun` mints a scoped, five-minute
 * grant bound to this run id, workspace, deck, and profile, and
 * `credentialForRun` renews it (issuer-only rotation) before expiry, so
 * a renewed credential is picked up by the next operation instead of a
 * process-wide static pair captured at construction. The static
 * `grantId`/`authReference` config remains only for embedders/tests
 * driving a fixture transport. The library client validates the job and
 * grant locally, correlates responses by `replyTo`, and maps service
 * refusals to typed errors. Deck supplies only the transport: one HTTP
 * POST per protocol message to `AGENT_DECK_RUNNER_URL`; response
 * messages are handed back to the client through `onMessage`. No other
 * wire shape, path, or header is invented, and no credential travels
 * outside the library envelope.
 *
 * Failure taxonomy (see `./runner.ts`) is decided by the library's
 * interface, never by HTTP status: receiving any HTTP response proves
 * the request was sent, so HTTP statuses (400–599 alike) prove nothing
 * about acceptance. Only interface-defined refusals that guarantee
 * non-acceptance become {@link RunnerPreSubmitError} (local fallback):
 *
 * - local validation failures before anything is sent (`TypeError` from
 *   `createJob`/the client, `OwnerAuthError` from the client's local
 *   credential checks), and
 * - service refusals the library defines as pre-acceptance rejections:
 *   `owner_unauthorized` (the service authenticates before creating the
 *   job) and `invalid_job` (the service validates before creating it).
 *
 * Everything else — transport failures including timeouts, `5xx`,
 * malformed responses, unknown codes — is
 * {@link RunnerSubmitUncertainError}: acceptance is possible, so the
 * service reconciles by submit key and never falls back. Because this
 * adapter submits with `id` = Deck run id and `idempotencyKey` = submit
 * key (= Deck run id, allocated by the service before submit), lookup by
 * submit key is the library `status(runId)`/`resume(runId)` read, and a
 * re-submit of the same job would dedupe to the same Runner job.
 */
import {
  RunnerPreSubmitError,
  RunnerSubmitUncertainError,
  type RunnerExecutorTransport,
  type RunnerRunSnapshot,
  type RunnerRunState,
  type RunnerSubmitInput,
} from './runner';
import type { RunLogLine } from './records';
import {
  JobNotFoundError,
  OwnerAuthError,
  ResumeUnavailableError,
  createSubmitClient,
} from './runner-submit/client';
import { createJob, requiredScopeForMode } from './runner-submit/protocol';

/** Runner message endpoint (one HTTP POST per protocol message). */
export const RUNNER_URL_ENV_VAR = 'AGENT_DECK_RUNNER_URL';
/** Authenticated owner id presented in the library auth envelope. */
export const RUNNER_OWNER_ENV_VAR = 'AGENT_DECK_RUNNER_OWNER_ID';
/** Grant id the submitted job is bound to (`job.grantId`). */
export const RUNNER_GRANT_ID_ENV_VAR = 'AGENT_DECK_RUNNER_GRANT_ID';
/** Opaque grant credential reference presented in the auth envelope. */
export const RUNNER_GRANT_REFERENCE_ENV_VAR = 'AGENT_DECK_RUNNER_GRANT_REFERENCE';
export const RUNNER_TIMEOUT_ENV_VAR = 'AGENT_DECK_RUNNER_TIMEOUT_MS';

/** Default per-request budget; a timeout is uncertain, never pre-submit. */
export const DEFAULT_RUNNER_HTTP_TIMEOUT_MS = 30_000;

/** The injected transport shape the NOT-1272 client consumes. */
export type RunnerSubmitTransport = {
  send(message: unknown): Promise<unknown>;
  onMessage?(handler: (message: unknown) => void): unknown;
};

/** One scoped grant credential as presented in the library auth envelope. */
export type RunnerGrantCredential = {
  /** Grant id the job is bound to (`job.grantId` + envelope `grantId`). */
  grantId: string;
  /** Opaque grant credential reference (envelope `reference`; never logged). */
  authReference: string;
  /** ISO expiry when the issuer knows it; drives renewal timing upstream. */
  expiresAt?: string;
};

/**
 * Per-run scoped-grant source (NOT-1268). Production hosts back this with
 * the grant store (`issueRunnerGrant`/`renewGrant`): every submit mints a
 * grant bound to that run id/workspace/deck/profile, and later operations
 * renew the same grant before expiry. Throwing from `issueForRun` means
 * no credential exists, so the submit fails confirmed pre-submit.
 */
export type RunnerGrantProvider = {
  /** Mint (or renew) the scoped credential for one submit. */
  issueForRun(input: RunnerSubmitInput): RunnerGrantCredential | Promise<RunnerGrantCredential>;
  /**
   * Fresh credential for an already-submitted run — renews the run's grant
   * before expiry or recovers it after a restart — or `null` to keep
   * `current` (still valid, or nothing better available).
   */
  credentialForRun(
    runId: string,
    current: RunnerGrantCredential | null,
  ): RunnerGrantCredential | null | Promise<RunnerGrantCredential | null>;
};

export type SubmitRunnerExecutorConfig = {
  /** Library transport (HTTP message transport in production, fixture in tests). */
  transport: RunnerSubmitTransport;
  /** Authenticated owner id; submitted jobs are owned by it. */
  ownerId: string;
  /**
   * Per-run scoped-grant provider (production). When present it takes
   * precedence over the static pair below, which then only serves
   * embedders/tests driving a fixture transport.
   */
  grantProvider?: RunnerGrantProvider;
  /** Static grant id for every submitted job (fixture/embedder path only). */
  grantId?: string;
  /** Static opaque grant credential reference (fixture/embedder path only). */
  authReference?: string;
  /** Per-request timeout in ms passed to the library client. */
  timeoutMs?: number;
  /** Clock seam for job `createdAt` (tests). */
  now?: () => number;
  /** Fetch seam for the HTTP transport when `transport` is built by {@link createHttpSubmitTransport}. */
  fetch?: typeof fetch;
};

type ProtocolEvent = {
  kind?: unknown;
  seq?: unknown;
  ts?: unknown;
  payload?: Record<string, unknown> | null;
};

type ProtocolStatus = { jobId: string; status: string; seq: number; cursor: string };

type SubmitClientLike = {
  submit(job: unknown, options?: { timeoutMs?: number }): Promise<ProtocolStatus & { runId: string }>;
  status(jobId: string, options?: { timeoutMs?: number }): Promise<ProtocolStatus>;
  resume(
    jobId: string,
    options?: { cursor?: string; timeoutMs?: number },
  ): Promise<{ jobId: string; events: ProtocolEvent[]; cursor: string; status?: ProtocolStatus }>;
  cancel(
    jobId: string,
    options?: { timeoutMs?: number },
  ): Promise<ProtocolStatus & { event?: ProtocolEvent }>;
};

function mapRunnerState(status: string): RunnerRunState {
  switch (status) {
    case 'queued':
      return 'starting';
    case 'running':
      return 'running';
    case 'completed':
      return 'ended';
    case 'failed':
      return 'error';
    case 'canceled':
      return 'canceled';
    case 'lost':
      return 'died';
    default:
      return 'starting';
  }
}

function eventTs(event: ProtocolEvent): string {
  return typeof event.ts === 'number' && Number.isFinite(event.ts)
    ? new Date(event.ts).toISOString()
    : new Date().toISOString();
}

/** Map one library event onto Deck shadow-log lines (status events carry no line). */
function mapProtocolEvent(event: ProtocolEvent): RunLogLine[] {
  const ts = eventTs(event);
  const payload = event.payload ?? {};
  switch (event.kind) {
    case 'log':
      return typeof payload.text === 'string' && payload.text
        ? [{ t: 'text', ts, text: payload.text }]
        : [];
    case 'artifact': {
      const ref = typeof payload.artifactRef === 'string' ? payload.artifactRef : '';
      return [{ t: 'notice', ts, message: ref ? `artifact ${ref}` : 'artifact', sessionId: null }];
    }
    case 'terminal': {
      const reason = typeof payload.reason === 'string' && payload.reason ? payload.reason : null;
      switch (payload.status) {
        case 'completed':
          return [
            { t: 'result', ts, sessionId: null, subtype: 'success', result: reason ?? 'completed' },
            { t: 'end', ts, sessionId: null },
          ];
        case 'failed':
          return [{ t: 'error', ts, message: reason ?? 'Runner run failed', sessionId: null }];
        case 'canceled':
          return [{ t: 'canceled', ts, sessionId: null }];
        case 'lost':
          return [{ t: 'error', ts, message: reason ?? 'Runner run lost', sessionId: null }];
        default:
          return [];
      }
    }
    default:
      return [];
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown): string | null {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : null;
}

/**
 * Interface-defined refusals that guarantee non-acceptance (see the module
 * header). HTTP statuses never reach this function: the HTTP transport
 * throws on any non-2xx response, which the library surfaces as a
 * transport error, and transport errors are uncertain — the service
 * reconciles by submit key instead of falling back.
 */
function isPreSubmitRefusal(error: unknown): boolean {
  if (error instanceof OwnerAuthError) {
    return true;
  }
  if (error instanceof TypeError) {
    // Local job/grant validation threw before the request was sent.
    return true;
  }
  return errorCode(error) === 'invalid_job';
}

type AccruedRun = {
  cursor?: string;
  lastSeq: number;
  events: RunLogLine[];
  state: RunnerRunState;
};

/**
 * Create the Deck Runner transport over a NOT-1272 submit client. Each
 * operation builds a fresh library client over the shared transport and
 * closes it when the operation settles, so no subscription or pending
 * state outlives the call. The grant credential is likewise resolved per
 * operation: submits mint through the provider, later operations renew
 * or recover the run's scoped grant, and the resolved pair is presented
 * in that operation's envelope (`job.grantId` on submit).
 */
export function createSubmitRunnerExecutor(
  config: SubmitRunnerExecutorConfig,
): RunnerExecutorTransport {
  const timeoutMs = config.timeoutMs ?? DEFAULT_RUNNER_HTTP_TIMEOUT_MS;
  const now = config.now ?? Date.now;
  const accrued = new Map<string, AccruedRun>();
  /** Per-run credentials resolved from the provider (grant id never changes per run). */
  const credentialsByRun = new Map<string, RunnerGrantCredential>();

  const staticCredential = (): RunnerGrantCredential => ({
    grantId: config.grantId ?? '',
    authReference: config.authReference ?? '',
  });

  const credentialForSubmit = async (input: RunnerSubmitInput): Promise<RunnerGrantCredential> => {
    if (!config.grantProvider) {
      return staticCredential();
    }
    const credential = await config.grantProvider.issueForRun(input);
    credentialsByRun.set(input.runId, credential);
    return credential;
  };

  const credentialForRun = async (runId: string): Promise<RunnerGrantCredential> => {
    const current = credentialsByRun.get(runId) ?? null;
    if (config.grantProvider) {
      const fresh = await config.grantProvider.credentialForRun(runId, current);
      if (fresh) {
        credentialsByRun.set(runId, fresh);
        return fresh;
      }
      if (current) {
        return current;
      }
      throw new Error(`no Runner grant credential available for run ${runId}`);
    }
    return current ?? staticCredential();
  };

  const withClient = async <T>(
    credential: RunnerGrantCredential,
    fn: (client: SubmitClientLike) => Promise<T>,
  ): Promise<T> => {
    const client = createSubmitClient({
      transport: config.transport,
      ownerId: config.ownerId,
      grantId: credential.grantId,
      authReference: credential.authReference,
      now,
    }) as SubmitClientLike & { close(): void };
    try {
      return await fn(client);
    } finally {
      client.close();
    }
  };

  const accruedFor = (jobId: string): AccruedRun => {
    let run = accrued.get(jobId);
    if (!run) {
      run = { lastSeq: 0, events: [], state: 'starting' };
      accrued.set(jobId, run);
    }
    return run;
  };

  const accrue = (jobId: string, events: ProtocolEvent[]): void => {
    const run = accruedFor(jobId);
    for (const event of events) {
      if (typeof event.seq === 'number' && event.seq <= run.lastSeq) {
        continue;
      }
      if (typeof event.seq === 'number') {
        run.lastSeq = event.seq;
      }
      run.events.push(...mapProtocolEvent(event));
    }
  };

  const snapshotOf = (jobId: string): RunnerRunSnapshot => {
    const run = accruedFor(jobId);
    return { runId: jobId, state: run.state, sessionId: null, events: [...run.events] };
  };

  /** Accrue new events via `resume`, then read the authoritative status snapshot. */
  const snapshotForJob = async (jobId: string): Promise<RunnerRunSnapshot | null> => {
    const run = accruedFor(jobId);
    const credential = await credentialForRun(jobId);
    return withClient(credential, async (client) => {
      try {
        const resumed = await client.resume(jobId, { cursor: run.cursor, timeoutMs });
        accrue(jobId, resumed.events ?? []);
        run.cursor = resumed.cursor;
        if (resumed.status) {
          run.state = mapRunnerState(resumed.status.status);
        }
      } catch (error) {
        if (error instanceof JobNotFoundError) {
          return null;
        }
        if (!(error instanceof ResumeUnavailableError)) {
          throw error;
        }
        // Events cannot be resumed right now; the status read below still
        // reports the run's state with whatever was accrued so far.
      }
      let status: ProtocolStatus;
      try {
        status = await client.status(jobId, { timeoutMs });
      } catch (error) {
        if (error instanceof JobNotFoundError) {
          return null;
        }
        throw error;
      }
      run.state = mapRunnerState(status.status);
      return snapshotOf(jobId);
    });
  };

  const buildJob = (input: RunnerSubmitInput, credential: RunnerGrantCredential): unknown => {
    const mode = input.tools;
    const scope = requiredScopeForMode(mode);
    return createJob(
      {
        id: input.runId,
        idempotencyKey: input.submitKey,
        owner: { kind: 'deck', id: config.ownerId },
        clientId: input.client,
        accountId: input.deckId,
        prompt: input.prompt,
        mode,
        deckId: input.deckId,
        profileId: `profile-${mode}`,
        workspace: { path: input.cwd, ref: input.cwd },
        weight: 1,
        constraints: { capabilities: mode === 'edit' ? ['read', 'write'] : ['read'] },
        resumeAffinity: input.resumeId ?? null,
        outbox: [`job-events:${input.runId}`],
        callback: { ref: `callback:${input.runId}` },
        requiredScopes: scope ? [scope] : [],
        grantId: credential.grantId,
      },
      { now },
    );
  };

  return {
    async submit(input: RunnerSubmitInput): Promise<RunnerRunSnapshot> {
      let credential: RunnerGrantCredential;
      try {
        // Mint this run's scoped grant first: without a credential nothing
        // can be sent, so acceptance is confirmed impossible.
        credential = await credentialForSubmit(input);
      } catch (error) {
        throw new RunnerPreSubmitError(`Runner grant issuance refused before send: ${errorMessage(error)}`);
      }
      let job: unknown;
      try {
        job = buildJob(input, credential);
      } catch (error) {
        // createJob validation is local: nothing was sent, so acceptance
        // is confirmed impossible and local fallback cannot double-run.
        throw new RunnerPreSubmitError(`Runner submit refused before send: ${errorMessage(error)}`);
      }
      let ack: ProtocolStatus & { runId: string };
      try {
        ack = await withClient(credential, (client) => client.submit(job, { timeoutMs }));
      } catch (error) {
        if (isPreSubmitRefusal(error)) {
          throw new RunnerPreSubmitError(`Runner refused the submit before acceptance: ${errorMessage(error)}`);
        }
        throw new RunnerSubmitUncertainError(
          `Runner submit outcome is uncertain; acceptance is possible: ${errorMessage(error)}`,
        );
      }
      const jobId = ack.jobId || input.runId;
      accruedFor(jobId).state = mapRunnerState(ack.status);
      return { runId: jobId, state: mapRunnerState(ack.status), sessionId: null, events: [] };
    },
    // The adapter submits with job id = Deck run id = submit key, so the
    // key-addressed reconciliation read is the library status/resume read
    // for that id (valid across restarts, with no local state required).
    lookupBySubmitKey(submitKey: string): Promise<RunnerRunSnapshot | null> {
      return snapshotForJob(submitKey);
    },
    getRun(runId: string): Promise<RunnerRunSnapshot | null> {
      return snapshotForJob(runId);
    },
    async cancelRun(runId: string): Promise<RunnerRunSnapshot | null> {
      let result: ProtocolStatus & { event?: ProtocolEvent };
      try {
        const credential = await credentialForRun(runId);
        result = await withClient(credential, (client) => client.cancel(runId, { timeoutMs }));
      } catch (error) {
        if (error instanceof JobNotFoundError) {
          return null;
        }
        throw error;
      }
      if (result.event) {
        accrue(runId, [result.event]);
      }
      accruedFor(runId).state = mapRunnerState(result.status);
      return snapshotOf(runId);
    },
  };
}

export type HttpSubmitTransportConfig = {
  /** Runner message endpoint URL (one HTTP POST per protocol message). */
  endpoint: string;
  /** Per-request abort budget in ms. Defaults to {@link DEFAULT_RUNNER_HTTP_TIMEOUT_MS}. */
  timeoutMs?: number;
  /** Fetch seam (tests); defaults to the global `fetch`. */
  fetch?: typeof fetch;
};

/**
 * The production library transport: POST each protocol message JSON to the
 * Runner endpoint and emit the JSON response message (correlated by the
 * library client via `payload.replyTo`) to subscribers. Any failure —
 * connect error, timeout, non-2xx status, malformed body — throws, which
 * the library surfaces as a transport error: acceptance stays possible
 * and Deck reconciles by submit key. In particular an HTTP error status
 * is never treated as proof of non-acceptance here.
 */
export function createHttpSubmitTransport(config: HttpSubmitTransportConfig): RunnerSubmitTransport {
  const doFetch = config.fetch ?? fetch;
  const timeoutMs = config.timeoutMs ?? DEFAULT_RUNNER_HTTP_TIMEOUT_MS;
  const handlers = new Set<(message: unknown) => void>();
  return {
    async send(message: unknown): Promise<unknown> {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      timer.unref?.();
      try {
        const response = await doFetch(config.endpoint, {
          method: 'POST',
          headers: { accept: 'application/json', 'content-type': 'application/json' },
          body: JSON.stringify(message),
          signal: controller.signal,
        });
        if (!response.ok) {
          throw new Error(`Runner message endpoint returned HTTP ${response.status}`);
        }
        const text = await response.text();
        let parsed: unknown = null;
        try {
          parsed = text ? (JSON.parse(text) as unknown) : null;
        } catch {
          parsed = null;
        }
        const replyTo = (parsed as { payload?: { replyTo?: unknown } } | null)?.payload?.replyTo;
        const expected = (message as { id?: unknown } | null)?.id;
        if (!parsed || typeof parsed !== 'object' || replyTo !== expected) {
          throw new Error('Runner message endpoint returned a malformed response message');
        }
        for (const handler of [...handlers]) {
          handler(parsed);
        }
        return message;
      } finally {
        clearTimeout(timer);
      }
    },
    onMessage(handler: (message: unknown) => void): () => void {
      handlers.add(handler);
      return () => {
        handlers.delete(handler);
      };
    },
  };
}

function unconfiguredExecutor(message: string): RunnerExecutorTransport {
  return {
    async submit(): Promise<RunnerRunSnapshot> {
      throw new RunnerPreSubmitError(message);
    },
    async lookupBySubmitKey(): Promise<RunnerRunSnapshot | null> {
      throw new Error(message);
    },
    async getRun(): Promise<RunnerRunSnapshot | null> {
      throw new Error(message);
    },
    async cancelRun(): Promise<RunnerRunSnapshot | null> {
      throw new Error(message);
    },
  };
}

/**
 * The production transport from the environment. Always returns a
 * transport: with `AGENT_DECK_RUNNER_EXECUTOR=1` but incomplete Runner
 * configuration (endpoint/owner, plus a static grant pair when no
 * provider is supplied), submits fail confirmed pre-submit — nothing
 * was sent anywhere — and the service takes its local fallback path;
 * the flag never silently pretends a run was forwarded.
 *
 * Production hosts pass a NOT-1268-backed {@link RunnerGrantProvider}:
 * each submit then mints its own scoped grant (bound to run/workspace/
 * deck/profile) and the static `AGENT_DECK_RUNNER_GRANT_*` env pair is
 * not required. Without a provider the static pair is used as before
 * (embedders/tests only).
 */
export function createRunnerExecutorFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  grantProvider?: RunnerGrantProvider,
): RunnerExecutorTransport {
  const timeoutRaw = Number(env[RUNNER_TIMEOUT_ENV_VAR]);
  const timeoutMs = Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : undefined;
  const endpoint = env[RUNNER_URL_ENV_VAR]?.trim() ?? '';
  const ownerId = env[RUNNER_OWNER_ENV_VAR]?.trim() ?? '';
  const grantId = env[RUNNER_GRANT_ID_ENV_VAR]?.trim() ?? '';
  const authReference = env[RUNNER_GRANT_REFERENCE_ENV_VAR]?.trim() ?? '';
  let endpointValid = false;
  try {
    const parsed = new URL(endpoint);
    endpointValid = parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    endpointValid = false;
  }
  if (!endpointValid || !ownerId || (!grantProvider && (!grantId || !authReference))) {
    return unconfiguredExecutor(
      'Runner forwarding is not configured (endpoint/owner/grant env incomplete); refusing before send',
    );
  }
  return createSubmitRunnerExecutor({
    transport: createHttpSubmitTransport({ endpoint, timeoutMs }),
    ownerId,
    ...(grantProvider ? { grantProvider } : { grantId, authReference }),
    timeoutMs,
  });
}
