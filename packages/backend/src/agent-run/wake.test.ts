/**
 * NOT-750: durable terminal wakes — queue, gate, and hook dispatch.
 *
 * Real run service (fixture adapter, no model) and real hook executables:
 * the hook is a `/bin/sh` script under a path full of shell metacharacters,
 * logging its argv, environment, and receipts under `$AGENT_DECK_HOME`.
 */
import { spawnSync, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { ClientAdapter, NormalizedEvent } from './adapter';
import { readRunMeta, runPaths, writeRunMeta, type RunMeta } from './records';
import { createAgentRunService } from './service';
import {
  createRunWakeDispatcher,
  enqueueRunWake,
  evaluateRunWakeClaimCleanup,
  listRunWakes,
  runWakeHookFile,
  runWakePendingDir,
  type RunWakeDispatcherOptions,
  type RunWakeSpawn,
} from './wake';

const TARGET = 'a'.repeat(64);
const TARGET_B = '0123456789abcdef'.repeat(4);

const tmpDirs: string[] = [];
function makeDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const HOOK_SCRIPT = `#!/bin/sh
dir="$AGENT_DECK_HOME"
printf '%s|%s|%s\\n' "$#" "$1" "$2" >> "$dir/hook-calls.log"
env > "$dir/hook-env.txt"
mode=$(cat "$dir/hook-mode" 2>/dev/null || echo ok)
case "$mode" in
  pending) exit 75 ;;
  fail) exit 1 ;;
  slow) sleep 5; exit 0 ;;
esac
# Idempotent by run id: a duplicate receipt is consumed without a second wake.
if grep -qx "$2" "$dir/receipts" 2>/dev/null; then exit 0; fi
echo "$2" >> "$dir/receipts"
exit 0
`;

/** Install the hook under a directory name a shell would mangle. */
function installHook(home: string): string {
  const dir = path.join(makeDir('ad-wake-hookdir-'), 'hooks $(touch PWNED); `id` & x');
  fs.mkdirSync(dir, { recursive: true });
  const hookPath = path.join(dir, 'wake hook;rm -rf');
  fs.writeFileSync(hookPath, HOOK_SCRIPT, { mode: 0o755 });
  fs.mkdirSync(path.dirname(runWakeHookFile(home)), { recursive: true });
  fs.writeFileSync(runWakeHookFile(home), `${hookPath}\n`);
  return hookPath;
}

function hookCalls(home: string): Array<{ argc: number; target: string; runId: string }> {
  try {
    return fs
      .readFileSync(path.join(home, 'hook-calls.log'), 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [argc, target, runId] = line.split('|');
        return { argc: Number(argc), target, runId };
      });
  } catch {
    return [];
  }
}

