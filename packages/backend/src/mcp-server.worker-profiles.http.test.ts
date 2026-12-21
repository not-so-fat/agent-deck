/**
 * NOT-669: worker profiles — shared definition, run-token identity,
 * server-side MCP enforcement, and the denial record.
 *
 * Through the real MCP server, HTTP policy layer, trusted-session routes,
 * and fixture run records written directly to the retained record store
 * (NOT-1313: the run service and spawn adapters are retired):
 * a worker MCP session carrying a run token is denied immediately with
 * `PROFILE_DENIED` for tools outside its effective profile, each denial is
 * recorded on the run record, and leader sessions
 * keep the existing approval flow. Invalid or expired worker credentials
 * are rejected, and the token never appears in plain text.
 *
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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AGENT_DECK_CORRELATION_HEADER,
  AGENT_DECK_DECK_ID_HEADER,
  AGENT_DECK_RUN_TOKEN_HEADER,
  AGENT_DECK_STANDING_ADMIN_HEADER,
  AGENT_DECK_WORKSPACE_HEADER,
} from '@agent-deck/shared';

import {
  appendRunLogLine,
  collectRunStatus,
  hashRunToken,
  mintRunToken,
  newRunId,
  readRunMeta,
  runPaths,
  withRunMetaLock,
  writeRunMeta,
  writeRunTokenPointer,
  type RunMeta,
} from './agent-run/records';
import type { RunToolsProfile } from './agent-run/profiles';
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
import { dashboardAuthHeaders } from './test/auth-fixtures';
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

/** Fixture stream event (NOT-1313: local stand-in for the retired adapter event). */
type StepEvent =
  | { kind: 'text'; text: string; sessionId?: string }
  | { kind: 'tool'; name: string; sessionId?: string }
  | { kind: 'notice'; message: string; sessionId?: string }
  | { kind: 'result'; subtype: string; result: unknown; sessionId?: string }
  | { kind: 'error'; message: string; sessionId?: string };
type Step = { event: StepEvent; gate?: Promise<void> };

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

