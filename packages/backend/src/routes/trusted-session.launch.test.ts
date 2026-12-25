import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { AGENT_DECK_SESSION_HEADER } from '@agent-deck/shared';

import { resolveRoutePolicy } from '../trusted-session/route-policy-registry';

import { AuditStore } from '../audit/store';
import { DatabaseManager } from '../models/database';
import { registerTrustedSessionRoutes } from '../routes/trusted-session';
import { registerHttpPolicyHook } from '../trusted-session/policy-hook';
import { TrustedSessionStore } from '../trusted-session/store';
import { dashboardAuthHeaders } from '../test/auth-fixtures';

describe('trusted-session launch routes (NOT-105)', () => {
  const servers: Array<Awaited<ReturnType<typeof Fastify>>> = [];
  // NOT-1439: connect-deck requires the admin secret (requireTrustedWriter);
  // every direct inject below sends it as a Bearer, as /mcp does.
  const CONNECT_SECRET = 'not703-standing-admin-test-secret-0123456789';
  let savedConnectSecret: string | undefined;

  afterEach(async () => {
    while (servers.length) {
      await servers.pop()?.close();
    }
    if (savedConnectSecret === undefined) {
      delete process.env.AGENT_DECK_ADMIN_SECRET;
    } else {
      process.env.AGENT_DECK_ADMIN_SECRET = savedConnectSecret;
    }
    savedConnectSecret = undefined;
  });

  async function buildApp() {
    savedConnectSecret ??= process.env.AGENT_DECK_ADMIN_SECRET;
    process.env.AGENT_DECK_ADMIN_SECRET = CONNECT_SECRET;
    const db = new DatabaseManager(':memory:');
    const boundDeck = await db.createDeck({ name: 'bound' });
    const otherDeck = await db.createDeck({ name: 'other' });
    const store = new TrustedSessionStore(db.getSqliteDatabase());
    const audit = new AuditStore(db.getSqliteDatabase());

    const fastify = Fastify();
    fastify.decorate('db', db);
    fastify.decorate('trustedSessionStore', store);
    fastify.decorate('auditStore', audit);
    registerHttpPolicyHook(fastify);
    await fastify.register(registerTrustedSessionRoutes, { prefix: '/api/trusted-session' });
    await fastify.ready();
    servers.push(fastify);

    return { fastify, store, audit, boundDeck, otherDeck, db };
  }

  it('connect-deck creates a launch session', async () => {
    const { fastify, boundDeck } = await buildApp();
    const response = await fastify.inject({
      method: 'POST',
      url: '/api/trusted-session/mcp/connect-deck',
      headers: { authorization: `Bearer ${CONNECT_SECRET}` },
      payload: { deckId: boundDeck.id },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      success: true,
      data: {
        deckId: boundDeck.id,
        deckName: 'bound',
        mode: 'normal',
      },
    });
    expect(response.json().data.sessionId).toMatch(/^ses_/);
  });

  it('connect-deck returns 404 for unknown deck', async () => {
    const { fastify } = await buildApp();
    const response = await fastify.inject({
      method: 'POST',
      url: '/api/trusted-session/mcp/connect-deck',
      headers: { authorization: `Bearer ${CONNECT_SECRET}` },
      payload: { deckId: '00000000-0000-4000-8000-000000000099' },
    });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ success: false, error: 'Deck not found' });
  });

  // Standalone (NOT-1378 repair): reachable without a successful name
  // resolution. Pre-fix these already failed closed (id-only lookup →
  // 404), so this guards against a default-fallback or first-match fix.
  it('connect-deck returns 404 for unknown or ambiguous deck name', async () => {
    const { fastify, db } = await buildApp();

    // An unknown deck *name* fails the same way (no default-deck fallback).
    const unknownName = await fastify.inject({
      method: 'POST',
      url: '/api/trusted-session/mcp/connect-deck',
      headers: { authorization: `Bearer ${CONNECT_SECRET}` },
      payload: { deckId: 'no-such-deck' },
    });
    expect(unknownName.statusCode).toBe(404);
    expect(unknownName.json()).toMatchObject({ success: false, error: 'Deck not found' });

    // A name matching two decks case-insensitively is ambiguous → 404.
    await db.createDeck({ name: 'BOUND' });
    const ambiguous = await fastify.inject({
      method: 'POST',
      url: '/api/trusted-session/mcp/connect-deck',
      headers: { authorization: `Bearer ${CONNECT_SECRET}` },
      payload: { deckId: 'bound' },
    });
    expect(ambiguous.statusCode).toBe(404);
    expect(ambiguous.json()).toMatchObject({ success: false, error: 'Deck not found' });
  });

  it('connect-deck reuses active launch session for same mcpSessionId', async () => {
    const { fastify, boundDeck } = await buildApp();
    const first = await fastify.inject({
      method: 'POST',
      url: '/api/trusted-session/mcp/connect-deck',
      headers: { authorization: `Bearer ${CONNECT_SECRET}` },
      payload: { deckId: boundDeck.id, mcpSessionId: 'mcp-reuse' },
    });
    const second = await fastify.inject({
      method: 'POST',
      url: '/api/trusted-session/mcp/connect-deck',
      headers: { authorization: `Bearer ${CONNECT_SECRET}` },
      payload: { deckId: boundDeck.id, mcpSessionId: 'mcp-reuse' },
    });
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(second.json().data.sessionId).toBe(first.json().data.sessionId);

    // The deck *name* is the same canonical deck: a follow-up connect for
    // the same MCP session presenting the name reuses the UUID-bound
    // session instead of being treated as a different deck.
    const byName = await fastify.inject({
      method: 'POST',
      url: '/api/trusted-session/mcp/connect-deck',
      headers: { authorization: `Bearer ${CONNECT_SECRET}` },
      payload: { deckId: 'bound', mcpSessionId: 'mcp-reuse' },
    });
    expect(byName.statusCode).toBe(200);
    expect(byName.json().data).toMatchObject({ deckId: boundDeck.id, deckName: 'bound' });
    expect(byName.json().data.sessionId).toBe(first.json().data.sessionId);
  });

  it('connect-deck rejects same mcpSessionId with a different deck', async () => {
    const { fastify, boundDeck, otherDeck } = await buildApp();
    await fastify.inject({
      method: 'POST',
      url: '/api/trusted-session/mcp/connect-deck',
      headers: { authorization: `Bearer ${CONNECT_SECRET}` },
      payload: { deckId: boundDeck.id, mcpSessionId: 'mcp-deck-fixed' },
    });

    const response = await fastify.inject({
      method: 'POST',
      url: '/api/trusted-session/mcp/connect-deck',
      headers: { authorization: `Bearer ${CONNECT_SECRET}` },
      payload: { deckId: otherDeck.id, mcpSessionId: 'mcp-deck-fixed' },
    });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ error_code: 'GRANT_REQUIRED' });
  });

  it('NOT-1439: connect-deck without the admin secret creates no session, with or without grantId', async () => {
    const { fastify, db, boundDeck } = await buildApp();
    const rowCount = () =>
      (db.getSqliteDatabase().prepare('SELECT COUNT(*) AS n FROM runtime_sessions').get() as { n: number }).n;
    const before = rowCount();
    for (const payload of [
      { deckId: boundDeck.id, mcpSessionId: 'mcp-no-proof' },
      { deckId: boundDeck.id, mcpSessionId: 'mcp-no-proof-grant', grantId: 'ag_test00000000000000000000000001' },
    ]) {
      const response = await fastify.inject({
        method: 'POST',
        url: '/api/trusted-session/mcp/connect-deck',
        payload,
      });
      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({ error_code: 'DASHBOARD_REQUIRED' });
    }
    expect(rowCount()).toBe(before);
    expect(resolveRoutePolicy('POST', '/api/trusted-session/mcp/connect-deck')).toBe(
      'requireTrustedWriter',
    );
  });

  it('bind-workspace launch session: same deck any path succeeds with deckFixed', async () => {
    const { fastify, store, boundDeck } = await buildApp();
    const launch = store.createRuntimeSession({
      deckId: boundDeck.id,
    });

    const response = await fastify.inject({
      method: 'POST',
      url: '/api/trusted-session/bind-workspace',
      headers: { [AGENT_DECK_SESSION_HEADER]: launch.sessionId },
      payload: { workspaceRoot: '/nope/x', deckId: boundDeck.id },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      success: true,
      data: { deckFixed: true },
    });
  });

  it('bind-workspace launch session: different deck → DECK_FIXED', async () => {
    const { fastify, store, boundDeck, otherDeck } = await buildApp();
    const launch = store.createRuntimeSession({
      deckId: boundDeck.id,
    });

    const response = await fastify.inject({
      method: 'POST',
      url: '/api/trusted-session/bind-workspace',
      headers: { [AGENT_DECK_SESSION_HEADER]: launch.sessionId },
      payload: { workspaceRoot: '/nope/x', deckId: otherDeck.id },
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error_code: 'DECK_FIXED' });
  });

  it('bind-workspace launch session: DECK_FIXED even after elevation without updateAssignment', async () => {
    const { fastify, store, boundDeck, otherDeck } = await buildApp();
    const launch = store.createRuntimeSession({
      deckId: boundDeck.id,
    });
    store.elevateSessionToAdmin(launch.sessionId);

    const response = await fastify.inject({
      method: 'POST',
      url: '/api/trusted-session/bind-workspace',
      headers: { [AGENT_DECK_SESSION_HEADER]: launch.sessionId },
      payload: { workspaceRoot: '/nope/x', deckId: otherDeck.id },
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error_code: 'DECK_FIXED' });
  });

  it('bind-workspace launch session: updateAssignment requires elevation', async () => {
    const { fastify, store, boundDeck, otherDeck } = await buildApp();
    const launch = store.createRuntimeSession({
      deckId: boundDeck.id,
    });

    const response = await fastify.inject({
      method: 'POST',
      url: '/api/trusted-session/bind-workspace',
      headers: { [AGENT_DECK_SESSION_HEADER]: launch.sessionId },
      payload: { workspaceRoot: '/nope/x', deckId: otherDeck.id, updateAssignment: true },
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error_code: 'ADMIN_REQUIRED' });
  });

  it('bind-workspace launch session: elevated updateAssignment switches deck', async () => {
    const { fastify, store, boundDeck, otherDeck } = await buildApp();
    const launch = store.createRuntimeSession({
      deckId: boundDeck.id,
    });
    store.elevateSessionToAdmin(launch.sessionId);

    const response = await fastify.inject({
      method: 'POST',
      url: '/api/trusted-session/bind-workspace',
      headers: { [AGENT_DECK_SESSION_HEADER]: launch.sessionId },
      payload: { workspaceRoot: '/nope/x', deckId: otherDeck.id, updateAssignment: true },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      success: true,
      data: {
        deckId: otherDeck.id,
        assignmentUpdated: true,
      },
    });
    expect(store.getRuntimeSessionRow(launch.sessionId)?.deck_id).toBe(otherDeck.id);
  });

  describe('standing deck-admin (NOT-703)', () => {
    const ADMIN_SECRET = 'not703-standing-admin-test-secret-0123456789';
    let savedAdminSecret: string | undefined;

    function useAdminSecret(value: string | undefined) {
      if (value === undefined) {
        delete process.env.AGENT_DECK_ADMIN_SECRET;
      } else {
        process.env.AGENT_DECK_ADMIN_SECRET = value;
      }
    }

    // NOTE: the ticket names this route `select-deck`; the route at the
    // cited location (updateAssignment + setRuntimeSessionDeck) is
    // `bind-workspace` — there is no select-deck route in this codebase.
    it('bind-workspace updateAssignment from a standing-admin session returns DECK_FIXED', async () => {
      const { fastify, store, audit, boundDeck, otherDeck } = await buildApp();
      const launch = store.createRuntimeSession({ deckId: boundDeck.id });
      store.markSessionStandingAdmin(launch.sessionId);

      const response = await fastify.inject({
        method: 'POST',
        url: '/api/trusted-session/bind-workspace',
        headers: { [AGENT_DECK_SESSION_HEADER]: launch.sessionId },
        payload: { workspaceRoot: '/nope/x', deckId: otherDeck.id, updateAssignment: true },
      });
      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({ error_code: 'DECK_FIXED' });
      expect(store.getRuntimeSessionRow(launch.sessionId)?.deck_id).toBe(boundDeck.id);
      expect(
        audit.list({ limit: 10 }).filter((row) => row.event === 'deck.selection_denied'),
      ).toMatchObject([{ outcome: 'denied', reasonCode: 'standing_admin' }]);
    });

    it('connect-deck with the correct standing secret marks the session standing admin', async () => {
      savedAdminSecret = process.env.AGENT_DECK_ADMIN_SECRET;
      try {
        useAdminSecret(ADMIN_SECRET);
        const { fastify, store, boundDeck } = await buildApp();
        const response = await fastify.inject({
          method: 'POST',
          url: '/api/trusted-session/mcp/connect-deck',
          headers: { authorization: `Bearer ${ADMIN_SECRET}` },
          payload: {
            deckId: boundDeck.id,
            mcpSessionId: 'mcp-standing-ok',
            standingAdminSecret: ADMIN_SECRET,
          },
        });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toMatchObject({
          success: true,
          data: { deckId: boundDeck.id, mode: 'agent-admin' },
        });
        const sessionId = response.json().data.sessionId as string;
        expect(store.isSessionStandingAdmin(sessionId)).toBe(true);
        expect(JSON.stringify(response.json())).not.toContain(ADMIN_SECRET);
      } finally {
        useAdminSecret(savedAdminSecret);
      }
    });

    it('connect-deck with a wrong secret stays normal and is not an error', async () => {
      savedAdminSecret = process.env.AGENT_DECK_ADMIN_SECRET;
      try {
        useAdminSecret(ADMIN_SECRET);
        const { fastify, store, boundDeck } = await buildApp();
        const response = await fastify.inject({
          method: 'POST',
          url: '/api/trusted-session/mcp/connect-deck',
          headers: { authorization: `Bearer ${ADMIN_SECRET}` },
          payload: {
            deckId: boundDeck.id,
            mcpSessionId: 'mcp-standing-wrong',
            standingAdminSecret: 'wrong-secret-value-that-does-not-match-00',
          },
        });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toMatchObject({
          success: true,
          data: { deckId: boundDeck.id, mode: 'normal' },
        });
        const sessionId = response.json().data.sessionId as string;
        expect(store.getRuntimeSessionRow(sessionId)?.mode).toBe('normal');
        expect(store.isSessionStandingAdmin(sessionId)).toBe(false);
      } finally {
        useAdminSecret(savedAdminSecret);
      }
    });

    it('connect-deck ignores the standing secret on grant sessions', async () => {
      savedAdminSecret = process.env.AGENT_DECK_ADMIN_SECRET;
      try {
        useAdminSecret(ADMIN_SECRET);
        const { fastify, store, boundDeck } = await buildApp();
        const response = await fastify.inject({
          method: 'POST',
          url: '/api/trusted-session/mcp/connect-deck',
          headers: { authorization: `Bearer ${ADMIN_SECRET}` },
          payload: {
            deckId: boundDeck.id,
            mcpSessionId: 'mcp-standing-grant',
            grantId: 'ag_test00000000000000000000000001',
            standingAdminSecret: ADMIN_SECRET,
          },
        });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toMatchObject({
          success: true,
          data: { mode: 'normal' },
        });
        const sessionId = response.json().data.sessionId as string;
        expect(store.isSessionStandingAdmin(sessionId)).toBe(false);
      } finally {
        useAdminSecret(savedAdminSecret);
      }
    });
  });

  describe('production deck-switch approval flow (NOT-199)', () => {
    async function requestElevation(
      fastify: Awaited<ReturnType<typeof buildApp>>['fastify'],
      sessionId: string,
    ) {
      const response = await fastify.inject({
        method: 'POST',
        url: '/api/trusted-session/admin/request-elevation',
        headers: { [AGENT_DECK_SESSION_HEADER]: sessionId },
        payload: { runtimeSessionId: sessionId },
      });
      expect(response.statusCode).toBe(200);
      return response.json().data as {
        challengeId: string;
        runtimeSessionId: string;
        approvalUrl: string;
      };
    }

    it('approval URL targets the originating session and challenge, and is echoed as fields', async () => {
      const { fastify, store, boundDeck } = await buildApp();
      const launch = store.createRuntimeSession({ deckId: boundDeck.id });

      const elevation = await requestElevation(fastify, launch.sessionId);

      expect(elevation.runtimeSessionId).toBe(launch.sessionId);
      const url = new URL(elevation.approvalUrl, 'http://agent-deck.local');
      expect(url.pathname).toBe('/admin/approve');
      expect(url.searchParams.get('challenge')).toBe(elevation.challengeId);
      expect(url.searchParams.get('session')).toBe(launch.sessionId);
    });

    it('request → dashboard approve → lease → deck switch persists on the launch session', async () => {
      const { fastify, store, boundDeck, otherDeck } = await buildApp();
      const launch = store.createRuntimeSession({ deckId: boundDeck.id });
      const headers = { [AGENT_DECK_SESSION_HEADER]: launch.sessionId };
      const switchBody = { workspaceRoot: '/nope/x', deckId: otherDeck.id, updateAssignment: true };

      const before = await fastify.inject({
        method: 'POST',
        url: '/api/trusted-session/bind-workspace',
        headers,
        payload: switchBody,
      });
      expect(before.json()).toMatchObject({ error_code: 'ADMIN_REQUIRED' });

      const elevation = await requestElevation(fastify, launch.sessionId);
      const approve = await fastify.inject({
        method: 'POST',
        url: '/api/trusted-session/admin/approve',
        headers: dashboardAuthHeaders(store),
        payload: { challengeId: elevation.challengeId, runtimeSessionId: elevation.runtimeSessionId },
      });
      expect(approve.statusCode).toBe(200);
      expect(approve.json().data.session).toMatchObject({ sessionId: launch.sessionId, mode: 'agent-admin' });

      const after = await fastify.inject({
        method: 'POST',
        url: '/api/trusted-session/bind-workspace',
        headers,
        payload: switchBody,
      });
      expect(after.statusCode).toBe(200);
      expect(store.getRuntimeSessionRow(launch.sessionId)?.deck_id).toBe(otherDeck.id);
    });

    it('approval fails explicitly without a dashboard session, and the lease is not granted', async () => {
      const { fastify, store, boundDeck } = await buildApp();
      const launch = store.createRuntimeSession({ deckId: boundDeck.id });
      const elevation = await requestElevation(fastify, launch.sessionId);

      const approve = await fastify.inject({
        method: 'POST',
        url: '/api/trusted-session/admin/approve',
        payload: { challengeId: elevation.challengeId, runtimeSessionId: elevation.runtimeSessionId },
      });
      expect(approve.statusCode).toBeGreaterThanOrEqual(400);
      expect(approve.json().error_code).toMatch(/^(GRANT_REQUIRED|DASHBOARD_REQUIRED)$/);
      expect(store.getRuntimeSessionRow(launch.sessionId)?.mode).not.toBe('agent-admin');
    });

    it('an unknown, reused, or foreign-session challenge reports ADMIN_CHALLENGE_EXPIRED', async () => {
      const { fastify, store, boundDeck } = await buildApp();
      const launch = store.createRuntimeSession({ deckId: boundDeck.id });
      const other = store.createRuntimeSession({ deckId: boundDeck.id });
      const elevation = await requestElevation(fastify, launch.sessionId);
      const approve = (challengeId: string, runtimeSessionId: string) =>
        fastify.inject({
          method: 'POST',
          url: '/api/trusted-session/admin/approve',
          headers: dashboardAuthHeaders(store),
          payload: { challengeId, runtimeSessionId },
        });

      const unknown = await approve('adm_doesnotexist', launch.sessionId);
      expect(unknown.statusCode).toBe(410);
      expect(unknown.json()).toMatchObject({ error_code: 'ADMIN_CHALLENGE_EXPIRED' });

      const foreign = await approve(elevation.challengeId, other.sessionId);
      expect(foreign.json()).toMatchObject({ error_code: 'ADMIN_CHALLENGE_EXPIRED' });
      expect(store.getRuntimeSessionRow(other.sessionId)?.mode).not.toBe('agent-admin');

      expect((await approve(elevation.challengeId, launch.sessionId)).statusCode).toBe(200);
      const reused = await approve(elevation.challengeId, launch.sessionId);
      expect(reused.json()).toMatchObject({ error_code: 'ADMIN_CHALLENGE_EXPIRED' });
    });
  });

  describe('pending deck-switch inbox (NOT-212)', () => {
    it('is reachable without auth, like the menubar admin-challenges feed', () => {
      expect(resolveRoutePolicy('GET', '/api/trusted-session/deck-switch/pending')).toBe(
        'allowPublic',
      );
    });

    it('lists a pending request with deck labels and a secret-free approval path', async () => {
      const { fastify, store, boundDeck, otherDeck } = await buildApp();
      const launch = store.createRuntimeSession({ deckId: boundDeck.id });
      const request = store.createDeckSwitchRequest({
        runtimeSessionId: launch.sessionId,
        currentDeckId: boundDeck.id,
        requestedDeckId: otherDeck.id,
      });

      const response = await fastify.inject({
        method: 'GET',
        url: '/api/trusted-session/deck-switch/pending',
      });

      expect(response.statusCode).toBe(200);
      const data = response.json().data as Array<Record<string, unknown>>;
      expect(data).toHaveLength(1);
      expect(data[0]).toMatchObject({
        requestId: request.requestId,
        runtimeSessionId: launch.sessionId,
        status: 'pending',
        currentDeckName: 'bound',
        requestedDeckName: 'other',
      });
      const approvalPath = String(data[0].approvalPath);
      expect(approvalPath).toBe(
        `/deck-switch/approve?request=${encodeURIComponent(request.requestId)}&session=${encodeURIComponent(launch.sessionId)}`,
      );
      expect(approvalPath).not.toMatch(/bootstrap|token|secret|cookie|bearer|authoriz/i);
    });

    it('omits resolved and expired requests on refresh', async () => {
      const { fastify, store, boundDeck, otherDeck } = await buildApp();
      const launch = store.createRuntimeSession({ deckId: boundDeck.id });

      const declined = store.createDeckSwitchRequest({
        runtimeSessionId: launch.sessionId,
        currentDeckId: boundDeck.id,
        requestedDeckId: otherDeck.id,
      });
      expect(
        store.transitionDeckSwitchRequestStatus(declined.requestId, 'pending', 'declined'),
      ).not.toBeNull();

      // Past-TTL requests expire lazily on read and never appear as pending.
      store.createDeckSwitchRequest({
        runtimeSessionId: launch.sessionId,
        currentDeckId: otherDeck.id,
        requestedDeckId: boundDeck.id,
        ttlMs: -60_000,
      });

      const response = await fastify.inject({
        method: 'GET',
        url: '/api/trusted-session/deck-switch/pending',
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().data).toEqual([]);
    });

    it('does not swallow the single-request route for real ids', async () => {
      const { fastify, store, boundDeck, otherDeck } = await buildApp();
      const launch = store.createRuntimeSession({ deckId: boundDeck.id });
      const request = store.createDeckSwitchRequest({
        runtimeSessionId: launch.sessionId,
        currentDeckId: boundDeck.id,
        requestedDeckId: otherDeck.id,
      });

      const single = await fastify.inject({
        method: 'GET',
        url: `/api/trusted-session/deck-switch/${request.requestId}`,
        headers: { [AGENT_DECK_SESSION_HEADER]: launch.sessionId },
      });
      expect(single.statusCode).toBe(200);
      expect(single.json().data).toMatchObject({
        requestId: request.requestId,
        status: 'pending',
      });
    });
  });
});
