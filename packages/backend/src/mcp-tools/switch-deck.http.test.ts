/**
 * NOT-209: request-only switch_deck MCP tool.
 * Runs against the real HTTP policy layer (strict SKIP flags off).
 */
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  AGENT_DECK_DECK_ID_HEADER,
  generateId,
} from '@agent-deck/shared';

import { AuditStore } from '../audit/store';
import { deckSwitchApprovalUrl } from '../lib/deck-switch-approval-url';
import { DatabaseManager } from '../models/database';
import type { AgentDeckMCPServer } from '../mcp-server';
import { registerCredentialRoutes } from '../routes/credentials';
import { registerDeckRoutes } from '../routes/decks';
import { registerPlaybookRoutes } from '../routes/playbooks';
import { registerScopeRoutes } from '../routes/scope';
import { registerServiceRoutes } from '../routes/services';
import { registerTrustedSessionRoutes } from '../routes/trusted-session';
import { registerHttpPolicyHook } from '../trusted-session/policy-hook';
import { TrustedSessionStore } from '../trusted-session/store';
import { dashboardAuthHeaders } from '../test/auth-fixtures';
import type { ServiceManager } from '../services/service-manager';
import {
  callToolMcpResult,
  openSession,
  startMcpServer,
} from './test-harness';

describe('MCP request-only switch_deck (NOT-209)', () => {
  const servers: Array<Awaited<ReturnType<typeof Fastify>>> = [];
  let mcpServer: AgentDeckMCPServer | undefined;
  let previousSkipDeckHeader: string | undefined;
  let previousSkipAdmin: string | undefined;
  let previousStubSync: string | undefined;

  beforeEach(() => {
    previousSkipDeckHeader = process.env.AGENT_DECK_MCP_SKIP_DECK_HEADER;
    previousSkipAdmin = process.env.AGENT_DECK_MCP_SKIP_ADMIN_CHECK;
    previousStubSync = process.env.AGENT_DECK_STUB_SYNC;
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
  });

  async function buildListeningBackend() {
    const db = new DatabaseManager(':memory:');
    // NOT-375: distinguishable instructions per deck for the post-approval refresh assertions.
    const deckA = await db.createDeck({ name: 'alpha', operatingInstructions: 'SWITCH-MARKER-ALPHA\n' });
    const deckB = await db.createDeck({ name: 'beta', operatingInstructions: 'SWITCH-MARKER-BETA\n' });

    const serviceOnA = await db.createService({
      name: 'svc-a',
      type: 'mcp',
      url: 'http://127.0.0.1:9/mcp-a',
    });
    const serviceOnB = await db.createService({
      name: 'svc-b',
      type: 'mcp',
      url: 'http://127.0.0.1:9/mcp-b',
    });
    await db.addServiceToDeck({ deckId: deckA.id, serviceId: serviceOnA.id, position: 0 });
    await db.addServiceToDeck({ deckId: deckB.id, serviceId: serviceOnB.id, position: 0 });

    const store = new TrustedSessionStore(db.getSqliteDatabase());

    const audit = new AuditStore(db.getSqliteDatabase());

    const fastify = Fastify();
    fastify.decorate('db', db);
    fastify.decorate('trustedSessionStore', store);
    fastify.decorate('auditStore', audit);
    fastify.decorate('serviceManager', {
      discoverServiceTools: async () => [{ name: 'ping', description: 'Ping' }],
      callServiceTool: async () => ({ success: true, result: { ok: true } }),
      getAllServices: async () => [serviceOnA, serviceOnB],
      getService: async (id: string) =>
        id === serviceOnA.id ? serviceOnA : id === serviceOnB.id ? serviceOnB : null,
      updateToolSettings: async (id: string) =>
        id === serviceOnA.id ? serviceOnA : null,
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
      deckA,
      deckB,
      serviceOnA,
      serviceOnB,
      store,
      audit,
    };
  }

  it('creates a pending request and keeps deck/service routing on the active deck', async () => {
    const { backendUrl, deckA, deckB, serviceOnB, store } = await buildListeningBackend();
    const started = await startMcpServer(backendUrl, 'standard');
    mcpServer = started.server;

    const headersA = { [AGENT_DECK_DECK_ID_HEADER]: deckA.id };
    const sessionId = await openSession(started.port, 1, headersA);
    // NOT-1439: the connection proved the admin secret (standing-admin,
    // which lists every deck); downgrade to the normal mode this case asserts.
    const runtime = store.findActiveRuntimeSessionByMcpSessionId(sessionId);
    expect(runtime).toBeTruthy();
    store.downgradeSessionToNormal(runtime!.sessionId);

    const requested = await callToolMcpResult(
      started.port,
      sessionId,
      'switch_deck',
      { target: 'beta' },
      2,
      headersA,
    );

    expect(requested.isError).toBe(false);
    expect(requested.data.status).toBe('pending');
    expect(typeof requested.data.requestId).toBe('string');
    expect(String(requested.data.requestId).length).toBeGreaterThan(0);
    expect(requested.data.currentDeckName).toBe('alpha');
    expect(requested.data.requestedDeckName).toBe('beta');
    expect(requested.data.presentation).toMatchObject({ kind: 'deck_switch_request' });

    // Active deck and routing still resolve against A while pending.
    const bound = await callToolMcpResult(started.port, sessionId, 'get_bound_deck', {}, 3, headersA);
    expect(bound.isError).toBe(false);
    expect(bound.data.id).toBe(deckA.id);

    const binding = await callToolMcpResult(
      started.port,
      sessionId,
      'get_session_binding',
      {},
      4,
      headersA,
    );
    expect(binding.isError).toBe(false);
    expect(binding.data.effective_deck_id).toBe(deckA.id);

    const decks = await callToolMcpResult(started.port, sessionId, 'get_decks', {}, 5, headersA);
    expect(decks.isError).toBe(false);
    expect(decks.data).toMatchObject([{ id: deckA.id }]);

    const offDeckTools = await callToolMcpResult(
      started.port,
      sessionId,
      'list_service_tools',
      { serviceId: serviceOnB.id },
      6,
      headersA,
    );
    expect(offDeckTools.isError).toBe(true);
    expect(offDeckTools.data).toMatchObject({ error_code: 'RESOURCE_OUT_OF_SCOPE' });

    const offDeckCall = await callToolMcpResult(
      started.port,
      sessionId,
      'call_service_tool',
      { serviceId: serviceOnB.id, toolName: 'ping', arguments: {} },
      7,
      headersA,
    );
    expect(offDeckCall.isError).toBe(true);
    expect(offDeckCall.data).toMatchObject({ error_code: 'RESOURCE_OUT_OF_SCOPE' });

    // The requested deck id is stable and matches deck B.
    expect(requested.data.requestedDeckId).toBe(deckB.id);
  });

  it('repeating an identical request returns the same request without opening another approval', async () => {
    const { backendUrl, deckA, deckB, store } = await buildListeningBackend();
    const started = await startMcpServer(backendUrl, 'standard');
    mcpServer = started.server;

    const headersA = { [AGENT_DECK_DECK_ID_HEADER]: deckA.id };
    const sessionId = await openSession(started.port, 1, headersA);

    const first = await callToolMcpResult(
      started.port,
      sessionId,
      'switch_deck',
      { target: 'beta' },
      2,
      headersA,
    );
    expect(first.isError).toBe(false);

    // Same target by id resolves to the same pending request.
    const second = await callToolMcpResult(
      started.port,
      sessionId,
      'switch_deck',
      { target: deckB.id },
      3,
      headersA,
    );
    expect(second.isError).toBe(false);
    expect(second.data.requestId).toBe(first.data.requestId);
    expect(second.data.status).toBe('pending');

    const runtimeSessionId = store.findActiveRuntimeSessionByMcpSessionId(sessionId)?.sessionId;
    expect(runtimeSessionId).toBeTruthy();
    expect(store.listPendingDeckSwitchRequests(runtimeSessionId!).length).toBe(1);
  });

  it('unknown target fails without revealing deck contents or changing the binding', async () => {
    const { backendUrl, deckA, serviceOnB, store } = await buildListeningBackend();
    const started = await startMcpServer(backendUrl, 'standard');
    mcpServer = started.server;

    const headersA = { [AGENT_DECK_DECK_ID_HEADER]: deckA.id };
    const sessionId = await openSession(started.port, 1, headersA);

    const failed = await callToolMcpResult(
      started.port,
      sessionId,
      'switch_deck',
      { target: 'no-such-deck' },
      2,
      headersA,
    );
    expect(failed.isError).toBe(true);
    // No deck contents leak through the failure.
    expect(JSON.stringify(failed.data)).not.toContain('svc-b');
    expect(JSON.stringify(failed.data)).not.toContain('beta');
    expect(failed.data.requestId).toBeUndefined();

    const runtimeSessionId = store.findActiveRuntimeSessionByMcpSessionId(sessionId)?.sessionId;
    expect(runtimeSessionId).toBeTruthy();
    expect(store.listPendingDeckSwitchRequests(runtimeSessionId!)).toHaveLength(0);

    const bound = await callToolMcpResult(started.port, sessionId, 'get_bound_deck', {}, 3, headersA);
    expect(bound.isError).toBe(false);
    expect(bound.data.id).toBe(deckA.id);

    const offDeckTools = await callToolMcpResult(
      started.port,
      sessionId,
      'list_service_tools',
      { serviceId: serviceOnB.id },
      4,
      headersA,
    );
    expect(offDeckTools.data).toMatchObject({ error_code: 'RESOURCE_OUT_OF_SCOPE' });
  });

  it('requesting the already-active deck opens no approval', async () => {
    const { backendUrl, deckA, store } = await buildListeningBackend();
    const started = await startMcpServer(backendUrl, 'standard');
    mcpServer = started.server;

    const headersA = { [AGENT_DECK_DECK_ID_HEADER]: deckA.id };
    const sessionId = await openSession(started.port, 1, headersA);

    const same = await callToolMcpResult(
      started.port,
      sessionId,
      'switch_deck',
      { target: deckA.id },
      2,
      headersA,
    );
    expect(same.isError).toBe(false);
    expect(same.data.status).toBe('already_on_deck');
    expect(same.data.requestId).toBeUndefined();

    const runtimeSessionId = store.findActiveRuntimeSessionByMcpSessionId(sessionId)?.sessionId;
    expect(runtimeSessionId).toBeTruthy();
    expect(store.listPendingDeckSwitchRequests(runtimeSessionId!)).toHaveLength(0);
  });

  describe('AGENT_DECK_DECK_SWITCH_APPROVAL=client', () => {
    const SECRET = 'test-admin-secret-0123456789abcdef';
    let savedMode: string | undefined;
    let savedSecret: string | undefined;

    beforeEach(() => {
      savedMode = process.env.AGENT_DECK_DECK_SWITCH_APPROVAL;
      savedSecret = process.env.AGENT_DECK_ADMIN_SECRET;
      process.env.AGENT_DECK_DECK_SWITCH_APPROVAL = 'client';
      process.env.AGENT_DECK_ADMIN_SECRET = SECRET;
    });

    afterEach(() => {
      for (const [key, value] of [
        ['AGENT_DECK_DECK_SWITCH_APPROVAL', savedMode],
        ['AGENT_DECK_ADMIN_SECRET', savedSecret],
      ] as const) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    });

    it('commits a local session-only switch at once: the client prompt was the approval', async () => {
      const { backendUrl, deckA, deckB, store, audit } = await buildListeningBackend();
      const started = await startMcpServer(backendUrl, 'standard');
      mcpServer = started.server;

      const headersA = { [AGENT_DECK_DECK_ID_HEADER]: deckA.id };
      const sessionId = await openSession(started.port, 1, headersA);

      const switched = await callToolMcpResult(
        started.port,
        sessionId,
        'switch_deck',
        { target: 'beta' },
        2,
        headersA,
      );
      expect(switched.isError).toBe(false);
      expect(switched.data).toMatchObject({ decision: 'session', status: 'consumed', approvedVia: 'client' });
      expect(switched.data.refresh).toMatchObject({ tool: 'get_session_context' });
      expect(switched.data.message).toContain('get_session_context');
      expect(switched.data).not.toHaveProperty('approvalUrl');

      const runtimeSessionId = store.findActiveRuntimeSessionByMcpSessionId(sessionId)?.sessionId;
      expect(store.listPendingDeckSwitchRequests(runtimeSessionId!)).toHaveLength(0);
      // NOT-632: the audit ledger records the commit as client-approved.
      expect(audit.list({ limit: 20 }).filter((entry) => entry.event === 'deck_switch.approved')).toEqual([
        expect.objectContaining({
          actor: 'local-launch',
          targetId: deckB.id,
          outcome: 'succeeded',
          reasonCode: 'client_approved',
        }),
      ]);

      const after = await callToolMcpResult(started.port, sessionId, 'get_session_context', {}, 3, headersA);
      expect(after.data.effective_deck_id).toBe(deckB.id);
      expect(after.data.operatingInstructions).toBe('SWITCH-MARKER-BETA\n');
    });

    it('is off unless set: the request stays pending for human approval', async () => {
      delete process.env.AGENT_DECK_DECK_SWITCH_APPROVAL;
      const { backendUrl, deckA, store } = await buildListeningBackend();
      const started = await startMcpServer(backendUrl, 'standard');
      mcpServer = started.server;

      const headersA = { [AGENT_DECK_DECK_ID_HEADER]: deckA.id };
      const sessionId = await openSession(started.port, 1, headersA);
      const requested = await callToolMcpResult(
        started.port,
        sessionId,
        'switch_deck',
        { target: 'beta' },
        2,
        headersA,
      );
      expect(requested.data.status).toBe('pending');
      // NOT-632: the pending payload names an absolute approval link.
      const runtimeSessionId = store.findActiveRuntimeSessionByMcpSessionId(sessionId)?.sessionId;
      expect(requested.data.approvalUrl).toBe(deckSwitchApprovalUrl(requested.data.requestId, runtimeSessionId!));
      expect(requested.data.message).toContain(requested.data.approvalUrl);
      const after = await callToolMcpResult(started.port, sessionId, 'get_session_context', {}, 3, headersA);
      expect(after.data.effective_deck_id).toBe(deckA.id);
    });
  });

  it('embeds no approval capability or commit credential in the tool response', async () => {
    const { backendUrl, deckA } = await buildListeningBackend();
    const started = await startMcpServer(backendUrl, 'standard');
    mcpServer = started.server;

    const headersA = { [AGENT_DECK_DECK_ID_HEADER]: deckA.id };
    const sessionId = await openSession(started.port, 1, headersA);

    const requested = await callToolMcpResult(
      started.port,
      sessionId,
      'switch_deck',
      { target: 'beta' },
      2,
      headersA,
    );
    expect(requested.isError).toBe(false);

    // NOT-632: the absolute approval page is the one link; everything else
    // stays free of approval capability and credentials.
    const { approvalUrl, message, ...rest } = requested.data;
    expect(['http:', 'https:']).toContain(new URL(approvalUrl).protocol);
    expect(new URL(approvalUrl).pathname).toBe('/deck-switch/approve');
    expect(message).toContain(approvalUrl);
    for (const forbidden of ['resolve', 'commit', 'token', 'secret', 'cookie', 'bearer', 'authoriz', 'credential', 'challenge']) {
      expect(String(message).replace(approvalUrl, '').toLowerCase()).not.toContain(forbidden);
    }
    const serialized = JSON.stringify(rest).toLowerCase();
    for (const forbidden of [
      'approv',
      'resolve',
      'commit',
      'token',
      'secret',
      'cookie',
      'bearer',
      'authoriz',
      'credential',
      'challenge',
      'http://',
      'https://',
      'ws://',
    ]) {
      expect(serialized, `response must not contain ${forbidden}`).not.toContain(forbidden);
    }
    // No deck payload beyond display-safe id/name labels.
    expect(serialized).not.toContain('services');
    expect(serialized).not.toContain('playbook');
  });

  it('NOT-298: session-only switch on a launch session without workspaceRoot rebinds without reconnect', async () => {
    const { backendUrl, deckA, deckB, serviceOnA, serviceOnB, store } = await buildListeningBackend();
    const started = await startMcpServer(backendUrl, 'standard');
    mcpServer = started.server;

    const headersA = { [AGENT_DECK_DECK_ID_HEADER]: deckA.id };
    const sessionId = await openSession(started.port, 1, headersA);

    const before = await callToolMcpResult(
      started.port,
      sessionId,
      'get_session_context',
      {},
      2,
      headersA,
    );
    expect(before.isError).toBe(false);
    expect(before.data.effective_deck_id).toBe(deckA.id);
    expect(before.data.display_summary).toContain('alpha');
    expect(before.data.operatingInstructions).toBe('SWITCH-MARKER-ALPHA\n');

    const requested = await callToolMcpResult(
      started.port,
      sessionId,
      'switch_deck',
      { target: 'beta' },
      3,
      headersA,
    );
    expect(requested.isError).toBe(false);
    expect(requested.data.status).toBe('pending');

    const runtimeSessionId = store.findActiveRuntimeSessionByMcpSessionId(sessionId)?.sessionId;
    expect(runtimeSessionId).toBeTruthy();
    const pending = store.listPendingDeckSwitchRequests(runtimeSessionId!);
    expect(pending).toHaveLength(1);
    expect(pending[0].workspaceRoot).toBeUndefined();

    const resolve = await fetch(
      `${backendUrl}/api/trusted-session/deck-switch/${requested.data.requestId}/resolve`,
      {
        method: 'POST',
        headers: {
          ...dashboardAuthHeaders(store),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ runtimeSessionId, decision: 'session' }),
      },
    );
    expect(resolve.status).toBe(200);

    // Same MCP transport session — no reconnect — now scoped to beta.
    const after = await callToolMcpResult(
      started.port,
      sessionId,
      'get_session_context',
      {},
      4,
      headersA,
    );
    expect(after.isError).toBe(false);
    expect(after.data.effective_deck_id).toBe(deckB.id);
    expect(after.data.display_summary).toContain('beta');
    // NOT-375: the one live refresh returns only the new deck's instructions.
    expect(after.data.operatingInstructions).toBe('SWITCH-MARKER-BETA\n');
    expect(JSON.stringify(after.data)).not.toContain('SWITCH-MARKER-ALPHA');

    const boundAfter = await callToolMcpResult(
      started.port,
      sessionId,
      'get_bound_deck',
      {},
      7,
      headersA,
    );
    expect(boundAfter.isError).toBe(false);
    expect(boundAfter.data.operatingInstructions).toBe('SWITCH-MARKER-BETA\n');

    const offDeck = await callToolMcpResult(
      started.port,
      sessionId,
      'call_service_tool',
      { serviceId: serviceOnA.id, toolName: 'ping', arguments: {} },
      5,
      headersA,
    );
    expect(offDeck.isError).toBe(true);
    expect(offDeck.data).toMatchObject({ error_code: 'RESOURCE_OUT_OF_SCOPE' });

    const onDeck = await callToolMcpResult(
      started.port,
      sessionId,
      'call_service_tool',
      { serviceId: serviceOnB.id, toolName: 'ping', arguments: {} },
      6,
      headersA,
    );
    expect(onDeck.isError).toBe(false);

    // A fresh session with the same launch header returns to the configured default.
    const freshSession = await openSession(started.port, 20, headersA);
    const fresh = await callToolMcpResult(
      started.port,
      freshSession,
      'get_session_context',
      {},
      21,
      headersA,
    );
    expect(fresh.isError).toBe(false);
    expect(fresh.data.effective_deck_id).toBe(deckA.id);
    expect(fresh.data.display_summary).toContain('alpha');
  });
});
