/**
 * Opt-in configured-VPS proof for NOT-837.
 *
 * Unlike an ordinary integration test, this fixture never constructs an
 * AgentRunService in Vitest. It submits both runs to the already-installed
 * agent-deck.service over its authenticated run API, then proves the API
 * listener belongs to that service's MainPID. The configured service must
 * use the committed fake Codex executable and small fixture-only limits; see
 * docs/DELEGATION.md for the exact drop-in and invocation.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';

const ENABLED = process.env.NOT837_VPS_MEMORY_FIXTURE === '1';
const SERVICE = process.env.NOT837_VPS_FIXTURE_SERVICE ?? 'agent-deck.service';
/**
 * `system` (default) targets the installed agent-deck.service. `user` targets
 * an isolated fixture daemon run as a user service, so the proof can run
 * without restarting the production supervisor.
 */
const SCOPE = process.env.NOT837_VPS_FIXTURE_SCOPE === 'user' ? 'user' : 'system';
const BASE_URL = process.env.NOT837_VPS_FIXTURE_URL ?? 'http://127.0.0.1:1111';
const TOKEN = process.env.NOT837_VPS_FIXTURE_TOKEN ?? '';
const DECK_ID = process.env.NOT837_VPS_FIXTURE_DECK_ID ?? '';
const CWD = process.env.NOT837_VPS_FIXTURE_CWD ?? '';
// HIGH equals MAX on purpose: with HIGH below MAX and no swap, the kernel
// throttles a runaway allocation just under MAX instead of OOM-killing it.
const MEMORY_HIGH = process.env.NOT837_VPS_FIXTURE_MEMORY_HIGH ?? '96M';
const MEMORY_MAX = process.env.NOT837_VPS_FIXTURE_MEMORY_MAX ?? '96M';
/** Optional AGENT_DECK_WORKER_SLICE the fixture service was configured with. */
const SLICE = process.env.NOT837_VPS_FIXTURE_SLICE ?? '';

/** systemd size syntax (K/M/G/T, base 1024) to bytes, as `systemctl show` prints. */
function sizeBytes(value: string): number {
  const match = /^(\d+)([KMGT]?)$/.exec(value.trim());
  if (!match) throw new Error(`unsupported size ${value}`);
  const power = { '': 0, K: 1, M: 2, G: 3, T: 4 }[match[2] as '' | 'K' | 'M' | 'G' | 'T'];
  return Number(match[1]) * 1024 ** power;
}
const FIXTURE_BIN = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../test-fixtures/not837-codex.mjs',
);
const MIN_AVAILABLE_KIB = 3 * 1024 * 1024;
const TERMINAL_STATES = new Set(['ended', 'error', 'died', 'canceled']);

type RunStatus = { runId: string; state: string };
type RunEvent = {
  type: string;
  text?: string;
  subtype?: string;
  result?: unknown;
  message?: string;
};
type EventsResponse = { state: string; events: RunEvent[] };

function command(commandName: string, args: string[]): string {
  const result = spawnSync(commandName, args, { encoding: 'utf8', timeout: 15_000 });
  if (result.status !== 0) {
    throw new Error(
      `${commandName} ${args.join(' ')} failed (${result.status ?? 'signal'}): ${result.stderr || result.stdout}`,
    );
  }
  return result.stdout.trim();
}

function serviceSystemctl(args: string[]): string {
  return command('systemctl', SCOPE === 'user' ? ['--user', ...args] : args);
}

function cgroupOf(pid: number): string {
  const match = /^0::(\/.*)$/m.exec(fs.readFileSync(`/proc/${pid}/cgroup`, 'utf8'));
  if (!match) throw new Error(`no unified cgroup for pid ${pid}`);
  return match[1].trim();
}

function serviceMainPid(): number {
  expect(serviceSystemctl(['is-active', SERVICE])).toBe('active');
  const pid = Number(serviceSystemctl(['show', SERVICE, '--property=MainPID', '--value']));
  expect(pid).toBeGreaterThan(1);
  return pid;
}

