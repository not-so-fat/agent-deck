/**
 * Per-run memory containment for configured VPS workers (NOT-837).
 *
 * A transient *user service* is intentional here. A scope started by the
 * system service would remain below `agent-deck.service`, while the user
 * manager creates the worker in its own hierarchy. Each unit is unique to a
 * run and owns the client plus every descendant it starts.
 *
 * NOT-1286: the Deck-side limits below are deprecated. Operators should set
 * the node budget on the Runner node instead; these values now only bound
 * local fallback runs (see {@link legacyWorkerLimitsNotice}). Forwarded
 * (Runner) runs never get this wrapper — the node's budget governs them.
 */
import { execFile, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';

export const WORKER_MEMORY_MAX_ENV = 'AGENT_DECK_WORKER_MEMORY_MAX';
export const WORKER_MEMORY_HIGH_ENV = 'AGENT_DECK_WORKER_MEMORY_HIGH';
/** Optional user-manager slice (Agent Box: agent-deck-workers.slice) holding all workers. */
export const WORKER_SLICE_ENV = 'AGENT_DECK_WORKER_SLICE';
export const WORKER_MEMORY_LIMIT_EXCEEDED = 'Worker memory limit exceeded';

/** NOT-1286: every deprecated Deck worker-limit variable, in detection order. */
export const LEGACY_WORKER_ENV_VARS = [
  WORKER_MEMORY_MAX_ENV,
  WORKER_MEMORY_HIGH_ENV,
  WORKER_SLICE_ENV,
] as const;

/** Legacy variables actually configured (non-empty after trimming) in `env`. */
export function configuredLegacyWorkerEnvVars(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  return LEGACY_WORKER_ENV_VARS.filter((name) => env[name]?.trim());
}

/**
 * NOT-1286: the single actionable startup notice for configured legacy Deck
 * worker limits, or null when none are set. Detection covers all three
 * variables; the limits themselves still resolve for local fallback via
 * {@link resolveWorkerMemoryLimits} — this notice only points operators at
 * the node budget that replaces them.
 */
export function legacyWorkerLimitsNotice(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const configured = configuredLegacyWorkerEnvVars(env);
  if (configured.length === 0) return null;
  return (
    `Deprecated Deck worker limits configured (${configured.join(', ')}): ` +
    'set the node budget on the Runner node instead of these Deck variables. ' +
    'They still bound local fallback runs only; unset them once the node budget is in place.'
  );
}

export type WorkerMemoryLimits = { max: string; high: string; slice?: string };

export function resolveWorkerMemoryLimits(
  env: NodeJS.ProcessEnv = process.env,
): WorkerMemoryLimits | undefined {
  const max = env[WORKER_MEMORY_MAX_ENV]?.trim();
  const high = env[WORKER_MEMORY_HIGH_ENV]?.trim();
  if (!max && !high) return undefined;
  if (!max || !high) {
    throw new Error(
      `${WORKER_MEMORY_MAX_ENV} and ${WORKER_MEMORY_HIGH_ENV} must be configured together`,
    );
  }
  if (/\s|[\0\r\n]/.test(max) || /\s|[\0\r\n]/.test(high)) {
    throw new Error('Worker memory limits must be single systemd size values');
  }
  const slice = env[WORKER_SLICE_ENV]?.trim();
  if (slice && !/^[A-Za-z0-9_.@-]+\.slice$/.test(slice)) {
    throw new Error(`${WORKER_SLICE_ENV} must name a .slice unit`);
  }
  return slice ? { max, high, slice } : { max, high };
}

export function workerUnitName(runId: string): string {
  if (!/^run-[A-Za-z0-9-]+$/.test(runId)) {
    throw new Error(`Invalid run id for worker unit: ${runId}`);
  }
  return `agent-deck-worker-${runId}.service`;
}

export function wrapWorkerCommand(
  command: string,
  args: readonly string[],
  unit: string,
  limits: WorkerMemoryLimits,
  env?: NodeJS.ProcessEnv,
): { command: string; args: string[] } {
  const inheritedEnvironment = env
    ? Object.keys(env)
        .filter((name) => env[name] !== undefined)
        .sort()
        .map((name) => `--setenv=${name}`)
    : [];
  return {
    command: 'systemd-run',
    args: [
      '--user',
      '--wait',
      '--collect',
      '--pipe',
      '--same-dir',
      '--expand-environment=no',
      `--unit=${unit}`,
      '--property=Type=exec',
      '--property=KillMode=control-group',
      ...(limits.slice ? [`--slice=${limits.slice}`] : []),
      '--property=OOMPolicy=kill',
      `--property=MemoryHigh=${limits.high}`,
      `--property=MemoryMax=${limits.max}`,
      // At MemoryMax the kernel would otherwise swap the worker out instead
      // of OOM-killing it, letting one run fill host swap and stall the box.
      '--property=MemorySwapMax=0',
      ...inheritedEnvironment,
      '--',
      // systemd's executable search path does not necessarily include the
      // service account's npm/local bin directories. `env` resolves the
      // client through the exact PATH copied above, matching Node spawn.
      '/usr/bin/env',
      command,
      ...args,
    ],
  };
}

export function workerWasOomKilled(output: string): boolean {
  return /(?:result\s*[:=]\s*|Result=)oom-kill\b/i.test(output);
}

export type WorkerIsolationCheck = { ok: true } | { ok: false; reason: string };

/**
 * Prove the selected manager can create a contained process outside the
 * supervisor service. The probe uses the same properties as a real worker;
 * systemd itself validates the configured size values.
 */
/**
 * Exit 42 when this process's cgroup ($2, default /proc/self/cgroup) is the
 * supervisor cgroup ($1) or below it, and 43 when no unified cgroup path can
 * be read (never accepted as proof of isolation).
 */
export const ISOLATION_PROBE_SCRIPT =
  'w=$(sed -n "s/^0:://p" "${2:-/proc/self/cgroup}"); case "$w" in /?*) ;; *) exit 43;; esac; ' +
  'case "$w/" in "$1"/*) exit 42;; esac';

export function supervisorCgroup(procSelfCgroup?: string): string | undefined {
  let text = procSelfCgroup;
  if (text === undefined) {
    try {
      text = fs.readFileSync('/proc/self/cgroup', 'utf8');
    } catch {
      return undefined;
    }
  }
  // cgroup v2 unified hierarchy: a single "0::<path>" line.
  const path = /^0::(\/.*)$/m.exec(text)?.[1]?.trim();
  return path && path !== '/' ? path : undefined;
}

export function verifyWorkerMemoryIsolation(
  limits: WorkerMemoryLimits,
  supervisor: string | null = supervisorCgroup() ?? null,
): WorkerIsolationCheck {
  if (!supervisor) {
    return { ok: false, reason: 'cannot read the supervisor cgroup from /proc/self/cgroup' };
  }
  const unit = `agent-deck-worker-probe-${process.pid}.service`;
  // The worker must not sit in the supervisor's own cgroup or below it,
  // wherever Agent Box placed the service (system.slice or agentdeck.slice).
  const probe = wrapWorkerCommand(
    '/bin/sh',
    [
      '-c',
      ISOLATION_PROBE_SCRIPT,
      'probe',
      supervisor,
    ],
    unit,
    limits,
  );
  // Synchronous on the launch path, so keep it short: a healthy manager
  // answers in well under a second.
  const result = spawnSync(probe.command, probe.args, {
    encoding: 'utf8',
    timeout: 5_000,
  });
  if (result.error) {
    return { ok: false, reason: result.error.message };
  }
  if (result.status !== 0) {
    const detail = `${result.stderr ?? ''}\n${result.stdout ?? ''}`.trim().slice(-500);
    return {
      ok: false,
      reason:
        result.status === 42
          ? `the transient worker remained inside the supervisor cgroup ${supervisor}`
          : result.status === 43
            ? 'the transient worker could not read its own cgroup'
            : detail || `systemd-run exited ${result.status}`,
    };
  }
  return { ok: true };
}

/**
 * Ask the user manager to stop a worker unit without waiting for the job:
 * `--no-block` enqueues the stop, and the async spawn never blocks the
 * supervisor's event loop while a slow simulation terminates.
 */
export function stopWorkerUnit(unit: string): Promise<void> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn('systemctl', ['--user', 'stop', '--no-block', unit], { stdio: 'ignore' });
    } catch {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve();
    }, 15_000);
    timer.unref?.();
    child.once('error', () => {
      clearTimeout(timer);
      resolve();
    });
    child.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

