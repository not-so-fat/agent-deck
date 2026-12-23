/**
 * Worker MCP tailnet fixture (port 2211 contract for agent-runner):
 * - the worker listener is opt-in, resolves only explicit tailnet binds,
 *   and defaults to TCP 2211;
 * - a real socket bind lands on the tailnet address only (never loopback,
 *   never wildcard), and a non-tailnet or unbindable address fails closed;
 * - only a valid per-run runner-grant bearer may initialize and read the
 *   assigned deck's playbooks — missing, forged, expired, revoked,
 *   wrong-deck, and URL-carried credentials fail before any tool access,
 *   and another run's bearer is rejected on this run's session (it may
 *   only initialize a fresh session scoped to its own grant); admin
 *   tools are neither advertised nor callable;
 * - the dashboard/control surface is absent on the worker port.
 *
 * Requests are built from the sanitized consumer fixture in
 * `docs/examples/worker-mcp/requests.fixture.json` with its placeholders
 * substituted by isolated fixture values. The backend API is a local
 * stub HTTP server (connect-deck, runtime-session, scope deck, playbook
 * reads); the MCP server, grant store, and auth path are the real ones.
 *
 * The positive-bind case is deterministic on every host — it never
 * skips. On a host with a local CGNAT address (a Tailscale interface)
 * the real socket binds that address at 2211 and loopback refusal is
 * asserted directly. On an isolated host with no tailnet interface the
 * test captures the exact (port, host) pair the server passes to
 * `listen()` — asserting it is the explicit tailnet IP at 2211 — and
 * redirects only the OS socket to loopback so the full auth/surface
 * matrix still runs over a real TCP connection. The companion
 * unbindable-address case proves there is no loopback/wildcard fallback
 * when the tailnet address cannot be bound.
 */
import fs from 'node:fs';
import http from 'node:http';
import { networkInterfaces } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  AGENT_DECK_DECK_ID_HEADER,
  AGENT_DECK_WORKSPACE_HEADER,
} from '@agent-deck/shared';

import { AuditStore } from './audit/store';
import { ClientGrantStore, RUNNER_GRANT_TTL_MS } from './auth/client-grants';
import {
  AgentDeckMCPServer,
  MCP_WORKER_DEFAULT_PORT,
  MCP_WORKER_HOST_ENV_VAR,
  MCP_WORKER_PORT_ENV_VAR,
  resolveMcpWorkerListenerConfig,
} from './mcp-server';
import { DatabaseManager } from './models/database';
import { MCP_ACCEPT } from './mcp-tools/test-harness';

const DECK_A = 'deck-fixture-a';
const DECK_B = 'deck-fixture-b';
const WORKER_PORT = 2211;

type ConsumerFixture = {
  initialize: { headers: Record<string, string>; body: unknown };
  toolsList: { body: unknown };
  getPlaybook: { body: unknown };
};

function loadConsumerFixture(): ConsumerFixture {
  const fixturePath = path.join(
    __dirname,
    '../../../docs/examples/worker-mcp/requests.fixture.json',
  );
  return JSON.parse(fs.readFileSync(fixturePath, 'utf8')) as ConsumerFixture;
}

function localTailnetIpv4(): string | undefined {
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family !== 'IPv4' || entry.internal) continue;
      const [first, second] = entry.address.split('.').map(Number);
      if (first === 100 && second >= 64 && second <= 127) {
        return entry.address;
      }
    }
  }
  return undefined;
}

