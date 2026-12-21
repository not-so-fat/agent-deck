/**
 * Host-local agent run service (NOT-479).
 *
 * One execution attempt for a coding-agent client, shared by the
 * `agent-deck run` CLI and the backend: run prerequisites (brief, cwd, deck,
 * folder deck binding, Claude sign-in, codex resume provenance), client preflight, start/resume
 * planning, normalized event streaming into the canonical JSONL log, the
 * meta.json run record, and status/event reads. Callers own argument
 * parsing, presentation, and process placement (the CLI's `--detach`).
 *
 * Host lookups that differ between consumers — deck resolution and the
 * folder assignment — are injected; adapters are built from injectable
 * process seams, or replaced wholesale via `createAdapter` so tests never
 * launch a real model.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  RUN_CLIENT_PROFILES,
  RUN_SUPPORTED_CLIENTS,
  type AdapterPreflightInput,
  type AdapterStartArgs,
  type ClientAdapter,
  type RunClient,
  type RunClientProfiles,
  type RunPlaybookPin,
  type RunProcessControl,
  type RunToolsProfile,
} from './adapter';
import { createClaudeAdapter, type ClaudeAdapterDeps } from './claude';
import {
  defaultClaudeClientProbe,
  RUN_CLAUDE_NOT_INSTALLED_ERROR,
  RUN_CLAUDE_NOT_SIGNED_IN_ERROR,
  type ClaudeClientProbe,
} from './claude-probe';
import { createCodexAdapter, type CodexAdapterDeps } from './codex';
import { createCursorAdapter, type CursorAdapterDeps } from './cursor';
import { createMuseAdapter, type MuseAdapterDeps } from './muse';
import { canonicalCwd, resolveResumeProvenance, resumeNeedsProvenance } from './provenance';
import {
  appendRunLogLine,
  collectRunStatus,
  findReceiptDeckMismatch,
  hashRunToken,
  isRunPidAlive,
  listRunInfos,
  metaPathForLog,
  mintRunToken,
  newRunId,
  readRunLog,
  readRunMeta,
  reconcileRunState,
  recordRunDenial,
  runPaths,
  runsRoot,
  writeRunMeta,
  writeRunTokenPointer,
  type CollectedStatus,
  type LogRead,
  type RunLogLine,
  type RunInspectState,
  type RunMeta,
  type RunResumeOrigin,
  type RunStatusInfo,
} from './records';
import {
  RunnerPreSubmitError,
  isRunnerTerminalState,
  type RunnerExecutorTransport,
  type RunnerRunSnapshot,
} from './runner';
import { enqueueRunWake, isRunWakeTarget, removeRunWake } from './wake';
import {
  cleanupRunScratch,
  createRunScratchDir,
  isValidRunScratchId,
  removeRunScratchDir,
  scratchDirForRun,
  shouldKeepRunScratch,
  sweepRunScratchOrphans,
  KEEP_RUN_SCRATCH_ENV_VAR,
} from './scratch';
import { RUN_MODEL_RESUME_REJECTS_OVERRIDE, validateWorkerModelRequest } from './worker-model';
import {
  launcherAlive,
  legacyWorkerLimitsNotice,
  requestWorkerUnitsStopNow,
  resolveWorkerMemoryLimits,
  settleWorkerUnit,
  stopWorkerUnit,
  verifyWorkerMemoryIsolation,
  workerUnitName,
  type WorkerIsolationCheck,
  type WorkerMemoryLimits,
  type WorkerStopNowResult,
} from './worker-memory';

/** NOT-837: minimum wait before re-probing a failed worker isolation check. */
export const WORKER_ISOLATION_RETRY_MS = 30_000;

/** Grace between SIGTERM and SIGKILL for a canceled run's process group. */
export const RUN_CANCEL_KILL_GRACE_MS = 5000;

/**
 * NOT-727: delay after a cross-process cancel before the run's scratch dir is
 * re-deleted. Past the SIGKILL grace the signaled worker is dead and can no
 * longer recreate the known path, so the second deletion guarantees absence.
 */
export const RUN_CANCEL_SCRATCH_RECLEANUP_DELAY_MS = RUN_CANCEL_KILL_GRACE_MS + 1000;

/**
 * Stop one run-owned process group: SIGTERM, then SIGKILL after a grace
 * period. Never signals this process's own pid or a non-group id.
 */
export function defaultKillProcessGroup(pgid: number): void {
  if (!Number.isInteger(pgid) || pgid <= 1 || pgid === process.pid) {
    return;
  }
  try {
    process.kill(-pgid, 'SIGTERM');
  } catch {
    return;
  }
  const timer = setTimeout(() => {
    try {
      process.kill(-pgid, 'SIGKILL');
    } catch {
      // Already gone.
    }
  }, RUN_CANCEL_KILL_GRACE_MS);
  timer.unref();
}

export type RunDeck = { id: string; name: string };

/**
 * What `--playbook-version` validation needs about one pin (NOT-537):
 * which playbook the version snapshot belongs to (null when the version
 * id is unknown) and whether the requested playbook is on the run's deck.
 */
export type PlaybookPinResolution = {
  versionPlaybookId: string | null;
  playbookOnDeck: boolean;
};

/** The deck a working directory is assigned to; empty when unassigned. */
export type RunDeckBinding = { deckId?: string; deckName?: string };

export type RunAdapterDeps = {
  claude?: ClaudeAdapterDeps;
  codex?: CodexAdapterDeps;
  cursor?: CursorAdapterDeps;
  muse?: MuseAdapterDeps;
};

export type AgentRunServiceDeps = {
  /** Agent Deck home; run records live under `<homeDir>/runs/<runId>/`. */
  homeDir: string;
  resolveDeck: (ref: string) => Promise<RunDeck | null>;
  /** Read-only folder assignment lookup. The service never rewrites it. */
  resolveDeckBinding: (cwd: string) => Promise<RunDeckBinding>;
  /**
   * NOT-1347: authorization for a run whose folder has NO assignment. Hosts
   * that can prove the requested deck from owner-configured state (the CLI:
   * the user default deck, or a deck approved as a worker deck for that
   * default) return that deck's binding here; anything else returns null
   * and the run stays unassigned. Consulted only when the folder binding
   * is empty, so an existing pin always keeps precedence — a pinned folder
   * still refuses a conflicting deck, approved or not. A binding naming
   * any deck other than the requested one is ignored.
   */
  resolveAuthorizedUnpinnedBinding?: (input: {
    cwd: string;
    deck: RunDeck;
  }) => Promise<RunDeckBinding | null>;
  /** Defaults to the real `claude auth status` probe. */
  claudeProbe?: ClaudeClientProbe;
  /** Process seams for the shipped adapters (spawn, probe, SDK loader, ...). */
  adapters?: RunAdapterDeps;
  /** Replaces adapter construction entirely (fixture adapters in tests). */
  createAdapter?: (client: RunClient) => ClientAdapter;
  /** Signals one run-owned process group (NOT-481); defaults to {@link defaultKillProcessGroup}. */
  killProcessGroup?: (pgid: number) => void;
  /**
   * Version + deck-membership lookup for `--playbook-version` (NOT-537).
   * The CLI resolves it against the local database; a run that carries a
   * pin without a resolver fails closed.
   */
  resolvePlaybookPin?: (input: {
    playbookId: string;
    versionId: string;
    deckId: string;
  }) => Promise<PlaybookPinResolution>;
  /**
   * NOT-727: the daemon's tmp dir; per-run scratch dirs live directly under
   * it (`<tmpDir>/agent-deck-run-<runId>`). Defaults to `os.tmpdir()`.
   */
  tmpDir?: string;
  /** NOT-727: clock for the scratch orphan sweep's one-hour age gate; defaults to `Date.now`. */
  scratchNow?: () => number;
  /**
   * NOT-727: where scratch lifecycle notes go (kept dirs, sweep outcomes).
   * Defaults to `console.warn`.
   */
  scratchLog?: (message: string) => void;
  /**
   * NOT-727: delay after a cross-process cancel before the run's scratch dir
   * is re-deleted (the signaled worker can recreate the known path during
   * the kill grace). Defaults to
   * {@link RUN_CANCEL_SCRATCH_RECLEANUP_DELAY_MS}.
   */
  cancelRecleanupDelayMs?: number;
  /** NOT-837: override the environment-derived VPS worker limits (tests/embedders). */
  workerMemoryLimits?: WorkerMemoryLimits | null;
  /**
   * NOT-1286: environment the legacy Deck worker limits resolve from when
   * `workerMemoryLimits` is not overridden. Defaults to `process.env`.
   */
  workerMemoryEnv?: NodeJS.ProcessEnv;
  /**
   * NOT-1286: sink for the one startup notice logged when legacy Deck worker
   * limits are configured. Defaults to `console.warn`.
   */
  workerMemoryLog?: (message: string) => void;
  /** NOT-837: injectable host proof and unit stop seams. */
  verifyWorkerMemoryIsolation?: (limits: WorkerMemoryLimits) => WorkerIsolationCheck;
  stopWorkerUnit?: (unit: string) => void | Promise<void>;
  /**
   * NOT-837: stop a stopped run's unit until its launcher (pgid) has gone
   * and the unit is not running. Runs in the background from cancel,
   * shutdown and reconciliation, independent of worker output.
   */
  settleWorkerUnit?: (unit: string, launcherPgid?: number) => Promise<boolean>;
  /** NOT-837: synchronous stop of all contained workers at daemon shutdown (tests). */
  requestWorkerUnitsStopNow?: (units: string[]) => WorkerStopNowResult;
  /** NOT-837: clock for the isolation re-probe interval (tests). */
  now?: () => number;
  /**
   * NOT-1279: Runner executor transport. Production hosts wire the
   * NOT-1272 submit-client transport from the environment
   * (`createRunnerExecutorFromEnv`); absent (embedders/tests that never
   * opt in) every run stays local.
   */
  runnerExecutor?: RunnerExecutorTransport;
  /**
   * NOT-1279: reversible executor flag, evaluated per submission only.
   * Defaults to off (local). Flipping it never re-routes a run whose route
   * is already persisted; get/cancel/drain follow the persisted route.
   */
  runnerExecutorEnabled?: boolean | (() => boolean);
  /** NOT-1279: Runner snapshot poll cadence for routed runs. Defaults to 1000 ms. */
  runnerPollMs?: number;
  /** NOT-1279: poll delay seam (virtual time in tests). Defaults to a real timer. */
  runnerSleep?: (ms: number) => Promise<void>;
};

