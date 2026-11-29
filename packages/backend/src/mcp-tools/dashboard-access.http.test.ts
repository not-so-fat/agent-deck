/**
 * `create_dashboard_access_url` over real MCP + HTTP (TCP; runs in CI).
 *
 * An eligible local session mints a complete URL whose opaque nonce
 * establishes exactly one dashboard session through the existing
 * redemption route. Origin precedence, forwarded-header immunity, and
 * the disabled/hosted/grant/worker/unassigned denials run over real
 * sessions. The listen-free `dashboard-access.client.test.ts` twin proves
 * the same tool through a real SDK client pair, plus expiry and
 * trusted-writer endpoint protection.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  AGENT_DECK_DECK_ID_HEADER,
  AGENT_DECK_RUN_TOKEN_HEADER,
  AGENT_DECK_WORKSPACE_HEADER,
  generateId,
} from '@agent-deck/shared';

import { hashRunToken, mintRunToken, runPaths, writeRunTokenPointer } from '../agent-run/records';
import { ClientGrantStore } from '../auth/client-grants';
import { dashboardAuthHeaders } from '../test/auth-fixtures';
import type { AgentDeckMCPServer } from '../mcp-server';
import { DatabaseManager } from '../models/database';
import { registerCredentialRoutes } from '../routes/credentials';
import { registerDeckRoutes } from '../routes/decks';
import { registerPlaybookRoutes } from '../routes/playbooks';
import { registerScopeRoutes } from '../routes/scope';
import { registerServiceRoutes } from '../routes/services';
import { registerDashboardAuthRoutes, registerTrustedSessionRoutes } from '../routes/trusted-session';
import { LiveDisplayRegistry } from '../scope/live-display-registry';
import { registerHttpPolicyHook } from '../trusted-session/policy-hook';
import { TrustedSessionStore } from '../trusted-session/store';
import type { ServiceManager } from '../services/service-manager';
import { CREATE_DASHBOARD_ACCESS_URL_TOOL } from './dashboard-access';
import {
  MCP_ACCEPT,
  callToolMcpResult,
  listTools,
  openSession,
  postInitialize,
  startMcpServer,
} from './test-harness';

const ENV_KEYS = [
  'AGENT_DECK_MCP_SKIP_DECK_HEADER',
  'AGENT_DECK_MCP_SKIP_ADMIN_CHECK',
  'AGENT_DECK_STUB_SYNC',
  'AGENT_DECK_WORKSPACE',
  'AGENT_DECK_MCP_DASHBOARD_ACCESS',
  'AGENT_DECK_ADMIN_SECRET',
  'AGENT_DECK_PUBLIC_URL',
  'AGENT_DECK_DASHBOARD_URL',
  'AGENT_DECK_UI_DIST',
  'HOST',
  'PORT',
  'AGENT_DECK_HOSTED_MODE',
  'AGENT_DECK_MCP_REQUIRE_BEARER',
  'AGENT_DECK_HOME',
] as const;

const TEST_ADMIN_SECRET = `http-admin-secret-${'1'.repeat(45)}`;

describe('dashboard access links over MCP', () => {
  const servers: Array<Awaited<ReturnType<typeof Fastify>>> = [];
  let mcpServer: AgentDeckMCPServer | undefined;
  const savedEnv: Record<string, string | undefined> = {};
  const tmpDirs: string[] = [];

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    process.env.AGENT_DECK_MCP_SKIP_DECK_HEADER = '0';
    process.env.AGENT_DECK_MCP_SKIP_ADMIN_CHECK = '0';
    process.env.AGENT_DECK_STUB_SYNC = 'off';
    // One server-side credential for both processes (same test process).
    process.env.AGENT_DECK_ADMIN_SECRET = TEST_ADMIN_SECRET;
  });

  afterEach(async () => {
    if (mcpServer) {
      await mcpServer.stop();
      mcpServer = undefined;
    }
    while (servers.length) {
      await servers.pop()?.close();
    }
    for (const key of ENV_KEYS) {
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

  function makeTmpDir(prefix: string): string {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    tmpDirs.push(dir);
    return dir;
  }

  async function buildListeningBackend() {
    const db = new DatabaseManager(':memory:');
    const deck = await db.createDeck({ name: 'alpha' });
    const store = new TrustedSessionStore(db.getSqliteDatabase());

    const fastify = Fastify();
    fastify.decorate('db', db);
    fastify.decorate('trustedSessionStore', store);
    fastify.decorate('liveDisplayRegistry', new LiveDisplayRegistry());
    fastify.decorate('serviceManager', {
      discoverServiceTools: async () => [{ name: 'ping', description: 'Ping' }],
      callServiceTool: async () => ({ success: true, result: { ok: true } }),
      getAllServices: async () => [],
      getService: async () => null,
      updateToolSettings: async () => null,
    } as unknown as ServiceManager);
    fastify.decorate('credentialManager', {
      get: async (id: string) => ({ id, name: 'key', type: 'api_key' }),
      listForDeck: async () => [],
      isCredentialOnDeck: async () => false,
      applySecretStatus: async (credentials: unknown[]) => credentials,
    });
    fastify.decorate('playbookManager', {
      getWithDependencies: async () => null,
      listSummariesForDeck: async () => [],
      listForDeck: async () => [],
      isPlaybookOnDeck: async () => false,
      createWithDependencies: async () => ({
        id: generateId(),
        title: 'pb',
        body: 'body',
        triggers: ['t'],
      }),
      updateWithDependencies: async () => null,
      delete: async () => true,
    });
    fastify.decorate('patchManager', {
      listOpenPatchSummaries: async () => [],
      snapshotVersion: async () => {},
    });
    fastify.decorate('broadcastServiceUpdate', () => {});
    fastify.decorate('storeWriter', { writeDeck: async () => {} });

    registerHttpPolicyHook(fastify);
    await fastify.register(registerServiceRoutes, { prefix: '/api/services' });
    await fastify.register(registerPlaybookRoutes, { prefix: '/api/playbooks' });
    await fastify.register(registerCredentialRoutes, { prefix: '/api/credentials' });
    await fastify.register(registerDeckRoutes, {
      prefix: '/api/decks',
      storeWriter: { writeDeck: async () => {} },
    });
    await fastify.register(registerTrustedSessionRoutes, { prefix: '/api/trusted-session' });
    await fastify.register(registerScopeRoutes, { prefix: '/api/scope' });
    await fastify.register(registerDashboardAuthRoutes, { prefix: '/api/dashboard-auth' });
    await fastify.listen({ port: 0, host: '127.0.0.1' });
    servers.push(fastify);

    const address = fastify.server.address();
    const backendPort =
      typeof address === 'object' && address && 'port' in address ? address.port : 0;
    return { backendUrl: `http://127.0.0.1:${backendPort}`, db, deck, store };
  }

  function optIn() {
    process.env.AGENT_DECK_MCP_DASHBOARD_ACCESS = '1';
  }

  function readNonce(url: string): string {
    const nonce = new URL(url).searchParams.get('bootstrap');
    expect(nonce, `bootstrap nonce in ${url}`).toBeTruthy();
    return nonce!;
  }

  it('tools/list describes when to use the tool and shows its no-argument schema', async () => {
    optIn();
    const { backendUrl, deck } = await buildListeningBackend();
    const started = await startMcpServer(backendUrl, 'standard');
    mcpServer = started.server;

    const headers = { [AGENT_DECK_DECK_ID_HEADER]: deck.id };
    const sessionId = await openSession(started.port, 1, headers);
    const tools = await listTools(started.port, sessionId, 2, headers);
    const tool = tools.find((entry) => entry.name === CREATE_DASHBOARD_ACCESS_URL_TOOL) as
      | { name: string; description?: string; inputSchema?: { properties?: object; required?: string[] } }
      | undefined;
    expect(tool, 'tool is discoverable').toBeDefined();
    expect(tool!.description ?? '').toMatch(/dashboard/i);
    expect(tool!.description ?? '').toMatch(/owner/i);
    expect(Object.keys(tool!.inputSchema?.properties ?? {})).toEqual([]);
    expect(tool!.inputSchema?.required ?? []).toEqual([]);
  });

  it('an eligible call returns a complete prefixed URL whose nonce redeems exactly once', async () => {
    // End-to-end prefix proof: the configured mount is preserved in the
    // minted link and the nonce still redeems through the existing route
    // (the mount-aware dashboard serves the prefixed path — see
    // apps/agent-deck/src/App.test.tsx).
    optIn();
    process.env.AGENT_DECK_PUBLIC_URL = 'https://deck.example.test/app/';
    const { backendUrl, db, deck } = await buildListeningBackend();
    const started = await startMcpServer(backendUrl, 'standard');
    mcpServer = started.server;

    const headers = { [AGENT_DECK_DECK_ID_HEADER]: deck.id };
    const sessionId = await openSession(started.port, 1, headers);
    const minted = await callToolMcpResult(
      started.port,
      sessionId,
      CREATE_DASHBOARD_ACCESS_URL_TOOL,
      {},
      2,
      headers,
    );
    expect(minted.isError, JSON.stringify(minted.data)).toBe(false);
    expect(minted.data.url).toMatch(/^https:\/\/deck\.example\.test\/app\/\?bootstrap=/);
    expect(minted.data).toMatchObject({ oneTime: true, expiresInMs: 120000 });
    expect(String(minted.data.instructions ?? '')).toMatch(/promptly/i);
    expect(String(minted.data.instructions ?? '')).toMatch(/2 minutes/);
    const serialized = JSON.stringify(minted.data);
    expect(serialized).not.toContain(TEST_ADMIN_SECRET);
    expect(serialized).not.toContain('agent_deck_dashboard=');

    // The minted nonce establishes one dashboard session through the
    // existing redemption route.
    const nonce = readNonce(String(minted.data.url));
    const exchange = await fetch(`${backendUrl}/api/dashboard-auth/bootstrap/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nonce }),
    });
    expect(exchange.status).toBe(200);
    const cookie = exchange.headers.get('set-cookie') ?? '';
    expect(cookie).toContain('agent_deck_dashboard=');
    expect(cookie).toContain('HttpOnly');
    const token = decodeURIComponent(cookie.match(/agent_deck_dashboard=([^;]+)/)?.[1] ?? '');
    expect(token).toBeTruthy();
    const reopened = new TrustedSessionStore(db.getSqliteDatabase());
    expect(reopened.validateAndTouchDashboardSession(token)).toBe(true);

    // Replay is rejected: the nonce is single-use.
    const replay = await fetch(`${backendUrl}/api/dashboard-auth/bootstrap/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nonce }),
    });
    expect(replay.status).toBe(410);
  });

  it('resolves public, then configured, then local origins; headers cannot change the destination', async () => {
    optIn();
    const { backendUrl, deck } = await buildListeningBackend();
    const started = await startMcpServer(backendUrl, 'standard');
    mcpServer = started.server;

    const headers = { [AGENT_DECK_DECK_ID_HEADER]: deck.id };
    const sessionId = await openSession(started.port, 1, headers);
    let rpcId = 2;
    const mintUrl = async (extraHeaders?: Record<string, string>) => {
      const result = await callToolMcpResult(
        started.port,
        sessionId,
        CREATE_DASHBOARD_ACCESS_URL_TOOL,
        {},
        rpcId++,
        { ...headers, ...extraHeaders },
      );
      expect(result.isError, JSON.stringify(result.data)).toBe(false);
      return String(result.data.url);
    };

    process.env.AGENT_DECK_PUBLIC_URL = 'https://deck.example.test/app/';
    process.env.AGENT_DECK_DASHBOARD_URL = 'http://127.0.0.1:1111/dash/';
    expect(await mintUrl()).toMatch(/^https:\/\/deck\.example\.test\/app\/\?bootstrap=/);

    // Forwarded headers from the caller are ignored: the trusted public
    // base still wins.
    expect(
      await mintUrl({ 'x-forwarded-host': 'evil.example', 'x-forwarded-proto': 'https' }),
    ).toMatch(/^https:\/\/deck\.example\.test\/app\/\?bootstrap=/);

    delete process.env.AGENT_DECK_PUBLIC_URL;
    expect(await mintUrl()).toMatch(/^http:\/\/127\.0\.0\.1:1111\/dash\/\?bootstrap=/);

    delete process.env.AGENT_DECK_DASHBOARD_URL;
    expect(await mintUrl()).toMatch(/^http:\/\/localhost:3000\/\?bootstrap=/);
  });

  it('denies the call while the opt-in is off', async () => {
    const { backendUrl, deck } = await buildListeningBackend();
    const started = await startMcpServer(backendUrl, 'standard');
    mcpServer = started.server;

    const headers = { [AGENT_DECK_DECK_ID_HEADER]: deck.id };
    const sessionId = await openSession(started.port, 1, headers);
    const denied = await callToolMcpResult(
      started.port,
      sessionId,
      CREATE_DASHBOARD_ACCESS_URL_TOOL,
      {},
      2,
      headers,
    );
    expect(denied.isError).toBe(true);
    expect(JSON.stringify(denied.data)).toMatch(/disabled.*AGENT_DECK_MCP_DASHBOARD_ACCESS=1/);
  });

  it('denies hosted deployments even with the opt-in', async () => {
    optIn();
    process.env.AGENT_DECK_HOSTED_MODE = '1';
    const { backendUrl, deck } = await buildListeningBackend();
    const started = await startMcpServer(backendUrl, 'standard');
    mcpServer = started.server;

    const headers = { [AGENT_DECK_DECK_ID_HEADER]: deck.id };
    const sessionId = await openSession(started.port, 1, headers);
    const denied = await callToolMcpResult(
      started.port,
      sessionId,
      CREATE_DASHBOARD_ACCESS_URL_TOOL,
      {},
      2,
      headers,
    );
    expect(denied.isError).toBe(true);
    expect(JSON.stringify(denied.data)).toMatch(/hosted mode/i);
  });

  it('denies remote-grant sessions: a valid bearer is not owner proof', async () => {
    optIn();
    const { backendUrl, db, deck } = await buildListeningBackend();
    const grantStore = new ClientGrantStore(db.getSqliteDatabase());
    const issued = grantStore.issueGrant({ label: 'dashboard-access-test', defaultDeck: deck.id });
    const started = await startMcpServer(backendUrl, 'standard', { grantStore, auditStore: null });
    mcpServer = started.server;

    const headers = { authorization: `Bearer ${issued.token}` };
    const sessionId = await openSession(started.port, 1, headers);
    const denied = await callToolMcpResult(
      started.port,
      sessionId,
      CREATE_DASHBOARD_ACCESS_URL_TOOL,
      {},
      2,
      headers,
    );
    expect(denied.isError).toBe(true);
    expect(JSON.stringify(denied.data)).toMatch(/grant/i);
  });

  it('denies bearer-required MCP even with a valid grant bearer', async () => {
    optIn();
    process.env.AGENT_DECK_MCP_REQUIRE_BEARER = '1';
    const { backendUrl, db, deck } = await buildListeningBackend();
    const grantStore = new ClientGrantStore(db.getSqliteDatabase());
    const issued = grantStore.issueGrant({ label: 'hosted-test', defaultDeck: deck.id });
    const started = await startMcpServer(backendUrl, 'standard', { grantStore, auditStore: null });
    mcpServer = started.server;

    const headers = { authorization: `Bearer ${issued.token}` };
    const sessionId = await openSession(started.port, 1, headers);
    const denied = await callToolMcpResult(
      started.port,
      sessionId,
      CREATE_DASHBOARD_ACCESS_URL_TOOL,
      {},
      2,
      headers,
    );
    expect(denied.isError).toBe(true);
    expect(JSON.stringify(denied.data)).toMatch(/hosted mode/i);
  });

  it('denies worker sessions through the profile gate', async () => {
    optIn();
    const { backendUrl, deck } = await buildListeningBackend();
    const home = makeTmpDir('agent-deck-dashboard-worker-home-');
    const workspace = makeTmpDir('agent-deck-dashboard-worker-wt-');
    const token = mintRunToken();
    const runId = 'run-dashboard-access-denial';
    const { dir, metaPath } = runPaths(home, runId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      metaPath,
      `${JSON.stringify({
        runId,
        deck: deck.id,
        client: 'claude',
        tools: 'readonly',
        cwd: workspace,
        pid: process.pid,
        startedAt: new Date().toISOString(),
        state: 'running',
        runTokenHash: hashRunToken(token),
      })}\n`,
      'utf8',
    );
    writeRunTokenPointer(home, hashRunToken(token), runId, metaPath);

    const started = await startMcpServer(backendUrl, 'standard', { homeDir: home });
    mcpServer = started.server;

    const headers = {
      [AGENT_DECK_DECK_ID_HEADER]: deck.id,
      [AGENT_DECK_WORKSPACE_HEADER]: workspace,
      [AGENT_DECK_RUN_TOKEN_HEADER]: token,
    };
    const sessionId = await openSession(started.port, 1, headers);
    const denied = await callToolMcpResult(
      started.port,
      sessionId,
      CREATE_DASHBOARD_ACCESS_URL_TOOL,
      {},
      2,
      headers,
    );
    expect(denied.isError).toBe(true);
    expect(denied.data).toMatchObject({ code: 'PROFILE_DENIED', tool: CREATE_DASHBOARD_ACCESS_URL_TOOL });
  });

  it('denies a revoked assignment-bound session whose binding still names the lease', async () => {
    optIn();
    process.env.AGENT_DECK_HOME = makeTmpDir('agent-deck-dashboard-assignment-home-');
    const { backendUrl, deck, store } = await buildListeningBackend();
    const started = await startMcpServer(backendUrl, 'standard');
    mcpServer = started.server;

    const workspace = makeTmpDir('agent-deck-dashboard-assignment-ws-');
    const init = await postInitialize(started.port, 1);
    expect(init.status).toBe(200);
    const sessionId = init.headers.get('mcp-session-id');
    expect(sessionId).toBeTruthy();

    const requested = await callToolMcpResult(
      started.port,
      sessionId!,
      'request_deck_assignment',
      { workspace },
      2,
    );
    expect(requested.isError).toBe(false);
    const resolve = await fetch(
      `${backendUrl}/api/trusted-session/deck-assignment/${requested.data.requestId}/resolve`,
      {
        method: 'POST',
        headers: {
          ...dashboardAuthHeaders(store),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ deckId: deck.id, decision: 'session' }),
      },
    );
    expect(resolve.status).toBe(200);

    // The live, human-approved assignment session mints.
    const minted = await callToolMcpResult(
      started.port,
      sessionId!,
      CREATE_DASHBOARD_ACCESS_URL_TOOL,
      {},
      3,
    );
    expect(minted.isError, JSON.stringify(minted.data)).toBe(false);

    // Revoke the lease: the MCP binding still names it and assignment
    // follow-ups swallow the transport refresh failure, so the tool's
    // own live refresh is the denial point.
    const runtime = store.findLatestRuntimeSessionByMcpSessionId(sessionId!);
    expect(runtime).toBeTruthy();
    store.revokeRuntimeSession(runtime!.sessionId);

    const denied = await callToolMcpResult(
      started.port,
      sessionId!,
      CREATE_DASHBOARD_ACCESS_URL_TOOL,
      {},
      4,
    );
    expect(denied.isError).toBe(true);
    expect(JSON.stringify(denied.data)).toMatch(/live session/);
  });

  it('hides the tool from unassigned sessions and denies direct calls', async () => {
    optIn();
    process.env.AGENT_DECK_HOME = makeTmpDir('agent-deck-dashboard-no-default-');
    const { backendUrl } = await buildListeningBackend();
    const started = await startMcpServer(backendUrl, 'standard');
    mcpServer = started.server;

    const sessionId = await openSession(started.port, 1);
    const tools = await listTools(started.port, sessionId, 2);
    expect(tools.map((tool) => tool.name)).not.toContain(CREATE_DASHBOARD_ACCESS_URL_TOOL);

    // A direct call fails too: the tool is not registered on unassigned
    // sessions, and the MCP server answers a tool-level error for unknown
    // tools (isError with a plain-text "not found" message — not a
    // JSON-RPC error envelope, and not JSON text, so the JSON-parsing
    // harness helper cannot read it).
    const direct = await fetch(`http://127.0.0.1:${started.port}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: MCP_ACCEPT,
        'mcp-session-id': sessionId,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: CREATE_DASHBOARD_ACCESS_URL_TOOL, arguments: {} },
      }),
    });
    const directBody = (await direct.json()) as {
      result?: { isError?: boolean; content?: Array<{ text?: string }> };
    };
    expect(directBody.result?.isError).toBe(true);
    const directText = directBody.result?.content?.[0]?.text ?? '';
    expect(directText).toContain(CREATE_DASHBOARD_ACCESS_URL_TOOL);
    expect(directText).toMatch(/not found/i);
  });
});
