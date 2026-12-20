import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import type { AdapterStartArgs, ClientAdapter } from './adapter';
import type { RunnerExecutorTransport, RunnerSubmitInput } from './runner';
import { createAgentRunService } from './service';
import {
  legacyWorkerLimitsNotice,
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

describe('deprecated Deck worker limits (NOT-1286)', () => {
  it('logs one node-budget notice, keeps local fallback, and never wraps forwarded runs', async () => {
    // Detection edges the service phases below rely on: whitespace-only is
    // unset, and the slice alone still counts as configured (but resolves
    // to no limits, as before).
    expect(legacyWorkerLimitsNotice({ AGENT_DECK_WORKER_MEMORY_MAX: ' ' })).toBeNull();
    expect(
      legacyWorkerLimitsNotice({ AGENT_DECK_WORKER_SLICE: 'agent-deck-workers.slice' }),
    ).toContain('AGENT_DECK_WORKER_SLICE');

    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-1286-home-'));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-1286-cwd-'));
    const deck = { id: 'deck-1286', name: 'api' };
    const starts: AdapterStartArgs[] = [];
    const adapter: ClientAdapter = {
      id: 'codex',
      async preflight() {
        return { ok: true };
      },
      planStart() {
        return { ok: true, trustOverride: false };
      },
      profileEnforcement() {
        return { ok: true };
      },
      async *start(args) {
        starts.push(args);
        yield { kind: 'text', text: 'local text', sessionId: 'ses_local' };
        yield { kind: 'result', subtype: 'success', result: 'done', sessionId: 'ses_local' };
      },
    };
    const createAdapter = vi.fn(() => adapter);
    let isolationOk = false;
    const verify = vi.fn(() =>
      isolationOk
        ? ({ ok: true } as const)
        : ({ ok: false, reason: 'still in supervisor cgroup' } as const),
    );
    const submits: RunnerSubmitInput[] = [];
    const transport: RunnerExecutorTransport = {
      async submit(input) {
        submits.push(input);
        return { runId: input.runId, state: 'ended', sessionId: 'ses_runner', events: [] };
      },
      async lookupBySubmitKey() {
        return null;
      },
      async getRun() {
        return null;
      },
      async cancelRun() {
        return null;
      },
    };
    const flag = { on: false };
    const makeService = (env: NodeJS.ProcessEnv, logs: string[]) =>
      createAgentRunService({
        homeDir: home,
        resolveDeck: async () => ({ ...deck }),
        resolveDeckBinding: async () => ({ deckId: deck.id, deckName: deck.name }),
        createAdapter,
        verifyWorkerMemoryIsolation: verify,
        workerMemoryEnv: env,
        workerMemoryLog: (message) => logs.push(message),
        runnerExecutor: transport,
        runnerExecutorEnabled: () => flag.on,
        runnerSleep: async () => undefined,
      });
    const request = { deckRef: 'api', client: 'codex' as const, cwd, prompt: 'brief', tools: 'readonly' as const };
    const services: Array<ReturnType<typeof makeService>> = [];
    try {
      // Unset variables emit no notice on startup.
      const unsetLogs: string[] = [];
      services.push(makeService({}, unsetLogs));
      expect(unsetLogs).toEqual([]);

      const legacyEnv = {
        AGENT_DECK_WORKER_MEMORY_MAX: '3G',
        AGENT_DECK_WORKER_MEMORY_HIGH: '2500M',
        AGENT_DECK_WORKER_SLICE: 'agent-deck-workers.slice',
      };

      // A local isolation failure still prevents launch (the adapter is not
      // even created), while the configured variables log their one notice.
      const failingLogs: string[] = [];
      const failing = makeService(legacyEnv, failingLogs);
      services.push(failing);
      expect(failingLogs).toHaveLength(1);
      expect(await failing.start(request)).toEqual({
        kind: 'rejected',
        code: 'client_unavailable',
        message:
          'Worker memory isolation unavailable: still in supervisor cgroup. No worker was started.',
      });
      expect(starts).toEqual([]);
      expect(createAdapter).not.toHaveBeenCalled();

      // Configured variables log exactly one actionable notice on startup
      // and still constrain the local fallback run.
      isolationOk = true;
      const logs: string[] = [];
      const configured = makeService(legacyEnv, logs);
      services.push(configured);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toContain('AGENT_DECK_WORKER_MEMORY_MAX');
      expect(logs[0]).toContain('AGENT_DECK_WORKER_MEMORY_HIGH');
      expect(logs[0]).toContain('AGENT_DECK_WORKER_SLICE');
      expect(logs[0]).toContain('node budget');
      expect(logs[0]).toContain('local fallback');
      const local = await configured.start(request);
      if (local.kind !== 'finished') throw new Error(local.message);
      expect(local).toMatchObject({ state: 'ended' });
      expect(starts[0].workerMemory).toEqual({
        unit: `agent-deck-worker-${local.runId}.service`,
        limits: { max: '3G', high: '2500M', slice: 'agent-deck-workers.slice' },
      });
      expect(configured.record(local.runId)).toMatchObject({
        workerUnit: `agent-deck-worker-${local.runId}.service`,
      });

      // Forwarding never applies a second wrapper: no isolation probe, no
      // local adapter, no worker unit, and no Deck limits in the submit.
      flag.on = true;
      verify.mockClear();
      const adapterCalls = createAdapter.mock.calls.length;
      const forwarded = await configured.start(request);
      if (forwarded.kind !== 'finished') throw new Error(forwarded.message);
      expect(forwarded).toMatchObject({ state: 'ended' });
      expect(verify).not.toHaveBeenCalled();
      expect(createAdapter.mock.calls.length).toBe(adapterCalls);
      expect(starts).toHaveLength(1);
      expect(configured.record(forwarded.runId)).toMatchObject({ executorRoute: 'runner' });
      expect(configured.record(forwarded.runId)).not.toHaveProperty('workerUnit');
      expect(submits).toHaveLength(1);
      expect(Object.keys(submits[0]).sort()).toEqual([
        'client',
        'cwd',
        'deckId',
        'deckName',
        'prompt',
        'runId',
        'submitKey',
        'tools',
      ]);
      expect(JSON.stringify(submits[0])).not.toContain('2500M');
      expect(JSON.stringify(submits[0])).not.toContain('agent-deck-workers.slice');
    } finally {
      for (const service of services) service.shutdown();
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});