export type AgentRunRequest = {
  /** Deck name or id as the caller named it; used in remedies. */
  deckRef: string;
  client: RunClient;
  /** Absolute working directory on this host. */
  cwd: string;
  /** Brief text (already read from any file by the caller). */
  prompt: string;
  tools: RunToolsProfile;
  /** Continue this client session id under a new run. */
  resumeId?: string;
  /** Pinned playbook version for this run's MCP session (NOT-537). */
  playbookPin?: RunPlaybookPin;
  /**
   * NOT-539: deck binding already proven by a trusted caller (the MCP
   * runtime session's live deck for its launch-bound workspace). Replaces
   * the folder-assignment lookup for this run only; the CLI and the grant
   * HTTP API never set it, so they keep reading the folder assignment.
   */
  trustedBinding?: RunDeckBinding;
  /**
   * NOT-640: trusted-session id of the MCP session starting the run.
   * Recorded on the run meta so the starter keeps read access after a deck
   * switch; the CLI and grant API never set it.
   */
  startedBySessionId?: string;
  /**
   * NOT-879: the starting session's deck when it launched the run onto an
   * owner-approved worker deck. Recorded so sessions on the launching deck
   * keep get/cancel/resume access; absent on same-deck runs.
   */
  launcherDeckId?: string;
  /**
   * NOT-750: opaque per-leader wake target. The run records it privately and
   * a durable pending wake is written before the worker starts; the
   * daemon's wake dispatcher delivers it once the record is terminal. Only
   * the trusted-session start route sets it.
   */
  wakeTarget?: string;
  /** NOT-767: optional worker model (validated in {@link validate}). */
  model?: string;
};

export type PreparedRun = {
  request: AgentRunRequest;
  deck: RunDeck;
  /** Run's deck, carried as the launch deck header (see `AdapterStartArgs.launchDeckId`). */
  launchDeckId?: string;
  /** Trusted origin of `request.resumeId`, when the client requires one. */
  resumedFrom?: RunResumeOrigin;
};

/**
 * Why a run failed closed before any model call. Stable for API mapping;
 * the accompanying message stays CLI-worded for the terminal.
 */
export type AgentRunRejectionCode =
  | 'prompt_empty'
  | 'cwd_not_found'
  | 'cwd_not_directory'
  | 'deck_not_found'
  | 'deck_unassigned'
  | 'deck_mismatch'
  | 'client_unavailable'
  | 'profile_unsupported'
  | 'resume_unverified'
  // NOT-486: a host-owned `beforeStart` gate (finalization baseline capture) failed closed.
  | 'finalization_invalid'
  | 'index_dirty'
  // NOT-537: the `--playbook-version` pin is unknown, mismatched, or off-deck.
  | 'playbook_pin_invalid'
  // NOT-767: worker model allowlist / resume override.
  | 'model_unsupported'
  | 'model_resume_rejected';

export type AgentRunValidation =
  | {
      ok: true;
      deck: RunDeck;
      resumedFrom?: RunResumeOrigin;
      launchDeckId?: string;
    }
  | { ok: false; code: AgentRunRejectionCode; error: string };
export type RunLaunchOptions = {
  /** Reuse an allocated run id (the CLI's detached child). */
  runId?: string;
  /** Custom log path; meta.json is written next to it. */
  logPath?: string;
  /** Pid recorded in meta.json for liveness checks. Defaults to this process. */
  pid?: number;
  /**
   * Spawn the client as its own process group so {@link AgentRunService.cancel}
   * can stop it (NOT-481). The backend sets this; CLI runs leave it off so a
   * foreground client still receives the terminal's ^C.
   */
  ownProcessGroup?: boolean;
  /**
   * Host gate run after every validation and client preflight, immediately
   * before the run record is written and the adapter starts (NOT-486: the
   * finalization baseline). A rejection fails the launch closed with no model
   * work.
   */
  beforeStart?: () => Promise<{ ok: true } | { ok: false; code: AgentRunRejectionCode; message: string }>;
};

export type FinishedRun = {
  kind: 'finished';
  runId: string;
  logPath: string;
  metaPath: string;
  /** `canceled` when the run was canceled; `died` when abandoned at {@link AgentRunService.shutdown}. */
  state: 'ended' | 'error' | 'canceled' | 'died';
  sessionId: string | null;
  /** Deck token a session receipt named instead of the requested deck. */
  receiptMismatch: string | null;
  /** Adapter/stream failure message recorded as the `error` log line. */
  failure: string | null;
};

/** Failed closed before any run record was written. */
export type RejectedRun = { kind: 'rejected'; code: AgentRunRejectionCode; message: string };

/**
 * A run whose record is written (state `running`) and whose stream continues
 * in the background; `completion` settles at the terminal state and never
 * rejects.
 */
export type LaunchedRun = {
  kind: 'launched';
  runId: string;
  logPath: string;
  metaPath: string;
  completion: Promise<FinishedRun>;
};

export type AgentRunOutcome = RejectedRun | FinishedRun;

export type RunTerminalState = Exclude<RunInspectState, 'running'>;

export type RunCancelOutcome =
  | { kind: 'not_found' }
  /** This call canceled the run: `canceled` is recorded and the owned group signaled. */
  | { kind: 'canceled' }
  /** Already terminal: history is unchanged. */
  | { kind: 'already_terminal'; state: RunTerminalState }
  /** Running under another process that recorded no owned process group. */
  | { kind: 'not_cancelable' };

/** A `running` record that reconciliation moved to a terminal state. */
export type RunReconciliation = {
  runId: string;
  state: RunTerminalState;
  /** The run's orphaned process group was still alive and was signaled. */
  orphanSignaled: boolean;
};

/** A client whose real host preflight passed, with the profiles it can enforce. */
export type RunClientCapability = { client: RunClient } & RunClientProfiles;

export type AgentRunService = {
  /**
   * Everything a run must prove before it may start (shared with detached starters).
   * NOT-727: `start`/`launch` pass the pre-allocated run's scratch dir so the
   * Claude client probe is run-tied; standalone callers pass nothing — no run
   * exists that early — and the probe runs without a run scratch dir.
   */
  validate(request: AgentRunRequest, runContext?: AdapterPreflightInput): Promise<AgentRunValidation>;
  /** Client preflight, start plan, record, and stream one validated run to a terminal state. */
  execute(prepared: PreparedRun, launch?: RunLaunchOptions): Promise<AgentRunOutcome>;
  /** validate + execute. */
  start(request: AgentRunRequest, launch?: RunLaunchOptions): Promise<AgentRunOutcome>;
  /**
   * validate + client preflight + start plan + run record, then return
   * without waiting for the stream. Every fail-closed gate runs before this
   * resolves, so a `rejected` result means no model work was started.
   */
  launch(request: AgentRunRequest, launch?: RunLaunchOptions): Promise<RejectedRun | LaunchedRun>;
  /** Agent Deck home the run records live under. */
  readonly homeDir: string;
  /**
   * NOT-750: ids of runs this service is streaming right now (canceled or
   * abandoned runs leave once their stream has stopped). NOT-1279: Runner
   * runs mirrored by this service count too, so an operator drain keeps
   * waiting on them after the executor flag flips.
   */
  liveRunIds(): string[];
  /** Allocate a run id and record paths without starting anything. */
  allocate(logPath?: string): { runId: string; logPath: string; metaPath: string };
  status(runId: string): CollectedStatus;
  /** The run's meta.json record (captured deck, cwd, client, tools); null when absent or corrupt. */
  record(runId: string): RunMeta | null;
  list(limit: number): RunStatusInfo[];
  /** Ordered normalized events from the canonical JSONL log; null for an unknown run. */
  events(runId: string): LogRead | null;
  /**
   * Idempotent cancel (NOT-481): records a terminal `canceled` line and state,
   * suppresses anything the stream would write afterwards, and signals only
   * the run-owned process group. NOT-1279: a Runner-routed run forwards the
   * cancel to the Runner instead and resolves asynchronously; local cancels
   * keep the synchronous return.
   */
  cancel(runId: string): RunCancelOutcome | Promise<RunCancelOutcome>;
  /**
   * Restart recovery: every `running` record not owned by this service is
   * re-derived from its owner process and canonical log; terminal results are
   * persisted and orphaned process groups signaled. Still-live runs stay.
   * Runner-routed records are excluded: only the awaited
   * `reconcileRunnerRuns()` pass re-adopts them.
   */
  reconcile(): RunReconciliation[];
  /**
   * NOT-1279: restart recovery for Runner-routed records: re-adopt each
   * still-running routed run by submit key (one immediate refresh, then
   * mirroring continues in the background). Routed runs are never derived
   * from local pid liveness. Resolves with the runs this pass already moved
   * to a terminal state.
   */
  reconcileRunnerRuns(): Promise<RunReconciliation[]>;
  /** Clients whose real preflight passes on this host (no model call). */
  capabilities(): Promise<RunClientCapability[]>;
  /** Stop owned process groups without recording an outcome; they reconcile as `died`. */
  shutdown(): void;
};

