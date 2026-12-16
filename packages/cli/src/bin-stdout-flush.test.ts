/**
 * NOT-1111: piped stdout must survive to process exit.
 *
 * `bin.ts` used to call `process.exit(code)` as soon as `runCli()` resolved.
 * POSIX pipe writes are async, so anything queued past the 64 KiB pipe buffer
 * was dropped on exit: `agent-deck run list --json | jq` lost its tail while
 * the same command redirected to a file (synchronous writes) was complete.
 *
 * These tests spawn the built CLI entry with stdout as a pipe whose reader
 * pauses, so the child fills the pipe buffer and tries to exit with data
 * still queued — the exact shape that used to truncate. The reader then
 * resumes and we require every byte, a 0 exit, and (for the JSON case) a
 * byte-for-byte match with a file-redirected run.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import { CLI_ENTRY, CLI_PACKAGE, assertFreshBuild, sanitizeSpawnEnv } from './cli-integration-harness';

const FLUSH_EXIT_ENTRY = path.join(CLI_PACKAGE, 'dist', 'flush-exit.js');
const RUN_COUNT = 260;
const LIMIT = 200;
const SESSION_PAD = 'x'.repeat(1100);
const PAUSE_MS = 750;
const IO_TIMEOUT_MS = 15_000;

const tmpDirs: string[] = [];
const liveChildren = new Set<ChildProcess>();

beforeAll(() => {
  assertFreshBuild(CLI_PACKAGE);
});

afterEach(() => {
  for (const child of liveChildren) {
    try {
      child.kill('SIGKILL');
    } catch {
      // Already gone.
    }
  }
  liveChildren.clear();
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * A home directory whose `run list --json --limit 200` output is well over
 * 200 KiB: every run carries a long sessionId, which flows verbatim into
 * the listed info. Metas are `ended`, so listing never probes owner pids.
 */