/** Every live descendant of a process, from /proc/<pid>/stat parent links. */
function descendantsOf(root: number): number[] {
  const children = new Map<number, number[]>();
  for (const entry of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${entry}/stat`, 'utf8');
      // Field 4 (ppid) follows the parenthesised command, which may hold spaces.
      const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
      children.set(ppid, [...(children.get(ppid) ?? []), Number(entry)]);
    } catch {
      // The process exited while scanning.
    }
  }
  const found: number[] = [];
  const queue = [root];
  while (queue.length > 0) {
    for (const child of children.get(queue.shift()!) ?? []) {
      found.push(child);
      queue.push(child);
    }
  }
  return found;
}

function availableMemoryKib(): number {
  const match = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(fs.readFileSync('/proc/meminfo', 'utf8'));
  if (!match) throw new Error('MemAvailable is missing from /proc/meminfo');
  return Number(match[1]);
}

function assertServiceConfiguration(): void {
  const environment = serviceSystemctl(['show', SERVICE, '--property=Environment', '--value']);
  expect(environment).toContain(`AGENT_DECK_WORKER_MEMORY_HIGH=${MEMORY_HIGH}`);
  expect(environment).toContain(`AGENT_DECK_WORKER_MEMORY_MAX=${MEMORY_MAX}`);
  expect(environment).toContain(`CODEX_BIN=${FIXTURE_BIN}`);
  if (SLICE) expect(environment).toContain(`AGENT_DECK_WORKER_SLICE=${SLICE}`);
}

/**
 * Prove the configured HTTP endpoint is a socket held by the service: the
 * MainPID itself, or (production `agent-deck start`) its backend child in the
 * same service cgroup.
 */
function assertServiceOwnsUrl(pid: number): void {
  const url = new URL(BASE_URL);
  expect(url.protocol).toBe('http:');
  expect(['127.0.0.1', 'localhost', '::1']).toContain(url.hostname);
  const port = Number(url.port || '80');
  const portHex = port.toString(16).toUpperCase().padStart(4, '0');
  const listeningInodes = new Set<string>();
  for (const table of ['/proc/net/tcp', '/proc/net/tcp6']) {
    for (const line of fs.readFileSync(table, 'utf8').trim().split('\n').slice(1)) {
      const fields = line.trim().split(/\s+/);
      const localPort = fields[1]?.split(':').at(-1);
      if (localPort === portHex && fields[3] === '0A' && fields[9]) {
        listeningInodes.add(fields[9]);
      }
    }
  }
  expect(listeningInodes.size, `no loopback listener found for ${BASE_URL}`).toBeGreaterThan(0);
  // `agent-deck start` keeps the CLI supervisor as MainPID and serves the API
  // from a child backend, so the listener may belong to any process in the
  // MainPID's tree (all of which share the service's cgroup).
  const holdsListener = (owner: number): boolean => {
    try {
      return fs.readdirSync(`/proc/${owner}/fd`).some((fd) => {
        try {
          const match = /^socket:\[(\d+)\]$/.exec(fs.readlinkSync(`/proc/${owner}/fd/${fd}`));
          return match ? listeningInodes.has(match[1]) : false;
        } catch {
          return false;
        }
      });
    } catch {
      return false;
    }
  };
  const holder = [pid, ...descendantsOf(pid)].find(holdsListener);
  const held = holder !== undefined;
  if (holder !== undefined) {
    expect(cgroupOf(holder), `listener holder ${holder} must share the service cgroup`).toBe(cgroupOf(pid));
  }
  expect(held, `${SERVICE} MainPID ${pid} (or a descendant) does not own the listener at ${BASE_URL}`).toBe(true);
  // The MainPID sits in the service's own cgroup, wherever the host placed it
  // (system.slice, agentdeck.slice, or the user manager for the fixture).
  expect(cgroupOf(pid).endsWith(`/${SERVICE}`), `MainPID cgroup ${cgroupOf(pid)}`).toBe(true);
}

/** A worker cgroup is outside the supervisor: neither equal to it nor below it. */
function expectOutsideSupervisor(workerCgroup: string, supervisorCgroup: string): void {
  const worker = workerCgroup.replace(/^0::/, '').trim();
  expect(worker === supervisorCgroup || worker.startsWith(`${supervisorCgroup}/`)).toBe(false);
}

async function api<T>(pathname: string, init?: RequestInit): Promise<T> {
  const response = await fetch(new URL(pathname, BASE_URL), {
    ...init,
    headers: {
      authorization: `Bearer ${TOKEN}`,
      ...(init?.headers ?? {}),
    },
  });
  const body = (await response.json()) as { success?: boolean; data?: T; error?: unknown };
  if (!response.ok || body.success !== true || body.data === undefined) {
    throw new Error(`${init?.method ?? 'GET'} ${pathname} failed (${response.status}): ${JSON.stringify(body)}`);
  }
  return body.data;
}

async function startRun(prompt: string): Promise<string> {
  const data = await api<RunStatus>('/api/agent-runs', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'idempotency-key': `not837-${prompt}-${Date.now()}`,
    },
    body: JSON.stringify({ deckId: DECK_ID, client: 'codex', cwd: CWD, prompt, tools: 'readonly' }),
  });
  return data.runId;
}

async function events(runId: string): Promise<EventsResponse> {
  return api<EventsResponse>(`/api/agent-runs/${runId}/events?limit=1000`);
}

async function waitFor<T>(read: () => Promise<T>, ready: (value: T) => boolean, label: string): Promise<T> {
  const deadline = Date.now() + 30_000;
  let value = await read();
  while (!ready(value) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    value = await read();
  }
  expect(ready(value), `timed out waiting for ${label}: ${JSON.stringify(value)}`).toBe(true);
  return value;
}

function cgroupFromEvents(value: EventsResponse): string | undefined {
  return value.events.find((event) => event.type === 'text' && event.text?.startsWith('0::/'))?.text;
}

function unitReceipt(runId: string, workerCgroup: string, supervisorCgroup: string): Record<string, string> {
  const unit = `agent-deck-worker-${runId}.service`;
  const output = command('systemctl', [
    '--user',
    'show',
    unit,
    '--property=ActiveState,ControlGroup,Slice,MemoryHigh,MemoryMax,MemorySwapMax',
  ]);
  const properties = Object.fromEntries(
    output.split('\n').map((line) => {
      const separator = line.indexOf('=');
      return [line.slice(0, separator), line.slice(separator + 1)];
    }),
  );
  expect(properties.ActiveState).toBe('active');
  expect(properties.ControlGroup).toBeTruthy();
  expect(workerCgroup).toContain(properties.ControlGroup);
  expectOutsideSupervisor(workerCgroup, supervisorCgroup);
  // Exactly the configured limits and slice, not merely plausible ones.
  expect(Number(properties.MemoryHigh)).toBe(sizeBytes(MEMORY_HIGH));
  expect(Number(properties.MemoryMax)).toBe(sizeBytes(MEMORY_MAX));
  if (SLICE) {
    expect(properties.Slice).toBe(SLICE);
    expect(properties.ControlGroup).toContain(`/${SLICE}/`);
  }
  // No swap escape: the cap ends in an OOM kill, not in host swap.
  expect(properties.MemorySwapMax).toBe('0');
  return { unit, ...properties };
}

beforeAll(() => {
  if (!ENABLED) return;
  expect(TOKEN, 'NOT837_VPS_FIXTURE_TOKEN is required').not.toBe('');
  expect(DECK_ID, 'NOT837_VPS_FIXTURE_DECK_ID is required').not.toBe('');
  expect(CWD, 'NOT837_VPS_FIXTURE_CWD is required').not.toBe('');
  expect(path.isAbsolute(CWD), 'NOT837_VPS_FIXTURE_CWD must be absolute').toBe(true);
  expect(fs.statSync(CWD).isDirectory(), 'NOT837_VPS_FIXTURE_CWD must exist').toBe(true);
  expect(availableMemoryKib(), 'robotics guard requires MemAvailable >= 3 GiB').toBeGreaterThanOrEqual(
    MIN_AVAILABLE_KIB,
  );
  command('systemctl', ['--user', 'show-environment']);
  assertServiceConfiguration();
});

describe.skipIf(!ENABLED)('configured VPS worker memory containment (NOT-837)', () => {
  it(
    'OOM-kills one service-launched run while its concurrent run and supervisor survive',
    async () => {
      const mainPidBefore = serviceMainPid();
      assertServiceOwnsUrl(mainPidBefore);

      const [cappedRunId, survivorRunId] = await Promise.all([
        startRun('exceed-memory-cap'),
        startRun('survive-concurrent-oom'),
      ]);

      const [cappedStarted, survivorStarted] = await Promise.all([
        waitFor(() => events(cappedRunId), (value) => cgroupFromEvents(value) !== undefined, 'capped cgroup'),
        waitFor(() => events(survivorRunId), (value) => cgroupFromEvents(value) !== undefined, 'survivor cgroup'),
      ]);
      const cappedCgroup = cgroupFromEvents(cappedStarted)!;
      const survivorCgroup = cgroupFromEvents(survivorStarted)!;
      const supervisorCgroup = cgroupOf(mainPidBefore);
      const cappedUnit = unitReceipt(cappedRunId, cappedCgroup, supervisorCgroup);
      const survivorUnit = unitReceipt(survivorRunId, survivorCgroup, supervisorCgroup);
      expect(cappedUnit.ControlGroup).not.toBe(survivorUnit.ControlGroup);

      const [capped, survivor] = await Promise.all([
        waitFor(() => events(cappedRunId), (value) => TERMINAL_STATES.has(value.state), 'capped terminal state'),
        waitFor(() => events(survivorRunId), (value) => TERMINAL_STATES.has(value.state), 'survivor terminal state'),
      ]);
      expect(capped.state).toBe('error');
      expect(capped.events).toContainEqual(
        expect.objectContaining({ type: 'error', message: 'Worker memory limit exceeded' }),
      );
      expect(survivor.state).toBe('ended');
      expect(survivor.events).toContainEqual(
        expect.objectContaining({ type: 'result', subtype: 'success', result: 'survivor completed' }),
      );

      const mainPidAfter = serviceMainPid();
      expect(mainPidAfter).toBe(mainPidBefore);
      assertServiceOwnsUrl(mainPidAfter);
      console.info(
        JSON.stringify({
          fixture: 'NOT-837',
          supervisor: {
            service: SERVICE,
            scope: SCOPE,
            cgroup: supervisorCgroup,
            active: true,
            mainPidBefore,
            mainPidAfter,
            url: BASE_URL,
          },
          cappedRun: { runId: cappedRunId, state: capped.state, cgroup: cappedCgroup, unit: cappedUnit },
          concurrentRun: {
            runId: survivorRunId,
            state: survivor.state,
            cgroup: survivorCgroup,
            unit: survivorUnit,
          },
        }),
      );
    },
    45_000,
  );
});
