/**
 * NOT-84: authenticated MCP session isolation + idempotent same-deck bind.
 * Runs with SKIP_DECK_HEADER and SKIP_ADMIN_CHECK disabled against the real HTTP policy layer.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  AGENT_DECK_DECK_ID_HEADER,
  AGENT_DECK_SESSION_HEADER,
  generateId,
} from '@agent-deck/shared';

import { DatabaseManager } from '../models/database';
import { writeUseManifest } from '../playbooks/stub-sync';
import type { AgentDeckMCPServer } from '../mcp-server';
import { registerCredentialRoutes } from '../routes/credentials';
import { registerDeckRoutes } from '../routes/decks';
import { registerPlaybookRoutes } from '../routes/playbooks';
import { registerScopeRoutes } from '../routes/scope';
import { registerServiceRoutes } from '../routes/services';
import { registerTrustedSessionRoutes } from '../routes/trusted-session';
import { LiveDisplayRegistry } from '../scope/live-display-registry';
import { registerHttpPolicyHook } from '../trusted-session/policy-hook';
import { TrustedSessionStore } from '../trusted-session/store';
import type { ServiceManager } from '../services/service-manager';
import {
  callToolMcpResult,
  openSession,
  startMcpServer,
} from './test-harness';

type ScopeHit = { endpoint: string; runtimeSessionId: string | undefined };

describe('MCP session-local context (NOT-84)', () => {
  const servers: Array<Awaited<ReturnType<typeof Fastify>>> = [];
  let mcpServer: AgentDeckMCPServer | undefined;
  let previousSkipDeckHeader: string | undefined;
  let previousSkipAdmin: string | undefined;
  let previousStubSync: string | undefined;
  let previousUnregisterTimeout: string | undefined;

  beforeEach(() => {
    previousSkipDeckHeader = process.env.AGENT_DECK_MCP_SKIP_DECK_HEADER;
    previousSkipAdmin = process.env.AGENT_DECK_MCP_SKIP_ADMIN_CHECK;
    previousStubSync = process.env.AGENT_DECK_STUB_SYNC;
    previousUnregisterTimeout = process.env.AGENT_DECK_MCP_UNREGISTER_TIMEOUT_MS;
    process.env.AGENT_DECK_MCP_SKIP_DECK_HEADER = '0';
        process.env.AGENT_DECK_MCP_SKIP_ADMIN_CHECK = '0';
    process.env.AGENT_DECK_STUB_SYNC = 'off';
  });

  afterEach(async () => {
    if (mcpServer) {
      await mcpServer.stop();
      mcpServer = undefined;
    }
    while (servers.length) {
      await servers.pop()?.close();
    }
    if (previousSkipDeckHeader === undefined) {
      delete process.env.AGENT_DECK_MCP_SKIP_DECK_HEADER;
          } else {
      process.env.AGENT_DECK_MCP_SKIP_DECK_HEADER = previousSkipDeckHeader;
    }
    if (previousSkipAdmin === undefined) {
      delete process.env.AGENT_DECK_MCP_SKIP_ADMIN_CHECK;
    } else {
      process.env.AGENT_DECK_MCP_SKIP_ADMIN_CHECK = previousSkipAdmin;
    }
    if (previousStubSync === undefined) {
      delete process.env.AGENT_DECK_STUB_SYNC;
    } else {
      process.env.AGENT_DECK_STUB_SYNC = previousStubSync;
    }
    if (previousUnregisterTimeout === undefined) {
      delete process.env.AGENT_DECK_MCP_UNREGISTER_TIMEOUT_MS;
    } else {
      process.env.AGENT_DECK_MCP_UNREGISTER_TIMEOUT_MS = previousUnregisterTimeout;
    }
  });

  async function buildListeningBackend(opts?: {
    delayScopeDeckMs?: number;
    onScopeHit?: (hit: ScopeHit) => void;
    /** Never respond to DELETE /api/scope/live-display/:id (hang until client abort). */
    hangLiveDisplayDelete?: boolean;
  }) {
    const db = new DatabaseManager(':memory:');
    const deckAlpha = await db.createDeck({ name: 'alpha' });
    const deckBeta = await db.createDeck({ name: 'beta' });

    const workspaceRootA = '/tmp/agent-deck-not84-a';
    const workspaceRootB = '/tmp/agent-deck-not84-b';
    const store = new TrustedSessionStore(db.getSqliteDatabase());
    const liveDisplayRegistry = new LiveDisplayRegistry();

    const fastify = Fastify();
    if (opts?.delayScopeDeckMs || opts?.onScopeHit || opts?.hangLiveDisplayDelete) {
      fastify.addHook('onRequest', async (request) => {
        const pathname = request.url.split('?')[0];
        if (pathname === '/api/scope/deck' || pathname.startsWith('/api/decks/')) {
          const runtimeSessionId = request.headers[AGENT_DECK_SESSION_HEADER];
          opts.onScopeHit?.({
            endpoint: `${request.method} ${pathname}`,
            runtimeSessionId: typeof runtimeSessionId === 'string' ? runtimeSessionId : undefined,
          });
        }
        if (opts.delayScopeDeckMs && pathname === '/api/scope/deck') {
          await new Promise((resolve) => setTimeout(resolve, opts.delayScopeDeckMs));
        }
        if (
          opts.hangLiveDisplayDelete &&
          request.method === 'DELETE' &&
          /^\/api\/scope\/live-display\/[^/]+$/.test(pathname)
        ) {
          await new Promise(() => {
            /* never resolves — client AbortController must cut this short */
          });
        }
      });
    }

    fastify.decorate('db', db);
    fastify.decorate('trustedSessionStore', store);
    fastify.decorate('liveDisplayRegistry', liveDisplayRegistry);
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
    await fastify.listen({ port: 0, host: '127.0.0.1' });
    servers.push(fastify);

    const address = fastify.server.address();
    const backendPort =
      typeof address === 'object' && address && 'port' in address ? address.port : 0;

    return {
      backendUrl: `http://127.0.0.1:${backendPort}`,
      workspaceRootA,
      workspaceRootB,
      deckAlpha,
      deckBeta,
      liveDisplayRegistry,
      store,
    };
  }

  it('same-deck bind_workspace succeeds without admin elevation', async () => {
    const { backendUrl, workspaceRootA, deckAlpha, store } = await buildListeningBackend();
    const started = await startMcpServer(backendUrl, 'standard');
    mcpServer = started.server;

    const deckHeaders = { [AGENT_DECK_DECK_ID_HEADER]: deckAlpha.id };
    const sessionId = await openSession(started.port, 1, deckHeaders);
    // NOT-1439: the connection proved the admin secret (standing-admin);
    // downgrade to the normal mode this case exercises.
    const runtime = store.findActiveRuntimeSessionByMcpSessionId(sessionId);
    expect(runtime).toBeTruthy();
    store.downgradeSessionToNormal(runtime!.sessionId);
    const bound = await callToolMcpResult(
      started.port,
      sessionId,
      'bind_workspace',
      { workspaceRoot: workspaceRootA, deckId: deckAlpha.id },
      2,
      deckHeaders,
    );

    expect(bound.isError).toBe(false);
    expect(bound.data.error_code).toBeUndefined();
    expect(bound.data.deck_id).toBe(deckAlpha.id);
    expect(bound.data.deck_name).toBe('alpha');
    expect(bound.data.mode).toBe('normal');

    // Idempotent same-deck rebind (NOT-84 regression owned by harness — NOT-47).
    const rebound = await callToolMcpResult(
      started.port,
      sessionId,
      'bind_workspace',
      { workspaceRoot: workspaceRootA, deckId: deckAlpha.id },
      3,
      deckHeaders,
    );
    expect(rebound.isError, JSON.stringify(rebound.data)).toBe(false);
    expect(rebound.data.deck_id).toBe(deckAlpha.id);
    expect(rebound.data.mode).toBe('normal');
  });

  it('different-deck bind returns SWITCH_APPROVAL_REQUIRED without elevation (NOT-214)', async () => {
    const { backendUrl, workspaceRootA, deckAlpha, deckBeta } = await buildListeningBackend();
    const started = await startMcpServer(backendUrl, 'standard');
    mcpServer = started.server;

    const deckHeaders = { [AGENT_DECK_DECK_ID_HEADER]: deckAlpha.id };
    const sessionId = await openSession(started.port, 1, deckHeaders);
    const denied = await callToolMcpResult(
      started.port,
      sessionId,
      'bind_workspace',
      { workspaceRoot: workspaceRootA, deckId: deckBeta.id },
      2,
      deckHeaders,
    );

    expect(denied.isError).toBe(true);
    expect(denied.data.error_code).toBe('SWITCH_APPROVAL_REQUIRED');
    expect(JSON.stringify(denied.data)).toContain('switch_deck');
  });

  it('overlapping tool calls keep each session scoped to its origin', async () => {
    const hits: ScopeHit[] = [];
    const { backendUrl, deckAlpha, deckBeta, store } =
      await buildListeningBackend({
        delayScopeDeckMs: 80,
        onScopeHit: (hit) => hits.push(hit),
      });
    const started = await startMcpServer(backendUrl, 'standard');
    mcpServer = started.server;

    const headersA = { [AGENT_DECK_DECK_ID_HEADER]: deckAlpha.id };
    const headersB = { [AGENT_DECK_DECK_ID_HEADER]: deckBeta.id };
    const sessionA = await openSession(started.port, 1, headersA);
    const sessionB = await openSession(started.port, 10, headersB);

    const runtimeA = store.findActiveRuntimeSessionByMcpSessionId(sessionA)?.sessionId;
    const runtimeB = store.findActiveRuntimeSessionByMcpSessionId(sessionB)?.sessionId;
    expect(runtimeA).toBeTruthy();
    expect(runtimeB).toBeTruthy();
    expect(runtimeA).not.toBe(runtimeB);

    hits.length = 0;
    const [boundA, boundB] = await Promise.all([
      callToolMcpResult(started.port, sessionA, 'get_bound_deck', {}, 20, headersA),
      callToolMcpResult(started.port, sessionB, 'get_bound_deck', {}, 21, headersB),
    ]);

    expect(boundA.isError).toBe(false);
    expect(boundB.isError).toBe(false);
    expect(boundA.data.id).toBe(deckAlpha.id);
    expect(boundA.data.name).toBe('alpha');
    expect(boundB.data.id).toBe(deckBeta.id);
    expect(boundB.data.name).toBe('beta');

    const scopeDeckHits = hits.filter((hit) => hit.endpoint === 'GET /api/scope/deck');
    expect(scopeDeckHits.length).toBeGreaterThanOrEqual(2);
    const runtimeIds = new Set(scopeDeckHits.map((hit) => hit.runtimeSessionId));
    expect(runtimeIds.has(runtimeA!)).toBe(true);
    expect(runtimeIds.has(runtimeB!)).toBe(true);
    // No hit should omit the originating runtime session.
    expect(scopeDeckHits.every((hit) => Boolean(hit.runtimeSessionId))).toBe(true);
  });

  it('closing one session does not remove the other session live display', async () => {
    const { backendUrl, liveDisplayRegistry, workspaceRootA, workspaceRootB, deckAlpha, deckBeta } =
      await buildListeningBackend();
    const started = await startMcpServer(backendUrl, 'standard');
    mcpServer = started.server;

    const headersA = { [AGENT_DECK_DECK_ID_HEADER]: deckAlpha.id };
    const headersB = { [AGENT_DECK_DECK_ID_HEADER]: deckBeta.id };
    const sessionA = await openSession(started.port, 1, headersA);
    const sessionB = await openSession(started.port, 10, headersB);

    const bindA = await callToolMcpResult(
      started.port,
      sessionA,
      'bind_workspace',
      { workspaceRoot: workspaceRootA, deckId: deckAlpha.id },
      2,
      headersA,
    );
    const bindB = await callToolMcpResult(
      started.port,
      sessionB,
      'bind_workspace',
      { workspaceRoot: workspaceRootB, deckId: deckBeta.id },
      12,
      headersB,
    );
    expect(bindA.isError).toBe(false);
    expect(bindB.isError).toBe(false);

    expect(liveDisplayRegistry.list().some((e) => e.mcpSessionId === sessionA && e.deckName === 'alpha')).toBe(
      true,
    );
    expect(liveDisplayRegistry.list().some((e) => e.mcpSessionId === sessionB && e.deckName === 'beta')).toBe(
      true,
    );

    const close = await fetch(`http://127.0.0.1:${started.port}/mcp`, {
      method: 'DELETE',
      headers: {
        Accept: 'application/json, text/event-stream',
        'mcp-session-id': sessionA,
        ...headersA,
      },
    });
    expect(close.ok).toBe(true);

    // Allow onclose cleanup to finish.
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(liveDisplayRegistry.list().some((e) => e.mcpSessionId === sessionA)).toBe(false);
    expect(liveDisplayRegistry.list().some((e) => e.mcpSessionId === sessionB && e.deckName === 'beta')).toBe(
      true,
    );

    const stillBound = await callToolMcpResult(
      started.port,
      sessionB,
      'get_session_binding',
      {},
      30,
      headersB,
    );
    expect(stillBound.isError, JSON.stringify(stillBound.data)).toBe(false);
    expect(stillBound.data.effective_deck_id).toBe(deckBeta.id);
    expect(stillBound.data.effective_deck_name).toBe('beta');
    expect(liveDisplayRegistry.list().some((e) => e.mcpSessionId === sessionB)).toBe(true);
  });

  it('reports session source when active deck differs from workspace default (NOT-211)', async () => {
    const { backendUrl, deckAlpha, deckBeta } = await buildListeningBackend();
    const started = await startMcpServer(backendUrl, 'standard');
    mcpServer = started.server;

    const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-not211-override-'));
    const deckHeaders = { [AGENT_DECK_DECK_ID_HEADER]: deckBeta.id };
    const sessionId = await openSession(started.port, 1, deckHeaders);
    const bound = await callToolMcpResult(
      started.port,
      sessionId,
      'bind_workspace',
      { workspaceRoot, deckId: deckBeta.id },
      2,
      deckHeaders,
    );
    expect(bound.isError, JSON.stringify(bound.data)).toBe(false);

    // Session-only state: active beta while the saved folder default is alpha.
    writeUseManifest(workspaceRoot, { version: 3, deckId: deckAlpha.id, deckName: 'alpha' });

    const binding = await callToolMcpResult(
      started.port,
      sessionId,
      'get_session_binding',
      {},
      3,
      deckHeaders,
    );
    expect(binding.isError, JSON.stringify(binding.data)).toBe(false);
    expect(binding.data.active_deck_id).toBe(deckBeta.id);
    expect(binding.data.active_deck_name).toBe('beta');
    expect(binding.data.workspace_default_deck_id).toBe(deckAlpha.id);
    expect(binding.data.workspace_default_deck_name).toBe('alpha');
    expect(binding.data.active_source).toBe('session');
    // Legacy fields stay compatible.
    expect(binding.data.effective_deck_id).toBe(deckBeta.id);
    expect(binding.data.effective_deck_name).toBe('beta');
    expect(String(binding.data.display_summary)).toContain('beta');
    expect(String(binding.data.display_summary)).toContain('session (default alpha)');
  });

  it('reports workspace source with no override marker when active equals default (NOT-211)', async () => {
    const { backendUrl, deckBeta } = await buildListeningBackend();
    const started = await startMcpServer(backendUrl, 'standard');
    mcpServer = started.server;

    const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-not211-equal-'));
    const deckHeaders = { [AGENT_DECK_DECK_ID_HEADER]: deckBeta.id };
    const sessionId = await openSession(started.port, 1, deckHeaders);
    const bound = await callToolMcpResult(
      started.port,
      sessionId,
      'bind_workspace',
      { workspaceRoot, deckId: deckBeta.id },
      2,
      deckHeaders,
    );
    expect(bound.isError, JSON.stringify(bound.data)).toBe(false);

    writeUseManifest(workspaceRoot, { version: 3, deckId: deckBeta.id, deckName: 'beta' });

    const binding = await callToolMcpResult(
      started.port,
      sessionId,
      'get_session_binding',
      {},
      3,
      deckHeaders,
    );
    expect(binding.isError, JSON.stringify(binding.data)).toBe(false);
    expect(binding.data.active_deck_id).toBe(deckBeta.id);
    expect(binding.data.workspace_default_deck_id).toBe(deckBeta.id);
    expect(binding.data.active_source).toBe('workspace');
    expect(String(binding.data.display_summary)).toContain('beta');
    expect(String(binding.data.display_summary)).not.toContain('session (default');
  });

  it('reports launch source with explicit missing default and no assignment file (NOT-211)', async () => {
    const { backendUrl, deckBeta } = await buildListeningBackend();
    const started = await startMcpServer(backendUrl, 'standard');
    mcpServer = started.server;

    const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-not211-launch-'));
    const deckHeaders = { [AGENT_DECK_DECK_ID_HEADER]: deckBeta.id };
    const sessionId = await openSession(started.port, 1, deckHeaders);
    const bound = await callToolMcpResult(
      started.port,
      sessionId,
      'bind_workspace',
      { workspaceRoot, deckId: deckBeta.id },
      2,
      deckHeaders,
    );
    expect(bound.isError, JSON.stringify(bound.data)).toBe(false);

    // Launch bind without an assignment must not create one.
    expect(fs.existsSync(path.join(workspaceRoot, '.agent-deck', 'use.json'))).toBe(false);

    const binding = await callToolMcpResult(
      started.port,
      sessionId,
      'get_session_binding',
      {},
      3,
      deckHeaders,
    );
    expect(binding.isError, JSON.stringify(binding.data)).toBe(false);
    expect(binding.data.active_deck_id).toBe(deckBeta.id);
    expect(binding.data.active_deck_name).toBe('beta');
    expect(binding.data.workspace_default_deck_id).toBeNull();
    expect(binding.data.workspace_default_deck_name).toBeNull();
    expect(binding.data.active_source).toBe('launch');
    expect(String(binding.data.display_summary)).not.toContain('session (default');
  });

  it('hung live-display DELETE still clears session maps after abort timeout', async () => {
    process.env.AGENT_DECK_MCP_UNREGISTER_TIMEOUT_MS = '40';
    const { backendUrl, workspaceRootA, deckAlpha, liveDisplayRegistry } =
      await buildListeningBackend({ hangLiveDisplayDelete: true });
    const started = await startMcpServer(backendUrl, 'standard');
    mcpServer = started.server;

    const deckHeaders = { [AGENT_DECK_DECK_ID_HEADER]: deckAlpha.id };
    const sessionId = await openSession(started.port, 1, deckHeaders);
    const bound = await callToolMcpResult(
      started.port,
      sessionId,
      'bind_workspace',
      { workspaceRoot: workspaceRootA, deckId: deckAlpha.id },
      2,
      deckHeaders,
    );
    expect(bound.isError).toBe(false);
    expect(liveDisplayRegistry.list().some((e) => e.mcpSessionId === sessionId)).toBe(true);

    const internals = mcpServer as unknown as {
      sessionBinding: { getBinding: (id: string) => { runtimeSessionId?: string } };
      badgeBySession: Map<string, string>;
      lastTouchAtMs: Map<string, number>;
    };
    expect(internals.sessionBinding.getBinding(sessionId).runtimeSessionId).toBeTruthy();
    expect(internals.badgeBySession.has(sessionId)).toBe(true);

    const close = await fetch(`http://127.0.0.1:${started.port}/mcp`, {
      method: 'DELETE',
      headers: {
        Accept: 'application/json, text/event-stream',
        'mcp-session-id': sessionId,
        ...deckHeaders,
      },
    });
    expect(close.ok).toBe(true);

    // Abort fires at ~40ms; wait past that so .finally() can clear maps.
    await new Promise((resolve) => setTimeout(resolve, 120));

    // DELETE never completed — registry still holds the row.
    expect(liveDisplayRegistry.list().some((e) => e.mcpSessionId === sessionId)).toBe(true);
    // Local maps must still clear (the review regression).
    expect(internals.sessionBinding.getBinding(sessionId).runtimeSessionId).toBeUndefined();
    expect(internals.badgeBySession.has(sessionId)).toBe(false);
    expect(internals.lastTouchAtMs.has(sessionId)).toBe(false);
  });
});
