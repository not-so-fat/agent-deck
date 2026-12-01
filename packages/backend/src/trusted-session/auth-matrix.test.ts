import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import {
  AGENT_DECK_CLIENT_HEADER,
  AGENT_DECK_DASHBOARD_CLIENT,
  AGENT_DECK_SESSION_HEADER,
} from '@agent-deck/shared';

import { DatabaseManager } from '../models/database';
import { ClientGrantStore } from '../auth/client-grants';
import { AuditStore } from '../audit/store';
import { PatchManager } from '../playbooks/patch-manager';
import { PlaybookManager } from '../playbooks/playbook-manager';
import { registerDeckRoutes } from '../routes/decks';
import { registerCredentialRoutes } from '../routes/credentials';
import { registerAgentGrantRoutes } from '../routes/agent-grants';
import { registerPlaybookPatchRoutes } from '../routes/playbook-patches';
import { registerPlaybookRoutes } from '../routes/playbooks';
import { registerServiceRoutes } from '../routes/services';
import { registerDashboardAuthRoutes, registerTrustedSessionRoutes } from '../routes/trusted-session';
import { dashboardAuthHeaders } from '../test/auth-fixtures';
import { registerHttpPolicyHook } from '../trusted-session/policy-hook';
import { TrustedSessionStore } from '../trusted-session/store';
import type { ServiceManager } from '../services/service-manager';

