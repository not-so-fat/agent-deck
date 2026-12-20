/**
 * NOT-1279: opt-in Runner executor transport for the host-local run service.
 *
 * A Runner is the remote executor behind the shared submit library
 * (NOT-1272): Deck forwards a run that its caller already validated and
 * bound (deck, workspace, profile) instead of spawning a local worker.
 * The Deck run id doubles as the submit key, so an uncertain submit can
 * be reconciled by key without ever risking a second execution.
 *
 * Failure taxonomy matters because it decides whether local fallback is
 * safe:
 *
 * - {@link RunnerPreSubmitError}: the Runner *confirmed* it never accepted
 *   the run (unreachable before send, refused before acceptance). Local
 *   fallback is safe — nothing ran anywhere else.
 * - Any other submit failure (notably a timeout after acceptance became
 *   possible) is *uncertain*: the run may already exist on the Runner.
 *   The service never falls back locally; it reconciles by submit key.
 *
 * This module is node built-ins only, like the rest of `agent-run`; a
 * transport implementation brings its own HTTP client.
 */
import type { RunPlaybookPin } from './adapter';
import type { RunToolsProfile } from './profiles';
import type { RunLogLine } from './records';

/** Where one run executed. Persisted per run id; see `RunMeta.executorRoute`. */
export type RunExecutorRoute = 'local' | 'runner';

/** Runner-side lifecycle; `starting` reads locally as a still-running run. */
export type RunnerRunState = 'starting' | 'running' | 'ended' | 'error' | 'canceled' | 'died';

export const RUNNER_TERMINAL_STATES: readonly RunnerRunState[] = ['ended', 'error', 'canceled', 'died'];

/** One Runner run as the transport reports it. `events` is append-only. */
export type RunnerRunSnapshot = {
  /** Runner-side run id; may differ from Deck's run id. */
  runId: string;
  state: RunnerRunState;
  sessionId?: string | null;
  startedAt?: string;
  /** Canonical log lines in order; the service mirrors unseen suffixes into the local shadow log. */
  events?: RunLogLine[];
};

/** What Deck asks the Runner to execute. Already validated and deck-bound by the caller. */
export type RunnerSubmitInput = {
  /** Deck run id, allocated before submission so the route record can precede the network call. */
  runId: string;
  /** Idempotency key for uncertain-submit reconciliation; Deck sends its run id. */
  submitKey: string;
  deckId: string;
  deckName: string;
  client: string;
  cwd: string;
  prompt: string;
  tools: RunToolsProfile;
  resumeId?: string;
  model?: string;
  playbookPin?: RunPlaybookPin;
  launcherDeckId?: string;
  startedBySessionId?: string;
};

export type RunnerExecutorTransport = {
  /**
   * Submit one run. Throw {@link RunnerPreSubmitError} only when acceptance
   * is confirmed impossible; throw anything else when the outcome is
   * uncertain (the service reconciles those by submit key).
   */
  submit(input: RunnerSubmitInput): Promise<RunnerRunSnapshot>;
  /** The run accepted under `submitKey`, or null when the Runner has none. */
  lookupBySubmitKey(submitKey: string): Promise<RunnerRunSnapshot | null>;
  /** Current snapshot of one Runner run, or null when unknown to the Runner. */
  getRun(runId: string): Promise<RunnerRunSnapshot | null>;
  /** Cancel one Runner run; resolves with its post-cancel snapshot when known. */
  cancelRun(runId: string): Promise<RunnerRunSnapshot | null>;
};

/** Confirmed pre-submit failure: the Runner never accepted the run, so local fallback cannot double-execute. */
export class RunnerPreSubmitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RunnerPreSubmitError';
  }
}

/** Uncertain submit (e.g. a timeout): acceptance is possible; reconcile by submit key, never fall back. */
export class RunnerSubmitUncertainError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RunnerSubmitUncertainError';
  }
}

/** Reversible operator flag for Runner submissions (new runs only; routed runs stay routed). */
export const RUNNER_EXECUTOR_ENV_VAR = 'AGENT_DECK_RUNNER_EXECUTOR';

/** True only for `AGENT_DECK_RUNNER_EXECUTOR=1`; everything else keeps the local default. */
export function isRunnerExecutorEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[RUNNER_EXECUTOR_ENV_VAR]?.trim() === '1';
}

export type RunnerTerminalState = Exclude<RunnerRunState, 'starting' | 'running'>;

export function isRunnerTerminalState(state: RunnerRunState): state is RunnerTerminalState {
  return RUNNER_TERMINAL_STATES.includes(state);
}
