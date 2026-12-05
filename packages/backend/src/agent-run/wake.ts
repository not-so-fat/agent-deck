/**
 * NOT-750: durable terminal-run wakes for the agent-box leader that started a
 * run.
 *
 * A run started with a `wakeTarget` (an opaque per-leader id the host
 * provisioned) gets one pending entry under
 * `<home>/run-wake/pending/<runId>.json`, written before the worker starts.
 * One daemon-side dispatcher delivers each entry to the host-owned hook once
 * the run's *persisted* record is terminal (`ended`, `error`, `died`,
 * `canceled` — reconciliation included, so a crash or out-of-band stop still
 * wakes the leader with `died`). The pending directory is the whole work
 * list: unrelated historical runs are never rescanned.
 *
 * Hook contract (see docs/DELEGATION.md): `<home>/run-wake/hook` holds one
 * absolute executable path, re-read at every dispatch. It is executed
 * directly — no shell — with argv `<wakeTarget> <runId>`, no stdin, no
 * prompt or log payload, and a minimal environment (never the daemon's or a
 * worker's credentials). Exit 0 means consumed (delivered, deliberately
 * suppressed, or a duplicate receipt): the entry is removed. Exit 75
 * (EX_TEMPFAIL) means the leader is offline: the entry stays pending and is
 * retried. Anything else — another exit code, a signal, a spawn failure, or
 * the 10 s timeout — is isolated from the run and retried with backoff.
 * Delivery is at-least-once; the hook owns idempotency by run id.
 *
 * Node built-ins only, like the rest of `agent-run`.
 */
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { readRunMeta, runPaths, type RunMetaState } from './records';

export const RUN_WAKE_TARGET_PATTERN = /^[0-9a-f]{64}$/;
const RUN_ID_PATTERN = /^run-\d{8}T\d{6}-[0-9a-f]{6}$/;

/** Hook exit status meaning "leader offline, keep the wake pending". */
export const RUN_WAKE_EXIT_PENDING = 75;
/** Hard bound on one hook execution. */
export const RUN_WAKE_HOOK_TIMEOUT_MS = 10_000;
/** Retry cadence for pending entries. */
export const RUN_WAKE_TICK_MS = 5_000;
/** Concurrent hook executions per dispatcher. */
export const RUN_WAKE_MAX_CONCURRENCY = 4;
/** Longest backoff after repeated hook failures. */
export const RUN_WAKE_MAX_BACKOFF_MS = 5 * 60_000;
/**
 * An entry whose run record is missing or unreadable is dropped after this
 * long: the launch never recorded a run (a crash between the entry and the
 * record), so nothing can ever make it deliverable.
 */
export const RUN_WAKE_STALE_ENTRY_MS = 10 * 60_000;

const TERMINAL_STATES: readonly RunMetaState[] = ['ended', 'error', 'died', 'canceled'];

export type RunWakeEntry = { v: 1; runId: string; wakeTarget: string; createdAt: string };

export function isRunWakeTarget(value: unknown): value is string {
  return typeof value === 'string' && RUN_WAKE_TARGET_PATTERN.test(value);
}

export function runWakeRoot(homeDir: string): string {
  return path.join(homeDir, 'run-wake');
}

export function runWakePendingDir(homeDir: string): string {
  return path.join(runWakeRoot(homeDir), 'pending');
}

/** Host-owned file naming the hook executable (one absolute path). */
export function runWakeHookFile(homeDir: string): string {
  return path.join(runWakeRoot(homeDir), 'hook');
}

function entryPath(homeDir: string, runId: string): string {
  return path.join(runWakePendingDir(homeDir), `${runId}.json`);
}

/**
 * Durably record the wake intent for one run (atomic temp + rename, fsynced,
 * private modes). Called before the run record and before the worker starts.
 */