describe('trusted session auth matrix (§8)', () => {
  const servers: Array<Awaited<ReturnType<typeof Fastify>>> = [];

  afterEach(async () => {
    while (servers.length) {
      await servers.pop()?.close();
    }
  });

  async function buildApp() {
    const db = new DatabaseManager(':memory:');
    const boundDeck = await db.createDeck({ name: 'bound' });
    const otherDeck = await db.createDeck({ name: 'other' });

    const serviceOnBound = await db.createService({
      name: 'bound-svc',
      type: 'mcp',
      url: 'http://127.0.0.1:9/mcp',
    });
    await db.addServiceToDeck({ deckId: boundDeck.id, serviceId: serviceOnBound.id, position: 0 });
    // In the collection but on no deck: visible to agent-admin, hidden from normal agents.
    const serviceOffDeck = await db.createService({
      name: 'off-deck-svc',
      type: 'mcp',
      url: 'http://127.0.0.1:9/off-deck',
    });
    const playbook = await db.createPlaybook({
      id: 'pb_auth_matrix_test',
      title: 'test-pb',
      body: 'body',
      triggers: ['test'],
    });
    await db.addPlaybookToDeck({ deckId: boundDeck.id, playbookId: playbook.id, position: 0 });

    const store = new TrustedSessionStore(db.getSqliteDatabase());
    const session = store.createRuntimeSession({
      deckId: boundDeck.id,
    });

    const playbookManager = new PlaybookManager(db);
    const patchManager = new PatchManager(db, playbookManager);
    const grantStore = new ClientGrantStore(db.getSqliteDatabase());
    const audit = new AuditStore(db.getSqliteDatabase());

    const fastify = Fastify();
    fastify.decorate('db', db);
    fastify.decorate('trustedSessionStore', store);
    fastify.decorate('serviceManager', {
      discoverServiceTools: async () => [],
      callServiceTool: async () => ({ success: true, result: {} }),
      getAllServices: async () => [serviceOnBound, serviceOffDeck],
      getService: async (id: string) =>
        id === serviceOnBound.id ? serviceOnBound : id === serviceOffDeck.id ? serviceOffDeck : null,
      updateToolSettings: async (id: string) =>
        id === serviceOnBound.id ? serviceOnBound : null,
    } as unknown as ServiceManager);
    fastify.decorate('broadcastServiceUpdate', () => {});
    fastify.decorate('storeWriter', { writeDeck: async () => {} });
    fastify.decorate('credentialManager', {
      applySecretStatus: async (credentials: unknown[]) => credentials,
      list: async () => [{ id: 'cred_matrix', label: 'matrix key', envName: 'MATRIX_KEY' }],
    });
    fastify.decorate('playbookManager', playbookManager);
    fastify.decorate('patchManager', patchManager);
    fastify.decorate('grantStore', grantStore);
    fastify.decorate('auditStore', audit);

    registerHttpPolicyHook(fastify);
    await fastify.register(registerServiceRoutes, { prefix: '/api/services' });
    await fastify.register(registerCredentialRoutes, { prefix: '/api/credentials' });
    await fastify.register(registerPlaybookRoutes, { prefix: '/api/playbooks' });
    await fastify.register(registerPlaybookPatchRoutes, { prefix: '/api/playbook-patches' });
    await fastify.register(registerDeckRoutes, { prefix: '/api/decks', storeWriter: { writeDeck: async () => {} } });
    await fastify.register(registerTrustedSessionRoutes, { prefix: '/api/trusted-session' });
    await fastify.register(registerDashboardAuthRoutes, { prefix: '/api/dashboard-auth' });
    await fastify.register(registerAgentGrantRoutes, { prefix: '/api' });
    await fastify.ready();
    servers.push(fastify);

    return { fastify, db, session, boundDeck, otherDeck, store, audit, serviceOnBound, serviceOffDeck, playbook };
  }

  it('exchanges a one-shot nonce for a persistent dashboard cookie', async () => {
    const { fastify, db, store } = await buildApp();
    store.createDashboardNonce('dashboard-test-nonce', new Date(Date.now() + 60_000).toISOString());

    const exchange = await fastify.inject({
      method: 'POST',
      url: '/api/dashboard-auth/bootstrap/session',
      payload: { nonce: 'dashboard-test-nonce' },
    });
    expect(exchange.statusCode).toBe(200);
    const cookie = exchange.headers['set-cookie'];
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Strict');
    expect(cookie).toContain('Max-Age=2592000');

    const encodedToken = String(cookie).match(/agent_deck_dashboard=([^;]+)/)?.[1];
    expect(encodedToken).toBeTruthy();
    const restartedStore = new TrustedSessionStore(db.getSqliteDatabase());
    expect(restartedStore.validateAndTouchDashboardSession(decodeURIComponent(encodedToken!))).toBe(true);

    const replay = await fastify.inject({
      method: 'POST',
      url: '/api/dashboard-auth/bootstrap/session',
      payload: { nonce: 'dashboard-test-nonce' },
    });
    expect(replay.statusCode).toBe(410);
  });

  it('returns 401 for every Grants page API without an owner session', async () => {
    const { fastify, boundDeck } = await buildApp();
    const create = await fastify.inject({
      method: 'POST',
      url: '/api/agent-grants',
      payload: { label: 'unauthorized', defaultDeck: boundDeck.id },
    });
    expect(create.statusCode).toBe(401);

    const list = await fastify.inject({ method: 'GET', url: '/api/agent-grants' });
    expect(list.statusCode).toBe(401);

    const revoke = await fastify.inject({
      method: 'POST',
      url: '/api/agent-grants/ag_missing/revoke',
    });
    expect(revoke.statusCode).toBe(401);

    const pageContext = await fastify.inject({
      method: 'GET',
      url: '/api/dashboard-auth/context',
    });
    expect(pageContext.statusCode).toBe(401);
  });

  it('forged legacy deck header does not expand agent access to dashboard-only routes', async () => {
    const { fastify, session, otherDeck } = await buildApp();
    const response = await fastify.inject({
      method: 'POST',
      url: '/api/services',
      headers: {
        [AGENT_DECK_SESSION_HEADER]: session.sessionId,
        'x-agent-deck-deck-id': otherDeck.id,
        [AGENT_DECK_CLIENT_HEADER]: AGENT_DECK_DASHBOARD_CLIENT,
      },
      payload: { name: 'forged', type: 'mcp', url: 'http://127.0.0.1:9/x' },
    });

    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error_code: 'DASHBOARD_REQUIRED' });
  });

  it('normal agent cannot GET a non-bound deck by id', async () => {
    const { fastify, session, otherDeck } = await buildApp();
    const response = await fastify.inject({
      method: 'GET',
      url: `/api/decks/${otherDeck.id}`,
      headers: { [AGENT_DECK_SESSION_HEADER]: session.sessionId },
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error_code: 'RESOURCE_OUT_OF_SCOPE' });
  });

  it('agent-admin can GET a non-bound deck by id (NOT-84 bind/switch resolve)', async () => {
    const { fastify, session, store, otherDeck } = await buildApp();
    store.elevateSessionToAdmin(session.sessionId);

    const response = await fastify.inject({
      method: 'GET',
      url: `/api/decks/${otherDeck.id}`,
      headers: { [AGENT_DECK_SESSION_HEADER]: session.sessionId },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().data).toMatchObject({ id: otherDeck.id, name: 'other' });
  });

  it('agent without elevation is denied deck creation', async () => {
    const { fastify, session } = await buildApp();
    const response = await fastify.inject({
      method: 'POST',
      url: '/api/decks',
      headers: { [AGENT_DECK_SESSION_HEADER]: session.sessionId },
      payload: { name: 'new-deck' },
    });

    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error_code: 'ADMIN_REQUIRED' });
  });

  it('dashboard session can create a deck without agent-admin elevation (NOT-153)', async () => {
    const { fastify, store } = await buildApp();
    const response = await fastify.inject({
      method: 'POST',
      url: '/api/decks',
      headers: dashboardAuthHeaders(store),
      payload: { name: 'dashboard-created', isActive: false },
    });

    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({
      success: true,
      data: { name: 'dashboard-created', isActive: false },
    });
  });

  it('elevation request → dashboard approve → deck creation succeeds', async () => {
    const { fastify, session, store, audit } = await buildApp();

    const requestElevation = await fastify.inject({
      method: 'POST',
      url: '/api/trusted-session/admin/request-elevation',
      headers: { [AGENT_DECK_SESSION_HEADER]: session.sessionId },
      payload: { runtimeSessionId: session.sessionId },
    });
    expect(requestElevation.statusCode).toBe(200);
    const { challengeId } = requestElevation.json().data as { challengeId: string };

    const approve = await fastify.inject({
      method: 'POST',
      url: '/api/trusted-session/admin/approve',
      headers: dashboardAuthHeaders(store),
      payload: { challengeId, runtimeSessionId: session.sessionId },
    });
    expect(approve.statusCode).toBe(200);

    const elevated = store.getRuntimeSessionRow(session.sessionId);
    expect(elevated?.mode).toBe('agent-admin');

    const createDeck = await fastify.inject({
      method: 'POST',
      url: '/api/decks',
      headers: { [AGENT_DECK_SESSION_HEADER]: session.sessionId },
      payload: { name: 'admin-created' },
    });
    expect(createDeck.statusCode).toBe(201);
    expect(audit.list({ limit: 10 }).filter((row) => row.event.startsWith('elevation.'))).toMatchObject([
      { actor: 'owner', event: 'elevation.approved', targetId: session.sessionId, outcome: 'succeeded' },
      { actor: 'local-launch', event: 'elevation.requested', targetId: session.sessionId, outcome: 'succeeded' },
    ]);
  });

  it('owner can deny elevation exactly once and the session stays normal', async () => {
    const { fastify, session, store, audit } = await buildApp();
    const requested = await fastify.inject({
      method: 'POST',
      url: '/api/trusted-session/admin/request-elevation',
      headers: { [AGENT_DECK_SESSION_HEADER]: session.sessionId },
      payload: { runtimeSessionId: session.sessionId },
    });
    const { challengeId } = requested.json().data as { challengeId: string };
    const payload = { challengeId, runtimeSessionId: session.sessionId };
    const denied = await fastify.inject({
      method: 'POST', url: '/api/trusted-session/admin/deny', headers: dashboardAuthHeaders(store), payload,
    });
    const replay = await fastify.inject({
      method: 'POST', url: '/api/trusted-session/admin/deny', headers: dashboardAuthHeaders(store), payload,
    });
    expect(denied.statusCode).toBe(200);
    expect(replay.statusCode).toBe(410);
    expect(store.getRuntimeSessionRow(session.sessionId)?.mode).toBe('normal');
    expect(audit.list({ limit: 10 }).filter((row) => row.event === 'elevation.denied')).toMatchObject([
      { actor: 'owner', targetId: session.sessionId, outcome: 'denied', reasonCode: 'owner_denied' },
    ]);
  });

  it('records a denied local deck selection without adding a prompt', async () => {
    const { fastify, session, otherDeck, audit } = await buildApp();
    const denied = await fastify.inject({
      method: 'POST',
      url: '/api/trusted-session/bind-workspace',
      headers: { [AGENT_DECK_SESSION_HEADER]: session.sessionId },
      payload: { workspaceRoot: '/workspace', deckId: otherDeck.id },
    });
    expect(denied.statusCode).toBe(403);
    expect(audit.list({ limit: 10 })).toMatchObject([
      {
        actor: 'local-launch',
        event: 'deck.selection_denied',
        targetId: otherDeck.id,
        outcome: 'denied',
        reasonCode: 'deck_fixed',
      },
    ]);
  });

  it('lists pending admin challenges for menubar', async () => {
    const { fastify, session } = await buildApp();

    await fastify.inject({
      method: 'POST',
      url: '/api/trusted-session/admin/request-elevation',
      headers: { [AGENT_DECK_SESSION_HEADER]: session.sessionId },
      payload: { runtimeSessionId: session.sessionId },
    });

    const list = await fastify.inject({
      method: 'GET',
      url: '/api/trusted-session/admin/challenges',
    });
    expect(list.statusCode).toBe(200);
    const data = list.json().data as Array<{ challengeId: string; approvalPath: string }>;
    expect(data).toHaveLength(1);
    expect(data[0].approvalPath).toContain('/admin/approve?challenge=');
  });

  it('C6: normal agent denied POST /api/playbooks', async () => {
    const { fastify, session } = await buildApp();
    const response = await fastify.inject({
      method: 'POST',
      url: '/api/playbooks',
      headers: { [AGENT_DECK_SESSION_HEADER]: session.sessionId },
      payload: { title: 'x', body: 'y' },
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error_code: 'DASHBOARD_REQUIRED' });
  });

  it('C6: normal agent denied PUT /api/playbooks/:id', async () => {
    const { fastify, session, playbook } = await buildApp();
    const response = await fastify.inject({
      method: 'PUT',
      url: `/api/playbooks/${playbook.id}`,
      headers: { [AGENT_DECK_SESSION_HEADER]: session.sessionId },
      payload: { body: 'updated' },
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error_code: 'DASHBOARD_REQUIRED' });
  });

  it('C6: normal agent denied PUT /api/services/:id/tool-settings', async () => {
    const { fastify, session, serviceOnBound } = await buildApp();
    const response = await fastify.inject({
      method: 'PUT',
      url: `/api/services/${serviceOnBound.id}/tool-settings`,
      headers: { [AGENT_DECK_SESSION_HEADER]: session.sessionId },
      payload: { disabled_tools: [] },
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error_code: 'DASHBOARD_REQUIRED' });
  });

  it('C6: elevated agent also denied direct playbook mutation', async () => {
    const { fastify, session, store, playbook } = await buildApp();
    store.elevateSessionToAdmin(session.sessionId);

    const response = await fastify.inject({
      method: 'PUT',
      url: `/api/playbooks/${playbook.id}`,
      headers: { [AGENT_DECK_SESSION_HEADER]: session.sessionId },
      payload: { body: 'nope' },
    });

    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error_code: 'DASHBOARD_REQUIRED' });
  });

  it('NOT-703: normal agent denied GET /api/playbooks/collection with ADMIN_REQUIRED', async () => {
    const { fastify, session } = await buildApp();
    const response = await fastify.inject({
      method: 'GET',
      url: '/api/playbooks/collection',
      headers: { [AGENT_DECK_SESSION_HEADER]: session.sessionId },
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error_code: 'ADMIN_REQUIRED' });
  });

  it('NOT-703: agent-admin can GET /api/playbooks/collection', async () => {
    const { fastify, session, store, playbook } = await buildApp();
    store.elevateSessionToAdmin(session.sessionId);

    const response = await fastify.inject({
      method: 'GET',
      url: '/api/playbooks/collection',
      headers: { [AGENT_DECK_SESSION_HEADER]: session.sessionId },
    });
    expect(response.statusCode).toBe(200);
    const data = response.json().data as Array<{ id: string }>;
    expect(data.some((entry) => entry.id === playbook.id)).toBe(true);
  });

  it('NOT-703: normal agent denied GET /api/credentials/collection with ADMIN_REQUIRED', async () => {
    const { fastify, session } = await buildApp();
    const response = await fastify.inject({
      method: 'GET',
      url: '/api/credentials/collection',
      headers: { [AGENT_DECK_SESSION_HEADER]: session.sessionId },
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error_code: 'ADMIN_REQUIRED' });
  });

  it('NOT-703: agent-admin can GET /api/credentials/collection', async () => {
    const { fastify, session, store } = await buildApp();
    store.elevateSessionToAdmin(session.sessionId);

    const response = await fastify.inject({
      method: 'GET',
      url: '/api/credentials/collection',
      headers: { [AGENT_DECK_SESSION_HEADER]: session.sessionId },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().data).toMatchObject([{ id: 'cred_matrix' }]);
  });

  it('NOT-703: normal agent lists bound-deck services only; agent-admin lists the full collection', async () => {
    const { fastify, session, store, serviceOnBound, serviceOffDeck } = await buildApp();
    const headers = { [AGENT_DECK_SESSION_HEADER]: session.sessionId };

    const normal = await fastify.inject({ method: 'GET', url: '/api/services', headers });
    expect(normal.statusCode).toBe(200);
    const normalIds = (normal.json().data as Array<{ id: string }>).map((entry) => entry.id);
    expect(normalIds).toContain(serviceOnBound.id);
    expect(normalIds).not.toContain(serviceOffDeck.id);

    store.elevateSessionToAdmin(session.sessionId);
    const elevated = await fastify.inject({ method: 'GET', url: '/api/services', headers });
    expect(elevated.statusCode).toBe(200);
    const elevatedIds = (elevated.json().data as Array<{ id: string }>).map((entry) => entry.id);
    expect(elevatedIds).toContain(serviceOnBound.id);
    expect(elevatedIds).toContain(serviceOffDeck.id);
  });

  it('launch session can read own-deck services', async () => {
    const { fastify, store, boundDeck, serviceOnBound } = await buildApp();
    const launch = store.createRuntimeSession({
      deckId: boundDeck.id,
    });

    const deckResponse = await fastify.inject({
      method: 'GET',
      url: `/api/decks/${boundDeck.id}`,
      headers: { [AGENT_DECK_SESSION_HEADER]: launch.sessionId },
    });
    expect(deckResponse.statusCode).toBe(200);
    expect(deckResponse.json().data).toMatchObject({ id: boundDeck.id });

    const servicesResponse = await fastify.inject({
      method: 'GET',
      url: '/api/services',
      headers: { [AGENT_DECK_SESSION_HEADER]: launch.sessionId },
    });
    expect(servicesResponse.statusCode).toBe(200);
    const data = servicesResponse.json().data as Array<{ id: string }>;
    expect(data.some((s) => s.id === serviceOnBound.id)).toBe(true);
  });

  it('launch session cannot read other-deck resources', async () => {
    const { fastify, store, boundDeck, otherDeck } = await buildApp();
    const launch = store.createRuntimeSession({
      deckId: boundDeck.id,
    });

    const response = await fastify.inject({
      method: 'GET',
      url: `/api/decks/${otherDeck.id}`,
      headers: { [AGENT_DECK_SESSION_HEADER]: launch.sessionId },
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error_code: 'RESOURCE_OUT_OF_SCOPE' });
  });

  it('launch session can propose signal_only playbook patch', async () => {
    const { fastify, store, boundDeck, playbook } = await buildApp();
    const launch = store.createRuntimeSession({
      deckId: boundDeck.id,
    });

    const response = await fastify.inject({
      method: 'POST',
      url: '/api/playbook-patches',
      headers: { [AGENT_DECK_SESSION_HEADER]: launch.sessionId },
      payload: {
        kind: 'signal_only',
        playbook_id: playbook.id,
        rationale: 'Note for later',
        evidence: {
          failure_summary: 'One-off',
          user_feedback_excerpt: 'just note this',
        },
      },
    });
    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({
      success: true,
      data: { kind: 'signal_only' },
    });
  });
});
