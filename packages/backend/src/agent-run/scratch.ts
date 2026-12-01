/**
 * Per-run worker scratch directories (NOT-727).
 *
 * Every worker Agent Deck launches through `start_run` gets its own scratch
 * directory as `TMPDIR`/`TMP`/`TEMP`, so temp files from tests, venvs, and
 * builds made by a worker go away with the run instead of piling up in the
 * shared `/tmp`. The run service creates
 * `<daemonTmp>/agent-deck-run-<runId>` (mode 0700) when the run is created,
 * records it as `meta.scratchDir`, and deletes it when the run reaches a
 * terminal state; the orphan sweep below reaps leftovers from crashes and
 * daemon restarts.
 *
 * Safety rules, enforced by every deleter here:
 * - Only valid run ids (a single path component, never `.`/`..`) reach a
 *   filesystem lookup or deletion; anything else is refused or skipped.
 * - A terminal-state removal deletes exactly
 *   `<daemonTmp>/agent-deck-run-<runId>` for that run — any other path is
 *   refused, never deleted.
 * - Deletion never follows symlinks: links inside (or at) the scratch dir
 *   are unlinked, their targets untouched.
 * - The sweep only touches `<daemonTmp>/agent-deck-run-*` entries older than
 *   one hour, and never the dir of a run whose meta says `running` with a
 *   live pid.
 * - The worker's `cwd` is never touched.
 */
import fs from 'node:fs';
import path from 'node:path';

import { isRunPidAlive, readRunMeta, runPaths, type RunMeta } from './records';

/** Basename prefix of every per-run scratch directory. */
export const RUN_SCRATCH_DIR_PREFIX = 'agent-deck-run-';

/**
 * The only run-id shape scratch creation, removal, and sweeping accept: a
 * single path component (no separators, never `.`/`..`, never empty), so a
 * hostile or malformed id can neither escape the tmp dir nor redirect a
 * metadata lookup outside the per-run record directory. Matches every id
 * `newRunId` mints (`run-<stamp>-<hex>`) and every `--run-id` override the
 * CLI passes through.
 */
const RUN_SCRATCH_RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** True only for a run id safe to embed in a scratch path or record lookup. */
export function isValidRunScratchId(runId: string): boolean {
  return RUN_SCRATCH_RUN_ID_PATTERN.test(runId);
}

/**
 * Daemon-env opt-out for debugging: when `AGENT_DECK_KEEP_RUN_SCRATCH=1`,
 * terminal-state removal and the orphan sweep keep the scratch dirs (and log
 * that they were kept) instead of deleting them.
 */
export const KEEP_RUN_SCRATCH_ENV_VAR = 'AGENT_DECK_KEEP_RUN_SCRATCH';

/** The orphan sweep only considers scratch dirs older than this. */
export const RUN_SCRATCH_ORPHAN_AGE_MS = 60 * 60 * 1000;

/** True when the daemon env asks to keep run scratch dirs for debugging. */
export function shouldKeepRunScratch(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[KEEP_RUN_SCRATCH_ENV_VAR] === '1';
}

/**
 * The scratch directory for `runId` under the daemon's tmp dir. Throws on an
 * id outside {@link isValidRunScratchId} — before any filesystem use — so a
 * launch override containing separators or `.`/`..` can never build a nested
 * or escaping scratch path.
 */
export function scratchDirForRun(daemonTmpDir: string, runId: string): string {
  if (!isValidRunScratchId(runId)) {
    throw new Error(`Invalid run id for a scratch directory: ${JSON.stringify(runId)}`);
  }
  return path.join(daemonTmpDir, `${RUN_SCRATCH_DIR_PREFIX}${runId}`);
}

/**
 * Create the per-run scratch directory with mode 0700. Idempotent: a
 * pre-existing dir (a retried launch reusing a run id) is kept and
 * re-chmodded; anything pre-existing that is not a real directory — a file,
 * or a pre-planted symlink — fails loudly. All inspection is non-following
 * (`lstatSync`), so a symlink at the predictable path is rejected without
 * its target being statted, written, or chmodded, and is never handed to a
 * worker as `TMPDIR`.
 */
