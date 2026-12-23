/**
 * Transport note (NOT-1284 evidence repair): requests are dispatched
 * in-process through the real Fastify and Express HTTP stacks (Fastify
 * `inject` for the backend, light-my-request for the MCP server)
 * instead of binding listening sockets. The HTTP semantics under test —
 * status codes, headers, session creation — are unchanged, and the
 * fixture now runs in sandboxes that forbid `listen()` (EPERM), so its
 * evidence is reproducible everywhere instead of only where loopback
 * listens are permitted.
 */
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

import Fastify from 'fastify';
import { inject as injectRequest } from 'light-my-request';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  AGENT_DECK_CORRELATION_HEADER,
  AGENT_DECK_DECK_ID_HEADER,
  AGENT_DECK_STANDING_ADMIN_HEADER,
  AGENT_DECK_WORKSPACE_HEADER,
} from '@agent-deck/shared';

import { AuditStore } from './audit/store';
import { ClientGrantStore, RUNNER_GRANT_TTL_MS } from './auth/client-grants';
import {
  AgentDeckMCPServer,
  MCP_WORKER_HOST_ENV_VAR,
  MCP_WORKER_PORT_ENV_VAR,
  resolveMcpWorkerListenerConfig,
} from './mcp-server';
import { DatabaseManager } from './models/database';
import { LiveDisplayRegistry } from './scope/live-display-registry';
import { registerAgentRunRoutes } from './routes/agent-runs';
import { registerCredentialRoutes } from './routes/credentials';
import { registerDeckRoutes } from './routes/decks';
import { registerPlaybookPatchRoutes } from './routes/playbook-patches';
import { registerPlaybookRoutes } from './routes/playbooks';
import { registerScopeRoutes } from './routes/scope';
import { registerServiceRoutes } from './routes/services';
import { registerTrustedSessionRoutes } from './routes/trusted-session';
import type { ServiceManager } from './services/service-manager';
import { registerHttpPolicyHook } from './trusted-session/policy-hook';
import { TrustedSessionStore } from './trusted-session/store';
import {
  callToolMcpResult,
  initializePayload,
  listTools,
  MCP_ACCEPT,
  openSession,
  postInitialize,
} from './mcp-tools/test-harness';

/**
 * In-process HTTP dispatch (see the transport note at the top of this
 * file): synthetic `127.0.0.1:<port>` authorities route through a
 * temporary global `fetch` replacement to Fastify `inject` (backend)
 * or light-my-request against the MCP server's Express app. Nothing
 * listens; every request still traverses the production HTTP handlers.
 */
type InjectedRequest = {
  method: string;
  url: string;
  headers: Record<string, string>;
  payload?: string;
};
type InjectedHandler = (request: InjectedRequest) => Promise<Response>;

const injectedHandlers = new Map<number, InjectedHandler>();
let syntheticPort = 24100 + (process.pid % 5000);
let realFetch: typeof fetch | undefined;

function nextSyntheticPort(): number {
  syntheticPort += 1;
  return syntheticPort;
}

function injectedResponse(
  statusCode: number,
  headers: Record<string, string | string[] | number | undefined>,
  payload: string,
): Response {
  const merged = new Headers();
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) merged.append(name, item);
    } else {
      merged.set(name, String(value));
    }
  }
  const bodyless = statusCode === 204 || statusCode === 205 || statusCode === 304;
  return new Response(bodyless ? null : payload, { status: statusCode, headers: merged });
}

function installInjectedFetch(): void {
  if (realFetch) return;
  realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    const handler = injectedHandlers.get(Number(url.port));
    if (!handler || !realFetch) {
      return realFetch!(input, init);
    }
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const headerValues: Record<string, string> = {};
    headers.forEach((value, name) => {
      headerValues[name] = value;
    });
    let payload: string | undefined;
    if (typeof init?.body === 'string') {
      payload = init.body;
    } else if (init?.body instanceof Uint8Array) {
      payload = Buffer.from(init.body).toString('utf8');
    } else if (input instanceof Request && method !== 'GET' && method !== 'HEAD') {
      payload = await input.clone().text();
    }
    return handler({
      method,
      url: `${url.pathname}${url.search}`,
      headers: headerValues,
      payload: payload ? payload : undefined,
    });
  }) as typeof fetch;
}