function deferred(): { promise: Promise<void>; release: () => void } {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function successSteps(): Step[] {
  return [
    { event: { kind: 'text', text: 'working', sessionId: 'ses_1' } },
    { event: { kind: 'tool', name: 'Read', sessionId: 'ses_1' } },
    { event: { kind: 'notice', message: 'heads up', sessionId: 'ses_1' } },
    { event: { kind: 'result', subtype: 'success', result: 'done', sessionId: 'ses_1' } },
  ];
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

  async function setup(options: { steps?: () => Step[] } = {}) {
    const db = new DatabaseManager(':memory:');
    const deckA = await db.createDeck({ name: 'alpha' });
    const deckB = await db.createDeck({ name: 'beta' });
    const serviceRow = await db.createService({ name: 'svc', type: 'mcp', url: 'http://svc.test/mcp' });
    await db.addServiceToDeck({ deckId: deckA.id, serviceId: serviceRow.id });
    const store = new TrustedSessionStore(db.getSqliteDatabase());
    const home = makeDir('ad-mcp-worker-home-');

    const starts: Array<{ runToken?: string }> = [];
    const launchCalls: unknown[] = [];
    const steps = options.steps ?? successSteps;

    // NOT-1313 repair: fixture runs are written straight to the retained
    // run records (meta + token pointer + gated JSONL steps) instead of
    // launching through the retired run service. The MCP worker listener
    // under test reads exactly these records.
    function launchFixtureRun(input: {
      deckId: string;
      deckName: string;
      cwd: string;
      tools: RunToolsProfile;
      client?: RunMeta['client'];
      startedBySessionId?: string;
      logPath?: string;
    }) {
      launchCalls.push(input);
      const runId = newRunId();
      const token = mintRunToken();
      const tokenHash = hashRunToken(token);
      const paths = input.logPath
        ? { logPath: input.logPath, metaPath: path.join(path.dirname(input.logPath), 'meta.json') }
        : runPaths(home, runId);
      const meta: RunMeta = {
        runId,
        deck: input.deckId,
        deckName: input.deckName,
        client: input.client ?? 'codex',
        tools: input.tools,
        cwd: input.cwd,
        pid: process.pid,
        startedAt: new Date().toISOString(),
        state: 'running',
        runTokenHash: tokenHash,
        ...(input.startedBySessionId ? { startedBySessionId: input.startedBySessionId } : {}),
      };
      fs.mkdirSync(path.dirname(paths.metaPath), { recursive: true });
      writeRunMeta(paths.metaPath, meta);
      writeRunTokenPointer(home, tokenHash, runId, paths.metaPath);
      starts.push({ runToken: token });
      let resolveCompletion!: (finished: { runId: string; state: 'ended' | 'error'; sessionId: string | null }) => void;
      const completion = new Promise<{ runId: string; state: 'ended' | 'error'; sessionId: string | null }>((resolve) => {
        resolveCompletion = resolve;
      });
      void (async () => {
        let sessionId: string | null = null;
        let failed = false;
        for (const step of steps()) {
          if (step.gate) {
            await step.gate;
          }
          const ts = new Date().toISOString();
          const event = step.event;
          if (event.sessionId) {
            sessionId = event.sessionId;
          }
          switch (event.kind) {
            case 'text':
              appendRunLogLine(paths.logPath, { t: 'text', ts, text: event.text });
              break;
            case 'tool':
              appendRunLogLine(paths.logPath, { t: 'tool', ts, name: event.name });
              break;
            case 'notice':
              appendRunLogLine(paths.logPath, { t: 'notice', ts, message: event.message, sessionId });
              break;
            case 'result':
              appendRunLogLine(paths.logPath, {
                t: 'result',
                ts,
                sessionId: sessionId ?? event.sessionId ?? null,
                subtype: event.subtype,
                result: event.result,
              });
              break;
            case 'error':
              appendRunLogLine(paths.logPath, { t: 'error', ts, sessionId, message: event.message });
              failed = true;
              break;
          }
          if (failed) {
            break;
          }
        }
        if (!failed) {
          appendRunLogLine(paths.logPath, { t: 'end', ts: new Date().toISOString(), sessionId });
        }
        withRunMetaLock(paths.metaPath, () => {
          const current = readRunMeta(paths.metaPath);
          if (current.ok) {
            writeRunMeta(paths.metaPath, {
              ...current.meta,
              state: failed ? 'error' : 'ended',
              ...(sessionId ? { sessionId } : {}),
            });
          }
        });
        resolveCompletion({ runId, state: failed ? 'error' : 'ended', sessionId });
      })();
      return { runId, metaPath: paths.metaPath, logPath: paths.logPath, token, completion };
    }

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

    return { db, deckA, deckB, serviceRow, store, home, starts, launchCalls, launchFixtureRun, serviceCalls, backendUrl, port: started.port };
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

  // NOT-1313: launch context per MCP session id, recorded at open so
  // startRun can launch through the service library with the session's
  // deck/workspace (the retired start_run tool used to resolve them).
  const sessionLaunch = new Map<string, { cwd: string; deckId: string }>();
  async function open(ctx: Ctx, headers: Record<string, string>) {
    rpcId += 1;
    const id = await openSession(ctx.port, rpcId, headers);
    sessionLaunch.set(id, {
      cwd: headers[AGENT_DECK_WORKSPACE_HEADER] ?? '',
      deckId: headers[AGENT_DECK_DECK_ID_HEADER] ?? ctx.deckA.id,
    });
    return { id, headers };
  }

  // NOT-1313: Deck MCP run tools are retired, so fixtures mint worker
  // runs by writing the retained run records directly and read terminal
  // state from those records instead of get_run.
  async function startRun(ctx: Ctx, session: Session, args: Record<string, unknown> = {}) {
    const before = ctx.starts.length;
    const launchCtx = sessionLaunch.get(session.id);
    const workspace = launchCtx?.cwd || ctx.store.getRuntimeSessionExecutionWorkspace(session.id) || '';
    const deckId = launchCtx?.deckId ?? ctx.deckA.id;
    const launched = ctx.launchFixtureRun({
      deckId,
      deckName: deckId === ctx.deckB.id ? ctx.deckB.name : ctx.deckA.name,
      cwd: workspace,
      client: 'codex',
      tools: args.tools === 'edit' ? 'edit' : 'readonly',
      startedBySessionId: session.id,
    });
    await vi.waitFor(() => {
      expect(ctx.starts.length).toBe(before + 1);
    });
    return { runId: launched.runId, token: ctx.starts[before].runToken as string };
  }

  async function untilTerminal(ctx: Ctx, _session: Session, runId: string) {
    for (let i = 0; i < 400; i += 1) {
      const status = collectRunStatus(runId, ctx.home);
      const metaRead = readRunMeta(runPaths(ctx.home, runId).metaPath);
      const record = metaRead.ok ? metaRead.meta : null;
      const info = status.found ? status.info : null;
      const state = info
        ? info.state === 'running' && info.lastLogTs === null
          ? 'starting'
          : info.state
        : 'died';
      if (['ended', 'error', 'died', 'canceled'].includes(state)) {
        return {
          runId,
          state,
          sessionId: info?.sessionId ?? record?.sessionId ?? null,
          effectiveProfile: record?.tools ?? null,
          denials: record?.denials ?? [],
        };
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('run did not reach a terminal state');
  }

  it('edit worker: switch_deck, exit_admin_mode, request_admin_elevation denied immediately with no pending approval; writes succeed', async () => {
    const hold = deferred();
    const release = hold.release;
    const ctx = await setup({
      steps: () => [{ event: { kind: 'text', text: 'working', sessionId: 'ses_1' }, gate: hold.promise }, ...successSteps().slice(1)],
    });
    const wt = worktree();
    const leader = await open(ctx, dealerHeaders(ctx.deckA.id, wt));
    const { runId, token } = await startRun(ctx, leader, { tools: 'edit' });
    expect(token).toMatch(/^[0-9a-f]{64}$/);

    const worker = await open(ctx, dealerHeaders(ctx.deckA.id, wt, { [AGENT_DECK_RUN_TOKEN_HEADER]: token }));
    const launchesBefore = ctx.launchCalls.length;
    const deniedCalls: Array<[string, unknown]> = [
      ['switch_deck', { target: ctx.deckB.name }],
      ['exit_admin_mode', {}],
      ['request_admin_elevation', {}],
    ];
    for (const [name, args] of deniedCalls) {
      const startedAt = Date.now();
      const denied = await call(ctx, worker, name, args);
      expect(Date.now() - startedAt).toBeLessThan(1000);
      expect(denied.isError).toBe(true);
      expect(denied.data.code).toBe('PROFILE_DENIED');
      expect(denied.data.profile).toBe('edit');
      expect(denied.data.tool).toBe(name);
      expect(typeof denied.data.reason).toBe('string');
    }
    // Nothing was opened for a human: no pending switch, no pending elevation, no launched run.
    expect(ctx.store.listPendingDeckSwitchRequests()).toEqual([]);
    expect(ctx.store.listPendingAdminChallenges()).toEqual([]);
    expect(ctx.launchCalls.length).toBe(launchesBefore);

    // The edit profile allows service writes and playbook proposals.
    const called = await call(ctx, worker, 'call_service_tool', {
      serviceId: ctx.serviceRow.id,
      toolName: 'write_widget',
      arguments: {},
    });
    expect(called.isError, JSON.stringify(called.data)).toBe(false);
    expect(ctx.serviceCalls.at(-1)).toEqual({ toolName: 'write_widget' });
    const proposed = await call(ctx, worker, 'propose_playbook_patch', {
      kind: 'create',
      new_playbook: { title: 'lesson', triggers: ['when x'] },
      rationale: 'learned from work',
    });
    expect(proposed.isError, JSON.stringify(proposed.data)).toBe(false);
    expect(proposed.data.id).toBe('pp_1');

    release();
    const finished = await untilTerminal(ctx, leader, runId);
    expect(finished.effectiveProfile).toBe('edit');
    const denials = finished.denials as Array<Record<string, unknown>>;
    expect(denials).toHaveLength(3);
    for (const [index, [name]] of deniedCalls.entries()) {
      expect(denials[index]).toMatchObject({
        source: 'agent-deck',
        kind: 'mcp_tool',
        target: name,
        profile: 'edit',
        client: 'codex',
      });
      expect(typeof denials[index].at).toBe('string');
      expect(typeof denials[index].reason).toBe('string');
    }
  });

  it('custom-log worker: the denial lands in the run record beside the custom log', async () => {
    const hold = deferred();
    const release = hold.release;
    const ctx = await setup({
      steps: () => [{ event: { kind: 'text', text: 'working', sessionId: 'ses_1' }, gate: hold.promise }, ...successSteps().slice(1)],
    });
    const wt = worktree();
    const customLog = path.join(makeDir('ad-mcp-worker-customlog-'), 'custom.jsonl');
    const before = ctx.starts.length;
    const launched = ctx.launchFixtureRun({
      deckId: ctx.deckA.id,
      deckName: ctx.deckA.name,
      client: 'codex',
      cwd: wt,
      tools: 'edit',
      logPath: customLog,
    });
    expect(launched.metaPath).toBe(path.join(path.dirname(customLog), 'meta.json'));
    await vi.waitFor(() => {
      expect(ctx.starts.length).toBe(before + 1);
    });
    const token = ctx.starts[before].runToken as string;
    expect(token).toMatch(/^[0-9a-f]{64}$/);

    const worker = await open(ctx, dealerHeaders(ctx.deckA.id, wt, { [AGENT_DECK_RUN_TOKEN_HEADER]: token }));
    const denied = await call(ctx, worker, 'switch_deck', { target: ctx.deckB.name });
    expect(denied.isError).toBe(true);
    expect(denied.data).toMatchObject({ code: 'PROFILE_DENIED', profile: 'edit', tool: 'switch_deck' });
    expect(ctx.store.listPendingDeckSwitchRequests()).toEqual([]);

    // The denial reached the run's real record — and no ghost record
    // appeared at the default location.
    const meta = JSON.parse(fs.readFileSync(launched.metaPath, 'utf8')) as {
      denials?: Array<Record<string, unknown>>;
    };
    expect(meta.denials?.map((denial) => denial.target)).toEqual(['switch_deck']);
    expect(meta.denials?.[0]).toMatchObject({
      source: 'agent-deck',
      kind: 'mcp_tool',
      profile: 'edit',
      client: 'codex',
    });
    expect(fs.existsSync(path.join(ctx.home, 'runs', launched.runId))).toBe(false);

    release();
    const finished = await launched.completion;
    expect(finished.state).toBe('ended');
  });

  it('readonly worker: propose_playbook_patch and non-readOnlyHint call_service_tool denied; readOnlyHint call allowed', async () => {
    const hold = deferred();
    const release = hold.release;
    const ctx = await setup({
      steps: () => [{ event: { kind: 'text', text: 'working', sessionId: 'ses_1' }, gate: hold.promise }, ...successSteps().slice(1)],
    });
    const wt = worktree();
    const leader = await open(ctx, dealerHeaders(ctx.deckA.id, wt));
    const { runId, token } = await startRun(ctx, leader, { tools: 'readonly' });
    const worker = await open(ctx, dealerHeaders(ctx.deckA.id, wt, { [AGENT_DECK_RUN_TOKEN_HEADER]: token }));

    const proposed = await call(ctx, worker, 'propose_playbook_patch', {
      kind: 'create',
      new_playbook: { title: 'lesson', triggers: ['when x'] },
      rationale: 'learned from work',
    });
    expect(proposed.isError).toBe(true);
    expect(proposed.data).toMatchObject({ code: 'PROFILE_DENIED', profile: 'readonly', tool: 'propose_playbook_patch' });

    const write = await call(ctx, worker, 'call_service_tool', {
      serviceId: ctx.serviceRow.id,
      toolName: 'write_widget',
      arguments: {},
    });
    expect(write.isError).toBe(true);
    expect(write.data).toMatchObject({ code: 'PROFILE_DENIED', profile: 'readonly', tool: 'call_service_tool' });
    expect(ctx.serviceCalls).toEqual([]);

    const unknown = await call(ctx, worker, 'call_service_tool', {
      serviceId: ctx.serviceRow.id,
      toolName: 'no_such_tool',
      arguments: {},
    });
    expect(unknown.isError).toBe(true);
    expect(unknown.data.code).toBe('PROFILE_DENIED');

    const read = await call(ctx, worker, 'call_service_tool', {
      serviceId: ctx.serviceRow.id,
      toolName: 'list_widgets',
      arguments: {},
    });
    expect(read.isError, JSON.stringify(read.data)).toBe(false);
    expect(ctx.serviceCalls).toEqual([{ toolName: 'list_widgets' }]);

    release();
    const finished = await untilTerminal(ctx, leader, runId);
    expect(finished.effectiveProfile).toBe('readonly');
    const denials = finished.denials as Array<Record<string, unknown>>;
    expect(denials.map((denial) => denial.target)).toEqual([
      'propose_playbook_patch',
      'call_service_tool',
      'call_service_tool',
    ]);
    for (const denial of denials) {
      expect(denial).toMatchObject({ source: 'agent-deck', kind: 'mcp_tool', profile: 'readonly' });
    }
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

  it('invalid and expired worker credentials are rejected', async () => {
    const ctx = await setup();
    const wt = worktree();
    const leader = await open(ctx, dealerHeaders(ctx.deckA.id, wt));
    const { runId, token } = await startRun(ctx, leader, { tools: 'edit' });
    await untilTerminal(ctx, leader, runId);

    // Malformed and unknown tokens: invalid.
    for (const bad of ['not-a-token', '0'.repeat(64)]) {
      rpcId += 1;
      const init = await postInitialize(ctx.port, rpcId, 'vitest', dealerHeaders(ctx.deckA.id, wt, { [AGENT_DECK_RUN_TOKEN_HEADER]: bad }));
      expect(init.status).toBe(401);
      expect(init.headers.get('mcp-session-id')).toBeNull();
      const body = (await init.json()) as { error?: { message?: string } };
      expect(body.error?.message).toContain('RUN_TOKEN_INVALID');
    }

    // The finished run's token: expired.
    rpcId += 1;
    const expired = await postInitialize(ctx.port, rpcId, 'vitest', dealerHeaders(ctx.deckA.id, wt, { [AGENT_DECK_RUN_TOKEN_HEADER]: token }));
    expect(expired.status).toBe(401);
    const expiredBody = (await expired.json()) as { error?: { message?: string } };
    expect(expiredBody.error?.message).toContain('RUN_TOKEN_EXPIRED');
  });

  it('worker identity is bound to the transport: it cannot be dropped or replaced', async () => {
    const holdA = deferred();
    const holdB = deferred();
    let gate = holdA.promise;
    const ctx = await setup({
      steps: () => [{ event: { kind: 'text', text: 'working', sessionId: 'ses_1' }, gate }, ...successSteps().slice(1)],
    });
    const wt = worktree();
    const leader = await open(ctx, dealerHeaders(ctx.deckA.id, wt));
    const first = await startRun(ctx, leader, { tools: 'edit' });
    gate = holdB.promise;
    const second = await startRun(ctx, leader, { tools: 'readonly' });

    const worker = await open(ctx, dealerHeaders(ctx.deckA.id, wt, { [AGENT_DECK_RUN_TOKEN_HEADER]: first.token }));

    // Omitting the header cannot drop the identity.
    const noHeader = await call(ctx, worker, 'switch_deck', { target: ctx.deckB.name }, dealerHeaders(ctx.deckA.id, wt));
    expect(noHeader.isError).toBe(true);
    expect(noHeader.data).toMatchObject({ code: 'PROFILE_DENIED', profile: 'edit' });

    // Presenting another run's token cannot replace it.
    const swapped = await call(
      ctx,
      worker,
      'switch_deck',
      { target: ctx.deckB.name },
      dealerHeaders(ctx.deckA.id, wt, { [AGENT_DECK_RUN_TOKEN_HEADER]: second.token }),
    );
    expect(swapped.isError).toBe(true);
    expect(swapped.data).toMatchObject({ code: 'PROFILE_DENIED', profile: 'edit' });

    // Both denials landed on the first run; the second run is untouched.
    holdA.release();
    holdB.release();
    const firstFinished = await untilTerminal(ctx, leader, first.runId);
    expect((firstFinished.denials as unknown[])).toHaveLength(2);
    const secondFinished = await untilTerminal(ctx, leader, second.runId);
    expect(secondFinished.effectiveProfile).toBe('readonly');
    expect(secondFinished.denials).toEqual([]);
  });

  it('worker identity is preserved on reconnect: a fresh session with the same token keeps enforcing the same run (NOT-672)', async () => {
    const hold = deferred();
    const release = hold.release;
    const ctx = await setup({
      steps: () => [{ event: { kind: 'text', text: 'working', sessionId: 'ses_1' }, gate: hold.promise }, ...successSteps().slice(1)],
    });
    const wt = worktree();
    const leader = await open(ctx, dealerHeaders(ctx.deckA.id, wt));
    const { runId, token } = await startRun(ctx, leader, { tools: 'readonly' });

    const first = await open(ctx, dealerHeaders(ctx.deckA.id, wt, { [AGENT_DECK_RUN_TOKEN_HEADER]: token }));
    const denied = await call(ctx, first, 'switch_deck', { target: ctx.deckB.name });
    expect(denied.isError).toBe(true);
    expect(denied.data).toMatchObject({ code: 'PROFILE_DENIED', profile: 'readonly', tool: 'switch_deck' });

    // The transport drops; the client initializes fresh with the same
    // static headers (worker token included). The new session adopts the
    // same run's identity and keeps enforcing its profile.
    const reconnected = await open(ctx, dealerHeaders(ctx.deckA.id, wt, { [AGENT_DECK_RUN_TOKEN_HEADER]: token }));
    expect(reconnected.id).not.toBe(first.id);
    const again = await call(ctx, reconnected, 'bind_workspace', { workspaceRoot: wt, deckId: ctx.deckA.id });
    expect(again.isError).toBe(true);
    expect(again.data).toMatchObject({ code: 'PROFILE_DENIED', profile: 'readonly', tool: 'bind_workspace' });

    // Reads keep working on the reconnected session.
    const read = await call(ctx, reconnected, 'get_session_context', {});
    expect(read.isError, JSON.stringify(read.data)).toBe(false);

    // Both denials — before and after the reconnect — landed on the run.
    release();
    const finished = await untilTerminal(ctx, leader, runId);
    expect(finished.effectiveProfile).toBe('readonly');
    expect((finished.denials as Array<Record<string, unknown>>).map((denial) => denial.target)).toEqual([
      'switch_deck',
      'bind_workspace',
    ]);
  });

  it('a worker session bound through the folder fallback is still enforced', async () => {
    const hold = deferred();
    const release = hold.release;
    const ctx = await setup({
      steps: () => [{ event: { kind: 'text', text: 'working', sessionId: 'ses_1' }, gate: hold.promise }, ...successSteps().slice(1)],
    });
    const wt = worktree();
    fs.mkdirSync(path.join(wt, '.agent-deck'), { recursive: true });
    fs.writeFileSync(
      path.join(wt, '.agent-deck', 'use.json'),
      JSON.stringify({ version: 3, deckId: ctx.deckA.id, deckName: ctx.deckA.name }),
    );
    const leader = await open(ctx, dealerHeaders(ctx.deckA.id, wt));
    const { runId, token } = await startRun(ctx, leader, { tools: 'edit' });

    // No deck header: the session binds from the folder assignment, but the
    // worker identity still applies.
    const worker = await open(ctx, {
      [AGENT_DECK_WORKSPACE_HEADER]: wt,
      [AGENT_DECK_RUN_TOKEN_HEADER]: token,
    });
    const denied = await call(ctx, worker, 'switch_deck', { target: ctx.deckB.name });
    expect(denied.isError).toBe(true);
    expect(denied.data).toMatchObject({ code: 'PROFILE_DENIED', profile: 'edit', tool: 'switch_deck' });
    expect(ctx.store.listPendingDeckSwitchRequests()).toEqual([]);

    release();
    const finished = await untilTerminal(ctx, leader, runId);
    expect(finished.denials).toHaveLength(1);
  });

  // NOT-1313: the client-denial-event recording test retired with the
  // spawn adapters/service that converted adapter denial events into
  // run-record denials; server-side (agent-deck) denials remain covered
  // by the tests above.

  it('the run token never appears in plain text in run records or logs', async () => {
    const ctx = await setup();
    const wt = worktree();
    const leader = await open(ctx, dealerHeaders(ctx.deckA.id, wt));
    const { runId, token } = await startRun(ctx, leader, { tools: 'edit' });
    const finished = await untilTerminal(ctx, leader, runId);

    expect(JSON.stringify(finished)).not.toContain(token);
    const dir = path.join(ctx.home, 'runs', runId);
    for (const file of fs.readdirSync(dir)) {
      expect(fs.readFileSync(path.join(dir, file), 'utf8')).not.toContain(token);
    }
    const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')) as { runTokenHash?: string };
    expect(meta.runTokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(meta.runTokenHash).not.toBe(token);
  });

  it('readonly worker: switch_deck and bind_workspace denied with no side effects', async () => {
    const hold = deferred();
    const release = hold.release;
    const ctx = await setup({
      steps: () => [{ event: { kind: 'text', text: 'working', sessionId: 'ses_1' }, gate: hold.promise }, ...successSteps().slice(1)],
    });
    const wt = worktree();
    const leader = await open(ctx, dealerHeaders(ctx.deckA.id, wt));
    const { runId, token } = await startRun(ctx, leader, { tools: 'readonly' });
    const worker = await open(ctx, dealerHeaders(ctx.deckA.id, wt, { [AGENT_DECK_RUN_TOKEN_HEADER]: token }));

    const canceled = await call(ctx, worker, 'switch_deck', { target: ctx.deckB.name });
    expect(canceled.isError).toBe(true);
    expect(canceled.data).toMatchObject({ code: 'PROFILE_DENIED', profile: 'readonly', tool: 'switch_deck' });

    const bound = await call(ctx, worker, 'bind_workspace', { workspaceRoot: wt, deckId: ctx.deckA.id });
    expect(bound.isError).toBe(true);
    expect(bound.data).toMatchObject({ code: 'PROFILE_DENIED', profile: 'readonly', tool: 'bind_workspace' });

    // The denied switch changed nothing: the run still ends on its own.
    release();
    const finished = await untilTerminal(ctx, leader, runId);
    expect(finished.state).toBe('ended');
    expect((finished.denials as Array<Record<string, unknown>>).map((denial) => denial.target)).toEqual([
      'switch_deck',
      'bind_workspace',
    ]);
  });

  it('edit worker on an unassigned session: request_deck_assignment denied, bootstrap reads untouched', async () => {
    const hold = deferred();
    const release = hold.release;
    const ctx = await setup({
      steps: () => [{ event: { kind: 'text', text: 'working', sessionId: 'ses_1' }, gate: hold.promise }, ...successSteps().slice(1)],
    });
    const wt = worktree();
    const leader = await open(ctx, dealerHeaders(ctx.deckA.id, wt));
    const { runId, token } = await startRun(ctx, leader, { tools: 'edit' });

    // No deck or workspace header: the session lands unassigned, but the
    // worker identity still applies. Initialize directly without the
    // trusted-session wait: unassigned sessions register no get_bound_deck
    // (only the bootstrap reads), so the wait's poll would fail — the same
    // reason the core suite opens unassigned sessions via postInitialize.
    // Worker identity adopts synchronously at initialize, so no wait is
    // needed before the first tool call.
    rpcId += 1;
    const workerInit = await postInitialize(ctx.port, rpcId, 'vitest', { [AGENT_DECK_RUN_TOKEN_HEADER]: token });
    expect(workerInit.status).toBe(200);
    const workerId = workerInit.headers.get('mcp-session-id');
    expect(workerId).toBeTruthy();
    await workerInit.arrayBuffer();
    const worker = { id: workerId as string, headers: { [AGENT_DECK_RUN_TOKEN_HEADER]: token } };
    const requested = await call(ctx, worker, 'request_deck_assignment', { workspace: wt });
    expect(requested.isError).toBe(true);
    expect(requested.data).toMatchObject({ code: 'PROFILE_DENIED', profile: 'edit', tool: 'request_deck_assignment' });

    const context = await call(ctx, worker, 'get_session_context', {});
    expect(context.data.code).not.toBe('PROFILE_DENIED');

    release();
    const finished = await untilTerminal(ctx, leader, runId);
    expect((finished.denials as Array<Record<string, unknown>>).map((denial) => denial.target)).toEqual([
      'request_deck_assignment',
    ]);
  });

  it('leaders still bind into a live-run workspace (no hold); workers learn no runtime session id', async () => {
    const hold = deferred();
    const release = hold.release;
    const ctx = await setup({
      steps: () => [{ event: { kind: 'text', text: 'working', sessionId: 'ses_1' }, gate: hold.promise }, ...successSteps().slice(1)],
    });
    const wt = worktree();
    const leader = await open(ctx, dealerHeaders(ctx.deckA.id, wt));
    const { runId, token } = await startRun(ctx, leader, { tools: 'edit' });

    // Leader/owner sessions are unchanged: a tokenless session may bind into a live-run workspace.
    const outsider = await open(ctx, dealerHeaders(ctx.deckA.id, worktree()));
    const moved = await call(ctx, outsider, 'bind_workspace', { workspaceRoot: wt, deckId: ctx.deckA.id });
    expect(moved.isError, JSON.stringify(moved.data)).toBe(false);
    expect(typeof moved.data.runtime_session_id).toBe('string');
    const fresh = await open(ctx, dealerHeaders(ctx.deckA.id, wt));
    const freshBinding = await call(ctx, fresh, 'get_session_binding', {});
    expect(freshBinding.isError, JSON.stringify(freshBinding.data)).toBe(false);

    // The leader session bound before the run re-binds the same workspace and deck.
    const rebind = await call(ctx, leader, 'bind_workspace', { workspaceRoot: wt, deckId: ctx.deckA.id });
    expect(rebind.isError, JSON.stringify(rebind.data)).toBe(false);
    expect(typeof rebind.data.runtime_session_id).toBe('string');

    // The edit worker may bind, but learns no backend session credential.
    const worker = await open(ctx, dealerHeaders(ctx.deckA.id, wt, { [AGENT_DECK_RUN_TOKEN_HEADER]: token }));
    const workerBind = await call(ctx, worker, 'bind_workspace', { workspaceRoot: wt, deckId: ctx.deckA.id });
    expect(workerBind.isError, JSON.stringify(workerBind.data)).toBe(false);
    expect(workerBind.data).not.toHaveProperty('runtime_session_id');

    release();
    await untilTerminal(ctx, leader, runId);
  });

  it('switch_deck from a worker creates no approval the dashboard could act on', async () => {
    const hold = deferred();
    const release = hold.release;
    const ctx = await setup({
      steps: () => [{ event: { kind: 'text', text: 'working', sessionId: 'ses_1' }, gate: hold.promise }, ...successSteps().slice(1)],
    });
    const wt = worktree();
    const leader = await open(ctx, dealerHeaders(ctx.deckA.id, wt));
    const { token } = await startRun(ctx, leader, { tools: 'edit' });
    const worker = await open(ctx, dealerHeaders(ctx.deckA.id, wt, { [AGENT_DECK_RUN_TOKEN_HEADER]: token }));
    await call(ctx, worker, 'switch_deck', { target: ctx.deckB.name });

    // The dashboard resolve endpoint has nothing to resolve for this session.
    const runtimeSessionId = ctx.store.findActiveRuntimeSessionByMcpSessionId(worker.id)?.sessionId;
    const resolve = await fetch(`${ctx.backendUrl}/api/trusted-session/deck-switch/no-such-request/resolve`, {
      method: 'POST',
      headers: { ...dashboardAuthHeaders(ctx.store), 'Content-Type': 'application/json' },
      body: JSON.stringify({ runtimeSessionId, decision: 'session' }),
    });
    expect(resolve.status).toBe(404);
    expect(ctx.store.listPendingDeckSwitchRequests()).toEqual([]);
    release();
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
    await expectInitDenied({ [AGENT_DECK_RUN_TOKEN_HEADER]: '0'.repeat(64) }, 401); // run-token-only, no bearer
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
    await expectWorkerToolDenied('run_with_credentials', {});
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
      'start_run',
      'request_deck_assignment',
      'run_with_credentials',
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
      port: 3002,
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
      port: 3002,
    });
    expect(resolveMcpWorkerListenerConfig({ [MCP_WORKER_HOST_ENV_VAR]: 'fd7a:115c:a1e0::1' })).toEqual({
      host: 'fd7a:115c:a1e0::1',
      port: 3002,
    });
    expect(
      resolveMcpWorkerListenerConfig({ [MCP_WORKER_HOST_ENV_VAR]: 'worker.tailnet.ts.net' }),
    ).toEqual({ host: 'worker.tailnet.ts.net', port: 3002 });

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