function receipts(home: string): string[] {
  try {
    return fs.readFileSync(path.join(home, 'receipts'), 'utf8').trim().split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

function setMode(home: string, mode: 'ok' | 'pending' | 'fail' | 'slow'): void {
  fs.writeFileSync(path.join(home, 'hook-mode'), mode);
}

type Gate = { promise: Promise<void>; release: () => void };
function gate(): Gate {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function setup(options: { hold?: Gate; preflightOk?: boolean; home?: string } = {}) {
  const home = options.home ?? makeDir('ad-wake-home-');
  const cwd = makeDir('ad-wake-cwd-');
  const pendingAtStart: string[][] = [];
  const adapter: ClientAdapter = {
    id: 'claude',
    async preflight() {
      return options.preflightOk === false ? { ok: false, remedy: 'nope' } : { ok: true };
    },
    planStart() {
      return { ok: true, trustOverride: false };
    },
    profileEnforcement() {
      return { ok: true };
    },
    async *start() {
      pendingAtStart.push(listRunWakes(home));
      yield { kind: 'text', text: 'working', sessionId: 'ses_wake' } as NormalizedEvent;
      if (options.hold) {
        await options.hold.promise;
      }
      yield { kind: 'result', subtype: 'success', result: 'done', sessionId: 'ses_wake' } as NormalizedEvent;
    },
  };
  const service = createAgentRunService({
    homeDir: home,
    tmpDir: makeDir('ad-wake-tmp-'),
    resolveDeck: async () => ({ id: 'deck-1', name: 'wake-deck' }),
    resolveDeckBinding: async () => ({ deckId: 'deck-1' }),
    claudeProbe: async () => ({ ok: true }),
    createAdapter: () => adapter,
    scratchLog: () => {},
  });
  const logs: string[] = [];
  const dispatcher = (overrides: Partial<RunWakeDispatcherOptions> = {}) =>
    createRunWakeDispatcher({ homeDir: home, intervalMs: 20, log: (m) => logs.push(m), ...overrides });
  const request = (extra: Record<string, unknown> = {}) => ({
    deckRef: 'deck-1',
    client: 'claude' as const,
    cwd,
    prompt: 'go',
    tools: 'readonly' as const,
    ...extra,
  });
  return { home, cwd, service, dispatcher, request, pendingAtStart, logs };
}

/** A `running` record owned by a process that is gone (abrupt daemon loss). */
function deadPid(): number {
  const result = spawnSync(process.execPath, ['-e', '']);
  return result.pid ?? 999_999;
}

function writeRecord(home: string, runId: string, extra: Partial<RunMeta> = {}): void {
  const { metaPath, logPath } = runPaths(home, runId);
  fs.mkdirSync(path.dirname(metaPath), { recursive: true });
  writeRunMeta(metaPath, {
    runId,
    deck: 'deck-1',
    deckName: 'wake-deck',
    client: 'claude',
    tools: 'readonly',
    cwd: home,
    pid: deadPid(),
    startedAt: new Date().toISOString(),
    state: 'running',
    ...extra,
  });
  fs.writeFileSync(logPath, '');
}

let idCounter = 0;
function fakeRunId(): string {
  idCounter += 1;
  return `run-20261203T181132-${idCounter.toString(16).padStart(6, '0')}`;
}

describe('run wake queue (NOT-750)', () => {
  beforeEach(() => {
    idCounter = Math.floor(Math.random() * 0xfff000);
  });

  it('durably queues the wake before the worker starts and records the target privately', async () => {
    const ctx = setup();
    const launched = await ctx.service.launch(ctx.request({ wakeTarget: TARGET }), { ownProcessGroup: true });
    expect(launched.kind).toBe('launched');
    if (launched.kind !== 'launched') return;
    await launched.completion;
    // The adapter observed the pending entry at its first step.
    expect(ctx.pendingAtStart).toEqual([[launched.runId]]);
    const raw = JSON.parse(fs.readFileSync(path.join(runWakePendingDir(ctx.home), `${launched.runId}.json`), 'utf8'));
    expect(raw).toMatchObject({ v: 1, runId: launched.runId, wakeTarget: TARGET });
    expect(ctx.service.record(launched.runId)).toMatchObject({ wakeTarget: TARGET, state: 'ended' });
    // Status reads never carry the target.
    const status = ctx.service.status(launched.runId);
    expect(JSON.stringify(status)).not.toContain(TARGET);
  });

  it('leaves no queue entry for unopted runs or rejected launches', async () => {
    const plain = setup();
    const run = await plain.service.launch(plain.request());
    if (run.kind === 'launched') await run.completion;
    expect(listRunWakes(plain.home)).toEqual([]);

    const rejected = setup({ preflightOk: false });
    const outcome = await rejected.service.launch(rejected.request({ wakeTarget: TARGET }));
    expect(outcome.kind).toBe('rejected');
    expect(listRunWakes(rejected.home)).toEqual([]);

    const invalid = setup();
    await expect(invalid.service.launch(invalid.request({ wakeTarget: 'NOT-HEX' }))).rejects.toThrow(/wakeTarget/);
    expect(listRunWakes(invalid.home)).toEqual([]);
  });
});

describe('run wake dispatcher (NOT-750)', () => {
  it('delivers a live terminal run exactly once with argv <target> <runId>, no shell, and a minimal env', async () => {
    const hold = gate();
    const ctx = setup({ hold });
    const hookPath = installHook(ctx.home);
    const secret = 'ADMIN_SECRET_SENTINEL_do_not_leak_0123456789';
    const saved = process.env.AGENT_DECK_ADMIN_SECRET;
    process.env.AGENT_DECK_ADMIN_SECRET = secret;
    try {
      const launched = await ctx.service.launch(ctx.request({ wakeTarget: TARGET }), { ownProcessGroup: true });
      if (launched.kind !== 'launched') throw new Error('not launched');
      const dispatcher = ctx.dispatcher();

      // Running: the persisted state is the gate, so nothing is delivered.
      await dispatcher.dispatchNow();
      expect(hookCalls(ctx.home)).toEqual([]);
      expect(listRunWakes(ctx.home)).toEqual([launched.runId]);

      hold.release();
      await launched.completion;
      await dispatcher.dispatchNow();
      await dispatcher.dispatchNow();
      expect(hookCalls(ctx.home)).toEqual([{ argc: 2, target: TARGET, runId: launched.runId }]);
      expect(receipts(ctx.home)).toEqual([launched.runId]);
      expect(listRunWakes(ctx.home)).toEqual([]);

      // No shell: the metacharacter-laden path ran as-is and nothing was interpolated.
      expect(fs.existsSync(path.join(path.dirname(hookPath), 'PWNED'))).toBe(false);
      expect(fs.existsSync(path.join(ctx.home, 'run-wake', 'PWNED'))).toBe(false);
      // No inherited daemon/worker environment.
      const env = fs.readFileSync(path.join(ctx.home, 'hook-env.txt'), 'utf8');
      expect(env).not.toContain(secret);
      expect(env).not.toContain('AGENT_DECK_ADMIN_SECRET');
      expect(env).toContain(`AGENT_DECK_HOME=${ctx.home}`);
    } finally {
      if (saved === undefined) delete process.env.AGENT_DECK_ADMIN_SECRET;
      else process.env.AGENT_DECK_ADMIN_SECRET = saved;
    }
  });

  it('delivers each terminal state, startup-reconciled died included (no endedAt needed)', async () => {
    const ctx = setup();
    installHook(ctx.home);
    const states = ['ended', 'error', 'canceled'] as const;
    const ids: string[] = [];
    for (const state of states) {
      const runId = fakeRunId();
      writeRecord(ctx.home, runId, { state, wakeTarget: TARGET });
      enqueueRunWake(ctx.home, runId, TARGET);
      ids.push(runId);
    }
    // Abrupt daemon loss: still `running`, owner gone, no terminal line, no endedAt.
    const orphan = fakeRunId();
    writeRecord(ctx.home, orphan, { wakeTarget: TARGET_B, sessionId: 'ses_orphan' });
    enqueueRunWake(ctx.home, orphan, TARGET_B);

    const dispatcher = ctx.dispatcher();
    await dispatcher.dispatchNow();
    expect(hookCalls(ctx.home).map((call) => call.runId).sort()).toEqual([...ids].sort());
    expect(listRunWakes(ctx.home)).toEqual([orphan]);

    // Restart reconciliation persists `died`; the next pass wakes the leader.
    const reconciled = ctx.service.reconcile();
    expect(reconciled).toEqual([{ runId: orphan, state: 'died', orphanSignaled: false }]);
    await dispatcher.dispatchNow();
    const orphanCalls = hookCalls(ctx.home).filter((call) => call.runId === orphan);
    expect(orphanCalls).toEqual([{ argc: 2, target: TARGET_B, runId: orphan }]);
    const meta = readRunMeta(runPaths(ctx.home, orphan).metaPath);
    expect(meta.ok && meta.meta.state).toBe('died');
    expect(meta.ok && meta.meta.sessionId).toBe('ses_orphan');
    expect(meta.ok && 'endedAt' in meta.meta).toBe(false);
    expect(listRunWakes(ctx.home)).toEqual([]);
  });

  it('keeps a completed wake across a restart while the leader is offline (exit 75) and delivers it later', async () => {
    const ctx = setup();
    installHook(ctx.home);
    setMode(ctx.home, 'pending');
    const launched = await ctx.service.launch(ctx.request({ wakeTarget: TARGET }));
    if (launched.kind !== 'launched') throw new Error('not launched');
    await launched.completion;

    const first = ctx.dispatcher();
    await first.dispatchNow();
    await first.dispatchNow();
    expect(hookCalls(ctx.home)).toHaveLength(2);
    expect(receipts(ctx.home)).toEqual([]);
    expect(listRunWakes(ctx.home)).toEqual([launched.runId]);
    first.stop();

    // Daemon restart: a fresh service and dispatcher over the same home.
    setMode(ctx.home, 'ok');
    const restarted = setup({ home: ctx.home });
    expect(restarted.service.reconcile()).toEqual([]);
    const second = restarted.dispatcher();
    second.start();
    await waitUntil(() => listRunWakes(ctx.home).length === 0);
    second.stop();
    expect(receipts(ctx.home)).toEqual([launched.runId]);
    expect(hookCalls(ctx.home).every((call) => call.runId === launched.runId)).toBe(true);
  });

  it('retains entries while no hook is installed and picks up a hook installed later without restart', async () => {
    const ctx = setup();
    const runId = fakeRunId();
    writeRecord(ctx.home, runId, { state: 'ended', wakeTarget: TARGET });
    enqueueRunWake(ctx.home, runId, TARGET);
    const dispatcher = ctx.dispatcher();

    await dispatcher.dispatchNow();
    expect(listRunWakes(ctx.home)).toEqual([runId]);

    fs.mkdirSync(path.dirname(runWakeHookFile(ctx.home)), { recursive: true });
    fs.writeFileSync(runWakeHookFile(ctx.home), 'relative/hook\n');
    await dispatcher.dispatchNow();
    expect(listRunWakes(ctx.home)).toEqual([runId]);
    expect(ctx.logs.some((line) => line.includes('relative path'))).toBe(true);

    installHook(ctx.home);
    await dispatcher.dispatchNow();
    expect(listRunWakes(ctx.home)).toEqual([]);
    expect(receipts(ctx.home)).toEqual([runId]);
  });

  it('isolates failures and timeouts, backs off, and retries until consumed', async () => {
    const ctx = setup();
    installHook(ctx.home);
    const runId = fakeRunId();
    writeRecord(ctx.home, runId, { state: 'ended', wakeTarget: TARGET });
    enqueueRunWake(ctx.home, runId, TARGET);
    let clock = 1_000_000;
    const dispatcher = ctx.dispatcher({ hookTimeoutMs: 300, intervalMs: 1000, now: () => clock });

    setMode(ctx.home, 'fail');
    await dispatcher.dispatchNow();
    expect(hookCalls(ctx.home)).toHaveLength(1);
    // Backing off: an immediate pass does not re-run the hook.
    await dispatcher.dispatchNow();
    expect(hookCalls(ctx.home)).toHaveLength(1);

    setMode(ctx.home, 'slow');
    clock += 1000;
    const started = Date.now();
    await dispatcher.dispatchNow();
    expect(Date.now() - started).toBeLessThan(3000);
    expect(hookCalls(ctx.home)).toHaveLength(2);
    expect(listRunWakes(ctx.home)).toEqual([runId]);
    expect(ctx.logs.some((line) => line.includes('timed out after 300 ms'))).toBe(true);
    expect(ctx.logs.some((line) => line.includes('exited 1'))).toBe(true);

    // Second failure doubled the backoff.
    clock += 1000;
    await dispatcher.dispatchNow();
    expect(hookCalls(ctx.home)).toHaveLength(2);

    setMode(ctx.home, 'ok');
    clock += 1000;
    await dispatcher.dispatchNow();
    expect(hookCalls(ctx.home)).toHaveLength(3);
    expect(receipts(ctx.home)).toEqual([runId]);
    expect(listRunWakes(ctx.home)).toEqual([]);
  });

  it('treats a duplicate receipt (ambiguous earlier delivery) as consumed via the hook idempotency', async () => {
    const ctx = setup();
    installHook(ctx.home);
    const runId = fakeRunId();
    writeRecord(ctx.home, runId, { state: 'error', wakeTarget: TARGET });
    enqueueRunWake(ctx.home, runId, TARGET);
    const dispatcher = ctx.dispatcher();
    await dispatcher.dispatchNow();
    // A crash after the hook delivered but before the entry was cleared.
    enqueueRunWake(ctx.home, runId, TARGET);
    await dispatcher.dispatchNow();
    expect(hookCalls(ctx.home)).toHaveLength(2);
    expect(receipts(ctx.home)).toEqual([runId]);
    expect(listRunWakes(ctx.home)).toEqual([]);
  });

  it('never lets missing or invalid stale entries block deliverable ones', async () => {
    const ctx = setup();
    installHook(ctx.home);
    const good = fakeRunId();
    writeRecord(ctx.home, good, { state: 'ended', wakeTarget: TARGET });
    enqueueRunWake(ctx.home, good, TARGET);
    const noRecord = fakeRunId();
    enqueueRunWake(ctx.home, noRecord, TARGET);
    const garbage = fakeRunId();
    fs.writeFileSync(path.join(runWakePendingDir(ctx.home), `${garbage}.json`), '{not json');
    const wrongTarget = fakeRunId();
    writeRecord(ctx.home, wrongTarget, { state: 'ended' });
    enqueueRunWake(ctx.home, wrongTarget, TARGET);
    const fresh = fakeRunId();
    enqueueRunWake(ctx.home, fresh, TARGET); // launch in progress: record not yet written

    const old = new Date(Date.now() - 60 * 60_000);
    for (const id of [noRecord, garbage]) {
      const file = path.join(runWakePendingDir(ctx.home), `${id}.json`);
      fs.utimesSync(file, old, old);
      if (id === noRecord) {
        const entry = JSON.parse(fs.readFileSync(file, 'utf8'));
        fs.writeFileSync(file, JSON.stringify({ ...entry, createdAt: old.toISOString() }));
      }
    }

    await ctx.dispatcher().dispatchNow();
    expect(hookCalls(ctx.home).map((call) => call.runId)).toEqual([good]);
    // Stale and mismatched entries are dropped; the in-progress launch is kept.
    expect(listRunWakes(ctx.home)).toEqual([fresh]);
  });

  it('bounds concurrent hook executions', async () => {
    const ctx = setup();
    installHook(ctx.home);
    const ids = Array.from({ length: 6 }, () => fakeRunId());
    for (const runId of ids) {
      writeRecord(ctx.home, runId, { state: 'ended', wakeTarget: TARGET });
      enqueueRunWake(ctx.home, runId, TARGET);
    }
    let active = 0;
    let peak = 0;
    const argv: string[][] = [];
    const fakeSpawn: RunWakeSpawn = (_command, args, options) => {
      expect(options.shell).toBe(false);
      argv.push(args);
      active += 1;
      peak = Math.max(peak, active);
      const child = new EventEmitter() as unknown as ChildProcess;
      Object.assign(child, { pid: undefined, unref() {}, kill() {} });
      setTimeout(() => {
        active -= 1;
        (child as unknown as EventEmitter).emit('exit', 0, null);
      }, 20);
      return child;
    };
    await ctx.dispatcher({ concurrency: 2, spawn: fakeSpawn }).dispatchNow();
    expect(peak).toBe(2);
    expect(argv.map((args) => args[1]).sort()).toEqual([...ids].sort());
    expect(argv.every((args) => args.length === 2 && args[0] === TARGET)).toBe(true);
    expect(listRunWakes(ctx.home)).toEqual([]);
  });
});

function rowOf(rows: ReturnType<typeof evaluateRunWakeClaimCleanup>, runId: string) {
  const row = rows.find((entry) => entry.runId === runId);
  if (!row) {
    throw new Error(`missing eligibility row for ${runId}`);
  }
  return row;
}

describe('run wake claim cleanup eligibility (NOT-768)', () => {
  it('safety matrix: static queued, legacy, uncertain, and inconsistent records stay ineligible', () => {
    const ctx = setup();
    const queued = fakeRunId();
    const legacy = fakeRunId();
    const uncertain = fakeRunId();
    const inconsistent = fakeRunId();
    const consumed = fakeRunId();

    writeRecord(ctx.home, queued, { state: 'ended', wakeTarget: TARGET });
    enqueueRunWake(ctx.home, queued, TARGET);
    expect(rowOf(evaluateRunWakeClaimCleanup(ctx.home, [queued]), queued)).toMatchObject({
      eligible: false,
      reason: 'pending_wake_entry',
    });

    fs.mkdirSync(runWakePendingDir(ctx.home), { recursive: true });
    fs.writeFileSync(
      path.join(runWakePendingDir(ctx.home), `${legacy}.json`),
      `${JSON.stringify({ runId: legacy, wakeTarget: TARGET })}\n`,
    );
    writeRecord(ctx.home, legacy, { state: 'ended', wakeTarget: TARGET });
    expect(rowOf(evaluateRunWakeClaimCleanup(ctx.home, [legacy]), legacy)).toMatchObject({
      eligible: false,
      reason: 'pending_wake_entry',
    });

    writeRecord(ctx.home, uncertain, { state: 'ended', wakeTarget: TARGET });
    fs.writeFileSync(runPaths(ctx.home, uncertain).metaPath, '{not json');
    expect(rowOf(evaluateRunWakeClaimCleanup(ctx.home, [uncertain]), uncertain)).toMatchObject({
      eligible: false,
      reason: 'uncertain',
    });

    writeRecord(ctx.home, inconsistent, { state: 'running', wakeTarget: TARGET });
    expect(rowOf(evaluateRunWakeClaimCleanup(ctx.home, [inconsistent]), inconsistent)).toMatchObject({
      eligible: false,
      reason: 'inconsistent_wake_state',
    });

    writeRecord(ctx.home, consumed, { state: 'ended', wakeTarget: TARGET });
    expect(rowOf(evaluateRunWakeClaimCleanup(ctx.home, [consumed]), consumed)).toEqual({
      runId: consumed,
      eligible: true,
      reason: null,
    });
  });

  it('safety matrix: unreadable pending entry probe stays uncertain (not safe absence)', () => {
    const ctx = setup();
    const runId = fakeRunId();
    writeRecord(ctx.home, runId, { state: 'ended', wakeTarget: TARGET });
    enqueueRunWake(ctx.home, runId, TARGET);

    const realAccess = fs.accessSync.bind(fs);
    const restore = (): void => {
      fs.accessSync = realAccess;
    };
    const pendingFile = path.join(runWakePendingDir(ctx.home), `${runId}.json`);
    fs.accessSync = (target: fs.PathLike, mode?: number) => {
      if (String(target) === pendingFile) {
        const error = new Error('EACCES') as NodeJS.ErrnoException;
        error.code = 'EACCES';
        throw error;
      }
      return realAccess(target, mode);
    };
    try {
      expect(rowOf(evaluateRunWakeClaimCleanup(ctx.home, [runId]), runId)).toEqual({
        runId,
        eligible: false,
        reason: 'uncertain',
      });
    } finally {
      restore();
    }
  });

  it('safety matrix: leader-offline retry keeps the pending entry ineligible', async () => {
    const ctx = setup();
    installHook(ctx.home);
    const pending = fakeRunId();
    writeRecord(ctx.home, pending, { state: 'ended', wakeTarget: TARGET });
    enqueueRunWake(ctx.home, pending, TARGET);
    setMode(ctx.home, 'pending');
    const dispatcher = ctx.dispatcher();
    await dispatcher.dispatchNow();
    expect(rowOf(evaluateRunWakeClaimCleanup(ctx.home, [pending], dispatcher.snapshot()), pending).reason).toBe(
      'pending_wake_entry',
    );
  });

  it('safety matrix: hook retry backoff stays ineligible until the next attempt', async () => {
    const ctx = setup();
    installHook(ctx.home);
    const retry = fakeRunId();
    writeRecord(ctx.home, retry, { state: 'ended', wakeTarget: TARGET });
    enqueueRunWake(ctx.home, retry, TARGET);
    const clock = 1_000_000;
    const dispatcher = ctx.dispatcher({ intervalMs: 1000, now: () => clock });
    setMode(ctx.home, 'fail');
    await dispatcher.dispatchNow();
    expect(rowOf(evaluateRunWakeClaimCleanup(ctx.home, [retry], dispatcher.snapshot()), retry).reason).toBe(
      'retry_backoff',
    );
  });

  it('safety matrix: an in-flight hook cannot be mistaken for durably consumed', async () => {
    const ctx = setup();
    installHook(ctx.home);
    const inflight = fakeRunId();
    writeRecord(ctx.home, inflight, { state: 'ended', wakeTarget: TARGET });
    enqueueRunWake(ctx.home, inflight, TARGET);
    const hold = gate();
    const dispatcher = ctx.dispatcher({
      spawn: (_command, args, _options) => {
        const child = new EventEmitter() as unknown as ChildProcess;
        Object.assign(child, { pid: 4242, unref() {}, kill() {} });
        void hold.promise.then(() => (child as unknown as EventEmitter).emit('exit', 0, null));
        expect(args[1]).toBe(inflight);
        return child;
      },
    });
    const pass = dispatcher.dispatchNow();
    await waitUntil(() => dispatcher.snapshot().inFlightRunIds.includes(inflight));
    expect(rowOf(evaluateRunWakeClaimCleanup(ctx.home, [inflight], dispatcher.snapshot()), inflight).reason).toBe(
      'in_flight_dispatch',
    );
    hold.release();
    await pass;
    expect(rowOf(evaluateRunWakeClaimCleanup(ctx.home, [inflight], dispatcher.snapshot()), inflight)).toEqual({
      runId: inflight,
      eligible: true,
      reason: null,
    });
  });

  it('treats a failed pending delete (hook consumed, entry retained) as ineligible', async () => {
    const ctx = setup();
    installHook(ctx.home);
    const runId = fakeRunId();
    writeRecord(ctx.home, runId, { state: 'ended', wakeTarget: TARGET });
    enqueueRunWake(ctx.home, runId, TARGET);
    const realRemove = fs.unlinkSync.bind(fs);
    const restore = (): void => {
      fs.unlinkSync = realRemove;
    };
    fs.unlinkSync = (target: fs.PathLike) => {
      if (String(target).endsWith(`${runId}.json`)) {
        throw new Error('simulated delete failure');
      }
      return realRemove(target);
    };
    const dispatcher = ctx.dispatcher();
    try {
      await dispatcher.dispatchNow();
      expect(listRunWakes(ctx.home)).toEqual([runId]);
      expect(rowOf(evaluateRunWakeClaimCleanup(ctx.home, [runId], dispatcher.snapshot()), runId)).toEqual({
        runId,
        eligible: false,
        reason: 'pending_wake_entry',
      });
    } finally {
      restore();
    }
  });

  it('after restart reconciliation keeps pending orphan wakes ineligible until consumed', async () => {
    const ctx = setup();
    installHook(ctx.home);
    const orphan = fakeRunId();
    writeRecord(ctx.home, orphan, { wakeTarget: TARGET_B, sessionId: 'ses_orphan' });
    enqueueRunWake(ctx.home, orphan, TARGET_B);
    expect(rowOf(evaluateRunWakeClaimCleanup(ctx.home, [orphan]), orphan)).toEqual({
      runId: orphan,
      eligible: false,
      reason: 'pending_wake_entry',
    });
    const reconciled = setup({ home: ctx.home });
    reconciled.service.reconcile();
    const dispatcher = reconciled.dispatcher();
    await dispatcher.dispatchNow();
    expect(rowOf(evaluateRunWakeClaimCleanup(ctx.home, [orphan], dispatcher.snapshot()), orphan)).toEqual({
      runId: orphan,
      eligible: true,
      reason: null,
    });
  });
});

async function waitUntil(done: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!done()) {
    if (Date.now() > deadline) {
      throw new Error('timed out waiting for condition');
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