export type WorkerStopNowResult = {
  /** systemctl accepted the stop jobs for every unit. */
  queued: boolean;
  /** Units whose cgroup was killed directly because systemctl did not succeed. */
  killed: string[];
  /** Units still holding a cgroup that could not be stopped or killed. */
  failed: string[];
};

export type WorkerStopNowOptions = {
  /** Runs `systemctl <args>` synchronously (tests). */
  systemctl?: (args: string[]) => { status: number | null; error?: Error };
  /** The user manager's cgroup directory (tests). */
  userManagerCgroup?: string;
};

const STOP_NOW_TIMEOUT_MS = 2_000;

function userManagerCgroupDir(): string | undefined {
  const uid = process.getuid?.();
  if (uid === undefined) return undefined;
  return `/sys/fs/cgroup/user.slice/user-${uid}.slice/user@${uid}.service`;
}

type CgroupLookup = { path?: string; complete: boolean };

/**
 * Walk every nested slice (no depth cap: systemd nests one level per dash in
 * the slice name) for the unit's cgroup directory. `complete` is false when a
 * directory could not be read, so "not found" is only trusted as "gone" when
 * the whole tree was searched.
 */
function findUnitCgroup(dir: string, unit: string): CgroupLookup {
  // Decide from the listing alone: a slice that is readable but not
  // searchable still lists the unit, while existsSync would report a miss.
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return { complete: false };
  }
  if (entries.some((entry) => entry.name === unit)) {
    return { path: `${dir}/${unit}`, complete: true };
  }
  let complete = true;
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.endsWith('.slice')) continue;
    const found = findUnitCgroup(`${dir}/${entry.name}`, unit);
    if (found.path) return found;
    complete &&= found.complete;
  }
  return { complete };
}