function makeBigHome(): string {
  const home = makeTmpDir('agent-deck-bin-flush-home-');
  const base = Date.parse('2026-12-16T00:00:00.000Z');
  for (let i = 0; i < RUN_COUNT; i += 1) {
    const runId = `run-big-${String(i).padStart(4, '0')}`;
    const dir = path.join(home, 'runs', runId);
    fs.mkdirSync(dir, { recursive: true });
    const meta = {
      runId,
      deck: 'deck-planner',
      client: 'claude',
      tools: 'readonly',
      cwd: '/tmp/work',
      pid: 2147483647,
      startedAt: new Date(base - i * 60_000).toISOString(),
      state: 'ended',
      sessionId: `ses_${i}_${SESSION_PAD}`,
    };
    fs.writeFileSync(path.join(dir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
    fs.writeFileSync(path.join(dir, 'run.jsonl'), '', 'utf8');
  }
  return home;
}

function childEnv(home: string): NodeJS.ProcessEnv {
  return sanitizeSpawnEnv({ ...process.env, AGENT_DECK_HOME: home });
}

function track(child: ChildProcess): ChildProcess {
  liveChildren.add(child);
  child.once('close', () => {
    liveChildren.delete(child);
  });
  return child;
}

async function awaitClose(child: ChildProcess, timeoutMs: number): Promise<number | null> {
  const closed = new Promise<number | null>((resolve) => {
    child.once('close', (code) => {
      resolve(code);
    });
  });
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Already gone.
      }
      reject(new Error(`child did not exit within ${timeoutMs} ms`));
    }, timeoutMs);
  });
  try {
    return await Promise.race([closed, timedOut]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

interface CollectedRun {
  code: number | null;
  stdout: Buffer;
  stderr: Buffer;
}

/**
 * Spawn with both pipes paused, hold them for `pauseMs` (the child fills
 * its pipe buffers and reaches its exit path with bytes still queued),
 * then resume and collect everything.
 */
async function runWithPausedPipes(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  pauseMs: number = PAUSE_MS,
): Promise<CollectedRun> {
  const child = track(
    spawn(command, args, { env, stdio: ['ignore', 'pipe', 'pipe'] }),
  );
  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  child.stdout?.on('data', (chunk: Buffer) => {
    stdoutChunks.push(chunk);
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    stderrChunks.push(chunk);
  });
  child.stdout?.pause();
  child.stderr?.pause();
  const closed = awaitClose(child, IO_TIMEOUT_MS);
  await sleep(pauseMs);
  child.stdout?.resume();
  child.stderr?.resume();
  const code = await closed;
  return { code, stdout: Buffer.concat(stdoutChunks), stderr: Buffer.concat(stderrChunks) };
}

/** Spawn with stdout redirected to a file (synchronous writes in the child). */
async function runToFile(
  args: string[],
  env: NodeJS.ProcessEnv,
  outFile: string,
): Promise<{ code: number | null; stderr: Buffer }> {
  const fd = fs.openSync(outFile, 'w');
  try {
    const child = track(
      spawn(process.execPath, [CLI_ENTRY, ...args], { env, stdio: ['ignore', fd, 'pipe'] }),
    );
    const stderrChunks: Buffer[] = [];
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });
    const code = await awaitClose(child, IO_TIMEOUT_MS);
    return { code, stderr: Buffer.concat(stderrChunks) };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Fixture entry exercising the shared flush helper the way `bin.ts` does:
 * large writes to both streams, then a non-zero return (mode `nonzero`)
 * or a throw funneled through the same catch-and-exit-1 shape as `bin.ts`
 * (mode `reject`). There is no real CLI command that prints >64 KiB and
 * then fails, so the error path is pinned at the helper `bin.ts` calls.
 */
function writeFlushFixture(): string {
  const dir = makeTmpDir('agent-deck-bin-flush-fixture-');
  const file = path.join(dir, 'entry.cjs');
  fs.writeFileSync(
    file,
    [
      `const { exitAfterFlush, guardBrokenPipes } = require(${JSON.stringify(FLUSH_EXIT_ENTRY)});`,
      'guardBrokenPipes();',
      "const mode = process.argv[2];",
      "process.stdout.write(`${'o'.repeat(150000)}\\n`);",
      "process.stderr.write(`${'e'.repeat(150000)}\\n`);",
      'async function main() {',
      "  if (mode === 'reject') {",
      "    throw new Error('fixture failure');",
      '  }',
      '  return 3;',
      '}',
      'main()',
      '  .then((code) => exitAfterFlush(code))',
      '  .catch(async (error) => {',
      '    console.error(error instanceof Error ? error.message : error);',
      '    await exitAfterFlush(1);',
      '  });',
      '',
    ].join('\n'),
    'utf8',
  );
  return file;
}

describe('agent-deck bin stdout flush (NOT-1111)', () => {
  it('delivers >200 KiB of piped JSON in full to a slow reader, exit 0', async () => {
    const home = makeBigHome();
    const env = childEnv(home);
    const args = ['run', 'list', '--json', '--limit', String(LIMIT)];

    const piped = await runWithPausedPipes(process.execPath, [CLI_ENTRY, ...args], env);

    expect(piped.code).toBe(0);
    expect(piped.stderr.toString('utf8')).toBe('');
    expect(piped.stdout.length).toBeGreaterThan(200 * 1024);
    const parsed = JSON.parse(piped.stdout.toString('utf8')) as unknown[];
    expect(parsed).toHaveLength(LIMIT);

    const outFile = path.join(makeTmpDir('agent-deck-bin-flush-out-'), 'list.json');
    const filed = await runToFile(args, env, outFile);
    expect(filed.code).toBe(0);
    const fileBytes = fs.readFileSync(outFile);
    expect(piped.stdout.equals(fileBytes)).toBe(true);
  }, 30_000);

  it('keeps a non-zero exit code and delivers all stdout/stderr bytes', async () => {
    const fixture = writeFlushFixture();
    const env = sanitizeSpawnEnv({ ...process.env });

    const run = await runWithPausedPipes(process.execPath, [fixture, 'nonzero'], env);

    expect(run.code).toBe(3);
    expect(run.stdout.toString('utf8')).toBe(`${'o'.repeat(150000)}\n`);
    expect(run.stderr.toString('utf8')).toBe(`${'e'.repeat(150000)}\n`);
  }, 30_000);

  it('on the reject path keeps exit 1 and delivers all stdout/stderr bytes', async () => {
    const fixture = writeFlushFixture();
    const env = sanitizeSpawnEnv({ ...process.env });

    const run = await runWithPausedPipes(process.execPath, [fixture, 'reject'], env);

    expect(run.code).toBe(1);
    expect(run.stdout.toString('utf8')).toBe(`${'o'.repeat(150000)}\n`);
    const stderr = run.stderr.toString('utf8');
    expect(stderr.startsWith(`${'e'.repeat(150000)}\n`)).toBe(true);
    expect(stderr.endsWith('fixture failure\n')).toBe(true);
  }, 30_000);

  it('exits within 5 s with no EPIPE stack when the reader closes early', async () => {
    const home = makeBigHome();
    const env = childEnv(home);
    const child = track(
      spawn(process.execPath, [CLI_ENTRY, 'run', 'list', '--json', '--limit', String(LIMIT)], {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    );
    const stderrChunks: Buffer[] = [];
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });
    child.stdout?.on('error', () => {
      // The parent destroying its read end is the trigger, not a failure.
    });
    const startedAt = Date.now();
    await new Promise<void>((resolve, reject) => {
      let received = 0;
      const timer = setTimeout(() => {
        reject(new Error('never received stdout bytes to close after'));
      }, IO_TIMEOUT_MS);
      child.stdout?.on('data', (chunk: Buffer) => {
        received += chunk.length;
        if (received >= 10) {
          clearTimeout(timer);
          child.stdout?.destroy();
          resolve();
        }
      });
    });

    const code = await awaitClose(child, 5_000);
    const elapsedMs = Date.now() - startedAt;

    expect(code).toBe(0);
    expect(elapsedMs).toBeLessThan(5_000);
    expect(Buffer.concat(stderrChunks).toString('utf8')).not.toContain('EPIPE');
  }, 30_000);
});