export function enqueueRunWake(homeDir: string, runId: string, wakeTarget: string): void {
  if (!RUN_ID_PATTERN.test(runId)) {
    throw new Error(`Internal: invalid run id for a wake entry: ${runId}`);
  }
  if (!isRunWakeTarget(wakeTarget)) {
    throw new Error('Internal: invalid wakeTarget reached the run service');
  }
  const dir = runWakePendingDir(homeDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const entry: RunWakeEntry = { v: 1, runId, wakeTarget, createdAt: new Date().toISOString() };
  const target = entryPath(homeDir, runId);
  const tmp = `${target}.tmp-${process.pid}`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeFileSync(fd, `${JSON.stringify(entry)}\n`, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, target);
}

type PendingWakeEntryProbe = 'present' | 'absent' | 'uncertain';

function probePendingWakeEntryFile(homeDir: string, runId: string): PendingWakeEntryProbe {
  try {
    fs.accessSync(entryPath(homeDir, runId));
    return 'present';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      return 'absent';
    }
    return 'uncertain';
  }
}

/**
 * NOT-768: whether agent-box may delete wake delivery claims for these runs.
 * Unknown or ambiguous states fail closed. When {@link snapshot} is omitted, only
 * on-disk pending entries are considered (no in-flight or backoff signal).
 */
export function evaluateRunWakeClaimCleanup(
  homeDir: string,
  runIds: readonly string[],
  snapshot: RunWakeDispatcherSnapshot = EMPTY_RUN_WAKE_DISPATCHER_SNAPSHOT,
): RunWakeClaimCleanupRow[] {
  const inFlight = new Set(snapshot.inFlightRunIds);
  const backingOff = new Set(snapshot.backingOffRunIds);

  return runIds.map((runId) => {
    if (!RUN_ID_PATTERN.test(runId)) {
      return { runId, eligible: false, reason: 'uncertain' as const };
    }
    if (inFlight.has(runId)) {
      return { runId, eligible: false, reason: 'in_flight_dispatch' as const };
    }
    if (backingOff.has(runId)) {
      return { runId, eligible: false, reason: 'retry_backoff' as const };
    }
    const pendingEntry = probePendingWakeEntryFile(homeDir, runId);
    if (pendingEntry === 'present') {
      return { runId, eligible: false, reason: 'pending_wake_entry' as const };
    }
    if (pendingEntry === 'uncertain') {
      return { runId, eligible: false, reason: 'uncertain' as const };
    }

    const read = readRunMeta(runPaths(homeDir, runId).metaPath);
    if (!read.ok) {
      if (read.reason === 'missing') {
        return { runId, eligible: true, reason: null };
      }
      return { runId, eligible: false, reason: 'uncertain' as const };
    }
    const { meta } = read;
    if (meta.wakeTarget !== undefined) {
      if (!isRunWakeTarget(meta.wakeTarget)) {
        return { runId, eligible: false, reason: 'uncertain' as const };
      }
      if (!TERMINAL_STATES.includes(meta.state)) {
        return { runId, eligible: false, reason: 'inconsistent_wake_state' as const };
      }
    }
    return { runId, eligible: true, reason: null };
  });
}

/** Remove one pending entry (atomic unlink; absent is fine). */
export function removeRunWake(homeDir: string, runId: string): void {
  try {
    fs.unlinkSync(entryPath(homeDir, runId));
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw error;
    }
  }
}

/** Run ids with a pending wake entry, sorted. */
export function listRunWakes(homeDir: string): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(runWakePendingDir(homeDir));
  } catch {
    return [];
  }
  return names
    .filter((name) => name.endsWith('.json'))
    .map((name) => name.slice(0, -'.json'.length))
    .sort();
}

export type RunWakeHookResolution =
  | { ok: true; hookPath: string }
  | { ok: false; reason: 'absent' | 'invalid'; detail: string };

/**
 * Read the hook path from disk (every dispatch, so the host can install or
 * replace it without restarting the daemon). One absolute path to an
 * executable regular file; anything else leaves every wake pending.
 */