function uninstallInjectedFetch(): void {
  if (realFetch) {
    globalThis.fetch = realFetch;
    realFetch = undefined;
  }
  injectedHandlers.clear();
}

/**
 * light-my-request's fake socket is a bare EventEmitter. One stack in
 * the MCP server (the hono node-server drain timer) calls
 * `socket.destroySoon()` ~500ms after a request; on a real socket that
 * exists, on the fake it throws uncaught in a timer and fails the run
 * after every assertion has passed. Give the shared mock-socket
 * prototype the missing method (marks the socket destroyed, exactly
 * what a drained real socket reports) the first time we see one.
 */
function patchInjectedSocket(socket: unknown): void {
  if (!socket || typeof socket !== 'object') return;
  const proto = Object.getPrototypeOf(socket) as { destroySoon?: unknown } | null;
  if (proto && typeof proto.destroySoon !== 'function') {
    proto.destroySoon = function (this: { destroyed?: boolean }) {
      this.destroyed = true;
    };
  }
}

function registerInjectedBackend(fastify: Awaited<ReturnType<typeof Fastify>>): number {
  const port = nextSyntheticPort();
  injectedHandlers.set(port, async ({ method, url, headers, payload }) => {
    const res = await fastify.inject({ method, url, headers, payload });
    patchInjectedSocket(res.raw?.req?.socket);
    return injectedResponse(res.statusCode, res.headers, res.payload);
  });
  return port;
}

function registerInjectedMcpServer(port: number, server: AgentDeckMCPServer): void {
  const app = (server as unknown as { app: Parameters<typeof injectRequest>[0] }).app;
  injectedHandlers.set(port, async ({ method, url, headers, payload }) => {
    const res = await injectRequest(app, {
      method: method as 'GET' | 'POST' | 'DELETE',
      url,
      headers,
      payload,
      remoteAddress: '127.0.0.1',
    });
    patchInjectedSocket(res.raw?.req?.socket);
    return injectedResponse(res.statusCode, res.headers, res.payload);
  });
}

async function startInjectedMcpServer(
  backendUrl: string,
  options?: ConstructorParameters<typeof AgentDeckMCPServer>[4],
): Promise<{ port: number; server: AgentDeckMCPServer }> {
  const port = nextSyntheticPort();
  const server = new AgentDeckMCPServer(port, backendUrl, 'standard', '127.0.0.1', options);
  registerInjectedMcpServer(port, server);
  return { port, server };
}

const tmpDirs: string[] = [];

function makeDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function worktree(): string {
  const dir = makeDir('ad-mcp-worker-wt-');
  fs.writeFileSync(path.join(dir, 'README.md'), 'hello\n');
  return dir;
}

