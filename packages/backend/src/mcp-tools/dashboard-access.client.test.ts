/**
 * `create_dashboard_access_url` through a real SDK client/server pair.
 *
 * A real `McpServer` (tools registered by `registerMcpTools`) serves a real
 * MCP `Client` over an in-memory transport, while the tool mints through
 * the real backend dashboard-auth routes (fastify.inject — no TCP listen,
 * so this file also runs in restricted sandboxes). The
 * `dashboard-access.http.test.ts` twin covers the same tool over real TCP
 * with full session-denial contexts in CI.
 */
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { AGENT_DECK_SESSION_HEADER } from '@agent-deck/shared';

import { McpSessionBindingStore } from '../mcp-session-binding';
import { formatMcpToolError } from './policy';
import { registerMcpTools, type McpToolHost, type McpToolInputSchema } from './register';
import { DatabaseManager } from '../models/database';
import { registerDashboardAuthRoutes, registerTrustedSessionRoutes } from '../routes/trusted-session';
import { registerHttpPolicyHook } from '../trusted-session/policy-hook';
import { TrustedSessionStore } from '../trusted-session/store';
import { CREATE_DASHBOARD_ACCESS_URL_TOOL } from './dashboard-access';

const ENV_KEYS = [
  'AGENT_DECK_MCP_DASHBOARD_ACCESS',
  'AGENT_DECK_ADMIN_SECRET',
  'AGENT_DECK_PUBLIC_URL',
  'AGENT_DECK_DASHBOARD_URL',
  'AGENT_DECK_UI_DIST',
  'HOST',
  'PORT',
  'AGENT_DECK_HOSTED_MODE',
  'AGENT_DECK_MCP_REQUIRE_BEARER',
] as const;

const TEST_ADMIN_SECRET = `client-admin-secret-${'2'.repeat(44)}`;