export function resolveRunWakeHook(homeDir: string): RunWakeHookResolution {
  const file = runWakeHookFile(homeDir);
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { ok: false, reason: 'absent', detail: `${file} does not exist` };
    }
    return { ok: false, reason: 'invalid', detail: `${file} is unreadable` };
  }
  const lines = raw.split(/\r?\n/).filter((line) => line.trim() !== '');
  if (lines.length !== 1) {
    return { ok: false, reason: 'invalid', detail: `${file} must hold exactly one absolute path` };
  }
  const hookPath = lines[0].trim();
  if (!path.isAbsolute(hookPath)) {
    return { ok: false, reason: 'invalid', detail: `${file} names a relative path` };
  }
  try {
    if (!fs.statSync(hookPath).isFile()) {
      return { ok: false, reason: 'invalid', detail: `hook ${hookPath} is not a regular file` };
    }
    fs.accessSync(hookPath, fs.constants.X_OK);
  } catch {
    return { ok: false, reason: 'invalid', detail: `hook ${hookPath} is missing or not executable` };
  }
  return { ok: true, hookPath };
}

/**
 * The hook's whole environment: enough to run a program, nothing inherited
 * from the daemon (admin secret, provider keys) or from any worker.
 */
export function runWakeHookEnv(homeDir: string, source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: source.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: os.homedir(),
    AGENT_DECK_HOME: homeDir,
  };
  for (const key of ['LANG', 'LC_ALL', 'TZ', 'USER', 'LOGNAME']) {
    if (source[key]) {
      env[key] = source[key];
    }
  }
  return env;
}

export type RunWakeHookResult =
  | { kind: 'consumed' }
  | { kind: 'pending' }
  | { kind: 'failed'; detail: string };

export type RunWakeSpawn = (command: string, args: string[], options: SpawnOptions) => ChildProcess;

export type RunWakeDispatcherOptions = {
  homeDir: string;
  intervalMs?: number;
  hookTimeoutMs?: number;
  concurrency?: number;
  maxBackoffMs?: number;
  staleEntryMs?: number;
  now?: () => number;
  spawn?: RunWakeSpawn;
  log?: (message: string) => void;
};

/** NOT-768: live dispatcher state for wake-claim cleanup eligibility. */
export type RunWakeDispatcherSnapshot = {
  /** Run ids whose hook subprocess has not exited yet. */
  inFlightRunIds: readonly string[];
  /** Run ids waiting for exponential backoff before the next hook attempt. */
  backingOffRunIds: readonly string[];
  /** A dispatch pass is running (entries may still be selected for delivery). */
  passActive: boolean;
};

export type RunWakeCleanupIneligibilityReason =
  | 'pending_wake_entry'
  | 'in_flight_dispatch'
  | 'retry_backoff'
  | 'inconsistent_wake_state'
  | 'uncertain';

export type RunWakeClaimCleanupRow = {
  runId: string;
  eligible: boolean;
  reason: RunWakeCleanupIneligibilityReason | null;
};

export type RunWakeDispatcher = {
  /** First pass now, then every interval. Idempotent. */
  start(): void;
  /** Stop scheduling; in-flight hooks finish (their entries stay until consumed). */
  stop(): void;
  /** One pass now (coalesced with a pass already running). Resolves when it finishes. */
  dispatchNow(): Promise<void>;
  /** NOT-768: fail-closed cleanup eligibility uses this alongside on-disk state. */
  snapshot(): RunWakeDispatcherSnapshot;
};

export const EMPTY_RUN_WAKE_DISPATCHER_SNAPSHOT: RunWakeDispatcherSnapshot = {
  inFlightRunIds: [],
  backingOffRunIds: [],
  passActive: false,
};

type Backoff = { attempts: number; notBefore: number };