export function createRunScratchDir(scratchDir: string): string {
  const runId = path.basename(scratchDir).startsWith(RUN_SCRATCH_DIR_PREFIX)
    ? path.basename(scratchDir).slice(RUN_SCRATCH_DIR_PREFIX.length)
    : '';
  if (!isValidRunScratchId(runId)) {
    throw new Error(`Refusing to create an unexpected run scratch path: ${scratchDir}`);
  }
  try {
    fs.mkdirSync(scratchDir, { mode: 0o700, recursive: false });
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') {
      throw error;
    }
  }
  if (!fs.lstatSync(scratchDir).isDirectory()) {
    throw new Error(`Run scratch path exists and is not a directory: ${scratchDir}`);
  }
  // mkdir honors the process umask, so enforce 0700 explicitly.
  fs.chmodSync(scratchDir, 0o700);
  return scratchDir;
}

/**
 * True only when `candidate` is exactly `<daemonTmpDir>/agent-deck-run-<runId>`
 * for that run — the only path a terminal-state removal may delete. An
 * invalid run id never matches.
 */
export function isExpectedRunScratchDir(
  daemonTmpDir: string,
  runId: string,
  candidate: string,
): boolean {
  return isValidRunScratchId(runId) && candidate === scratchDirForRun(daemonTmpDir, runId);
}

export type RunScratchRemoval = { removed: boolean; error?: string };

/**
 * Best-effort recursive delete of one run's scratch dir. Refuses an invalid
 * run id and anything that is not exactly
 * `<daemonTmpDir>/agent-deck-run-<runId>` for that run. Never follows
 * symlinks: `fs.rmSync` unlinks links instead of traversing them, so a
 * symlink inside (or at) the scratch dir is removed without touching its
 * target. An already-absent dir counts as removed.
 */