/** An in-process run this service is streaming. */
type LiveRun = {
  meta: RunMeta;
  metaPath: string;
  logPath: string;
  controller: AbortController;
  sessionId: string | null;
  stopped: 'canceled' | 'abandoned' | null;
};

/** NOT-1279: a Runner run this service mirrors into its local shadow record. */
type RunnerLive = {
  meta: RunMeta;
  metaPath: string;
  logPath: string;
  /** Runner-side id once known; null until acceptance is observed. */
  runnerRunId: string | null;
  submitKey: string;
  stopped: 'canceled' | 'abandoned' | null;
  /** Local log lines already mirrored from the Runner (its events are append-only). */
  mirrored: number;
  /** True while this run's background poller is active (never two per run). */
  polling: boolean;
  /** The active poller's promise, so a racing ensure can re-check after it settles. */
  pollDone: Promise<void> | null;
  completion: Promise<FinishedRun>;
  resolve: (finished: FinishedRun) => void;
};

function recordCanceled(
  meta: RunMeta,
  metaPath: string,
  logPath: string,
  sessionId: string | null,
  scratch: { daemonTmpDir: string; log: (message: string) => void },
): void {
  const ts = new Date().toISOString();
  appendRunLogLine(logPath, { t: 'canceled', ts, sessionId });
  meta.state = 'canceled';
  meta.canceledAt = ts;
  cleanupRunScratch(meta, { daemonTmpDir: scratch.daemonTmpDir, log: scratch.log });
  writeRunMeta(metaPath, meta);
}

export function createRunAdapter(client: RunClient, deps: RunAdapterDeps = {}): ClientAdapter {
  if (client === 'codex') {
    return createCodexAdapter(deps.codex ?? {});
  }
  if (client === 'cursor') {
    return createCursorAdapter(deps.cursor ?? {});
  }
  if (client === 'muse') {
    return createMuseAdapter(deps.muse ?? {});
  }
  return createClaudeAdapter(deps.claude ?? {});
}

