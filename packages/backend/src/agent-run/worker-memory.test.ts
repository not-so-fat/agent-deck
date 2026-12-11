import { describe, expect, it } from 'vitest';

import {
  resolveWorkerMemoryLimits,
  workerUnitName,
  workerWasOomKilled,
  wrapWorkerCommand,
} from './worker-memory';

describe('worker memory containment', () => {
  it('is disabled unless both Agent Box supplied limits are present', () => {
    expect(resolveWorkerMemoryLimits({})).toBeUndefined();
    expect(() => resolveWorkerMemoryLimits({ AGENT_DECK_WORKER_MEMORY_MAX: '3G' })).toThrow(
      'must be configured together',
    );
    expect(
      resolveWorkerMemoryLimits({
        AGENT_DECK_WORKER_MEMORY_MAX: '3G',
        AGENT_DECK_WORKER_MEMORY_HIGH: '2500M',
      }),
    ).toEqual({ max: '3G', high: '2500M' });
  });

  it('builds a unique transient user service outside the system service hierarchy', () => {
    const unit = workerUnitName('run-20261211T212300-abcdef');
    expect(wrapWorkerCommand('/usr/bin/codex', ['exec', '$HOME'], unit, { max: '3G', high: '2500M' }, { ZED: 'secret', ALPHA: 'value' }))
      .toEqual({
        command: 'systemd-run',
        args: [
          '--user', '--wait', '--collect', '--pipe', '--same-dir', '--expand-environment=no',
          `--unit=${unit}`,
          '--property=Type=exec',
          '--property=KillMode=control-group',
          '--property=OOMPolicy=kill',
          '--property=MemoryHigh=2500M',
          '--property=MemoryMax=3G',
          '--property=MemorySwapMax=0',
          '--setenv=ALPHA', '--setenv=ZED',
          '--', '/usr/bin/env', '/usr/bin/codex', 'exec', '$HOME',
        ],
      });
  });

  it('places workers in the Agent Box worker slice when one is configured', () => {
    const env = {
      AGENT_DECK_WORKER_MEMORY_MAX: '4G',
      AGENT_DECK_WORKER_MEMORY_HIGH: '3G',
      AGENT_DECK_WORKER_SLICE: 'agent-deck-workers.slice',
    };
    const limits = resolveWorkerMemoryLimits(env)!;
    expect(limits).toEqual({ max: '4G', high: '3G', slice: 'agent-deck-workers.slice' });
    const unit = workerUnitName('run-20261211T212300-abcdef');
    const { args } = wrapWorkerCommand('/usr/bin/codex', [], unit, limits);
    expect(args).toContain('--slice=agent-deck-workers.slice');
    expect(args).toContain('--property=MemorySwapMax=0');
    expect(args.indexOf('--slice=agent-deck-workers.slice')).toBeLessThan(args.indexOf('--'));
    expect(() =>
      resolveWorkerMemoryLimits({ ...env, AGENT_DECK_WORKER_SLICE: 'workers.service' }),
    ).toThrow('must name a .slice unit');
    expect(() =>
      resolveWorkerMemoryLimits({ ...env, AGENT_DECK_WORKER_SLICE: '../x.slice' }),
    ).toThrow('must name a .slice unit');
  });

  it('recognizes systemd cgroup OOM results without treating ordinary SIGKILL as OOM', () => {
    expect(workerWasOomKilled('Finished with result: oom-kill')).toBe(true);
    expect(workerWasOomKilled('Result=oom-kill')).toBe(true);
    expect(workerWasOomKilled('status=9/KILL')).toBe(false);
  });
});

describe('definitive worker unit stop (NOT-837)', () => {
  it('re-stops a unit the manager registered after the first stop', async () => {
    const { settleWorkerUnit } = await import('./worker-memory');
    const stops: string[] = [];
    const states = [true, true, false];
    const ok = await settleWorkerUnit('agent-deck-worker-run-x.service', {
      stop: (unit) => stops.push(unit),
      active: () => states.shift() ?? false,
      delayMs: 1,
    });
    expect(ok).toBe(true);
    expect(stops).toHaveLength(3);
  });

  it('reports a unit that never stops', async () => {
    const { settleWorkerUnit } = await import('./worker-memory');
    const ok = await settleWorkerUnit('agent-deck-worker-run-y.service', {
      stop: () => undefined,
      active: () => true,
      attempts: 2,
      delayMs: 1,
    });
    expect(ok).toBe(false);
  });
});

describe('isolation probe is relative to the supervisor cgroup (NOT-837)', () => {
  it('reads the unified cgroup path', async () => {
    const { supervisorCgroup } = await import('./worker-memory');
    expect(supervisorCgroup('0::/agentdeck.slice/agent-deck.service\n')).toBe(
      '/agentdeck.slice/agent-deck.service',
    );
    expect(supervisorCgroup('0::/\n')).toBeUndefined();
    expect(supervisorCgroup('1:name=systemd:/x\n')).toBeUndefined();
  });

  it('fails closed without a supervisor cgroup', async () => {
    const { verifyWorkerMemoryIsolation } = await import('./worker-memory');
    expect(verifyWorkerMemoryIsolation({ high: '1G', max: '2G' }, null)).toEqual({
      ok: false,
      reason: 'cannot read the supervisor cgroup from /proc/self/cgroup',
    });
  });

  it('passes the supervisor cgroup to the probe instead of a fixed system.slice path', async () => {
    const { ISOLATION_PROBE_SCRIPT: script } = await import('./worker-memory');
    // Run the real probe script under /bin/sh with a fake /proc line.
    const { spawnSync } = await import('node:child_process');
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-probe-'));
    const inside = path.join(dir, 'inside');
    const outside = path.join(dir, 'outside');
    fs.writeFileSync(inside, '0::/agentdeck.slice/agent-deck.service/sub\n');
    fs.writeFileSync(outside, '0::/user.slice/user-1000.slice/user@1000.service/app.slice/w.service\n');
    const run = (file: string) =>
      spawnSync('/bin/sh', ['-c', script, 'probe', '/agentdeck.slice/agent-deck.service', file]).status;
    expect(run(inside)).toBe(42);
    expect(run(outside)).toBe(0);
    // A sibling whose name merely starts with the supervisor's is outside.
    fs.writeFileSync(outside, '0::/agentdeck.slice/agent-deck.service-other\n');
    expect(run(outside)).toBe(0);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

