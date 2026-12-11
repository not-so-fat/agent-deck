/**
 * Per-run memory containment for configured VPS workers (NOT-837).
 *
 * A transient *user service* is intentional here. A scope started by the
 * system service would remain below `agent-deck.service`, while the user
 * manager creates the worker in its own hierarchy. Each unit is unique to a
 * run and owns the client plus every descendant it starts.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';

export const WORKER_MEMORY_MAX_ENV = 'AGENT_DECK_WORKER_MEMORY_MAX';
export const WORKER_MEMORY_HIGH_ENV = 'AGENT_DECK_WORKER_MEMORY_HIGH';
/** Optional user-manager slice (Agent Box: agent-deck-workers.slice) holding all workers. */
export const WORKER_SLICE_ENV = 'AGENT_DECK_WORKER_SLICE';
export const WORKER_MEMORY_LIMIT_EXCEEDED = 'Worker memory limit exceeded';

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
 * supervisor cgroup ($1) or below it.
 */
export const ISOLATION_PROBE_SCRIPT =
  'w=$(sed -n "s/^0:://p" "${2:-/proc/self/cgroup}"); case "$w/" in "$1"/*) exit 42;; esac';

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
  const result = spawnSync(probe.command, probe.args, {
    encoding: 'utf8',
    timeout: 15_000,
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
          : detail || `systemd-run exited ${result.status}`,
    };
  }
  return { ok: true };
}

export function stopWorkerUnit(unit: string): void {
  spawnSync('systemctl', ['--user', 'stop', unit], {
    encoding: 'utf8',
    timeout: 15_000,
  });
}

/** True while the user manager still has the unit loaded and not inactive. */
export function workerUnitActive(unit: string): boolean {
  const result = spawnSync(
    'systemctl',
    ['--user', 'show', unit, '--property=LoadState', '--property=ActiveState'],
    { encoding: 'utf8', timeout: 15_000 },
  );
  if (result.status !== 0) return false;
  const load = /^LoadState=(.*)$/m.exec(result.stdout ?? '')?.[1];
  const active = /^ActiveState=(.*)$/m.exec(result.stdout ?? '')?.[1];
  return load === 'loaded' && active !== undefined && active !== 'inactive' && active !== 'failed';
}

/**
 * Definitive stop for a run that was canceled or abandoned around launch.
 * A stop issued before systemd-run registered the unit is a no-op, and
 * killing the launcher does not stop a unit the manager already accepted,
 * so re-stop after the launcher has gone until the unit is not running.
 */
export async function settleWorkerUnit(
  unit: string,
  deps: {
    stop?: (unit: string) => void;
    active?: (unit: string) => boolean;
    attempts?: number;
    delayMs?: number;
  } = {},
): Promise<boolean> {
  const stop = deps.stop ?? stopWorkerUnit;
  const active = deps.active ?? workerUnitActive;
  const attempts = deps.attempts ?? 10;
  const delayMs = deps.delayMs ?? 300;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    stop(unit);
    if (!active(unit)) return true;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  return !active(unit);
}