export function createAgentRunService(deps: AgentRunServiceDeps): AgentRunService {
  const claudeProbe = deps.claudeProbe ?? defaultClaudeClientProbe;
  const createAdapter =
    deps.createAdapter ?? ((client: RunClient) => createRunAdapter(client, deps.adapters));
  const killGroup = deps.killProcessGroup ?? defaultKillProcessGroup;
  const workerMemoryLog =
    deps.workerMemoryLog ?? ((message: string): void => console.warn(message));
  // NOT-1286: env-derived legacy limits log one deprecation notice (pointing
  // operators at the node budget) before resolving, so even a partial config
  // that then fails startup validation still surfaces the notice. The limits
  // themselves are unchanged: they still bound local fallback runs only.
  const workerMemoryLimits =
    deps.workerMemoryLimits === null
      ? undefined
      : deps.workerMemoryLimits !== undefined
        ? deps.workerMemoryLimits
        : (() => {
            const env = deps.workerMemoryEnv ?? process.env;
            const notice = legacyWorkerLimitsNotice(env);
            if (notice) workerMemoryLog(notice);
            return resolveWorkerMemoryLimits(env);
          })();
  const verifyMemoryIsolation = deps.verifyWorkerMemoryIsolation ?? verifyWorkerMemoryIsolation;
  const stopMemoryUnit = deps.stopWorkerUnit ?? stopWorkerUnit;
  const stopMemoryUnitsNow =
    deps.requestWorkerUnitsStopNow ?? ((units: string[]) => requestWorkerUnitsStopNow(units));
  const settleMemoryUnit =
    deps.settleWorkerUnit ??
    ((unit: string, launcherPgid?: number) =>
      settleWorkerUnit(unit, { stop: stopMemoryUnit, launcherAlive: () => launcherAlive(launcherPgid) }));
  /** Background definitive stop; never blocks the caller or the event loop. */
  const releaseMemoryUnit = (unit: string, launcherPgid?: number): void => {
    void settleMemoryUnit(unit, launcherPgid).catch(() => undefined);
  };
  let memoryIsolationCheck: { result: WorkerIsolationCheck; at: number } | undefined;
  const liveRuns = new Map<string, LiveRun>();
  /** NOT-1279: Runner runs this service currently mirrors (counted by drain). */
  const runnerLiveRuns = new Map<string, RunnerLive>();
  const runnerPollMs = deps.runnerPollMs ?? 1000;
  const runnerSleep =
    deps.runnerSleep ??
    ((ms: number): Promise<void> =>
      new Promise((resolve) => {
        const timer = setTimeout(resolve, ms);
        timer.unref();
      }));
  /** NOT-1279: the reversible flag gates new submissions only, never a persisted route. */
  const runnerFlagOn = (): boolean => {
    const flag = deps.runnerExecutorEnabled;
    return typeof flag === 'function' ? flag() : (flag ?? false);
  };
  // NOT-727: per-run scratch lives directly under the daemon tmp dir, so the
  // existing tmpdir sandbox allowances already cover it.
  const daemonTmpDir = deps.tmpDir ?? os.tmpdir();
  const scratchLog = deps.scratchLog ?? ((message: string): void => console.warn(message));
  // NOT-727: drop a scratch dir no meta.json records yet (a rejection or a
  // throw before the run record is written). Idempotent: removing an
  // already-absent dir still reports removed.
  const dropUnrecordedScratch = (runId: string, scratchDir: string): void => {
    if (shouldKeepRunScratch()) {
      scratchLog(
        `agent-deck run ${runId}: keeping scratch dir ${scratchDir} (${KEEP_RUN_SCRATCH_ENV_VAR}=1)`,
      );
      return;
    }
    removeRunScratchDir({ daemonTmpDir, runId, scratchDir });
  };
  // NOT-727: re-delete one run's scratch dir once a cross-process cancel's
  // kill grace has passed. The signaled worker can recreate the known path
  // during the grace, and this service has no completion callback for a
  // foreign run — so the second deletion, past the SIGKILL point, is what
  // guarantees absence. Best-effort: failures only log; the orphan sweep is
  // the final backstop. Skipped entirely under the keep opt-out.
  const schedulePostCancelScratchCleanup = (runId: string): void => {
    if (shouldKeepRunScratch()) {
      return;
    }
    const delay = deps.cancelRecleanupDelayMs ?? RUN_CANCEL_SCRATCH_RECLEANUP_DELAY_MS;
    const timer = setTimeout(() => {
      try {
        const { metaPath } = runPaths(deps.homeDir, runId);
        const read = readRunMeta(metaPath);
        if (!read.ok) {
          // The record vanished mid-grace: still drop the known path for
          // this run id (an invalid id is never derivable, so never deleted).
          if (isValidRunScratchId(runId)) {
            removeRunScratchDir({
              daemonTmpDir,
              runId,
              scratchDir: scratchDirForRun(daemonTmpDir, runId),
            });
          }
          return;
        }
        const current = read.meta;
        if (!current.scratchDir) {
          return;
        }
        try {
          fs.lstatSync(current.scratchDir);
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
            // Nothing was recreated: leave the canceled record untouched.
            return;
          }
        }
        cleanupRunScratch(current, { daemonTmpDir, log: scratchLog });
        writeRunMeta(metaPath, current);
      } catch (error) {
        scratchLog(
          `agent-deck run ${runId}: post-cancel scratch re-cleanup failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }, delay);
    timer.unref();
  };

  const allocate = (logPath?: string): { runId: string; logPath: string; metaPath: string } => {
    const runId = newRunId();
    const resolvedLog = logPath ?? runPaths(deps.homeDir, runId).logPath;
    return { runId, logPath: resolvedLog, metaPath: metaPathForLog(resolvedLog) };
  };

  const validate: AgentRunService['validate'] = async (request, runContext) => {
    if (!request.prompt.trim()) {
      return {
        ok: false,
        code: 'prompt_empty',
        error: 'Prompt is empty: pass a non-empty --prompt or --prompt-file',
      };
    }

    let cwdStat: fs.Stats;
    try {
      cwdStat = fs.statSync(request.cwd);
    } catch {
      return { ok: false, code: 'cwd_not_found', error: `--cwd does not exist: ${request.cwd}` };
    }
    if (!cwdStat.isDirectory()) {
      return { ok: false, code: 'cwd_not_directory', error: `--cwd is not a directory: ${request.cwd}` };
    }

    const deck = await deps.resolveDeck(request.deckRef);
    if (!deck) {
      return { ok: false, code: 'deck_not_found', error: `Deck not found: ${request.deckRef}` };
    }

    // Fail closed before any model call: the session's MCP launch must already
    // resolve to the requested deck. Never rewrite the folder assignment here.
    // NOT-1347: an unpinned folder may still start on a deck the host
    // authorizes from owner-configured state (the CLI's default / approved
    // worker decks); that authorization replaces the empty binding only —
    // a present pin is never bypassed, and a supplied deck name alone
    // establishes nothing.
    let binding = request.trustedBinding ?? (await deps.resolveDeckBinding(request.cwd));
    let authorizedUnpinned = false;
    if (!binding.deckId && !request.trustedBinding && deps.resolveAuthorizedUnpinnedBinding) {
      const authorized = await deps.resolveAuthorizedUnpinnedBinding({
        cwd: request.cwd,
        deck,
      });
      if (authorized?.deckId === deck.id) {
        binding = authorized;
        authorizedUnpinned = true;
      }
    }
    if (binding.deckId !== deck.id) {
      if (!binding.deckId) {
        return {
          ok: false,
          code: 'deck_unassigned',
          error:
            `No deck assigned in ${request.cwd}: run \`agent-deck use ${request.deckRef}\` there first, then retry. Refusing to start an unbound session.`,
        };
      }
      return {
        ok: false,
        code: 'deck_mismatch',
        error:
          `Folder ${request.cwd} is bound to "${binding.deckName ?? binding.deckId}" (${binding.deckId}), not "${request.deckRef}". ` +
          `Run \`agent-deck use ${request.deckRef}\` in that folder to rebind it, then retry. Refusing to start a mis-bound session.`,
      };
    }

    // The pinned version must exist, belong to the pinned playbook, and sit
    // on the run's deck (NOT-537). Every failure lands before any model work
    // with a one-line error naming the problem.
    const modelCheck = validateWorkerModelRequest(request.client, {
      model: request.model,
      resumeId: request.resumeId,
    });
    if (!modelCheck.ok) {
      const code =
        request.resumeId !== undefined &&
        request.model !== undefined &&
        RUN_MODEL_RESUME_REJECTS_OVERRIDE[request.client]
          ? ('model_resume_rejected' as const)
          : ('model_unsupported' as const);
      return { ok: false, code, error: modelCheck.message };
    }

    if (request.playbookPin) {
      if (!deps.resolvePlaybookPin) {
        return {
          ok: false,
          code: 'playbook_pin_invalid',
          error: 'Playbook pin validation is unavailable: no version resolver is configured',
        };
      }
      const pin = await deps.resolvePlaybookPin({
        playbookId: request.playbookPin.playbookId,
        versionId: request.playbookPin.versionId,
        deckId: deck.id,
      });
      if (!pin.versionPlaybookId) {
        return {
          ok: false,
          code: 'playbook_pin_invalid',
          error: `Unknown playbook version: ${request.playbookPin.versionId}`,
        };
      }
      if (pin.versionPlaybookId !== request.playbookPin.playbookId) {
        return {
          ok: false,
          code: 'playbook_pin_invalid',
          error:
            `Playbook version ${request.playbookPin.versionId} belongs to ${pin.versionPlaybookId}, ` +
            `not ${request.playbookPin.playbookId}`,
        };
      }
      if (!pin.playbookOnDeck) {
        return {
          ok: false,
          code: 'playbook_pin_invalid',
          error: `Playbook ${request.playbookPin.playbookId} is not on deck "${deck.name}"`,
        };
      }
    }

    // Codex resume cannot re-apply a sandbox, so it continues only a session
    // an Agent Deck run started with the same client, deck, canonical cwd,
    // and tool profile (NOT-484).
    let resumedFrom: RunResumeOrigin | undefined;
    if (request.resumeId !== undefined && resumeNeedsProvenance(request.client)) {
      const provenance = resolveResumeProvenance(
        deps.homeDir,
        { client: request.client, cwd: request.cwd, tools: request.tools, resumeId: request.resumeId },
        deck,
      );
      if (!provenance.ok) {
        return { ok: false, code: 'resume_unverified', error: provenance.error };
      }
      resumedFrom = provenance.origin;
    }

    // Last and slowest (it shells out to `claude auth status`): for claude runs,
    // the Claude Code client must be installed and signed in before any model
    // call (NOT-405). Other clients skip this probe; their adapters own their
    // preflight. Shared by every starter, so all fail closed with the same
    // one-line remedy instead of an SDK stack trace. NOT-727: the probe is
    // run-tied when the starter pre-allocated a scratch dir, so the spawned
    // `claude auth status` child sees the run's TMPDIR.
    if (request.client === 'claude') {
      const client = await claudeProbe(runContext);
      if (!client.ok) {
        return {
          ok: false,
          code: 'client_unavailable',
          error:
            client.reason === 'not-installed'
              ? RUN_CLAUDE_NOT_INSTALLED_ERROR
              : RUN_CLAUDE_NOT_SIGNED_IN_ERROR,
        };
      }
    }

    // A trusted caller (an MCP session) proved the deck, or the host
    // authorized it for an unpinned folder (NOT-1347), but a worker's own
    // headerless MCP connection would resolve its deck again from the folder
    // assignment or the user default (wrong after a session-only switch, on
    // a host with no folder pins, or for an approved worker deck). Always
    // carry the run's deck: every adapter sends it as the launch deck
    // header in its per-run MCP override.
    let launchDeckId: string | undefined;
    if (request.trustedBinding || authorizedUnpinned) {
      launchDeckId = deck.id;
    }

    return {
      ok: true,
      deck,
      ...(resumedFrom ? { resumedFrom } : {}),
      ...(launchDeckId ? { launchDeckId } : {}),
    };
  };

  // ---- NOT-1279: Runner forwarding -------------------------------------
  // A routed run keeps a local shadow record (meta + mirrored log) under its
  // Deck run id, so the synchronous status/events/list readers and the
  // operator drain serve it unchanged; a background poller mirrors Runner
  // snapshots into the shadow. Deck wake delivery, the worker-memory
  // wrapper, and pid liveness stay local-only: routed runs never enqueue a
  // wake, never verify memory isolation, and never pid-check. NOT-1286:
  // forwarded runs are governed by the node budget on the Runner node —
  // Deck never applies a second (systemd-run) wrapper around them; the
  // deprecated Deck worker limits bound local fallback runs only.

  const makeRunnerLive = (input: {
    meta: RunMeta;
    metaPath: string;
    logPath: string;
    runnerRunId: string | null;
    submitKey: string;
    mirrored: number;
  }): RunnerLive => {
    let resolve!: (finished: FinishedRun) => void;
    const completion = new Promise<FinishedRun>((resolvePromise) => {
      resolve = resolvePromise;
    });
    return { ...input, stopped: null, polling: false, pollDone: null, completion, resolve };
  };

  /** Mirror one snapshot into the shadow; returns the terminal result when the run ended. */
  const applyRunnerSnapshot = (live: RunnerLive, snapshot: RunnerRunSnapshot): FinishedRun | null => {
    const events = snapshot.events ?? [];
    let dirty = false;
    if (events.length > live.mirrored) {
      for (const line of events.slice(live.mirrored)) {
        appendRunLogLine(live.logPath, line);
      }
      live.mirrored = events.length;
    }
    if (snapshot.runId && live.meta.runnerRunId !== snapshot.runId) {
      live.runnerRunId = snapshot.runId;
      live.meta.runnerRunId = snapshot.runId;
      dirty = true;
    }
    if (snapshot.sessionId && snapshot.sessionId !== live.meta.sessionId) {
      live.meta.sessionId = snapshot.sessionId;
      dirty = true;
    }
    if (snapshot.startedAt && snapshot.startedAt !== live.meta.startedAt) {
      live.meta.startedAt = snapshot.startedAt;
      dirty = true;
    }
    if (!isRunnerTerminalState(snapshot.state)) {
      if (dirty) {
        writeRunMeta(live.metaPath, live.meta);
      }
      return null;
    }
    // A terminal status must never finalize the record without its
    // terminal log event: a status-only snapshot (e.g. resume
    // unavailable, so the transport fell back to status) carries no
    // terminal line, and public readers are promised the event before
    // they can observe the terminal state. Synthesize the missing line
    // (mirroring the transport's terminal-event mapping) unless the log
    // already proves this outcome.
    const errorLine = [...events].reverse().find((line) => line.t === 'error');
    const failureMessage =
      snapshot.state === 'error'
        ? errorLine && errorLine.t === 'error'
          ? errorLine.message
          : 'Runner run failed'
        : snapshot.state === 'died'
          ? 'Runner run lost'
          : null;
    const log = readRunLog(live.logPath);
    const hasTerminalLine =
      (snapshot.state === 'ended' && log.sawEnd) ||
      (snapshot.state === 'canceled' && log.sawCanceled) ||
      ((snapshot.state === 'error' || snapshot.state === 'died') && log.sawError);
    if (!hasTerminalLine) {
      const ts = new Date().toISOString();
      const sessionId = live.meta.sessionId ?? snapshot.sessionId ?? null;
      if (snapshot.state === 'ended') {
        appendRunLogLine(live.logPath, { t: 'result', ts, sessionId, subtype: 'success', result: 'completed' });
        appendRunLogLine(live.logPath, { t: 'end', ts, sessionId });
      } else if (snapshot.state === 'canceled') {
        appendRunLogLine(live.logPath, { t: 'canceled', ts, sessionId });
      } else {
        appendRunLogLine(live.logPath, { t: 'error', ts, message: failureMessage ?? 'Runner run failed', sessionId });
      }
    }
    live.meta.state = snapshot.state;
    writeRunMeta(live.metaPath, live.meta);
    runnerLiveRuns.delete(live.meta.runId);
    return {
      kind: 'finished',
      runId: live.meta.runId,
      logPath: live.logPath,
      metaPath: live.metaPath,
      state: snapshot.state,
      sessionId: live.meta.sessionId ?? snapshot.sessionId ?? null,
      receiptMismatch: null,
      failure: snapshot.state === 'error' ? failureMessage : null,
    };
  };

  const fetchRunnerSnapshot = async (
    transport: RunnerExecutorTransport,
    live: RunnerLive,
  ): Promise<RunnerRunSnapshot | null> => {
    if (live.runnerRunId) {
      const byId = await transport.getRun(live.runnerRunId);
      if (byId) {
        return byId;
      }
    }
    return transport.lookupBySubmitKey(live.submitKey);
  };

  /**
   * Mirror Runner snapshots into the shadow until the Runner reports a
   * terminal state (or cancel/shutdown stops mirroring). Absent/failed
   * polls are transport uncertainty, never a terminal outcome: including
   * runs with confirmed acceptance and a `runnerRunId`, the local record
   * stays `running`, the run stays in `runnerLiveRuns` (drain keeps
   * counting it), and a later cancel still reaches the Runner. Only a
   * Runner snapshot may end a routed run.
   */
  const pollRunnerLive = async (transport: RunnerExecutorTransport, live: RunnerLive): Promise<void> => {
    try {
      while (!live.stopped && runnerLiveRuns.has(live.meta.runId)) {
        await runnerSleep(runnerPollMs);
        if (live.stopped || !runnerLiveRuns.has(live.meta.runId)) {
          return;
        }
        let snapshot: RunnerRunSnapshot | null = null;
        try {
          snapshot = await fetchRunnerSnapshot(transport, live);
        } catch {
          snapshot = null;
        }
        // A cancel/shutdown that landed during the fetch owns the outcome.
        if (live.stopped) {
          return;
        }
        if (!snapshot) {
          continue;
        }
        const finished = applyRunnerSnapshot(live, snapshot);
        if (finished) {
          live.resolve(finished);
          return;
        }
      }
    } finally {
      live.polling = false;
    }
  };

  /** Start the run's poller unless one is already running; registers the run for drain. */
  const ensureRunnerPoller = (transport: RunnerExecutorTransport, live: RunnerLive): void => {
    runnerLiveRuns.set(live.meta.runId, live);
    if (live.polling) {
      // The active poller may be exiting on the transient cancel stop taken
      // above; once it settles, re-ensure so mirroring is never stranded.
      const done = live.pollDone;
      if (done) {
        void done.then(() => {
          if (!live.stopped && !live.polling && runnerLiveRuns.has(live.meta.runId)) {
            ensureRunnerPoller(transport, live);
          }
        });
      }
      return;
    }
    live.polling = true;
    live.pollDone = pollRunnerLive(transport, live).catch(() => undefined);
  };

  /**
   * Forward one validated run to the Runner. The route record is persisted
   * before submit (the Deck run id is the submit key); only a confirmed
   * pre-submit failure may supersede it with the local path. An uncertain
   * submit reconciles by key and never falls back.
   */
  const beginRunner = async (
    prepared: PreparedRun,
    launch: RunLaunchOptions = {},
    transport: RunnerExecutorTransport,
  ): Promise<RejectedRun | LaunchedRun> => {
    const { request, deck, resumedFrom } = prepared;
    const runId = launch.runId ?? newRunId();
    const scratchDir = scratchDirForRun(daemonTmpDir, runId);
    if (request.wakeTarget !== undefined && !isRunWakeTarget(request.wakeTarget)) {
      throw new Error('Internal: wakeTarget must be 64 lowercase hex characters');
    }
    if (launch.beforeStart) {
      const gate = await launch.beforeStart();
      if (!gate.ok) {
        dropUnrecordedScratch(runId, scratchDir);
        return { kind: 'rejected', code: gate.code, message: gate.message };
      }
    }
    const logPath = launch.logPath ?? runPaths(deps.homeDir, runId).logPath;
    const metaPath = metaPathForLog(logPath);
    const submitKey = runId;
    const canonical = canonicalCwd(request.cwd);
    const meta: RunMeta = {
      runId,
      deck: deck.id,
      deckName: deck.name,
      client: request.client,
      tools: request.tools,
      cwd: request.cwd,
      ...(canonical ? { canonicalCwd: canonical } : {}),
      pid: launch.pid ?? process.pid,
      startedAt: new Date().toISOString(),
      state: 'running',
      executorRoute: 'runner',
      runnerSubmitKey: submitKey,
      ...(resumedFrom ? { resumedFrom } : {}),
      ...(request.playbookPin ? { playbookPin: request.playbookPin } : {}),
      ...(request.startedBySessionId ? { startedBySessionId: request.startedBySessionId } : {}),
      ...(request.launcherDeckId ? { launcherDeckId: request.launcherDeckId } : {}),
      ...(request.resumeId ? { sessionId: request.resumeId } : {}),
      ...(request.model !== undefined ? { model: request.model } : {}),
    };
    let snapshot: RunnerRunSnapshot | null = null;
    try {
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      writeRunMeta(metaPath, meta);
      try {
        snapshot = await transport.submit({
          runId,
          submitKey,
          deckId: deck.id,
          deckName: deck.name,
          client: request.client,
          cwd: request.cwd,
          prompt: request.prompt,
          tools: request.tools,
          ...(request.resumeId ? { resumeId: request.resumeId } : {}),
          ...(request.model !== undefined ? { model: request.model } : {}),
          ...(request.playbookPin ? { playbookPin: request.playbookPin } : {}),
          ...(request.launcherDeckId ? { launcherDeckId: request.launcherDeckId } : {}),
          ...(request.startedBySessionId ? { startedBySessionId: request.startedBySessionId } : {}),
        });
      } catch (error) {
        if (error instanceof RunnerPreSubmitError) {
          // Acceptance is confirmed impossible: drop the provisional route
          // record and let the local path own this run id (isolation + wake).
          // The `beforeStart` gate above already succeeded for this launch,
          // so the local entry must not run it again (gates capture and
          // store baselines and are not guaranteed idempotent).
          try {
            fs.unlinkSync(metaPath);
          } catch {
            // Already gone: the local launch writes its own record.
          }
          return beginLocal(prepared, { ...launch, beforeStart: undefined });
        }
        // Uncertain: acceptance is possible, so reconcile by submit key now
        // and let the poller keep looking if the Runner is not visible yet.
        try {
          snapshot = await transport.lookupBySubmitKey(submitKey);
        } catch {
          snapshot = null;
        }
      }
    } catch (error) {
      dropUnrecordedScratch(runId, scratchDir);
      try {
        fs.unlinkSync(metaPath);
      } catch {
        // The record may not exist yet; the throw still propagates fail-closed.
      }
      throw error;
    }
    const live = makeRunnerLive({
      meta,
      metaPath,
      logPath,
      runnerRunId: snapshot?.runId ?? null,
      submitKey,
      mirrored: 0,
    });
    runnerLiveRuns.set(runId, live);
    if (snapshot) {
      const finished = applyRunnerSnapshot(live, snapshot);
      if (finished) {
        live.resolve(finished);
      } else {
        ensureRunnerPoller(transport, live);
      }
    } else {
      ensureRunnerPoller(transport, live);
    }
    // No local scratch is used by a routed run; drop the pre-allocated dir.
    dropUnrecordedScratch(runId, scratchDir);
    return { kind: 'launched', runId, logPath, metaPath, completion: live.completion };
  };

  /**
   * NOT-1279: forward a cancel to the Runner for one mirrored run. The
   * Runner's post-cancel snapshot is authoritative; a still-running
   * snapshot means the cancel did not take, so mirroring resumes.
   */
  const cancelRunnerLive = async (
    transport: RunnerExecutorTransport,
    live: RunnerLive,
  ): Promise<RunCancelOutcome> => {
    live.stopped = 'canceled';
    let snapshot: RunnerRunSnapshot | null = null;
    try {
      snapshot = await transport.cancelRun(live.runnerRunId ?? live.submitKey);
    } catch {
      snapshot = null;
    }
    if (snapshot) {
      const finished = applyRunnerSnapshot(live, snapshot);
      if (finished) {
        live.resolve(finished);
        return finished.state === 'canceled'
          ? { kind: 'canceled' }
          : { kind: 'already_terminal', state: finished.state };
      }
      live.stopped = null;
      ensureRunnerPoller(transport, live);
      return { kind: 'not_cancelable' };
    }
    // No snapshot: the Runner did not confirm the cancel, so say so and
    // keep mirroring — the poller will reflect whatever the Runner decides.
    // Register first: an adopted (cross-process) live was never in the map,
    // and its poller refuses to run unregistered.
    live.stopped = null;
    ensureRunnerPoller(transport, live);
    return { kind: 'not_cancelable' };
  };

  /** Re-adopt still-running routed records after a restart (see the service type). */
  const reconcileRunnerRuns = async (): Promise<RunReconciliation[]> => {
    const transport = deps.runnerExecutor;
    if (!transport) {
      return [];
    }
    let entries: string[];
    try {
      entries = fs.readdirSync(runsRoot(deps.homeDir));
    } catch {
      return [];
    }
    const reconciled: RunReconciliation[] = [];
    for (const runId of entries.sort()) {
      if (liveRuns.has(runId) || runnerLiveRuns.has(runId)) {
        continue;
      }
      const { metaPath, logPath } = runPaths(deps.homeDir, runId);
      const read = readRunMeta(metaPath);
      if (!read.ok || read.meta.executorRoute !== 'runner' || read.meta.state !== 'running') {
        continue;
      }
      const meta = read.meta;
      const live = makeRunnerLive({
        meta,
        metaPath,
        logPath,
        runnerRunId: meta.runnerRunId ?? null,
        submitKey: meta.runnerSubmitKey ?? runId,
        mirrored: readRunLog(logPath).events.length,
      });
      runnerLiveRuns.set(runId, live);
      let snapshot: RunnerRunSnapshot | null = null;
      try {
        snapshot = await fetchRunnerSnapshot(transport, live);
      } catch {
        snapshot = null;
      }
      if (snapshot) {
        const finished = applyRunnerSnapshot(live, snapshot);
        if (finished) {
          live.resolve(finished);
          reconciled.push({ runId, state: finished.state, orphanSignaled: false });
          continue;
        }
      }
      ensureRunnerPoller(transport, live);
    }
    return reconciled;
  };

  /**
   * Client preflight, start plan, and the `running` record; the returned
   * completion streams the run to its terminal state.
   */
  const beginLocal = async (
    { request, deck, resumedFrom, launchDeckId }: PreparedRun,
    launch: RunLaunchOptions = {},
  ): Promise<RejectedRun | LaunchedRun> => {
    // NOT-727: the run id and its scratch dir exist before preflight, so
    // run-tied probes export the scratch dir as TMPDIR/TMP/TEMP. (`start` and
    // `launch` pre-allocate both even earlier so the validation probe is
    // run-tied too; the create below is idempotent.) Until the run record is
    // written, every rejection — and every throw, including a throwing
    // adapter factory — removes the still-unrecorded dir at once.
    const runId = launch.runId ?? newRunId();
    const scratchDir = scratchDirForRun(daemonTmpDir, runId);
    createRunScratchDir(scratchDir);
    let wakeQueued = false;
    const drop = (): void => {
      dropUnrecordedScratch(runId, scratchDir);
      if (wakeQueued) {
        // NOT-750: a launch that never recorded a run leaves no pending wake.
        try {
          removeRunWake(deps.homeDir, runId);
        } catch {
          // The dispatcher drops an entry whose record never appears.
        }
      }
    };
    if (request.wakeTarget !== undefined && !isRunWakeTarget(request.wakeTarget)) {
      drop();
      throw new Error('Internal: wakeTarget must be 64 lowercase hex characters');
    }
    let adapter: ClientAdapter;
    let startArgs: AdapterStartArgs;
    let meta: RunMeta;
    let logPath: string;
    let metaPath: string;
    try {
      if (workerMemoryLimits) {
        // Cache a proven placement for the daemon's life. A failed probe (for
        // example while the user manager is down) is retried, but at most
        // once per WORKER_ISOLATION_RETRY_MS so an unresponsive manager
        // cannot stall the event loop on every launch.
        const now = (deps.now ?? Date.now)();
        const isolation =
          memoryIsolationCheck &&
          (memoryIsolationCheck.result.ok || now - memoryIsolationCheck.at < WORKER_ISOLATION_RETRY_MS)
            ? memoryIsolationCheck.result
            : verifyMemoryIsolation(workerMemoryLimits);
        if (!memoryIsolationCheck || memoryIsolationCheck.result !== isolation) {
          memoryIsolationCheck = { result: isolation, at: now };
        }
        if (!isolation.ok) {
          drop();
          return {
            kind: 'rejected',
            code: 'client_unavailable',
            message: `Worker memory isolation unavailable: ${isolation.reason}. No worker was started.`,
          };
        }
      }
      adapter = createAdapter(request.client);
      const preflight = await adapter.preflight({ scratchDir });
      if (!preflight.ok) {
        drop();
        return { kind: 'rejected', code: 'client_unavailable', message: preflight.remedy };
      }
      startArgs = {
        cwd: request.cwd,
        prompt: request.prompt,
        tools: request.tools,
        ...(request.resumeId ? { resumeId: request.resumeId } : {}),
        ...(resumedFrom ? { resumedFrom } : {}),
        ...(request.playbookPin ? { playbookPin: request.playbookPin } : {}),
        ...(launchDeckId ? { launchDeckId } : {}),
        scratchDir,
        ...(request.model !== undefined ? { model: request.model } : {}),
        ...(workerMemoryLimits
          ? { workerMemory: { unit: workerUnitName(runId), limits: workerMemoryLimits } }
          : {}),
      };
      const startPlan = adapter.planStart(startArgs);
      if (!startPlan.ok) {
        drop();
        return { kind: 'rejected', code: 'profile_unsupported', message: startPlan.remedy };
      }
      // NOT-669: the enforcement gate, for start and resume alike and before
      // any spawn. An adapter that cannot enforce the requested profile
      // refuses here with its remedy; nothing is recorded and no process
      // starts.
      const enforcement = adapter.profileEnforcement(startArgs);
      if (!enforcement.ok) {
        drop();
        return { kind: 'rejected', code: 'profile_unsupported', message: enforcement.remedy };
      }
      if (launch.beforeStart) {
        const gate = await launch.beforeStart();
        if (!gate.ok) {
          drop();
          return { kind: 'rejected', code: gate.code, message: gate.message };
        }
      }

      logPath = launch.logPath ?? runPaths(deps.homeDir, runId).logPath;
      metaPath = metaPathForLog(logPath);
      fs.mkdirSync(path.dirname(logPath), { recursive: true });

      const canonical = canonicalCwd(request.cwd);
      // NOT-669: a fresh unguessable worker token for this launch/resume —
      // always, including custom-`--log` runs (unlike resume provenance, which
      // cannot discover those records, worker enforcement must reach every
      // headless run, so the token pointer below makes custom locations
      // resolvable). The record keeps only the hash; the plaintext travels to
      // the adapter only.
      const runToken = mintRunToken();
      startArgs.runToken = runToken;
      // NOT-750: the wake intent is durable before the run record and before
      // the worker starts, so a crash anywhere after this point still wakes
      // the leader (with `died` once reconciled).
      if (request.wakeTarget) {
        enqueueRunWake(deps.homeDir, runId, request.wakeTarget);
        wakeQueued = true;
      }
      meta = {
        runId,
        deck: deck.id,
        deckName: deck.name,
        client: request.client,
        tools: request.tools,
        cwd: request.cwd,
        ...(canonical ? { canonicalCwd: canonical } : {}),
        pid: launch.pid ?? process.pid,
        startedAt: new Date().toISOString(),
        state: 'running',
        ...(startPlan.trustOverride ? { trustOverride: true as const } : {}),
        ...(resumedFrom ? { resumedFrom } : {}),
        ...(request.playbookPin ? { playbookPin: request.playbookPin } : {}),
        ...(request.startedBySessionId ? { startedBySessionId: request.startedBySessionId } : {}),
        ...(request.launcherDeckId ? { launcherDeckId: request.launcherDeckId } : {}),
        // NOT-750: a resume already names its provider session, so a run that
        // dies before its first event still reports it for an explicit resume.
        ...(request.resumeId ? { sessionId: request.resumeId } : {}),
        ...(request.wakeTarget ? { wakeTarget: request.wakeTarget } : {}),
        runTokenHash: hashRunToken(runToken),
        scratchDir,
        ...(request.model !== undefined ? { model: request.model } : {}),
        ...(startArgs.workerMemory ? { workerUnit: startArgs.workerMemory.unit } : {}),
      };
      writeRunMeta(metaPath, meta);
      // NOT-669: the token pointer makes this run resolvable from its worker
      // token whatever the record location — without it a custom-`--log` run
      // would reach the MCP server as an unenforced leader session.
      writeRunTokenPointer(deps.homeDir, hashRunToken(runToken), runId, metaPath);
    } catch (error) {
      // The run never started streaming, so no terminal state will ever clean
      // the scratch dir: remove the still-untracked dir at once, then
      // rethrow. (If the token-pointer write above is what threw, a `running`
      // record exists naming the dir; reconciliation later moves it to `died`
      // and the absent dir then records as removed.)
      drop();
      throw error;
    }

    const live: LiveRun = {
      meta,
      metaPath,
      logPath,
      controller: new AbortController(),
      sessionId: request.resumeId ?? null,
      stopped: null,
    };
    liveRuns.set(runId, live);
    const control: RunProcessControl = {
      signal: live.controller.signal,
      onProcessGroup(pgid) {
        if (live.stopped) {
          // Canceled before the client spawned: stop it at once. A
          // configured launcher's group is systemd-run, not the worker, so
          // stop the unit too (stoppedResult re-stops it once launch ends).
          killGroup(pgid);
          if (meta.workerUnit) releaseMemoryUnit(meta.workerUnit, pgid);
          return;
        }
        meta.pgid = pgid;
        meta.pgidStartedAt = new Date().toISOString();
        writeRunMeta(metaPath, meta);
      },
    };

    const stream = async (): Promise<FinishedRun> => {
      // Nothing the client still emits after a cancel or shutdown is recorded.
      const appendLine = (line: RunLogLine): void => {
        if (!live.stopped) {
          appendRunLogLine(logPath, line);
        }
      };
      const stoppedResult = async (): Promise<FinishedRun> => {
        // NOT-837: a cancel or shutdown that raced the launch may have
        // stopped the unit before systemd-run registered it. The launcher
        // has now gone, so stop it definitively.
        if (meta.workerUnit) {
          await settleMemoryUnit(meta.workerUnit, meta.pgid);
        }
        if (live.stopped === 'canceled') {
          // NOT-727: cancel deletes the scratch dir before aborting the
          // worker, so a worker that recreates the known path during the
          // termination window would otherwise leave it behind. The stream
          // ends only after the worker stopped, so clean up a second time
          // here: the final state guarantees absence.
          cleanupRunScratch(meta, { daemonTmpDir, log: scratchLog });
          writeRunMeta(metaPath, meta);
        }
        return {
          kind: 'finished',
          runId,
          logPath,
          metaPath,
          state: live.stopped === 'canceled' ? 'canceled' : 'died',
          sessionId,
          receiptMismatch: null,
          failure: null,
        };
      };

      let sessionId: string | null = request.resumeId ?? null;
      let metaSessionWritten = false;
      const captureSessionId = (value: unknown): void => {
        if (typeof value === 'string' && value) {
          sessionId = value;
          live.sessionId = value;
          if (!metaSessionWritten) {
            metaSessionWritten = true;
            meta.sessionId = value;
            writeRunMeta(metaPath, meta);
          } else {
            meta.sessionId = value;
          }
        }
      };

      let lastResultSubtype: string | undefined;
      const seenTexts: string[] = [];
      try {
        const adapterArgs = launch.ownProcessGroup ? { ...startArgs, control } : startArgs;
        for await (const event of adapter.start(adapterArgs)) {
          if (live.stopped) {
            break;
          }
          if (event.sessionId !== undefined) {
            captureSessionId(event.sessionId);
          }
          if (event.kind === 'text') {
            seenTexts.push(event.text);
            appendLine({ t: 'text', ts: new Date().toISOString(), text: event.text });
          } else if (event.kind === 'tool') {
            appendLine({ t: 'tool', ts: new Date().toISOString(), name: event.name });
          } else if (event.kind === 'reported_model') {
            meta.actualModel = event.model;
            writeRunMeta(metaPath, meta);
          } else if (event.kind === 'result') {
            lastResultSubtype = event.subtype;
            if (event.reportedModel !== undefined) {
              meta.actualModel = event.reportedModel;
              writeRunMeta(metaPath, meta);
            }
            appendLine({
              t: 'result',
              ts: new Date().toISOString(),
              sessionId,
              subtype: event.subtype,
              result: event.result,
              ...(event.usage !== undefined ? { usage: event.usage } : {}),
            });
          } else if (event.kind === 'denial') {
            // NOT-669: a client-reported denial lands on the run record the
            // same way a server-side denial does — `source: "client"`, no
            // log line (denials are status, not events).
            recordRunDenial(meta, {
              at: new Date().toISOString(),
              client: request.client,
              profile: request.tools,
              source: 'client',
              kind: event.denialKind,
              target: event.target,
              reason: event.reason,
            });
            writeRunMeta(metaPath, meta);
          } else {
            appendLine({
              t: 'notice',
              ts: new Date().toISOString(),
              message: event.message,
              sessionId,
            });
          }
        }
        if (live.stopped) {
          return await stoppedResult();
        }
        appendLine({ t: 'end', ts: new Date().toISOString(), sessionId });
      } catch (error) {
        if (live.stopped) {
          return await stoppedResult();
        }
        const failure = String(error instanceof Error ? error.message : error).slice(0, 500);
        appendLine({ t: 'error', ts: new Date().toISOString(), message: failure, sessionId });
        meta.state = 'error';
        if (sessionId) {
          meta.sessionId = sessionId;
        }
        cleanupRunScratch(meta, { daemonTmpDir, log: scratchLog });
        writeRunMeta(metaPath, meta);
        return {
          kind: 'finished',
          runId,
          logPath,
          metaPath,
          state: 'error',
          sessionId,
          receiptMismatch: null,
          failure,
        };
      }

      let success = lastResultSubtype === 'success';
      let receiptMismatch: string | null = null;
      if (success) {
        receiptMismatch = findReceiptDeckMismatch(seenTexts, deck);
        if (receiptMismatch) {
          success = false;
        }
      }
      meta.state = success ? 'ended' : 'error';
      if (sessionId) {
        meta.sessionId = sessionId;
      }
      cleanupRunScratch(meta, { daemonTmpDir, log: scratchLog });
      writeRunMeta(metaPath, meta);
      return {
        kind: 'finished',
        runId,
        logPath,
        metaPath,
        state: meta.state,
        sessionId,
        receiptMismatch,
        failure: null,
      };
    };

    const completion = stream()
      .finally(() => {
        liveRuns.delete(runId);
      })
      .catch((error: unknown): FinishedRun => {
      // Record bookkeeping itself failed (disk full, removed run dir). Keep
      // the completion promise non-rejecting; status falls back to the pid.
      const failure = String(error instanceof Error ? error.message : error).slice(0, 500);
      return {
        kind: 'finished',
        runId,
        logPath,
        metaPath,
        state: 'error',
        sessionId: request.resumeId ?? null,
        receiptMismatch: null,
        failure,
      };
    });
    return { kind: 'launched', runId, logPath, metaPath, completion };
  };

  /**
   * NOT-1279: the flag is consulted here, once per submission. A run that
   * does not go to the Runner (flag off, no transport configured, or a
   * confirmed pre-submit failure routed back by {@link beginRunner}) runs
   * the unchanged local path.
   */
  const begin = async (
    prepared: PreparedRun,
    launch: RunLaunchOptions = {},
  ): Promise<RejectedRun | LaunchedRun> => {
    const transport = deps.runnerExecutor;
    if (transport && runnerFlagOn()) {
      return beginRunner(prepared, launch, transport);
    }
    return beginLocal(prepared, launch);
  };

  const execute: AgentRunService['execute'] = async (prepared, launch) => {
    const begun = await begin(prepared, launch);
    return begun.kind === 'rejected' ? begun : begun.completion;
  };

  const prepare = async (
    request: AgentRunRequest,
    runContext?: AdapterPreflightInput,
  ): Promise<PreparedRun | RejectedRun> => {
    const validation = await validate(request, runContext);
    if (!validation.ok) {
      return { kind: 'rejected', code: validation.code, message: validation.error };
    }
    return {
      request,
      deck: validation.deck,
      ...(validation.resumedFrom ? { resumedFrom: validation.resumedFrom } : {}),
      ...(validation.launchDeckId ? { launchDeckId: validation.launchDeckId } : {}),
    };
  };

  /**
   * NOT-727: validate, then delegate, with the run id and its scratch dir
   * allocated first — so the validation probe (the spawned `claude auth
   * status` for claude runs) is run-tied and sees the run's TMPDIR. A
   * validation rejection or throw drops the still-unrecorded dir at once;
   * the delegate re-derives the same dir idempotently and owns it from
   * there (it drops it on its own rejections and throws, and records it in
   * meta.json on success). The delegated call is wrapped too: a throw from
   * `next` — for example a throwing adapter factory before the delegate's
   * own drop handler exists — still drops the pre-allocated dir instead of
   * leaking it until the orphan sweep's age threshold.
   */
  const startWithScratch = async <T>(
    request: AgentRunRequest,
    launch: RunLaunchOptions | undefined,
    next: (prepared: PreparedRun, launchWithId: RunLaunchOptions) => Promise<RejectedRun | T>,
  ): Promise<RejectedRun | T> => {
    const runId = launch?.runId ?? newRunId();
    const scratchDir = scratchDirForRun(daemonTmpDir, runId);
    createRunScratchDir(scratchDir);
    let prepared: PreparedRun | RejectedRun;
    try {
      prepared = await prepare(request, { scratchDir });
    } catch (error) {
      dropUnrecordedScratch(runId, scratchDir);
      throw error;
    }
    if ('kind' in prepared) {
      dropUnrecordedScratch(runId, scratchDir);
      return prepared;
    }
    try {
      return await next(prepared, { ...launch, runId });
    } catch (error) {
      dropUnrecordedScratch(runId, scratchDir);
      throw error;
    }
  };

  return {
    validate,
    execute,
    async start(request, launch) {
      return startWithScratch(request, launch, (prepared, launchWithId) =>
        execute(prepared, launchWithId),
      );
    },
    async launch(request, launch) {
      return startWithScratch(request, launch, (prepared, launchWithId) =>
        begin(prepared, launchWithId),
      );
    },
    homeDir: deps.homeDir,
    liveRunIds: () => [...liveRuns.keys(), ...runnerLiveRuns.keys()],
    allocate,
    status: (runId) => collectRunStatus(runId, deps.homeDir),
    record(runId) {
      const { metaPath } = runPaths(deps.homeDir, runId);
      if (!fs.existsSync(metaPath)) {
        return null;
      }
      const read = readRunMeta(metaPath);
      return read.ok ? read.meta : null;
    },
    list: (limit) => listRunInfos(deps.homeDir, limit),
    events(runId) {
      const { metaPath, logPath } = runPaths(deps.homeDir, runId);
      return fs.existsSync(metaPath) ? readRunLog(logPath) : null;
    },
    cancel(runId) {
      // NOT-1279: a Runner-routed run forwards to the Runner whatever the
      // executor flag says now; the persisted route decides.
      const runnerLive = runnerLiveRuns.get(runId);
      if (runnerLive?.stopped === 'canceled') {
        return { kind: 'already_terminal', state: 'canceled' };
      }
      if (runnerLive && !runnerLive.stopped) {
        const transport = deps.runnerExecutor;
        return transport ? cancelRunnerLive(transport, runnerLive) : { kind: 'not_cancelable' };
      }
      const live = liveRuns.get(runId);
      if (live?.stopped === 'canceled') {
        return { kind: 'already_terminal', state: 'canceled' };
      }
      if (live && !live.stopped) {
        live.stopped = 'canceled';
        recordCanceled(live.meta, live.metaPath, live.logPath, live.sessionId, {
          daemonTmpDir,
          log: scratchLog,
        });
        live.controller.abort();
        if (live.meta.pgid !== undefined) {
          killGroup(live.meta.pgid);
        }
        if (live.meta.workerUnit) {
          releaseMemoryUnit(live.meta.workerUnit, live.meta.pgid);
        }
        return { kind: 'canceled' };
      }

      const { metaPath, logPath } = runPaths(deps.homeDir, runId);
      if (!fs.existsSync(metaPath)) {
        return { kind: 'not_found' };
      }
      const read = readRunMeta(metaPath);
      if (!read.ok) {
        return { kind: 'already_terminal', state: 'error' };
      }
      const meta = read.meta;
      const log = readRunLog(logPath);
      const state = reconcileRunState(meta, log);
      if (state !== 'running') {
        return { kind: 'already_terminal', state };
      }
      // NOT-1279: a routed run owned by no live poller here (restart,
      // cross-process) still cancels on the Runner, never by local signal.
      if (meta.executorRoute === 'runner') {
        const transport = deps.runnerExecutor;
        if (!transport) {
          return { kind: 'not_cancelable' };
        }
        const adopted = makeRunnerLive({
          meta,
          metaPath,
          logPath,
          runnerRunId: meta.runnerRunId ?? null,
          submitKey: meta.runnerSubmitKey ?? runId,
          mirrored: log.events.length,
        });
        return cancelRunnerLive(transport, adopted);
      }
      // Live under another process: a configured worker is owned by its
      // transient unit; legacy/unconfigured workers are owned by their group.
      if (
        meta.workerUnit ||
        (meta.pgid !== undefined && isRunPidAlive(meta.pgid, meta.pgidStartedAt ?? meta.startedAt))
      ) {
        recordCanceled(meta, metaPath, logPath, meta.sessionId ?? log.lastSessionId, {
          daemonTmpDir,
          log: scratchLog,
        });
        if (meta.pgid !== undefined) killGroup(meta.pgid);
        if (meta.workerUnit) releaseMemoryUnit(meta.workerUnit, meta.pgid);
        // NOT-727: the worker can recreate the known scratch path during the
        // kill grace, and this service has no completion callback for a
        // foreign run — re-delete past the SIGKILL point instead. (The
        // in-process branch re-cleans when its stream completes.)
        schedulePostCancelScratchCleanup(runId);
        return { kind: 'canceled' };
      }
      return { kind: 'not_cancelable' };
    },
    reconcile() {
      // NOT-1279: routed records are NOT reconciled here. Their state is
      // the Runner's, so the pid-derived pass below leaves them `running`;
      // re-adoption happens only in the explicitly awaited
      // reconcileRunnerRuns() startup pass, whose returned terminal
      // reconciliations the caller audits. A fire-and-forget pass here
      // would register each routed run before its network read, make the
      // awaited pass skip it, and discard its terminal result.
      let entries: string[];
      try {
        entries = fs.readdirSync(runsRoot(deps.homeDir));
      } catch {
        entries = [];
      }
      const reconciled: RunReconciliation[] = [];
      for (const runId of entries.sort()) {
        if (liveRuns.has(runId) || runnerLiveRuns.has(runId)) {
          continue;
        }
        const { metaPath, logPath } = runPaths(deps.homeDir, runId);
        const read = readRunMeta(metaPath);
        if (!read.ok || read.meta.state !== 'running') {
          continue;
        }
        const meta = read.meta;
        const log = readRunLog(logPath);
        const state = reconcileRunState(meta, log);
        if (state === 'running') {
          continue;
        }
        // The owner is gone, so nothing records this group's output any more.
        let orphanSignaled = false;
        if (meta.pgid !== undefined && isRunPidAlive(meta.pgid, meta.pgidStartedAt ?? meta.startedAt)) {
          killGroup(meta.pgid);
          orphanSignaled = true;
        }
        if (meta.workerUnit) {
          releaseMemoryUnit(meta.workerUnit, meta.pgid);
          orphanSignaled = true;
        }
        const next: RunMeta = { ...meta, state };
        // NOT-750: carry the provider session forward so `get_run` on a
        // reconciled (`died`) run still names it for an explicit resume.
        const sessionId = meta.sessionId || log.lastSessionId;
        if (sessionId) {
          next.sessionId = sessionId;
        }
        cleanupRunScratch(next, { daemonTmpDir, log: scratchLog });
        writeRunMeta(metaPath, next);
        reconciled.push({ runId, state, orphanSignaled });
      }
      // NOT-727: the same pass sweeps scratch orphans left by crashes and
      // daemon restarts (best-effort; failures never fail reconciliation).
      try {
        sweepRunScratchOrphans({
          daemonTmpDir,
          homeDir: deps.homeDir,
          ...(deps.scratchNow ? { now: deps.scratchNow } : {}),
          log: scratchLog,
        });
      } catch {
        // Best effort only.
      }
      return reconciled;
    },
    reconcileRunnerRuns,
    async capabilities() {
      const available: RunClientCapability[] = [];
      for (const client of RUN_SUPPORTED_CLIENTS) {
        // Same gates a launch runs: the Claude sign-in probe, then the adapter preflight.
        if (client === 'claude' && !(await claudeProbe()).ok) {
          continue;
        }
        const preflight = await createAdapter(client).preflight();
        if (preflight.ok) {
          available.push({ client, ...RUN_CLIENT_PROFILES[client] });
        }
      }
      return available;
    },
    shutdown() {
      // NOT-1279: routed runs are not stopped locally — the Runner keeps
      // them; only mirroring stops. Their records stay `running` so a
      // restart re-adopts them by submit key instead of pid-deriving `died`.
      for (const live of [...runnerLiveRuns.values()]) {
        if (!live.stopped) {
          live.stopped = 'abandoned';
          live.resolve({
            kind: 'finished',
            runId: live.meta.runId,
            logPath: live.logPath,
            metaPath: live.metaPath,
            state: 'died',
            sessionId: live.meta.sessionId ?? null,
            receiptMismatch: null,
            failure: null,
          });
        }
      }
      runnerLiveRuns.clear();
      // Every live run with a contained worker, including runs already
      // canceled or stopped whose async settle may still be pending.
      const units: string[] = [];
      const settle: Array<{ unit: string; pgid?: number }> = [];
      for (const live of liveRuns.values()) {
        if (live.meta.workerUnit) {
          units.push(live.meta.workerUnit);
        }
        if (live.stopped) {
          continue;
        }
        live.stopped = 'abandoned';
        live.controller.abort();
        if (live.meta.pgid !== undefined) {
          killGroup(live.meta.pgid);
        }
        if (live.meta.workerUnit) {
          settle.push({ unit: live.meta.workerUnit, pgid: live.meta.pgid });
        }
      }
      // The daemon may exit before an async stop is even spawned, and a
      // contained worker lives outside the daemon's cgroup: stop them all
      // synchronously (one bounded call), then keep settling while we live.
      if (units.length > 0) {
        const stopped = stopMemoryUnitsNow(units);
        if (stopped.killed.length > 0 || stopped.failed.length > 0) {
          console.warn(
            `agent-run shutdown: systemctl stop did not succeed; killed ${stopped.killed.length} worker cgroup(s) directly` +
              (stopped.failed.length > 0 ? `; could not stop ${stopped.failed.join(', ')}` : ''),
          );
        }
      }
      for (const { unit, pgid } of settle) {
        releaseMemoryUnit(unit, pgid);
      }
    },
  };
}