/** Run the hook once, bounded; never throws. */
function runHook(
  spawnFn: RunWakeSpawn,
  hookPath: string,
  wakeTarget: string,
  runId: string,
  env: NodeJS.ProcessEnv,
  cwd: string,
  timeoutMs: number,
): Promise<RunWakeHookResult> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: RunWakeHookResult): void => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(result);
      }
    };
    let child: ChildProcess;
    try {
      child = spawnFn(hookPath, [wakeTarget, runId], {
        shell: false,
        stdio: 'ignore',
        env,
        cwd,
        // Own process group so a timeout stops the hook and anything it forked.
        detached: true,
        windowsHide: true,
      });
    } catch (error) {
      resolve({ kind: 'failed', detail: `spawn failed: ${error instanceof Error ? error.message : String(error)}` });
      return;
    }
    const timer = setTimeout(() => {
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          try {
            child.kill('SIGKILL');
          } catch {
            // Already gone.
          }
        }
      }
      finish({ kind: 'failed', detail: `timed out after ${timeoutMs} ms` });
    }, timeoutMs);
    timer.unref?.();
    child.once('error', (error) => finish({ kind: 'failed', detail: `spawn failed: ${error.message}` }));
    child.once('exit', (code, signal) => {
      if (code === 0) {
        finish({ kind: 'consumed' });
      } else if (code === RUN_WAKE_EXIT_PENDING) {
        finish({ kind: 'pending' });
      } else {
        finish({ kind: 'failed', detail: signal ? `killed by ${signal}` : `exited ${code}` });
      }
    });
    child.unref();
  });
}

