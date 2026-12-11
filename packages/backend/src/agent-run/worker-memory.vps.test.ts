/**
 * Opt-in configured-VPS proof for NOT-837.
 *
 * This is deliberately excluded from ordinary `npm test`: it allocates past
 * a real cgroup MemoryMax and requires both the system and user systemd
 * managers. Run it on the configured Agent Deck VPS with:
 *
 *   npm run test:vps-worker-memory
 *
 * The fixture uses the shipped run service, shipped Codex adapter, and the
 * same systemd-run wrapper as production. Its fake Codex executable makes no
 * network or model call; one invocation exceeds its cgroup cap while a second
 * remains alive long enough to prove the units are independent.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createAgentRunService } from './service';
import { createCodexAdapter } from './codex';
import { readRunLog } from './records';

// The test harness intentionally scrubs AGENT_DECK_* variables before Vitest
// starts, so fixture controls use a ticket-local namespace.
const ENABLED = process.env.NOT837_VPS_MEMORY_FIXTURE === '1';
const SERVICE = process.env.NOT837_VPS_FIXTURE_SERVICE ?? 'agent-deck.service';
const MIN_AVAILABLE_KIB = 3 * 1024 * 1024;
const limits = {
  high: process.env.NOT837_VPS_FIXTURE_MEMORY_HIGH ?? '64M',
  max: process.env.NOT837_VPS_FIXTURE_MEMORY_MAX ?? '96M',
};
const deck = { id: 'deck-not-837-fixture', name: 'not-837-fixture' };
const scratch: string[] = [];

function command(command: string, args: string[]): string {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 15_000 });
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(' ')} failed (${result.status ?? 'signal'}): ${result.stderr || result.stdout}`,
    );
  }
  return result.stdout.trim();
}

function serviceMainPid(): number {
  expect(command('systemctl', ['is-active', SERVICE])).toBe('active');
  const pid = Number(command('systemctl', ['show', SERVICE, '--property=MainPID', '--value']));
  expect(pid).toBeGreaterThan(1);
  return pid;
}

function availableMemoryKib(): number {
  const match = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(fs.readFileSync('/proc/meminfo', 'utf8'));
  if (!match) throw new Error('MemAvailable is missing from /proc/meminfo');
  return Number(match[1]);
}

function makeScratch(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), prefix));
  scratch.push(dir);
  return dir;
}

function writeFakeCodex(dir: string): string {
  const file = path.join(dir, 'codex-not-837-fixture.mjs');
  fs.writeFileSync(
    file,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('codex-cli 0.169.0 fixture');
  process.exit(0);
}
if (args[0] === 'login' && args[1] === 'status') {
  console.error('Logged in using VPS fixture');
  process.exit(0);
}
const prompt = args.at(-1);
const cgroup = await import('node:fs').then(({ readFileSync }) => readFileSync('/proc/self/cgroup', 'utf8').trim());
const thread = prompt === 'exceed-memory-cap' ? 'thread-doomed' : 'thread-survivor';
console.log(JSON.stringify({ type: 'thread.started', thread_id: thread }));
console.log(JSON.stringify({ type: 'item.completed', item: { id: 'cgroup', type: 'agent_message', text: cgroup } }));
if (prompt === 'exceed-memory-cap') {
  const pages = [];
  while (true) {
    const page = Buffer.allocUnsafe(8 * 1024 * 1024);
    page.fill(0xa5);
    pages.push(page);
  }
}
await new Promise((resolve) => setTimeout(resolve, 3000));
console.log(JSON.stringify({ type: 'item.completed', item: { id: 'done', type: 'agent_message', text: 'survivor completed' } }));
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }));
`,
    { mode: 0o755 },
  );
  return file;
}

beforeAll(() => {
  if (!ENABLED) return;
  expect(availableMemoryKib(), 'robotics guard requires MemAvailable >= 3 GiB').toBeGreaterThanOrEqual(
    MIN_AVAILABLE_KIB,
  );
  command('systemctl', ['--user', 'show-environment']);
});

afterAll(() => {
  for (const dir of scratch) fs.rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(!ENABLED)('configured VPS worker memory containment (NOT-837)', () => {
  it(
    'OOM-kills one real adapter run without restarting the service or its concurrent run',
    async () => {
      const mainPidBefore = serviceMainPid();
      const homeDir = makeScratch('agent-deck-not-837-home-');
      const cwd = makeScratch('agent-deck-not-837-cwd-');
      const fakeCodex = writeFakeCodex(makeScratch('agent-deck-not-837-bin-'));
      const adapter = createCodexAdapter({
        bin: fakeCodex,
        isGitRepo: () => true,
        homeDir,
      });
      const service = createAgentRunService({
        homeDir,
        resolveDeck: async () => deck,
        resolveDeckBinding: async () => ({ deckId: deck.id, deckName: deck.name }),
        createAdapter: () => adapter,
        workerMemoryLimits: limits,
      });

      const [capped, survivor] = await Promise.all([
        service.start({
          deckRef: deck.name,
          client: 'codex',
          cwd,
          prompt: 'exceed-memory-cap',
          tools: 'readonly',
        }),
        service.start({
          deckRef: deck.name,
          client: 'codex',
          cwd,
          prompt: 'survive-concurrent-oom',
          tools: 'readonly',
        }),
      ]);

      expect(capped).toMatchObject({
        kind: 'finished',
        state: 'error',
        failure: 'Worker memory limit exceeded',
      });
      expect(survivor).toMatchObject({ kind: 'finished', state: 'ended' });
      if (capped.kind !== 'finished' || survivor.kind !== 'finished') {
        throw new Error('both fixture runs must reach a terminal state');
      }
      const cappedLog = readRunLog(capped.logPath);
      const survivorLog = readRunLog(survivor.logPath);
      expect(cappedLog.lines.at(-1)).toMatchObject({
        t: 'error',
        message: 'Worker memory limit exceeded',
      });
      expect(survivorLog.lines).toContainEqual(
        expect.objectContaining({ t: 'result', subtype: 'success', result: 'survivor completed' }),
      );
      const cgroups = [...cappedLog.lines, ...survivorLog.lines]
        .filter((line) => line.t === 'text')
        .map((line) => line.text);
      expect(cgroups).not.toContainEqual(expect.stringContaining('/system.slice/agent-deck.service'));

      const mainPidAfter = serviceMainPid();
      expect(mainPidAfter).toBe(mainPidBefore);
      console.info(
        JSON.stringify({
          fixture: 'NOT-837',
          supervisor: { service: SERVICE, active: true, mainPidBefore, mainPidAfter },
          cappedRun: { runId: capped.runId, state: capped.state, failure: capped.failure },
          concurrentRun: { runId: survivor.runId, state: survivor.state },
          cgroups,
        }),
      );
    },
    30_000,
  );
});