/**
 * Daemon shutdown: stop every contained worker before the process exits.
 * The worker units sit outside the daemon's cgroup, so nothing else stops
 * them, and an async stop may never be spawned before exit. One
 * `systemctl --user stop --no-block` call queues all the jobs (2 s bound).
 * If it does not succeed, units proven gone by a complete cgroup search are
 * dropped. When the manager answered (a stale unit fails the whole batch),
 * the survivors get one more graceful call (2 s bound). Only if that also
 * fails, or the manager did not answer, is each surviving cgroup killed via
 * cgroup.kill, which does not depend on the user manager. A unit that could
 * not be located by a complete search is reported as failed, never as gone.
 */
export function requestWorkerUnitsStopNow(
  units: string[],
  options: WorkerStopNowOptions = {},
): WorkerStopNowResult {
  const result: WorkerStopNowResult = { queued: false, killed: [], failed: [] };
  if (units.length === 0) return { ...result, queued: true };
  const systemctl =
    options.systemctl ??
    ((args: string[]) =>
      spawnSync('systemctl', args, { stdio: 'ignore', timeout: STOP_NOW_TIMEOUT_MS }));
  const stop = (batch: string[]) => systemctl(['--user', 'stop', '--no-block', ...batch]);
  const first = stop(units);
  if (first.status === 0 && !first.error) return { ...result, queued: true };
  const root = options.userManagerCgroup ?? userManagerCgroupDir();
  const lookups = new Map<string, CgroupLookup>();
  for (const unit of units) {
    lookups.set(unit, root ? findUnitCgroup(root, unit) : { complete: false });
  }
  // Not found after a complete search: the unit is already gone. Not
  // located by an incomplete search: unresolved, reported as failed.
  const located = units.filter((unit) => lookups.get(unit)!.path !== undefined);
  for (const unit of units) {
    const lookup = lookups.get(unit)!;
    if (lookup.path === undefined && !lookup.complete) result.failed.push(unit);
  }
  if (located.length === 0) return result;
  // The manager answered but refused the batch (typically one unit already
  // gone, which also fails `stop`): retry gracefully for the located units
  // only, so a stale unit cannot turn a queued graceful stop into a hard kill.
  if (!first.error) {
    const retry = stop(located);
    if (retry.status === 0 && !retry.error) return { ...result, queued: result.failed.length === 0 };
  }
  for (const unit of located) {
    try {
      fs.writeFileSync(`${lookups.get(unit)!.path}/cgroup.kill`, '1');
      result.killed.push(unit);
    } catch {
      result.failed.push(unit);
    }
  }
  return result;
}

/** True while the user manager still has the unit loaded and not inactive. */
export function workerUnitActive(unit: string): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(
      'systemctl',
      ['--user', 'show', unit, '--property=LoadState', '--property=ActiveState'],
      { encoding: 'utf8', timeout: 15_000 },
      (error, stdout) => {
        if (error) {
          resolve(false);
          return;
        }
        const load = /^LoadState=(.*)$/m.exec(stdout ?? '')?.[1];
        const active = /^ActiveState=(.*)$/m.exec(stdout ?? '')?.[1];
        resolve(
          load === 'loaded' && active !== undefined && active !== 'inactive' && active !== 'failed',
        );
      },
    );
  });
}

/** Whether a launcher process (group leader pid) still exists. */
export function launcherAlive(pid: number | undefined): boolean {
  if (pid === undefined || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Definitive stop for a canceled, abandoned or reconciled worker unit. A
 * stop issued before systemd-run registered the unit is a no-op, and
 * killing the launcher does not stop a unit the manager already accepted,
 * so keep stopping until the launcher has gone (its launch request has
 * settled) and the unit is not running. Independent of worker output: a
 * silent worker holding the launcher's stdout cannot delay it.
 */
export async function settleWorkerUnit(
  unit: string,
  deps: {
    stop?: (unit: string) => void | Promise<void>;
    active?: (unit: string) => boolean | Promise<boolean>;
    launcherAlive?: () => boolean;
    /** Consecutive quiet checks (launcher gone, unit not running) required. */
    quietChecks?: number;
    attempts?: number;
    delayMs?: number;
  } = {},
): Promise<boolean> {
  const stop = deps.stop ?? stopWorkerUnit;
  const active = deps.active ?? workerUnitActive;
  const alive = deps.launcherAlive ?? (() => false);
  // A registration still in flight can surface after one quiet check, so
  // require ~2 s of quiet (8 x 250 ms) within a ~10 s bound.
  const quietChecks = deps.quietChecks ?? 8;
  const attempts = deps.attempts ?? 40;
  const delayMs = deps.delayMs ?? 250;
  let quiet = 0;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const launching = alive();
    const running = await active(unit);
    if (launching || running) {
      quiet = 0;
      await stop(unit);
    } else {
      quiet += 1;
      if (quiet >= quietChecks) return true;
    }
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  await stop(unit);
  return false;
}