export function createRunWakeDispatcher(options: RunWakeDispatcherOptions): RunWakeDispatcher {
  const homeDir = options.homeDir;
  const intervalMs = options.intervalMs ?? RUN_WAKE_TICK_MS;
  const hookTimeoutMs = options.hookTimeoutMs ?? RUN_WAKE_HOOK_TIMEOUT_MS;
  const concurrency = Math.max(1, options.concurrency ?? RUN_WAKE_MAX_CONCURRENCY);
  const maxBackoffMs = options.maxBackoffMs ?? RUN_WAKE_MAX_BACKOFF_MS;
  const staleEntryMs = options.staleEntryMs ?? RUN_WAKE_STALE_ENTRY_MS;
  const now = options.now ?? Date.now;
  const spawnFn: RunWakeSpawn = options.spawn ?? ((command, args, spawnOptions) => spawn(command, args, spawnOptions));
  const log = options.log ?? ((message: string): void => console.warn(message));

  const backoff = new Map<string, Backoff>();
  const inFlight = new Set<string>();
  let passActive = false;
  let timer: NodeJS.Timeout | null = null;
  let running: Promise<void> | null = null;
  let rerun = false;
  let lastHookProblem: string | null = null;

  const drop = (runId: string, why: string): void => {
    try {
      removeRunWake(homeDir, runId);
      backoff.delete(runId);
      log(`agent-deck run-wake ${runId}: dropped pending wake (${why})`);
    } catch (error) {
      log(`agent-deck run-wake ${runId}: could not drop pending wake: ${String(error)}`);
    }
  };

  const entryAgeMs = (runId: string, createdAt: unknown): number => {
    const created = typeof createdAt === 'string' ? Date.parse(createdAt) : Number.NaN;
    if (!Number.isNaN(created)) {
      return now() - created;
    }
    try {
      return now() - fs.statSync(entryPath(homeDir, runId)).mtimeMs;
    } catch {
      return 0;
    }
  };

  /** A deliverable entry, or null (not yet terminal, backing off, or dropped). */
  const deliverable = (runId: string): RunWakeEntry | null => {
    const wait = backoff.get(runId);
    if (wait && wait.notBefore > now()) {
      return null;
    }
    let entry: Partial<RunWakeEntry> | null = null;
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(entryPath(homeDir, runId), 'utf8'));
      entry = parsed && typeof parsed === 'object' ? (parsed as Partial<RunWakeEntry>) : null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return null; // Consumed meanwhile.
      }
      entry = null;
    }
    const valid =
      entry !== null &&
      RUN_ID_PATTERN.test(runId) &&
      entry.runId === runId &&
      isRunWakeTarget(entry.wakeTarget);
    if (!valid) {
      if (entryAgeMs(runId, entry?.createdAt) > staleEntryMs) {
        drop(runId, 'invalid entry');
      }
      return null;
    }
    const read = readRunMeta(runPaths(homeDir, runId).metaPath);
    if (!read.ok) {
      if (entryAgeMs(runId, entry!.createdAt) > staleEntryMs) {
        drop(runId, `run record ${read.reason}`);
      }
      return null;
    }
    if (read.meta.wakeTarget !== entry!.wakeTarget) {
      // The record never opted in with this target: nothing to deliver.
      drop(runId, 'run record does not carry this wakeTarget');
      return null;
    }
    // The persisted state is the gate: a `running` record waits (restart
    // reconciliation writes `died` for an abandoned one).
    if (!TERMINAL_STATES.includes(read.meta.state)) {
      return null;
    }
    return entry as RunWakeEntry;
  };

  const deliver = async (hookPath: string, entry: RunWakeEntry): Promise<void> => {
    inFlight.add(entry.runId);
    try {
      const result = await runHook(
        spawnFn,
        hookPath,
        entry.wakeTarget,
        entry.runId,
        runWakeHookEnv(homeDir),
        runWakeRoot(homeDir),
        hookTimeoutMs,
      );
      if (result.kind === 'consumed') {
        try {
          removeRunWake(homeDir, entry.runId);
        } catch (error) {
          // Left pending: the next pass re-delivers and the hook dedupes by run id.
          log(`agent-deck run-wake ${entry.runId}: consumed but not cleared: ${String(error)}`);
        }
        backoff.delete(entry.runId);
        return;
      }
      if (result.kind === 'pending') {
        // Leader offline: retry at the normal cadence, no growing backoff.
        backoff.delete(entry.runId);
        return;
      }
      const attempts = (backoff.get(entry.runId)?.attempts ?? 0) + 1;
      const delay = Math.min(maxBackoffMs, intervalMs * 2 ** Math.min(attempts - 1, 16));
      backoff.set(entry.runId, { attempts, notBefore: now() + delay });
      log(`agent-deck run-wake ${entry.runId}: hook failed (${result.detail}); retry ${attempts} in ${delay} ms`);
    } finally {
      inFlight.delete(entry.runId);
    }
  };

  const snapshot = (): RunWakeDispatcherSnapshot => {
    const at = now();
    const backingOffRunIds = [...backoff.entries()]
      .filter(([, wait]) => wait.notBefore > at)
      .map(([runId]) => runId)
      .sort();
    return {
      inFlightRunIds: [...inFlight].sort(),
      backingOffRunIds,
      passActive,
    };
  };

  const pass = async (): Promise<void> => {
    passActive = true;
    try {
      await passBody();
    } finally {
      passActive = false;
    }
  };

  const passBody = async (): Promise<void> => {
    const runIds = listRunWakes(homeDir);
    if (runIds.length === 0) {
      return;
    }
    const hook = resolveRunWakeHook(homeDir);
    if (!hook.ok) {
      // Every entry is retained until a hook is installed.
      if (lastHookProblem !== hook.detail) {
        lastHookProblem = hook.detail;
        if (hook.reason === 'invalid') {
          log(`agent-deck run-wake: ${hook.detail}; ${runIds.length} wake(s) stay pending`);
        }
      }
      return;
    }
    lastHookProblem = null;
    const ready: RunWakeEntry[] = [];
    for (const runId of runIds) {
      try {
        const entry = deliverable(runId);
        if (entry) {
          ready.push(entry);
        }
      } catch (error) {
        // One bad entry never blocks the others.
        log(`agent-deck run-wake ${runId}: skipped (${String(error)})`);
      }
    }
    let next = 0;
    const workers = Array.from({ length: Math.min(concurrency, ready.length) }, async () => {
      while (next < ready.length) {
        const entry = ready[next];
        next += 1;
        await deliver(hook.hookPath, entry);
      }
    });
    await Promise.all(workers);
  };

  const dispatchNow = (): Promise<void> => {
    if (running) {
      rerun = true;
      return running;
    }
    running = (async () => {
      try {
        do {
          rerun = false;
          try {
            await pass();
          } catch (error) {
            log(`agent-deck run-wake: dispatch pass failed: ${String(error)}`);
          }
        } while (rerun);
      } finally {
        running = null;
      }
    })();
    return running;
  };

  return {
    start() {
      if (timer) {
        return;
      }
      void dispatchNow();
      timer = setInterval(() => {
        void dispatchNow();
      }, intervalMs);
      timer.unref?.();
    },
    stop() {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },
    dispatchNow,
    snapshot,
  };
}
