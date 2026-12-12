import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  requestWorkerUnitsStopNow,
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
  it('keeps stopping a unit the manager registers after the first quiet check', async () => {
    const { settleWorkerUnit } = await import('./worker-memory');
    const stops: string[] = [];
    // Not registered, then registered late (in-flight launch), then stopped.
    const states = [false, false, true, true, false];
    const ok = await settleWorkerUnit('agent-deck-worker-run-x.service', {
      stop: (unit) => {
        stops.push(unit);
      },
      active: () => states.shift() ?? false,
      quietChecks: 3,
      delayMs: 1,
    });
    expect(ok).toBe(true);
    expect(stops).toHaveLength(2);
  });

  it('waits for the launcher to go before trusting an inactive unit', async () => {
    const { settleWorkerUnit } = await import('./worker-memory');
    const alive = [true, true, false];
    const stops: string[] = [];
    const ok = await settleWorkerUnit('agent-deck-worker-run-z.service', {
      stop: (unit) => {
        stops.push(unit);
      },
      active: () => false,
      launcherAlive: () => alive.shift() ?? false,
      quietChecks: 2,
      delayMs: 1,
    });
    expect(ok).toBe(true);
    expect(stops).toHaveLength(2);
  });

  it('reports a unit that never stops', async () => {
    const { settleWorkerUnit } = await import('./worker-memory');
    const ok = await settleWorkerUnit('agent-deck-worker-run-y.service', {
      stop: () => undefined,
      active: () => true,
      attempts: 3,
      delayMs: 1,
    });
    expect(ok).toBe(false);
  });

  it('never blocks: stop uses systemctl --no-block asynchronously', async () => {
    const source = (await import('node:fs')).readFileSync(
      new URL('./worker-memory.ts', import.meta.url),
      'utf8',
    );
    const stopBody = source.slice(source.indexOf('export function stopWorkerUnit'));
    expect(stopBody.slice(0, 600)).toContain("'--no-block'");
    expect(stopBody.slice(0, 600)).not.toContain('spawnSync');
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
    // No readable unified cgroup is never proof of isolation.
    fs.writeFileSync(outside, '1:name=systemd:/x\n');
    expect(run(outside)).toBe(43);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('synchronous worker stop at daemon shutdown (NOT-837)', () => {
  const makeRoot = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'ad-cg-'));

  it('queues every unit in one systemctl call', () => {
    const calls: string[][] = [];
    const result = requestWorkerUnitsStopNow(['a.service', 'b.service'], {
      systemctl: (args) => {
        calls.push(args);
        return { status: 0 };
      },
      userManagerCgroup: makeRoot(),
    });
    expect(calls).toEqual([['--user', 'stop', '--no-block', 'a.service', 'b.service']]);
    expect(result).toEqual({ queued: true, killed: [], failed: [] });
  });

  it('kills surviving unit cgroups directly when systemctl times out', () => {
    const root = makeRoot();
    // Seven dashes nest seven slices deep: the search has no depth cap.
    const deep = 'a.slice/a-b.slice/a-b-c.slice/a-b-c-d.slice/a-b-c-d-e.slice/a-b-c-d-e-f.slice/a-b-c-d-e-f-g.slice';
    const nested = path.join(root, deep, 'b.service');
    fs.mkdirSync(path.join(root, 'app.slice/a.service'), { recursive: true });
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(path.join(root, 'app.slice/a.service/cgroup.kill'), '');
    fs.writeFileSync(path.join(nested, 'cgroup.kill'), '');
    // c.service has no cgroup left (already gone); d.service cannot be killed.
    fs.mkdirSync(path.join(root, 'app.slice/d.service/cgroup.kill'), { recursive: true });
    const calls: string[][] = [];
    const result = requestWorkerUnitsStopNow(['a.service', 'b.service', 'c.service', 'd.service'], {
      systemctl: (args) => {
        calls.push(args);
        return { status: null, error: new Error('spawnSync systemctl ETIMEDOUT') };
      },
      userManagerCgroup: root,
    });
    // A manager that did not answer is not asked again.
    expect(calls).toHaveLength(1);
    expect(result).toEqual({ queued: false, killed: ['a.service', 'b.service'], failed: ['d.service'] });
    expect(fs.readFileSync(path.join(root, 'app.slice/a.service/cgroup.kill'), 'utf8')).toBe('1');
    expect(fs.readFileSync(path.join(nested, 'cgroup.kill'), 'utf8')).toBe('1');
  });

  it('retries gracefully for survivors when a stale unit fails the batch', () => {
    const root = makeRoot();
    fs.mkdirSync(path.join(root, 'app.slice/live.service'), { recursive: true });
    fs.writeFileSync(path.join(root, 'app.slice/live.service/cgroup.kill'), '');
    const calls: string[][] = [];
    const result = requestWorkerUnitsStopNow(['stale.service', 'live.service'], {
      systemctl: (args) => {
        calls.push(args);
        return { status: args.includes('stale.service') ? 5 : 0 };
      },
      userManagerCgroup: root,
    });
    expect(calls).toEqual([
      ['--user', 'stop', '--no-block', 'stale.service', 'live.service'],
      ['--user', 'stop', '--no-block', 'live.service'],
    ]);
    expect(result).toEqual({ queued: true, killed: [], failed: [] });
    expect(fs.readFileSync(path.join(root, 'app.slice/live.service/cgroup.kill'), 'utf8')).toBe('');
  });

  it('locates a worker in a slice that is listable but not searchable', () => {
    const root = makeRoot();
    const slice = path.join(root, 'noexec.slice');
    fs.mkdirSync(path.join(slice, 'w.service'), { recursive: true });
    fs.chmodSync(slice, 0o444);
    try {
      const result = requestWorkerUnitsStopNow(['w.service'], {
        systemctl: () => ({ status: null, error: new Error('timeout') }),
        userManagerCgroup: root,
      });
      if (process.getuid?.() === 0) return;
      // Found by listing; the kill cannot be written, so it is reported.
      expect(result).toEqual({ queued: false, killed: [], failed: ['w.service'] });
    } finally {
      fs.chmodSync(slice, 0o755);
    }
  });

  it('still retries located workers gracefully when another unit is unresolved', () => {
    const root = makeRoot();
    fs.mkdirSync(path.join(root, 'app.slice/live.service'), { recursive: true });
    fs.writeFileSync(path.join(root, 'app.slice/live.service/cgroup.kill'), '');
    const locked = path.join(root, 'locked.slice');
    fs.mkdirSync(locked);
    fs.chmodSync(locked, 0o000);
    try {
      const calls: string[][] = [];
      const result = requestWorkerUnitsStopNow(['stale.service', 'live.service'], {
        systemctl: (args) => {
          calls.push(args);
          return { status: args.includes('stale.service') ? 5 : 0 };
        },
        userManagerCgroup: root,
      });
      if (process.getuid?.() === 0) return;
      expect(calls.at(-1)).toEqual(['--user', 'stop', '--no-block', 'live.service']);
      expect(result).toEqual({ queued: false, killed: [], failed: ['stale.service'] });
      expect(fs.readFileSync(path.join(root, 'app.slice/live.service/cgroup.kill'), 'utf8')).toBe('');
    } finally {
      fs.chmodSync(locked, 0o755);
    }
  });

  it('reports a unit as failed, not gone, when the search is incomplete', () => {
    const root = makeRoot();
    const unreadable = path.join(root, 'locked.slice');
    fs.mkdirSync(path.join(unreadable, 'inner.slice'), { recursive: true });
    fs.chmodSync(unreadable, 0o000);
    try {
      const result = requestWorkerUnitsStopNow(['hidden.service'], {
        systemctl: () => ({ status: null, error: new Error('timeout') }),
        userManagerCgroup: root,
      });
      if (process.getuid?.() === 0) return; // root can read anything
      expect(result).toEqual({ queued: false, killed: [], failed: ['hidden.service'] });
    } finally {
      fs.chmodSync(unreadable, 0o755);
    }
  });
});