describe('MCP worker profiles (NOT-669)', () => {
  const servers: Array<Awaited<ReturnType<typeof Fastify>>> = [];
  const workerServers: AgentDeckMCPServer[] = [];
  let mcpServer: AgentDeckMCPServer | undefined;
  const savedEnv: Record<string, string | undefined> = {};
  const envKeys = ['AGENT_DECK_MCP_SKIP_DECK_HEADER', 'AGENT_DECK_MCP_SKIP_ADMIN_CHECK', 'AGENT_DECK_STUB_SYNC', 'AGENT_DECK_WORKSPACE'];

  beforeEach(() => {
    for (const key of envKeys) {
      savedEnv[key] = process.env[key];
    }
    process.env.AGENT_DECK_MCP_SKIP_DECK_HEADER = '0';
    process.env.AGENT_DECK_MCP_SKIP_ADMIN_CHECK = '0';
    process.env.AGENT_DECK_STUB_SYNC = 'off';
    delete process.env.AGENT_DECK_WORKSPACE;
  });

  afterEach(async () => {
    while (workerServers.length) {
      await workerServers.pop()?.stop();
    }
    if (mcpServer) {
      await mcpServer.stop();
      mcpServer = undefined;
    }
    while (servers.length) {
      await servers.pop()?.close();
    }
    uninstallInjectedFetch();
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
    for (const dir of tmpDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  async function setup() {
    const db = new DatabaseManager(':memory:');
    const deckA = await db.createDeck({ name: 'alpha' });
    const deckB = await db.createDeck({ name: 'beta' });
    const serviceRow = await db.createService({ name: 'svc', type: 'mcp', url: 'http://svc.test/mcp' });
    await db.addServiceToDeck({ deckId: deckA.id, serviceId: serviceRow.id });
    const store = new TrustedSessionStore(db.getSqliteDatabase());
    const home = makeDir('ad-mcp-worker-home-');

    const serviceTools = [
      { name: 'list_widgets', description: 'list', inputSchema: {}, annotations: { readOnlyHint: true } },
      { name: 'write_widget', description: 'write', inputSchema: {} },
    ];
    const serviceCalls: Array<{ toolName: string }> = [];
    const fastify = Fastify();
    fastify.decorate('db', db);
    fastify.decorate('trustedSessionStore', store);
    fastify.decorate('auditStore', new AuditStore(db.getSqliteDatabase()));
    fastify.decorate('serviceManager', {
      getAllServices: async () => [],
      getService: async () => null,
      discoverServiceTools: async () => serviceTools,
      callServiceTool: async ({ toolName }: { toolName: string }) => {
        serviceCalls.push({ toolName });
        return { success: true, result: { ok: true } };
      },
    } as unknown as ServiceManager);
    fastify.decorate('credentialManager', {
      get: async () => null,
      listForDeck: async () => [],
      isCredentialOnDeck: async () => false,
      applySecretStatus: async (credentials: unknown[]) => credentials,
    });
    fastify.decorate('playbookManager', {
      // NOT-1284: serve real DB rows so the worker-listener scenario can
      // fetch a deck-linked playbook through the real playbook route.
      getWithDependencies: async (id: string) => {
        const playbook = await db.getPlaybook(id);
        return playbook
          ? {
              ...playbook,
              dependencies: {
                credentials: [],
                services: [],
                missingCredentialIds: [],
                missingServiceIds: [],
              },
            }
          : null;
      },
      listSummariesForDeck: async () => [],
      listForDeck: async () => [],
      isPlaybookOnDeck: async () => false,
    });
    fastify.decorate('patchManager', {
      listOpenPatchSummaries: async () => [],
      snapshotVersion: async () => {},
      propose: async (body: { kind: string; rationale: string }) => ({
        kind: body.kind,
        patch: {
          id: 'pp_1',
          kind: body.kind,
          playbookId: null,
          opsJson: '[]',
          rationale: body.rationale,
          source: 'ide',
          sourceRef: null,
          evidenceJson: null,
          conflictsJson: null,
          status: 'proposed',
        },
        signal: null,
        superseded: [],
      }),
    });
    fastify.decorate('broadcastServiceUpdate', () => {});
    fastify.decorate('storeWriter', { writeDeck: async () => {} });
    fastify.decorate('liveDisplayRegistry', new LiveDisplayRegistry());

    registerHttpPolicyHook(fastify);
    await fastify.register(registerServiceRoutes, { prefix: '/api/services' });
    await fastify.register(registerPlaybookRoutes, { prefix: '/api/playbooks' });
    await fastify.register(registerPlaybookPatchRoutes, { prefix: '/api/playbook-patches' });
    await fastify.register(registerCredentialRoutes, { prefix: '/api/credentials' });
    await fastify.register(registerDeckRoutes, { prefix: '/api/decks', storeWriter: { writeDeck: async () => {} } });
    await fastify.register(registerTrustedSessionRoutes, { prefix: '/api/trusted-session' });
    await fastify.register(registerScopeRoutes, { prefix: '/api/scope' });
    await fastify.register(registerAgentRunRoutes, { prefix: '/api' });
    await fastify.ready();
    servers.push(fastify);
    const backendPort = registerInjectedBackend(fastify);
    const backendUrl = `http://127.0.0.1:${backendPort}`;
    installInjectedFetch();

    const started = await startInjectedMcpServer(backendUrl, { homeDir: home });
    mcpServer = started.server;

    return { db, deckA, deckB, serviceRow, store, home, serviceCalls, backendUrl, port: started.port };
  }

  type Ctx = Awaited<ReturnType<typeof setup>>;
  type Session = { id: string; headers: Record<string, string> };

  function dealerHeaders(deckId: string, workspace?: string, extra?: Record<string, string>): Record<string, string> {
    return {
      [AGENT_DECK_DECK_ID_HEADER]: deckId,
      ...(workspace ? { [AGENT_DECK_WORKSPACE_HEADER]: workspace } : {}),
      ...extra,
    };
  }

  let rpcId = 100;
  async function call(ctx: Ctx, session: Session, name: string, args: unknown, headers?: Record<string, string>) {
    rpcId += 1;
    return callToolMcpResult(ctx.port, session.id, name, args, rpcId, headers ?? session.headers);
  }

  async function open(ctx: Ctx, headers: Record<string, string>) {
    rpcId += 1;
    const id = await openSession(ctx.port, rpcId, headers);
    return { id, headers };
  }

  const retired = ['start', 'get', 'cancel'].map((verb) => verb + '_run').concat('run_with_' + 'credentials');

  it('rejects the retired header on the owner listener and omits retired tools', async () => {
    const ctx = await setup();
    const headers = dealerHeaders(ctx.deckA.id, worktree());
    const response = await postInitialize(ctx.port, 1, 'vitest', { ...headers, 'x-agent-deck-run-token': '' });
    expect(response.status).toBe(401);
    expect(response.headers.has('mcp-session-id')).toBe(false);
    const leader = await open(ctx, headers);
    const names = (await listTools(ctx.port, leader.id, ++rpcId, headers)).map(tool => tool.name);
    expect(names).toContain('get_session_context');
    for (const name of retired) expect(names).not.toContain(name);
  });

  it('leader sessions keep the existing approval flow', async () => {
    const ctx = await setup();
    const wt = worktree();
    const leader = await open(ctx, dealerHeaders(ctx.deckA.id, wt));

    const requested = await call(ctx, leader, 'switch_deck', { target: ctx.deckB.name });
    expect(requested.isError, JSON.stringify(requested.data)).toBe(false);
    expect(requested.data.status).toBe('pending');
    expect(ctx.store.listPendingDeckSwitchRequests()).toHaveLength(1);

    const elevation = await call(ctx, leader, 'request_admin_elevation', {});
    expect(elevation.data.code).not.toBe('PROFILE_DENIED');
  });

  it('worker listener (NOT-1284): runner-grant-only surface denies bearerless/admin/deck-only/stale and serves a scoped worker', async () => {
    const ctx = await setup();
    const wt = worktree();
    const otherWt = worktree();

    // Shared fake clock for the grant store and worker server: expiry is
    // deterministic with no sleeps.
    let nowMs = Date.now();
    const grantStore = new ClientGrantStore(ctx.db.getSqliteDatabase(), undefined, () => nowMs);
    const auditStore = new AuditStore(ctx.db.getSqliteDatabase());
    const issueWorkerGrant = (label: string, runId: string) =>
      grantStore.issueRunnerGrant({
        label,
        defaultDeck: ctx.deckA.id,
        runId,
        workspaceRoot: wt,
        profile: 'edit',
        submitter: 'dispatcher-a',
        issuer: 'local-dispatcher',
      });
    const runner = issueWorkerGrant('remote-worker', 'run-remote-1');
    const legacy = grantStore.issueGrant({ label: 'legacy-agent', defaultDeck: ctx.deckA.id });
    const revoked = issueWorkerGrant('revoked-worker', 'run-remote-2');
    grantStore.revokeGrant(revoked.grant.id);
    const forgedToken = `adg_${runner.grant.id}_forgedsecretvalue`;

    // A real deck-linked playbook row; the stub manager serves its body.
    await ctx.db.createPlaybook({
      id: 'pb-worker',
      title: 'Worker playbook',
      body: 'worker body marker',
      triggers: ['when deployed'],
    });
    await ctx.db.addPlaybookToDeck({ deckId: ctx.deckA.id, playbookId: 'pb-worker' });

    const syntheticWorkerPort = nextSyntheticPort();
    const workerServer = new AgentDeckMCPServer(syntheticWorkerPort, ctx.backendUrl, 'standard', '127.0.0.1', {
      listenerMode: 'worker',
      grantStore,
      auditStore,
      homeDir: ctx.home,
      now: () => nowMs,
    });
    workerServers.push(workerServer);
    registerInjectedMcpServer(syntheticWorkerPort, workerServer);
    const workerPort = workerServer.getPort();

    const workerHealth = async () => {
      const res = await fetch(`http://127.0.0.1:${workerPort}/health`);
      return (await res.json()) as { liveSessions: number; listener: string };
    };
    const health0 = await workerHealth();
    expect(health0.listener).toBe('worker');
    const sessionsAtStart = health0.liveSessions;

    async function workerInit(headers: Record<string, string>) {
      rpcId += 1;
      return fetch(`http://127.0.0.1:${workerPort}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: MCP_ACCEPT, ...headers },
        body: JSON.stringify(initializePayload(rpcId)),
      });
    }
    async function expectInitDenied(
      headers: Record<string, string>,
      status: number,
      message?: string,
    ) {
      const res = await workerInit(headers);
      expect(res.status).toBe(status);
      expect(res.headers.get('mcp-session-id')).toBeNull();
      const body = (await res.json()) as { error?: { message?: string } };
      if (message) {
        expect(body.error?.message).toContain(message);
      }
    }
    const authHeader = (token: string) => ({ authorization: ['Bearer', token].join(' ') });
    const bearer = authHeader(runner.token);

    // Denials before session creation: no transport, no session record.
    await expectInitDenied({}, 401, 'GRANT_REQUIRED'); // bearerless
    await expectInitDenied(dealerHeaders(ctx.deckA.id, wt), 401, 'GRANT_REQUIRED'); // deck-ID-only
    await expectInitDenied(
      { [AGENT_DECK_STANDING_ADMIN_HEADER]: 'admin-secret-value' },
      401,
      'GRANT_REQUIRED',
    ); // standing-admin only
    await expectInitDenied(
      { ...bearer, [AGENT_DECK_STANDING_ADMIN_HEADER]: 'admin-secret-value' },
      401,
      'GRANT_REQUIRED',
    ); // standing-admin poisons even a valid runner grant
    await expectInitDenied(authHeader(legacy.token), 401, 'GRANT_REQUIRED'); // wrong-scope kind
    await expectInitDenied(authHeader(revoked.token), 401, 'GRANT_REQUIRED'); // revoked
    await expectInitDenied(authHeader(forgedToken), 401, 'GRANT_REQUIRED'); // forged
    await expectInitDenied({ 'x-agent-deck-run-token': '0'.repeat(64) }, 401);
    await expectInitDenied(
      { ...bearer, [AGENT_DECK_DECK_ID_HEADER]: ctx.deckB.id },
      403,
      'RESOURCE_OUT_OF_SCOPE',
    ); // wrong-scope deck
    await expectInitDenied(
      { ...bearer, [AGENT_DECK_WORKSPACE_HEADER]: otherWt },
      403,
      'RESOURCE_OUT_OF_SCOPE',
    ); // wrong-scope workspace
    expect((await workerHealth()).liveSessions).toBe(sessionsAtStart);

    // Stale session ids are never resurrected from headers on this surface.
    async function workerRawPost(
      headers: Record<string, string>,
      body: unknown,
    ): Promise<Response> {
      return fetch(`http://127.0.0.1:${workerPort}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: MCP_ACCEPT, ...headers },
        body: JSON.stringify(body),
      });
    }
    rpcId += 1;
    const stale = await workerRawPost(
      {
        ...bearer,
        'mcp-session-id': randomUUID(),
        [AGENT_DECK_DECK_ID_HEADER]: ctx.deckA.id,
        [AGENT_DECK_WORKSPACE_HEADER]: wt,
      },
      { jsonrpc: '2.0', id: rpcId, method: 'tools/list', params: {} },
    );
    expect(stale.status).toBe(404);
    await stale.arrayBuffer();
    rpcId += 1;
    const staleBearerless = await workerRawPost(
      {
        'mcp-session-id': randomUUID(),
        [AGENT_DECK_DECK_ID_HEADER]: ctx.deckA.id,
        [AGENT_DECK_WORKSPACE_HEADER]: wt,
      },
      { jsonrpc: '2.0', id: rpcId, method: 'tools/list', params: {} },
    );
    expect(staleBearerless.status).toBe(401);
    await staleBearerless.arrayBuffer();
    expect((await workerHealth()).liveSessions).toBe(sessionsAtStart);

    // An initialize carrying a stale id never recovers its lineage on this
    // surface: seed an approved override (deckB, owned by the runner grant)
    // for the presented id — invoking recovery would answer a denial
    // instead of minting a fresh grant-bound session.
    const staleInitId = randomUUID();
    ctx.db
      .getSqliteDatabase()
      .prepare(
        'INSERT INTO session_deck_overrides (origin_mcp_session_id, deck_id, grant_id, approved_at) VALUES (?, ?, ?, ?)',
      )
      .run(staleInitId, ctx.deckB.id, runner.grant.id, new Date(nowMs).toISOString());
    const staleInit = await workerInit({
      ...bearer,
      'mcp-session-id': staleInitId,
      [AGENT_DECK_DECK_ID_HEADER]: ctx.deckA.id,
      [AGENT_DECK_WORKSPACE_HEADER]: wt,
    });
    expect(staleInit.status).toBe(200);
    const freshSessionId = staleInit.headers.get('mcp-session-id');
    expect(freshSessionId).toBeTruthy();
    expect(freshSessionId).not.toBe(staleInitId);
    await staleInit.arrayBuffer();
    expect((await workerHealth()).liveSessions).toBe(sessionsAtStart + 1);
    // No alias was installed for the stale id, and the fresh session serves.
    rpcId += 1;
    const staleAliasFollowUp = await workerRawPost(
      { ...bearer, 'mcp-session-id': staleInitId },
      { jsonrpc: '2.0', id: rpcId, method: 'tools/list', params: {} },
    );
    expect(staleAliasFollowUp.status).toBe(404);
    await staleAliasFollowUp.arrayBuffer();
    rpcId += 1;
    const freshFollowUp = await workerRawPost(
      { ...bearer, 'mcp-session-id': freshSessionId as string },
      { jsonrpc: '2.0', id: rpcId, method: 'tools/list', params: {} },
    );
    expect(freshFollowUp.status).toBe(200);
    await freshFollowUp.arrayBuffer();
    await expectInitDenied({ 'mcp-session-id': randomUUID() }, 401, 'GRANT_REQUIRED'); // bearerless stale init

    // Valid worker: fetch a playbook, submit feedback, use a permitted card.
    const correlationId = randomUUID();
    const init = await workerInit({
      ...bearer,
      [AGENT_DECK_DECK_ID_HEADER]: ctx.deckA.id,
      [AGENT_DECK_WORKSPACE_HEADER]: wt,
      [AGENT_DECK_CORRELATION_HEADER]: correlationId,
    });
    expect(init.status).toBe(200);
    const workerSessionId = init.headers.get('mcp-session-id');
    expect(workerSessionId).toBeTruthy();
    await init.arrayBuffer();
    const worker = { id: workerSessionId as string, headers: bearer };
    const workerCall = (name: string, args: unknown) =>
      callToolMcpResult(workerPort, worker.id, name, args, (rpcId += 1), bearer);

    const playbook = await workerCall('get_playbook', { playbook_id: 'pb-worker' });
    expect(playbook.isError, JSON.stringify(playbook.data)).toBe(false);
    expect(String(playbook.data.title)).toBe('Worker playbook');
    expect(String(playbook.data.body)).toContain('worker body marker');

    const feedback = await workerCall('propose_playbook_patch', {
      kind: 'create',
      new_playbook: { title: 'lesson', triggers: ['when x'] },
      rationale: 'learned remotely',
    });
    expect(feedback.isError, JSON.stringify(feedback.data)).toBe(false);
    expect(feedback.data.id).toBe('pp_1');

    const cardCall = await workerCall('call_service_tool', {
      serviceId: ctx.serviceRow.id,
      toolName: 'write_widget',
      arguments: {},
    });
    expect(cardCall.isError, JSON.stringify(cardCall.data)).toBe(false);
    expect(ctx.serviceCalls.at(-1)).toEqual({ toolName: 'write_widget' });

    // Usage is recorded on Deck under the session correlation id.
    const usage = await ctx.db.listCardUsageEvents({
      from: new Date(nowMs - 60_000).toISOString(),
      to: new Date(nowMs + 60_000).toISOString(),
      correlationId,
      deckId: ctx.deckA.id,
      limit: 50,
    });
    expect(usage.events.map((event) => `${event.cardType}:${event.cardId}:${event.action}`)).toEqual(
      expect.arrayContaining([
        'playbook:pb-worker:fetch',
        `service:${ctx.serviceRow.id}:tool_call`,
      ]),
    );

    // No vault, admin, or unapproved tool is callable; denials execute nothing.
    const serviceCallsBefore = ctx.serviceCalls.length;
    async function expectWorkerToolDenied(name: string, args: unknown) {
      rpcId += 1;
      const res = await workerRawPost(
        { ...bearer, 'mcp-session-id': worker.id },
        { jsonrpc: '2.0', id: rpcId, method: 'tools/call', params: { name, arguments: args } },
      );
      expect(res.status).toBe(403);
      const body = (await res.json()) as { error?: { message?: string } };
      expect(body.error?.message).toContain('PROFILE_DENIED');
    }
    await expectWorkerToolDenied('request_admin_elevation', {});
    await expectWorkerToolDenied('switch_deck', { target: ctx.deckB.name });
    await expectWorkerToolDenied('bind_workspace', { workspaceRoot: wt, deckId: ctx.deckA.id });
    expect(ctx.serviceCalls).toHaveLength(serviceCallsBefore);
    expect(ctx.store.listPendingDeckSwitchRequests()).toEqual([]);
    expect(ctx.store.listPendingAdminChallenges()).toEqual([]);
    expect(JSON.stringify([playbook.data, feedback.data, cardCall.data])).not.toContain(runner.token);

    // The denied tools are not merely rejected at call time — the worker
    // session's tools/list never advertises them, while the permitted
    // surface (playbook fetch, feedback, card use) remains listed.
    const workerToolNames = (await listTools(workerPort, worker.id, (rpcId += 1), bearer)).map(
      (tool) => tool.name,
    );
    for (const forbidden of [
      'request_admin_elevation',
      'exit_admin_mode',
      'manage_deck_card',
      'list_collection',
      'create_deck',
      'switch_deck',
      'switch_bound_deck',
      ...retired,
      'request_deck_assignment',
      'create_dashboard_access_url',
      'bind_workspace',
      'add_credential_to_bound_deck',
      'remove_credential_from_bound_deck',
    ]) {
      expect(workerToolNames).not.toContain(forbidden);
    }
    for (const permitted of [
      'get_playbook',
      'propose_playbook_patch',
      'call_service_tool',
      'get_bound_deck',
      'get_session_context',
      'list_service_tools',
    ]) {
      expect(workerToolNames).toContain(permitted);
    }

    // Listener config: default off, explicit tailnet address only.
    expect(resolveMcpWorkerListenerConfig({})).toBeNull();
    expect(
      resolveMcpWorkerListenerConfig({
        [MCP_WORKER_HOST_ENV_VAR]: '127.0.0.1',
        [MCP_WORKER_PORT_ENV_VAR]: '3002',
      }),
    ).toBeNull();
    expect(
      resolveMcpWorkerListenerConfig({
        [MCP_WORKER_HOST_ENV_VAR]: '0.0.0.0',
        [MCP_WORKER_PORT_ENV_VAR]: '3002',
      }),
    ).toBeNull();
    expect(resolveMcpWorkerListenerConfig({ [MCP_WORKER_HOST_ENV_VAR]: '100.64.1.2' })).toEqual({
      host: '100.64.1.2',
      port: 2211,
    });
    expect(
      resolveMcpWorkerListenerConfig({
        [MCP_WORKER_HOST_ENV_VAR]: '100.64.1.2',
        [MCP_WORKER_PORT_ENV_VAR]: 'nope',
      }),
    ).toBeNull();
    // Tailnet-only allowlist: public, LAN, just-outside-CGNAT, loopback
    // aliases, and non-tailnet DNS names never enable the surface.
    for (const host of [
      '203.0.113.10',
      '8.8.8.8',
      '192.168.1.5',
      '100.63.0.1',
      '100.128.0.1',
      'localhost',
      '::1',
      'example.com',
      'worker.example.com',
    ]) {
      expect(resolveMcpWorkerListenerConfig({ [MCP_WORKER_HOST_ENV_VAR]: host })).toBeNull();
    }
    expect(resolveMcpWorkerListenerConfig({ [MCP_WORKER_HOST_ENV_VAR]: '100.127.255.255' })).toEqual({
      host: '100.127.255.255',
      port: 2211,
    });
    expect(resolveMcpWorkerListenerConfig({ [MCP_WORKER_HOST_ENV_VAR]: 'fd7a:115c:a1e0::1' })).toEqual({
      host: 'fd7a:115c:a1e0::1',
      port: 2211,
    });
    expect(
      resolveMcpWorkerListenerConfig({ [MCP_WORKER_HOST_ENV_VAR]: 'worker.tailnet.ts.net' }),
    ).toEqual({ host: 'worker.tailnet.ts.net', port: 2211 });

    // Owner loopback behavior is unchanged: deck-header initialize still works.
    rpcId += 1;
    const ownerInit = await postInitialize(ctx.port, rpcId, 'vitest', dealerHeaders(ctx.deckA.id, wt));
    expect(ownerInit.status).toBe(200);
    const ownerSessionId = ownerInit.headers.get('mcp-session-id');
    expect(ownerSessionId).toBeTruthy();
    await ownerInit.arrayBuffer();
    // The registration filter is runner-grant-scoped: an owner session's
    // tools/list still advertises the full standard surface.
    const ownerToolNames = (
      await listTools(ctx.port, ownerSessionId as string, (rpcId += 1), dealerHeaders(ctx.deckA.id, wt))
    ).map((tool) => tool.name);
    expect(ownerToolNames).toContain('request_admin_elevation');
    expect(ownerToolNames).toContain('switch_deck');
    expect(ownerToolNames).toContain('bind_workspace');

    // Past the five-minute runner TTL the same bearer is expired everywhere.
    nowMs += RUNNER_GRANT_TTL_MS + 1;
    await expectInitDenied(bearer, 401, 'GRANT_REQUIRED');
    rpcId += 1;
    const expiredFollowUp = await workerRawPost(
      { ...bearer, 'mcp-session-id': worker.id },
      { jsonrpc: '2.0', id: rpcId, method: 'tools/list', params: {} },
    );
    expect(expiredFollowUp.status).toBe(401);
    await expiredFollowUp.arrayBuffer();
  });
});