export function removeRunScratchDir(input: {
  daemonTmpDir: string;
  runId: string;
  scratchDir: string;
}): RunScratchRemoval {
  const { daemonTmpDir, runId, scratchDir } = input;
  if (!isValidRunScratchId(runId)) {
    return {
      removed: false,
      error: `refused to delete run scratch for an invalid run id: ${JSON.stringify(runId)}`,
    };
  }
  if (!isExpectedRunScratchDir(daemonTmpDir, runId, scratchDir)) {
    return {
      removed: false,
      error: `refused to delete unexpected run scratch path: ${scratchDir}`,
    };
  }
  try {
    fs.rmSync(scratchDir, { recursive: true, force: true });
    return { removed: true };
  } catch (error) {
    return {
      removed: false,
      error: `failed to delete run scratch dir ${scratchDir}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
}

export type RunScratchCleanupInput = {
  daemonTmpDir: string;
  env?: NodeJS.ProcessEnv;
  log?: (message: string) => void;
};

/**
 * Delete `meta`'s scratch dir at a terminal run state (best-effort) and
 * record the outcome on the meta (`scratchRemoved`, plus `scratchRemoveError`
 * when removal fails or is skipped). A no-op for records that predate
 * per-run scratch (no `scratchDir`). Honors `AGENT_DECK_KEEP_RUN_SCRATCH=1`
 * (keeps the dir and logs it). The caller owns the meta write.
 */
export function cleanupRunScratch(meta: RunMeta, input: RunScratchCleanupInput): void {
  const { daemonTmpDir } = input;
  const env = input.env ?? process.env;
  const log = input.log ?? ((message: string): void => console.warn(message));
  if (!meta.scratchDir) {
    return;
  }
  if (shouldKeepRunScratch(env)) {
    meta.scratchRemoved = false;
    meta.scratchRemoveError = `kept by ${KEEP_RUN_SCRATCH_ENV_VAR}=1`;
    log(`agent-deck run ${meta.runId}: keeping scratch dir ${meta.scratchDir} (${KEEP_RUN_SCRATCH_ENV_VAR}=1)`);
    return;
  }
  const outcome = removeRunScratchDir({
    daemonTmpDir,
    runId: meta.runId,
    scratchDir: meta.scratchDir,
  });
  meta.scratchRemoved = outcome.removed;
  if (outcome.error) {
    meta.scratchRemoveError = outcome.error;
  } else {
    delete meta.scratchRemoveError;
  }
}

export type RunScratchSweepInput = {
  daemonTmpDir: string;
  homeDir: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  isAlive?: (pid: number, startedAt: string) => boolean;
  log?: (message: string) => void;
};

export type RunScratchSweepResult = {
  /** Basenames deleted by this sweep. */
  removed: string[];
  /** Basenames deliberately left alone. */
  kept: string[];
  /** Basename → reason, for entries that failed deletion. */
  errors: Record<string, string>;
};

/**
 * Orphan sweep: delete `<daemonTmpDir>/agent-deck-run-*` directories whose
 * run is terminal, whose `meta.json` is missing, or whose recorded pid is
 * not alive — and which are older than one hour. Never deletes the dir of a
 * run whose meta says `running` with a live pid, and never looks up or
 * deletes a malformed basename (an invalid run-id suffix). Honors
 * `AGENT_DECK_KEEP_RUN_SCRATCH=1` (keeps everything, and logs it).
 * Best-effort: one entry's failure never stops the sweep.
 */
export function sweepRunScratchOrphans(input: RunScratchSweepInput): RunScratchSweepResult {
  const { daemonTmpDir, homeDir } = input;
  const env = input.env ?? process.env;
  const now = input.now ?? Date.now;
  const isAlive = input.isAlive ?? isRunPidAlive;
  const log = input.log ?? ((message: string): void => console.warn(message));
  const result: RunScratchSweepResult = { removed: [], kept: [], errors: {} };

  let entries: string[];
  try {
    entries = fs.readdirSync(daemonTmpDir);
  } catch {
    return result;
  }
  const keepAll = shouldKeepRunScratch(env);
  for (const entry of entries.sort()) {
    if (!entry.startsWith(RUN_SCRATCH_DIR_PREFIX)) {
      continue;
    }
    const fullPath = path.join(daemonTmpDir, entry);
    const runId = entry.slice(RUN_SCRATCH_DIR_PREFIX.length);
    if (!isValidRunScratchId(runId)) {
      // No metadata lookup and no deletion for a malformed basename (for
      // example a literal `agent-deck-run-..`): it cannot be any run's dir.
      result.kept.push(entry);
      continue;
    }
    let stat: fs.Stats;
    try {
      stat = fs.statSync(fullPath);
    } catch {
      // Vanished mid-sweep: nothing to do.
      continue;
    }
    if (now() - stat.mtimeMs <= RUN_SCRATCH_ORPHAN_AGE_MS) {
      result.kept.push(entry);
      continue;
    }
    const metaPath = runPaths(homeDir, runId).metaPath;
    const read = readRunMeta(metaPath);
    if (read.ok && read.meta.state === 'running' && isAlive(read.meta.pid, read.meta.startedAt)) {
      result.kept.push(entry);
      continue;
    }
    if (keepAll) {
      log(`agent-deck: keeping orphan run scratch dir ${fullPath} (${KEEP_RUN_SCRATCH_ENV_VAR}=1)`);
      result.kept.push(entry);
      continue;
    }
    try {
      const link = fs.lstatSync(fullPath);
      if (link.isSymbolicLink()) {
        // Unlink the link only — never its target.
        fs.unlinkSync(fullPath);
      } else if (link.isDirectory()) {
        // Recursive remove unlinks inner symlinks instead of traversing them.
        fs.rmSync(fullPath, { recursive: true, force: true });
      } else {
        result.kept.push(entry);
        continue;
      }
      result.removed.push(entry);
    } catch (error) {
      result.errors[entry] = error instanceof Error ? error.message : String(error);
    }
  }
  return result;
}