describe('dashboard access links over a real MCP client', () => {
  const savedEnv: Record<string, string | undefined> = {};
  const cleanups: Array<() => Promise<unknown>> = [];

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    process.env.AGENT_DECK_MCP_DASHBOARD_ACCESS = '1';
    process.env.AGENT_DECK_ADMIN_SECRET = TEST_ADMIN_SECRET;
  });

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()?.();
    }
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
  });

  async function buildClientHarness(opts?: { assignment?: boolean; liveRefresh?: boolean }) {
    const db = new DatabaseManager(':memory:');
    const deck = await db.createDeck({ name: 'alpha' });
    const store = new TrustedSessionStore(db.getSqliteDatabase());
    const session = store.createRuntimeSession({ deckId: deck.id });

    const fastify = Fastify();
    fastify.decorate('db', db);
    fastify.decorate('trustedSessionStore', store);
    registerHttpPolicyHook(fastify);
    await fastify.register(registerTrustedSessionRoutes, { prefix: '/api/trusted-session' });
    await fastify.register(registerDashboardAuthRoutes, { prefix: '/api/dashboard-auth' });
    await fastify.ready();
    cleanups.push(async () => fastify.close());

    const sessionBinding = new McpSessionBindingStore({});
    if (opts?.assignment) {
      // Human-approved assignment promoted from unassigned: headerless
      // follow-ups whose transport-layer refresh failures are swallowed,
      // so the binding still names the lease after it dies.
      sessionBinding.promoteUnassignedToAssignment('mcp_test', {
        runtimeSessionId: session.sessionId,
        deckId: deck.id,
        workspaceRoot: '/work/test',
      });
    } else {
      sessionBinding.setLaunchSession('mcp_test', {
        runtimeSessionId: session.sessionId,
        deckId: deck.id,
        workspaceRoot: '/work/test',
      });
    }
    const nonceCalls: string[] = [];

    const mcpServer = new McpServer({ name: 'dashboard-access-test', version: '0.0.0' });
    const host: McpToolHost = {
      registerTool: (
        name: string,
        config: { title: string; description: string; inputSchema: McpToolInputSchema },
        handler: (...args: any[]) => Promise<any>,
      ) => {
        (mcpServer as { registerTool: (...args: unknown[]) => unknown }).registerTool(
          name,
          config,
          handler,
        );
      },
      profile: 'standard',
      getSessionId: () => 'mcp_test',
      getMode: () => 'normal',
      refreshRuntimeSession: async () => ({ mode: 'normal' as const, deckId: deck.id }),
      getAgentHeaders: () => sessionBinding.getAgentHeaders('mcp_test'),
      getBoundDeckId: async () => deck.id,
      callBackendAPI: async (endpoint: string, init: RequestInit = {}) => {
        if (endpoint === '/api/dashboard-auth/bootstrap/nonce') {
          nonceCalls.push(endpoint);
        }
        const response = await fastify.inject({
          method: (init.method ?? 'GET') as 'GET' | 'POST',
          url: endpoint,
          headers: {
            ...(init.headers as Record<string, string> | undefined),
            [AGENT_DECK_SESSION_HEADER]: session.sessionId,
          },
          payload: init.body === undefined ? undefined : JSON.parse(String(init.body)),
        });
        const body = response.body ? (JSON.parse(response.body) as Record<string, unknown>) : null;
        if (response.statusCode < 200 || response.statusCode >= 300 || body?.success !== true) {
          throw new Error(`backend ${endpoint} failed: ${response.statusCode}`);
        }
        return (body as { data?: unknown }).data;
      },
      fetchDeck: async () => ({ id: deck.id, name: deck.name }),
      buildBindingPayload: async () => ({}),
      registerLiveDisplay: async () => {},
      syncWorkspaceOnBind: async () => null,
      sessionBinding,
      badgeBySession: new Map<string, string>(),
      backendUrl: 'http://127.0.0.1:9',
      toolResult: (data: unknown) => ({
        content: [{ type: 'text' as const, text: JSON.stringify(data) }],
      }),
      toolError: (error: unknown) => formatMcpToolError(error),
    };
    if (opts?.liveRefresh) {
      // Production-shaped refresh: the real backend lease lookup, so a
      // revoked or expired session fails here exactly as in the MCP server.
      host.refreshRuntimeSession = async () => {
        const refreshed = (await host.callBackendAPI(
          '/api/trusted-session/runtime-session',
        )) as { mode?: unknown; deckId?: unknown };
        return {
          mode: (refreshed?.mode ?? 'normal') as 'normal' | 'agent-admin',
          deckId: String(refreshed?.deckId ?? deck.id),
        };
      };
    }
    registerMcpTools(host);

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await mcpServer.connect(serverTransport);
    const client = new Client({ name: 'dashboard-access-client', version: '0.0.0' });
    await client.connect(clientTransport);
    cleanups.push(async () => client.close());
    cleanups.push(async () => mcpServer.close());

    return { client, db, deck, fastify, session, store, nonceCalls };
  }

  function toolData(result: unknown): Record<string, unknown> {
    const content = (result as { content: Array<{ text?: string }> }).content;
    return JSON.parse(String(content[0]?.text ?? '{}')) as Record<string, unknown>;
  }

  it('tools/list describes when to use the tool and shows its no-argument schema', async () => {
    const { client } = await buildClientHarness();
    const listed = await client.listTools();
    const tool = listed.tools.find((entry) => entry.name === CREATE_DASHBOARD_ACCESS_URL_TOOL);
    expect(tool, 'tool is discoverable').toBeDefined();
    expect(tool!.description ?? '').toMatch(/dashboard/i);
    expect(tool!.description ?? '').toMatch(/owner/i);
    const schema = tool!.inputSchema as { properties?: object; required?: string[] };
    expect(Object.keys(schema.properties ?? {})).toEqual([]);
    expect(schema.required ?? []).toEqual([]);
  });

  it('an eligible tools/call returns a complete URL with no secret or cookie', async () => {
    process.env.AGENT_DECK_PUBLIC_URL = 'https://deck.example.test/app/';
    const { client, nonceCalls } = await buildClientHarness();
    const result = await client.callTool({ name: CREATE_DASHBOARD_ACCESS_URL_TOOL, arguments: {} });

    expect(result.isError).toBeFalsy();
    const data = toolData(result);
    expect(data.url).toMatch(/^https:\/\/deck\.example\.test\/app\/\?bootstrap=[A-Za-z0-9_-]+$/);
    expect(nonceCalls).toHaveLength(1);
    expect(data).toMatchObject({ oneTime: true, expiresInMs: 120000 });
    expect(String(data.instructions ?? '')).toMatch(/promptly/i);
    expect(String(data.instructions ?? '')).toMatch(/2 minutes/);
    const serialized = JSON.stringify(data);
    expect(serialized).not.toContain(TEST_ADMIN_SECRET);
    expect(serialized).not.toContain('agent_deck_dashboard=');
  });

  it('the minted nonce establishes one dashboard session; replay and expiry are rejected', async () => {
    const { client, db, fastify, store } = await buildClientHarness();
    const data = toolData(
      await client.callTool({ name: CREATE_DASHBOARD_ACCESS_URL_TOOL, arguments: {} }),
    );
    const nonce = new URL(String(data.url)).searchParams.get('bootstrap');
    expect(nonce).toBeTruthy();

    const exchange = await fastify.inject({
      method: 'POST',
      url: '/api/dashboard-auth/bootstrap/session',
      payload: { nonce },
    });
    expect(exchange.statusCode).toBe(200);
    const cookie = String(exchange.headers['set-cookie'] ?? '');
    expect(cookie).toContain('agent_deck_dashboard=');
    expect(cookie).toContain('HttpOnly');
    const token = decodeURIComponent(cookie.match(/agent_deck_dashboard=([^;]+)/)?.[1] ?? '');
    expect(token).toBeTruthy();
    expect(new TrustedSessionStore(db.getSqliteDatabase()).validateAndTouchDashboardSession(token)).toBe(
      true,
    );

    const replay = await fastify.inject({
      method: 'POST',
      url: '/api/dashboard-auth/bootstrap/session',
      payload: { nonce },
    });
    expect(replay.statusCode).toBe(410);

    store.createDashboardNonce('expired-client-nonce', new Date(Date.now() - 1000).toISOString());
    const expired = await fastify.inject({
      method: 'POST',
      url: '/api/dashboard-auth/bootstrap/session',
      payload: { nonce: 'expired-client-nonce' },
    });
    expect(expired.statusCode).toBe(410);
  });

  it.each(['revoked', 'expired'] as const)(
    'denies a %s assignment-bound session without issuing a nonce',
    async (stale) => {
      const { client, db, session, store, nonceCalls } = await buildClientHarness({
        assignment: true,
        liveRefresh: true,
      });
      if (stale === 'revoked') {
        store.revokeRuntimeSession(session.sessionId);
      } else {
        db.getSqliteDatabase()
          .prepare('UPDATE runtime_sessions SET expires_at = ? WHERE id = ?')
          .run(new Date(Date.now() - 1000).toISOString(), session.sessionId);
      }
      // The binding still names the dead lease (transport follow-ups
      // swallow the refresh failure); only the tool's live refresh denies.
      const result = await client.callTool({
        name: CREATE_DASHBOARD_ACCESS_URL_TOOL,
        arguments: {},
      });
      expect(result.isError).toBe(true);
      const text = JSON.stringify(result.content);
      expect(text).toMatch(/live session/);
      expect(text).toMatch(/expired or was revoked/);
      expect(nonceCalls).toHaveLength(0);
      expect(text).not.toContain(TEST_ADMIN_SECRET);
    },
  );

  it('keeps the trusted-writer nonce endpoint protected', async () => {
    const { fastify } = await buildClientHarness();
    const anonymous = await fastify.inject({ method: 'POST', url: '/api/dashboard-auth/bootstrap/nonce' });
    expect(anonymous.statusCode).toBe(403);
    expect(anonymous.json()).toMatchObject({ error_code: 'DASHBOARD_REQUIRED' });

    const forged = await fastify.inject({
      method: 'POST',
      url: '/api/dashboard-auth/bootstrap/nonce',
      headers: { authorization: 'Bearer wrong-secret-value-that-is-long-enough-000' },
    });
    expect(forged.statusCode).toBe(403);
    expect(forged.json()).toMatchObject({ error_code: 'DASHBOARD_REQUIRED' });

    const trusted = await fastify.inject({
      method: 'POST',
      url: '/api/dashboard-auth/bootstrap/nonce',
      headers: { authorization: `Bearer ${TEST_ADMIN_SECRET}` },
    });
    expect(trusted.statusCode).toBe(200);
    expect(trusted.json()).toMatchObject({ success: true, data: { expiresInMs: 120000 } });
  });
});
