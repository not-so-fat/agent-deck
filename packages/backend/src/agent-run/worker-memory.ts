/**
 * Per-run memory containment for configured VPS workers (NOT-837).
 *
 * A transient *user service* is intentional here. A scope started by the
 * system service would remain below `agent-deck.service`, while the user
 * manager creates the worker in its own hierarchy. Each unit is unique to a
 * run and owns the client plus every descendant it starts.
 */
import { spawnSync } from 'node:child_process';

export const WORKER_MEMORY_MAX_ENV = 'AGENT_DECK_WORKER_MEMORY_MAX';
export const WORKER_MEMORY_HIGH_ENV = 'AGENT_DECK_WORKER_MEMORY_HIGH';
export const WORKER_MEMORY_LIMIT_EXCEEDED = 'Worker memory limit exceeded';

export type WorkerMemoryLimits = { max: string; high: string };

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
  return { max, high };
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
      '--property=OOMPolicy=kill',
      `--property=MemoryHigh=${limits.high}`,
      `--property=MemoryMax=${limits.max}`,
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
export function verifyWorkerMemoryIsolation(limits: WorkerMemoryLimits): WorkerIsolationCheck {
  const unit = `agent-deck-worker-probe-${process.pid}.service`;
  const probe = wrapWorkerCommand(
    '/bin/sh',
    [
      '-c',
      "if grep -F '/system.slice/agent-deck.service' /proc/self/cgroup >/dev/null; then exit 42; fi",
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
          ? 'the transient worker remained inside agent-deck.service'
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