/** Minimal backend-API stub: only the reads the worker session path makes. */
async function startStubBackend(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let parsed: { deckId?: string } = {};
      try {
        parsed = JSON.parse(rawBody || '{}') as { deckId?: string };
      } catch {
        parsed = {};
      }
      const reply = (status: number, body: unknown) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (req.url === '/health') {
        return reply(200, { status: 'ok' });
      }
      if (req.url === '/api/trusted-session/mcp/connect-deck') {
        return reply(200, {
          success: true,
          data: {
            sessionId: 'runtime-fixture-1',
            deckId: parsed.deckId ?? DECK_A,
            deckName: 'alpha',
            mode: 'normal',
          },
        });
      }
      if (req.url === '/api/trusted-session/runtime-session') {
        return reply(200, { success: true, data: { mode: 'normal', deckId: DECK_A } });
      }
      if (req.url === '/api/scope/deck') {
        return reply(200, {
          success: true,
          data: { id: DECK_A, name: 'alpha', playbooks: [], services: [], credentials: [] },
        });
      }
      if (req.url === '/api/playbooks/pb-assigned') {
        return reply(200, {
          success: true,
          data: {
            id: 'pb-assigned',
            title: 'Assigned skill',
            body: 'assigned skill body marker',
            triggers: ['when deployed'],
          },
        });
      }
      if (req.url?.startsWith('/api/playbooks/')) {
        return reply(404, { success: false, error: 'playbook not found' });
      }
      // Live-display register/touch/unregister and disconnect: ack quietly.
      return reply(200, { success: true, data: {} });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('worker MCP tailnet listener (2211 contract)', () => {
  const servers: AgentDeckMCPServer[] = [];
  let backend: Awaited<ReturnType<typeof startStubBackend>> | undefined;
  let grantStore: ClientGrantStore | undefined;
  let auditStore: AuditStore | undefined;
  let db: DatabaseManager | undefined;
  let homeDir: string | undefined;
  let workspace: string | undefined;
  let nowMs = 0;
  const consoleLines: string[] = [];
  const realConsole = { log: console.log, warn: console.warn, error: console.error };
  const savedEnv: Record<string, string | undefined> = {};
  const envKeys = ['AGENT_DECK_WORKSPACE', 'AGENT_DECK_DECK_ID', 'AGENT_DECK_STUB_SYNC'];

  beforeEach(() => {
    nowMs = Date.now();
    for (const key of envKeys) {
      savedEnv[key] = process.env[key];
    }
    delete process.env.AGENT_DECK_WORKSPACE;
    delete process.env.AGENT_DECK_DECK_ID;
    process.env.AGENT_DECK_STUB_SYNC = 'off';
    consoleLines.length = 0;
    console.log = (...args: unknown[]) => consoleLines.push(args.map(String).join(' '));
    console.warn = (...args: unknown[]) => consoleLines.push(args.map(String).join(' '));
    console.error = (...args: unknown[]) => consoleLines.push(args.map(String).join(' '));
  });

  afterEach(async () => {
    console.log = realConsole.log;
    console.warn = realConsole.warn;
    console.error = realConsole.error;
    while (servers.length) {
      await servers.pop()?.stop().catch(() => {});
    }
    await backend?.close().catch(() => {});
    backend = undefined;
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    for (const dir of [homeDir, workspace]) {
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
    homeDir = undefined;
    workspace = undefined;
    grantStore = undefined;
    auditStore = undefined;
    db = undefined;
  });

  async function setup() {
    backend = await startStubBackend();
    db = new DatabaseManager(':memory:');
    grantStore = new ClientGrantStore(db.getSqliteDatabase(), undefined, () => nowMs);
    auditStore = new AuditStore(db.getSqliteDatabase());
    homeDir = fs.mkdtempSync(path.join(fs.realpathSync('/tmp'), 'ad-worker-tailnet-home-'));
    workspace = fs.mkdtempSync(path.join(fs.realpathSync('/tmp'), 'ad-worker-tailnet-ws-'));
    const issue = (label: string, runId: string) =>
      grantStore!.issueRunnerGrant({
        label,
        defaultDeck: DECK_A,
        runId,
        workspaceRoot: workspace!,
        profile: 'edit',
        submitter: 'dispatcher-a',
        issuer: 'local-dispatcher',
      });
    return { issue };
  }

  function workerServer(host: string, port = WORKER_PORT): AgentDeckMCPServer {
    const server = new AgentDeckMCPServer(port, backend!.url, 'standard', host, {
      listenerMode: 'worker',
      grantStore,
      auditStore,
      homeDir,
      now: () => nowMs,
    });
    servers.push(server);
    return server;
  }

  it('listener config: disabled by default, tailnet-only, default port 2211', () => {
    expect(MCP_WORKER_DEFAULT_PORT).toBe(2211);
    expect(resolveMcpWorkerListenerConfig({})).toBeNull();
    expect(resolveMcpWorkerListenerConfig({ [MCP_WORKER_HOST_ENV_VAR]: '   ' })).toBeNull();
    for (const host of [
      '0.0.0.0',
      '*',
      '::',
      '127.0.0.1',
      'localhost',
      '203.0.113.10', // public documentation range
      '8.8.8.8',
      '192.168.1.5',
      '100.63.0.1', // just outside CGNAT
      '100.128.0.1',
      'example.com',
      'worker.example.com',
    ]) {
      expect(resolveMcpWorkerListenerConfig({ [MCP_WORKER_HOST_ENV_VAR]: host }), host).toBeNull();
    }
    for (const port of ['0', '-1', '65536', 'nope', '2211.5']) {
      expect(
        resolveMcpWorkerListenerConfig({
          [MCP_WORKER_HOST_ENV_VAR]: '100.64.1.2',
          [MCP_WORKER_PORT_ENV_VAR]: port,
        }),
        port,
      ).toBeNull();
    }
    // Explicit VPS tailnet IP on TCP 2211 — with and without the port knob.
    expect(
      resolveMcpWorkerListenerConfig({
        [MCP_WORKER_HOST_ENV_VAR]: '100.64.1.2',
        [MCP_WORKER_PORT_ENV_VAR]: '2211',
      }),
    ).toEqual({ host: '100.64.1.2', port: 2211 });
    expect(resolveMcpWorkerListenerConfig({ [MCP_WORKER_HOST_ENV_VAR]: '100.64.1.2' })).toEqual({
      host: '100.64.1.2',
      port: 2211,
    });
    expect(
      resolveMcpWorkerListenerConfig({ [MCP_WORKER_HOST_ENV_VAR]: '[fd7a:115c:a1e0::1]' }),
    ).toEqual({ host: 'fd7a:115c:a1e0::1', port: 2211 });
  });

  it('start() refuses a non-tailnet worker bind and fails closed on an unbindable tailnet address', async () => {
    await setup();
    // Direct construction bypassing env resolution must still fail closed:
    // a worker-mode server may never listen on loopback or wildcard.
    for (const host of ['127.0.0.1', '0.0.0.0']) {
      const bad = workerServer(host);
      await expect(bad.start(), host).rejects.toThrow(/tailnet/i);
    }
    // A syntactically valid tailnet address that is not assigned to any
    // local interface cannot bind — start rejects and nothing listens
    // on loopback port 2211 either (no wildcard fallback).
    const unbindable = workerServer('100.64.0.99');
    await expect(unbindable.start()).rejects.toThrow();
    await expect(fetch('http://127.0.0.1:2211/health')).rejects.toThrow();
  });

  // No skipIf: this case must verify the acceptance criterion on every
  // host. With a local tailnet address it binds for real (and asserts
  // loopback refusal); without one it captures the listen() bind pair
  // and surrogates the socket onto loopback (see the header comment).
  const tailnetAddr = localTailnetIpv4();
  const surrogateBind = !tailnetAddr;
  const requestedBindHost = tailnetAddr ?? '100.64.1.2';
  it(
    'binds only on the tailnet address at 2211 and serves scoped per-run MCP',
    async () => {
      const { issue } = await setup();
      const base = `http://${surrogateBind ? '127.0.0.1' : tailnetAddr}:${WORKER_PORT}`;
      const fixture = loadConsumerFixture();
      const runner = issue('tailnet-worker', 'run-tailnet-1');
      const otherRun = issue('tailnet-worker-other', 'run-tailnet-2');
      const revoked = issue('tailnet-worker-revoked', 'run-tailnet-3');
      grantStore!.revokeGrant(revoked.grant.id);
      const bearer = { Authorization: `Bearer ${runner.token}` };

      const server = workerServer(requestedBindHost);
      // Isolated-host surrogate: record the exact bind pair start()
      // requests, then redirect only the OS socket to loopback so the
      // matrix below still runs over real TCP. The recorded pair is
      // asserted to be the explicit tailnet IP at 2211 — Node binds
      // exactly the host it is handed, and the unbindable-address case
      // above proves a failed tailnet bind never falls back.
      const listenRequests: Array<{ port: number; host: string }> = [];
      if (surrogateBind) {
        const app = (
          server as unknown as {
            app: { listen: (...args: unknown[]) => unknown };
          }
        ).app;
        const realListen = app.listen.bind(app) as (...args: unknown[]) => unknown;
        app.listen = (port: unknown, host: unknown, cb?: unknown) => {
          listenRequests.push({ port: port as number, host: host as string });
          return realListen(port, '127.0.0.1', cb);
        };
      }
      await server.start();
      expect(server.getPort()).toBe(WORKER_PORT);
      if (surrogateBind) {
        expect(listenRequests).toEqual([{ port: WORKER_PORT, host: requestedBindHost }]);
      }

      // Binding only there: reachable via the (real or surrogate) base
      // address; on a real tailnet bind, refused on loopback.
      const health = await fetch(`${base}/health`);
      expect(health.status).toBe(200);
      const healthBody = (await health.json()) as Record<string, unknown>;
      expect(healthBody.listener).toBe('worker');
      expect(JSON.stringify(healthBody)).not.toContain(backend!.url);
      if (!surrogateBind) {
        await expect(fetch('http://127.0.0.1:2211/health')).rejects.toThrow();
      }

      // No dashboard / control API / backend-status surface on this port.
      for (const p of ['/', '/api/decks', '/backend-status']) {
        const res = await fetch(`${base}${p}`);
        expect(res.status, p).toBe(404);
        await res.arrayBuffer();
      }

      const substitute = (value: string) =>
        value
          .replace('<per-run runner-grant token>', runner.token)
          .replace('<grant deck id>', DECK_A)
          .replace('<grant workspace root>', workspace!);
      const initHeaders = Object.fromEntries(
        Object.entries(fixture.initialize.headers).map(([k, v]) => [k, substitute(v)]),
      );

      async function initWith(headers: Record<string, string>, url = `${base}/mcp`) {
        return fetch(url, {
          method: 'POST',
          headers: { ...headers },
          body: JSON.stringify(fixture.initialize.body),
        });
      }
      async function expectDenied(
        headers: Record<string, string>,
        status: number,
        message: string,
        url?: string,
      ) {
        const res = await initWith(headers, url);
        expect(res.status).toBe(status);
        expect(res.headers.get('mcp-session-id')).toBeNull();
        expect(res.headers.get('www-authenticate')).toBe(status === 401 ? 'Bearer' : null);
        const body = (await res.json()) as { error?: { code?: number; message?: string } };
        expect(body.error?.code).toBe(-32001);
        expect(body.error?.message).toContain(message);
      }

      // Missing, forged, revoked, and URL-carried credentials fail before
      // any session exists. A run-token header alone is not a worker bearer.
      await expectDenied({ Accept: MCP_ACCEPT, 'Content-Type': 'application/json' }, 401, 'GRANT_REQUIRED');
      await expectDenied(
        { ...initHeaders, Authorization: 'Bearer adg_forged' },
        401,
        'GRANT_REQUIRED',
      );
      await expectDenied(
        { ...initHeaders, Authorization: `Bearer ${revoked.token}` },
        401,
        'GRANT_REQUIRED',
      );
      await expectDenied(
        { Accept: MCP_ACCEPT, 'Content-Type': 'application/json' },
        401,
        'GRANT_REQUIRED',
        `${base}/mcp?token=${runner.token}`,
      );
      // Wrong-scope deck never falls back to the grant (or any) default deck.
      await expectDenied(
        { ...initHeaders, [AGENT_DECK_DECK_ID_HEADER]: DECK_B },
        403,
        'RESOURCE_OUT_OF_SCOPE',
      );
      const healthAfterDenials = (await (await fetch(`${base}/health`)).json()) as {
        liveSessions: number;
      };
      expect(healthAfterDenials.liveSessions).toBe(0);

      // Valid per-run token initializes (fixture-driven request).
      const init = await initWith(initHeaders);
      expect(init.status).toBe(200);
      const sessionId = init.headers.get('mcp-session-id');
      expect(sessionId).toBeTruthy();
      await init.arrayBuffer();

      const post = (body: unknown, headers: Record<string, string> = bearer) =>
        fetch(`${base}/mcp`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: MCP_ACCEPT,
            'mcp-session-id': sessionId as string,
            ...headers,
          },
          body: JSON.stringify(body),
        });

      // Another run's valid token cannot drive this run's session.
      const otherRunRes = await post(fixture.toolsList.body, {
        Authorization: `Bearer ${otherRun.token}`,
      });
      expect(otherRunRes.status).toBe(401);
      await otherRunRes.arrayBuffer();

      // But that same valid other-run bearer CAN initialize a fresh
      // session — scoped to its own grant, never to this run's session.
      // (The contract documents this split; initialize does not reject a
      // merely other-run token.) Neither bearer can drive the other's
      // session afterwards.
      const otherInit = await initWith({
        ...initHeaders,
        Authorization: `Bearer ${otherRun.token}`,
      });
      expect(otherInit.status).toBe(200);
      const otherSessionId = otherInit.headers.get('mcp-session-id');
      expect(otherSessionId).toBeTruthy();
      expect(otherSessionId).not.toBe(sessionId);
      await otherInit.arrayBuffer();
      const runnerOnOther = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: MCP_ACCEPT,
          'mcp-session-id': otherSessionId as string,
          Authorization: `Bearer ${runner.token}`,
        },
        body: JSON.stringify(fixture.toolsList.body),
      });
      expect(runnerOnOther.status).toBe(401);
      await runnerOnOther.arrayBuffer();

      // tools/list advertises assigned-skill reads, never admin tools.
      const listRes = await post(fixture.toolsList.body);
      expect(listRes.status).toBe(200);
      const listBody = (await listRes.json()) as {
        result?: { tools?: Array<{ name: string }> };
      };
      const toolNames = (listBody.result?.tools ?? []).map((tool) => tool.name);
      expect(toolNames).toContain('get_playbook');
      for (const forbidden of [
        'request_admin_elevation',
        'add_credential_to_bound_deck',
        'bind_workspace',
        'switch_deck',
        'create_dashboard_access_url',
        'manage_deck_card',
      ]) {
        expect(toolNames).not.toContain(forbidden);
      }

      // Reading an assigned skill works; calling an admin tool is denied
      // at the transport with PROFILE_DENIED and executes nothing.
      const getPlaybookBody = JSON.parse(
        JSON.stringify(fixture.getPlaybook.body).replace(
          '<playbook id on the grant deck>',
          'pb-assigned',
        ),
      ) as unknown;
      const playbookRes = await post(getPlaybookBody);
      expect(playbookRes.status).toBe(200);
      const playbookText = await playbookRes.text();
      expect(playbookText).toContain('assigned skill body marker');
      expect(playbookText).not.toContain(runner.token);

      const adminRes = await post({
        jsonrpc: '2.0',
        id: 99,
        method: 'tools/call',
        params: { name: 'request_admin_elevation', arguments: {} },
      });
      expect(adminRes.status).toBe(403);
      const adminBody = (await adminRes.json()) as { error?: { message?: string } };
      expect(adminBody.error?.message).toContain('PROFILE_DENIED');

      // Past the five-minute per-run lifetime the same bearer is expired
      // everywhere: follow-ups and fresh initializes both fail closed.
      nowMs += RUNNER_GRANT_TTL_MS + 1;
      const expiredFollowUp = await post(fixture.toolsList.body);
      expect(expiredFollowUp.status).toBe(401);
      await expiredFollowUp.arrayBuffer();
      await expectDenied(initHeaders, 401, 'GRANT_REQUIRED');

      // The bearer never reached a log line.
      expect(consoleLines.join('\n')).not.toContain(runner.token);
      expect(consoleLines.join('\n')).not.toContain(otherRun.token);
    },
  );

  it('sanitized consumer fixture carries no credential material', () => {
    const raw = fs.readFileSync(
      path.join(__dirname, '../../../docs/examples/worker-mcp/requests.fixture.json'),
      'utf8',
    );
    expect(raw).toContain(':2211/mcp');
    expect(raw).toContain('<per-run runner-grant token>');
    expect(raw).not.toMatch(/adg_[A-Za-z0-9_-]{8,}/);
    expect(raw).not.toContain('token=');
    // The fixture is still valid JSON with the initialize shape intact.
    const parsed = JSON.parse(raw) as ConsumerFixture;
    expect(parsed.initialize.body).toMatchObject({ method: 'initialize' });
    // The published initialize-error contract must not promise that a
    // valid other-run bearer fails initialize: it fails only on a
    // follow-up to another run's existing session.
    const errors = (
      parsed.initialize as unknown as {
        errors: Record<string, { status: number }>;
      }
    ).errors;
    expect(errors.missingExpiredRevokedOrForgedToken?.status).toBe(401);
    expect(errors.otherRunTokenOnExistingSession?.status).toBe(401);
    expect(errors.missingExpiredRevokedForgedOrOtherRunToken).toBeUndefined();
  });
});
