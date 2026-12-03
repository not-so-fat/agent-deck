/**
 * NOT-750: `agent-deck drain-runs` against a real backend drain channel
 * (policy hook + agent-run routes + run service with a fixture adapter).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { ClientAdapter, NormalizedEvent } from '@agent-deck/backend/agent-run';

import { createBackendAgentRunService } from '../../backend/src/agent-run-api/host';
import { AuditStore } from '../../backend/src/audit/store';
import { ClientGrantStore } from '../../backend/src/auth/client-grants';
import { DatabaseManager } from '../../backend/src/models/database';
import { registerAgentRunRoutes } from '../../backend/src/routes/agent-runs';
import { registerHttpPolicyHook } from '../../backend/src/trusted-session/policy-hook';
import { TrustedSessionStore } from '../../backend/src/trusted-session/store';
import { drainBackendUrl, newDrainId, parseDrainRunsArgs, runDrainRuns, type DrainRunsDeps } from './drain-runs';

const SECRET = 'cli-drain-admin-secret-0123456789abcdef01234567';
const tmpDirs: string[] = [];
const apps: Array<ReturnType<typeof Fastify>> = [];
let savedSecret: string | undefined;

beforeEach(() => {
  savedSecret = process.env.AGENT_DECK_ADMIN_SECRET;
  process.env.AGENT_DECK_ADMIN_SECRET = SECRET;
});

afterEach(async () => {
  while (apps.length) {
    await apps.pop()?.close();
  }
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  if (savedSecret === undefined) {
    delete process.env.AGENT_DECK_ADMIN_SECRET;
  } else {
    process.env.AGENT_DECK_ADMIN_SECRET = savedSecret;
  }
});

function makeDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function deferred(): { promise: Promise<void>; release: () => void } {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

async function daemon() {
  const db = new DatabaseManager(':memory:');
  const deck = await db.createDeck({ name: 'drain-deck' });
  const home = makeDir('ad-cli-drain-home-');
  const cwd = makeDir('ad-cli-drain-cwd-');
  let hold = deferred();
  hold.release();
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
    async *start() {
      yield { kind: 'text', text: 'working', sessionId: 'ses_d' } as NormalizedEvent;
      await hold.promise;
      yield { kind: 'result', subtype: 'success', result: 'ok', sessionId: 'ses_d' } as NormalizedEvent;
    },
  };
  const service = createBackendAgentRunService(db, home, {
    createAdapter: () => adapter,
    claudeProbe: async () => ({ ok: true }),
    resolveDeckBinding: async () => ({ deckId: deck.id }),
  });
  const fastify = Fastify();
  fastify.decorate('db', db);
  fastify.decorate('trustedSessionStore', new TrustedSessionStore(db.getSqliteDatabase()));
  fastify.decorate('grantStore', new ClientGrantStore(db.getSqliteDatabase()));
  fastify.decorate('auditStore', new AuditStore(db.getSqliteDatabase()));
  registerHttpPolicyHook(fastify);
  await fastify.register(registerAgentRunRoutes, { prefix: '/api', service, wake: false, admission: { pollMs: 10 } });
  await fastify.listen({ port: 0, host: '127.0.0.1' });
  apps.push(fastify);
  const address = fastify.server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const backendUrl = `http://127.0.0.1:${port}`;

  const launchRun = async (): Promise<{ runId: string; finish: () => void; completion: Promise<unknown> }> => {
    hold = deferred();
    const current = hold;
    const launched = await service.launch(
      { deckRef: deck.id, client: 'codex', cwd, prompt: 'go', tools: 'readonly' },
      { ownProcessGroup: true },
    );
    if (launched.kind !== 'launched') {
      throw new Error(`launch rejected: ${launched.message}`);
    }
    return { runId: launched.runId, finish: current.release, completion: launched.completion };
  };
  const status = async () => {
    const response = await fetch(`${backendUrl}/api/agent-run-drain`, { headers: { authorization: `Bearer ${SECRET}` } });
    return ((await response.json()) as { data: { state: string; remaining: string[] } }).data;
  };
  return { backendUrl, launchRun, status, service };
}

function cliDeps(backendUrl: string, extra: Partial<DrainRunsDeps> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const deps: DrainRunsDeps = {
    backendUrl,
    readSecret: async () => SECRET,
    pollMs: 10,
    log: (line) => out.push(line),
    error: (line) => err.push(line),
    onInterrupt: () => () => {},
    ...extra,
  };
  return { deps, out, err };
}

describe('agent-deck drain-runs (NOT-750)', () => {
  it('parses its flags strictly', () => {
    expect(parseDrainRunsArgs(['--timeout', '600'])).toEqual({ kind: 'drain', timeoutSec: 600 });
    expect(parseDrainRunsArgs(['--timeout', '5', '--hold', '60'])).toEqual({ kind: 'drain', timeoutSec: 5, holdSec: 60 });
    expect(parseDrainRunsArgs(['--release'])).toEqual({ kind: 'release' });
    expect(parseDrainRunsArgs([])).toHaveProperty('error');
    expect(parseDrainRunsArgs(['--timeout', 'soon'])).toHaveProperty('error');
    expect(parseDrainRunsArgs(['--timeout', '-1'])).toHaveProperty('error');
    expect(parseDrainRunsArgs(['--release', '--timeout', '5'])).toHaveProperty('error');
    expect(parseDrainRunsArgs(['--bogus'])).toHaveProperty('error');
  });

  it('is a no-op success with zero live runs, holds admission, and --release reopens it', async () => {
    const d = await daemon();
    const cli = cliDeps(d.backendUrl);
    expect(await runDrainRuns(['--timeout', '30'], cli.deps)).toBe(0);
    expect(cli.out.join('\n')).toContain('Drained');
    expect((await d.status()).state).toBe('held');

    const release = cliDeps(d.backendUrl);
    expect(await runDrainRuns(['--release'], release.deps)).toBe(0);
    expect((await d.status()).state).toBe('open');
  });

  it('waits for a live run to finish naturally, then exits 0', async () => {
    const d = await daemon();
    const run = await d.launchRun();
    const cli = cliDeps(d.backendUrl);
    const pending = runDrainRuns(['--timeout', '30'], cli.deps);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await d.status())).toMatchObject({ state: 'draining', remaining: [run.runId] });
    run.finish();
    expect(await pending).toBe(0);
    expect(d.service.record(run.runId)?.state).toBe('ended');
  });

  it('times out nonzero with the remaining run ids, reopens admission, and never cancels the run', async () => {
    const d = await daemon();
    const run = await d.launchRun();
    const cli = cliDeps(d.backendUrl);
    expect(await runDrainRuns(['--timeout', '1'], cli.deps)).toBe(1);
    expect(cli.err.join('\n')).toContain('timed out');
    expect(cli.err.join('\n')).toContain(run.runId);
    expect((await d.status()).state).toBe('open');
    expect(d.service.record(run.runId)?.state).toBe('running');
    run.finish();
    await run.completion;
    expect(d.service.record(run.runId)?.state).toBe('ended');
  }, 10_000);

  it('refuses a concurrent operator without disturbing the active drain', async () => {
    const d = await daemon();
    expect(await runDrainRuns(['--timeout', '30'], cliDeps(d.backendUrl).deps)).toBe(0);
    const second = cliDeps(d.backendUrl);
    expect(await runDrainRuns(['--timeout', '30'], second.deps)).toBe(1);
    expect(second.err.join('\n')).toContain('already active');
    expect((await d.status()).state).toBe('held');
  });

  it('releases its own drain when interrupted while waiting', async () => {
    const d = await daemon();
    const run = await d.launchRun();
    let interrupt: () => void = () => {};
    const cli = cliDeps(d.backendUrl, {
      onInterrupt: (handler) => {
        interrupt = handler;
        return () => {};
      },
    });
    const pending = runDrainRuns(['--timeout', '30'], cli.deps);
    await new Promise((resolve) => setTimeout(resolve, 50));
    interrupt();
    expect(await pending).toBe(130);
    expect((await d.status()).state).toBe('open');
    run.finish();
    await run.completion;
  });

  it('fails closed for a caller without the host admin secret', async () => {
    const d = await daemon();
    const cli = cliDeps(d.backendUrl, { readSecret: async () => 'wrong-secret-0123456789abcdef0123456789' });
    expect(await runDrainRuns(['--timeout', '5'], cli.deps)).toBe(1);
    expect(cli.err.join('\n')).toContain('refused');
    expect((await d.status()).state).toBe('open');

    const missing = cliDeps(d.backendUrl, { readSecret: async () => null });
    expect(await runDrainRuns(['--timeout', '5'], missing.deps)).toBe(1);
    expect((await d.status()).state).toBe('open');
  });

  it('treats a daemon that is not running as nothing to drain', async () => {
    // A port that was just bound and released: nothing listens (ECONNREFUSED).
    const probe = Fastify();
    await probe.listen({ host: '127.0.0.1', port: 0 });
    const freePort = (probe.server.address() as { port: number }).port;
    await probe.close();
    const cli = cliDeps(`http://127.0.0.1:${freePort}`);
    expect(await runDrainRuns(['--timeout', '5'], cli.deps)).toBe(0);
    expect(cli.out.join('\n')).toContain('not running');
  });

  it('sends the admin secret only to the loopback backend port and refuses redirects', async () => {
    const savedHost = process.env.AGENT_DECK_HOST;
    const savedPort = process.env.AGENT_DECK_BACKEND_PORT;
    process.env.AGENT_DECK_HOST = 'attacker.example';
    process.env.AGENT_DECK_BACKEND_PORT = '48123';
    try {
      expect(drainBackendUrl()).toBe(`http://127.0.0.1:${48123}`);
      const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
      let drainId: string | null = null;
      const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(url), init });
        const sent = init?.body ? (JSON.parse(String(init.body)) as { drainId?: string }) : {};
        drainId = sent.drainId ?? drainId;
        const held = { state: 'held', drainId, remaining: [], deadline: null, holdExpiresAt: null, lastOutcome: null };
        return new Response(JSON.stringify({ data: held }), { status: 200, headers: { 'content-type': 'application/json' } });
      }) as typeof fetch;
      const { backendUrl: _ignored, ...base } = cliDeps('unused').deps;
      const out: string[] = [];
      expect(await runDrainRuns(['--timeout', '5'], { ...base, fetch: mockFetch, log: (l) => out.push(l) })).toBe(0);
      expect(await runDrainRuns(['--release'], { ...base, fetch: mockFetch, log: (l) => out.push(l) })).toBe(0);
      expect(calls.length).toBeGreaterThanOrEqual(2);
      for (const call of calls) {
        expect(new URL(call.url).origin).toBe('http://127.0.0.1:48123');
        expect(call.init?.redirect).toBe('error');
        expect((call.init?.headers as Record<string, string>).Authorization).toBe(`Bearer ${SECRET}`);
      }
    } finally {
      if (savedHost === undefined) delete process.env.AGENT_DECK_HOST;
      else process.env.AGENT_DECK_HOST = savedHost;
      if (savedPort === undefined) delete process.env.AGENT_DECK_BACKEND_PORT;
      else process.env.AGENT_DECK_BACKEND_PORT = savedPort;
    }
  });

  it('fails closed on a redirect without replaying the admin secret to the redirect target', async () => {
    const seenAuth: Array<string | undefined> = [];
    const target = Fastify();
    target.all('/*', async (request) => {
      seenAuth.push(request.headers.authorization);
      return { data: null };
    });
    apps.push(target);
    await target.listen({ host: '127.0.0.1', port: 0 });
    const targetPort = (target.server.address() as { port: number }).port;

    const redirector = Fastify();
    redirector.all('/*', async (request, reply) => reply.code(307).header('location', `http://127.0.0.1:${targetPort}${request.url}`).send());
    apps.push(redirector);
    await redirector.listen({ host: '127.0.0.1', port: 0 });
    const redirectorPort = (redirector.server.address() as { port: number }).port;

    const drain = cliDeps(`http://127.0.0.1:${redirectorPort}`);
    expect(await runDrainRuns(['--timeout', '5'], drain.deps)).toBe(1);
    expect(drain.err.join('\n')).toContain('request failed');
    const release = cliDeps(`http://127.0.0.1:${redirectorPort}`);
    expect(await runDrainRuns(['--release'], release.deps)).toBe(1);
    expect(seenAuth).toEqual([]);
  });

  describe('lost acquisition responses', () => {
    /**
     * Forward every request to the real daemon, but for the acquisition POST
     * throw away the daemon's reply after it has been applied (`reset`) or
     * replace it with an unparseable body (`garbage`).
     */
    function losingFetch(mode: 'reset' | 'garbage' | 'status500') {
      const sentIds: string[] = [];
      const wrapped = (async (url: string | URL | Request, init?: RequestInit) => {
        const response = await fetch(url, init);
        const acquisition = init?.method === 'POST' && new URL(String(url)).pathname === '/api/agent-run-drain';
        if (!acquisition) {
          return response;
        }
        sentIds.push((JSON.parse(String(init?.body)) as { drainId: string }).drainId);
        await response.arrayBuffer();
        if (mode === 'reset') {
          throw new TypeError('fetch failed', { cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) });
        }
        if (mode === 'garbage') {
          return new Response('<html>proxy error</html>', { status: 200, headers: { 'content-type': 'text/html' } });
        }
        return new Response(JSON.stringify({ error: 'upstream' }), { status: 500 });
      }) as typeof fetch;
      return { wrapped, sentIds };
    }

    for (const mode of ['reset', 'garbage', 'status500'] as const) {
      it(`reopens admission when the daemon applied the acquisition but the response was lost (${mode})`, async () => {
        const d = await daemon();
        const run = await d.launchRun();
        const lossy = losingFetch(mode);
        const cli = cliDeps(d.backendUrl, { fetch: lossy.wrapped });
        expect(await runDrainRuns(['--timeout', '600'], cli.deps)).toBe(1);
        expect(cli.err.join('\n')).toContain('released');
        expect(lossy.sentIds).toHaveLength(1);
        const after = (await d.status()) as Awaited<ReturnType<typeof d.status>> & {
          lastOutcome: { drainId: string; result: string } | null;
        };
        // The daemon did close admission for this id, and the CLI released exactly it.
        expect(after.state).toBe('open');
        expect(after.lastOutcome).toMatchObject({ drainId: lossy.sentIds[0], result: 'released' });
        // The live run was never canceled.
        expect(d.service.record(run.runId)?.state).toBe('running');
        run.finish();
        await run.completion;
      });
    }

    for (const failedReleases of [2, 3]) {
      it(`requires a confirmed release after ${failedReleases} failed cleanup requests`, async () => {
        const d = await daemon();
        const lossy = losingFetch('reset');
        let releases = 0;
        const flaky = (async (url: string | URL | Request, init?: RequestInit) => {
          if (new URL(String(url)).pathname.endsWith('/release')) {
            releases += 1;
            if (releases <= failedReleases) {
              return releases === 1
                ? new Response(null, { status: 500 })
                : new Response('invalid response', { status: 200 });
            }
          }
          return lossy.wrapped(url, init);
        }) as typeof fetch;

        const cli = cliDeps(d.backendUrl, { fetch: flaky });
        expect(await runDrainRuns(['--timeout', '600'], cli.deps)).toBe(1);
        expect(releases).toBe(3);
        if (failedReleases === 2) {
          expect(await d.status()).toMatchObject({
            state: 'open',
            lastOutcome: { drainId: lossy.sentIds[0], result: 'released' },
          });
          expect(cli.err.join('\n')).toContain('own drain released');
        } else {
          expect(await d.status()).toMatchObject({ state: 'held', drainId: lossy.sentIds[0] });
          expect(cli.err.join('\n')).toContain(`cleanup unconfirmed for ${lossy.sentIds[0]}`);
          expect(cli.err.join('\n')).not.toContain('released');
        }
      });
    }

    it("never releases another operator's drain after losing its own acquisition response", async () => {
      const d = await daemon();
      const run = await d.launchRun();
      const first = cliDeps(d.backendUrl);
      const holding = runDrainRuns(['--timeout', '30'], first.deps);
      await new Promise((resolve) => setTimeout(resolve, 50));
      const before = (await d.status()) as { state: string; drainId: string };
      expect(before.state).toBe('draining');

      const lossy = losingFetch('reset');
      const second = cliDeps(d.backendUrl, { fetch: lossy.wrapped });
      expect(await runDrainRuns(['--timeout', '30'], second.deps)).toBe(1);
      expect(lossy.sentIds[0]).not.toBe(before.drainId);
      // The first operator's drain is untouched.
      expect(await d.status()).toMatchObject({ state: 'draining', drainId: before.drainId });

      run.finish();
      expect(await holding).toBe(0);
      expect(await d.status()).toMatchObject({ state: 'held', drainId: before.drainId });
    });

    it('refuses an acquisition that arrives after its own release (delayed request)', async () => {
      const d = await daemon();
      const drainId = newDrainId();
      const post = (path: string, body: unknown) =>
        fetch(`${d.backendUrl}${path}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${SECRET}`, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
      // The CLI gave up and released before its acquisition reached the daemon.
      expect((await post('/api/agent-run-drain/release', { drainId })).status).toBe(200);
      const late = await post('/api/agent-run-drain', { timeoutSec: 600, drainId });
      expect(late.status).toBe(409);
      expect((await d.status()).state).toBe('open');
    });
  });
});
