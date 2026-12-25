/**
 * NOT-318: owner-only per-agent grant issuance API.
 *
 * Covers create/list/revoke, dashboard-only enforcement (a remote Bearer [REDACTED]
 * can never mint grants), and API redaction (ids/labels visible, secrets never).
 */
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { AGENT_DECK_SESSION_HEADER } from '@agent-deck/shared';

import { ClientGrantStore, parseGrantToken } from '../auth/client-grants';
import { AuditStore } from '../audit/store';
import { DatabaseManager } from '../models/database';
import { dashboardAuthHeaders } from '../test/auth-fixtures';
import { registerHttpPolicyHook } from '../trusted-session/policy-hook';
import { resolveRoutePolicy } from '../trusted-session/route-policy-registry';
import { TrustedSessionStore } from '../trusted-session/store';
import { registerAgentGrantRoutes } from './agent-grants';

describe('owner-only agent grants (NOT-318)', () => {
  const servers: Array<Awaited<ReturnType<typeof Fastify>>> = [];

  afterEach(async () => {
    while (servers.length) {
      await servers.pop()?.close();
    }
  });

  async function buildApp() {
    const db = new DatabaseManager(':memory:');
    const deckA = await db.createDeck({ name: 'grant-deck-a' });
    const deckB = await db.createDeck({ name: 'grant-deck-b' });
    const store = new TrustedSessionStore(db.getSqliteDatabase());
    const grants = new ClientGrantStore(db.getSqliteDatabase());
    const audit = new AuditStore(db.getSqliteDatabase());

    const fastify = Fastify();
    fastify.decorate('db', db);
    fastify.decorate('trustedSessionStore', store);
    fastify.decorate('grantStore', grants);
    fastify.decorate('auditStore', audit);
    registerHttpPolicyHook(fastify);
    await fastify.register(registerAgentGrantRoutes, { prefix: '/api' });
    await fastify.ready();
    servers.push(fastify);

    return { fastify, db, store, grants, audit, deckA, deckB };
  }

  it('owner creates a grant and sees the secret exactly once', async () => {
    const { fastify, store, audit, deckA, deckB } = await buildApp();
    const create = await fastify.inject({
      method: 'POST',
      url: '/api/agent-grants',
      headers: dashboardAuthHeaders(store),
      payload: { label: 'field-agent', defaultDeck: deckA.id, allowedDecks: [deckA.id, deckB.id] },
    });
    expect(create.statusCode).toBe(201);
    expect(create.headers['cache-control']).toBe('no-store');
    const body = create.json();
    expect(body.success).toBe(true);
    expect(body.data.grant).toMatchObject({
      label: 'field-agent',
      defaultDeck: deckA.id,
    });
    expect(body.data.grant).not.toHaveProperty('verifierVersion');
    expect(body.data.grant.allowedDecks).toEqual(expect.arrayContaining([deckA.id, deckB.id]));
    expect(typeof body.data.token).toBe('string');
    expect(parseGrantToken(body.data.token)).not.toBeNull();

    // The grant object itself carries no secret material.
    expect(JSON.stringify(body.data.grant)).not.toContain(body.data.token);
    expect(audit.list({ limit: 10 })).toMatchObject([
      {
        actor: 'owner',
        event: 'grant.created',
        targetId: body.data.grant.id,
        outcome: 'succeeded',
        reasonCode: null,
      },
    ]);
  });

  it('denies create/list/revoke without dashboard auth, including to Bearer [REDACTED]', async () => {
    const { fastify, grants, store, deckA } = await buildApp();
    const issued = grants.issueGrant({ label: 'nope', defaultDeck: deckA.id });
    const agentSession = store.createRuntimeSession({ deckId: deckA.id });

    for (const request of [
      { method: 'POST', url: '/api/agent-grants', payload: { label: 'x', defaultDeck: deckA.id } },
      { method: 'GET', url: '/api/agent-grants' },
      { method: 'POST', url: `/api/agent-grants/${issued.grant.id}/revoke` },
    ] as const) {
      // No credentials at all: 401.
      const denied = await fastify.inject({ ...request, headers: {} });
      expect(denied.statusCode).toBe(401);
      expect(denied.json()).toMatchObject({ success: false });

      // A remote agent token confers no issuance power either.
      const bearerDenied = await fastify.inject({
        ...request,
        headers: { authorization: `Bearer ${issued.token}` },
      });
      expect(bearerDenied.statusCode).toBe(401);

      // An agent session is authenticated but not the dashboard: 403.
      const agentDenied = await fastify.inject({
        ...request,
        headers: { [AGENT_DECK_SESSION_HEADER]: agentSession.sessionId },
      });
      expect(agentDenied.statusCode).toBe(403);
    }
  });

  it('lists grants without secrets and revokes with immediate session kill', async () => {
    const { fastify, store, grants, audit, deckA } = await buildApp();
    const auth = dashboardAuthHeaders(store);
    const issued = grants.issueGrant({ label: 'list-probe', defaultDeck: deckA.id });
    const secret = parseGrantToken(issued.token)!.secret;

    const list = await fastify.inject({ method: 'GET', url: '/api/agent-grants', headers: auth });
    expect(list.statusCode).toBe(200);
    const listBody = list.json();
    expect(listBody.data).toHaveLength(1);
    expect(listBody.data[0]).toMatchObject({ id: issued.grant.id, label: 'list-probe' });
    expect(listBody.data[0]).not.toHaveProperty('verifierVersion');
    // Redaction: neither the full token nor the raw secret appears in list output.
    expect(list.body).not.toContain(issued.token);
    expect(list.body).not.toContain(secret);

    // A live runtime session owned by the grant dies with the revocation.
    const live = store.createRuntimeSession({ deckId: deckA.id, grantId: issued.grant.id });
    const revoke = await fastify.inject({
      method: 'POST',
      url: `/api/agent-grants/${issued.grant.id}/revoke`,
      headers: auth,
    });
    expect(revoke.statusCode).toBe(200);
    expect(revoke.json().data).toMatchObject({ revoked: true, sessionsRevoked: 1 });
    expect(store.getRuntimeSessionRow(live.sessionId)?.revoked_at).not.toBeNull();
    expect(grants.authenticateToken(issued.token)).toBeNull();
    // Redaction on the revoke response as well.
    expect(revoke.body).not.toContain(issued.token);
    expect(revoke.body).not.toContain(secret);
    const repeated = await fastify.inject({
      method: 'POST',
      url: `/api/agent-grants/${issued.grant.id}/revoke`,
      headers: auth,
    });
    expect(repeated.statusCode).toBe(200);
    expect(audit.list({ limit: 10 }).filter((row) => row.event === 'grant.revoked')).toMatchObject([
      { actor: 'owner', targetId: issued.grant.id, outcome: 'succeeded' },
    ]);
  });

  it('revoking an unknown grant is a 404', async () => {
    const { fastify, store } = await buildApp();
    const response = await fastify.inject({
      method: 'POST',
      url: '/api/agent-grants/ag_does-not-exist/revoke',
      headers: dashboardAuthHeaders(store),
    });
    expect(response.statusCode).toBe(404);
  });

  it('validates create input without leaking anything', async () => {
    const { fastify, store, deckA } = await buildApp();
    const auth = dashboardAuthHeaders(store);

    const missingLabel = await fastify.inject({
      method: 'POST',
      url: '/api/agent-grants',
      headers: auth,
      payload: { defaultDeck: deckA.id },
    });
    expect(missingLabel.statusCode).toBe(400);

    const unknownDeck = await fastify.inject({
      method: 'POST',
      url: '/api/agent-grants',
      headers: auth,
      payload: { label: 'x', defaultDeck: '00000000-0000-4000-8000-000000000099' },
    });
    expect(unknownDeck.statusCode).toBe(404);

    const unknownAllowed = await fastify.inject({
      method: 'POST',
      url: '/api/agent-grants',
      headers: auth,
      payload: { label: 'x', defaultDeck: deckA.id, allowedDecks: ['no-such-deck'] },
    });
    expect(unknownAllowed.statusCode).toBe(404);
  });

  it('accepts deck names as well as ids', async () => {
    const { fastify, store } = await buildApp();
    const response = await fastify.inject({
      method: 'POST',
      url: '/api/agent-grants',
      headers: dashboardAuthHeaders(store),
      payload: { label: 'by-name', defaultDeck: 'grant-deck-a' },
    });
    expect(response.statusCode).toBe(201);
    expect(response.json().data.grant.defaultDeck).toBeTruthy();
  });

  it('rejects run capability fields on create and carries none on a created key (NOT-1435)', async () => {
    const { fastify, store, grants, deckA } = await buildApp();
    const auth = dashboardAuthHeaders(store);

    // A key is a label and a deck list only: presenting either retired
    // run capability field fails closed (400) and mints nothing.
    for (const field of ['runsEnabled', 'finalizationEnabled'] as const) {
      const rejected = await fastify.inject({
        method: 'POST',
        url: '/api/agent-grants',
        headers: auth,
        payload: { label: `legacy-${field}`, defaultDeck: deckA.id, [field]: true },
      });
      expect(rejected.statusCode, field).toBe(400);
      expect(rejected.json().error).toMatch(/no longer supported/i);
      expect(grants.listGrants().some((g) => g.label === `legacy-${field}`)).toBe(false);
    }

    const created = await fastify.inject({
      method: 'POST',
      url: '/api/agent-grants',
      headers: auth,
      payload: { label: 'coordinator', defaultDeck: deckA.id },
    });
    expect(created.statusCode).toBe(201);
    const { grant } = created.json().data;
    expect(grant).not.toHaveProperty('runsEnabled');
    expect(grant).not.toHaveProperty('finalizationEnabled');

    const list = await fastify.inject({ method: 'GET', url: '/api/agent-grants', headers: auth });
    expect(list.statusCode).toBe(200);
    const listed = list.json().data.find((g: { id: string }) => g.id === grant.id);
    expect(listed).not.toHaveProperty('runsEnabled');
    expect(listed).not.toHaveProperty('finalizationEnabled');

    // NOT-1393: per-run runner grants are retired. Presenting runner
    // scope at issuance fails closed without minting anything.
    const runnerAttempt = await fastify.inject({
      method: 'POST',
      url: '/api/agent-grants',
      headers: auth,
      payload: {
        label: 'route-runner',
        defaultDeck: deckA.id,
        runId: 'run-route-1393',
        workspaceRoot: '/ws/runner',
        profile: 'edit',
        submitter: 'submitter-1',
      },
    });
    expect(runnerAttempt.statusCode).toBe(400);
    expect(runnerAttempt.json().error).toMatch(/retired/i);
    expect(grants.listGrants().some((g) => g.label === 'route-runner')).toBe(false);
    const renew = await fastify.inject({
      method: 'POST',
      url: `/api/agent-grants/${grant.id}/renew`,
      headers: auth,
    });
    expect(renew.statusCode).toBe(404);
    expect(resolveRoutePolicy('POST', `/api/agent-grants/${grant.id}/renew`)).toBeNull();
    expect(renew.json()).toEqual({ success: false, error: 'Not found' });
  });

  it('the capabilities route is gone: PUT answers 404 with no policy row (NOT-1435)', async () => {
    const { fastify, store, grants, deckA } = await buildApp();
    const auth = dashboardAuthHeaders(store);
    const issued = grants.issueGrant({ label: 'coordinator', defaultDeck: deckA.id });

    const response = await fastify.inject({
      method: 'PUT',
      url: `/api/agent-grants/${issued.grant.id}/capabilities`,
      headers: auth,
      payload: { runsEnabled: true },
    });
    expect(response.statusCode).toBe(404);
    expect(resolveRoutePolicy('PUT', `/api/agent-grants/${issued.grant.id}/capabilities`)).toBeNull();
  });

  it('percent-encoded path variant does not reach the create handler (NOT-1435 repair)', async () => {
    const { fastify, grants, deckA } = await buildApp();

    // Fastify's router decodes non-reserved percent-escapes (%61 = 'a')
    // before lookup, but the policy hook sees the raw path. An encoded
    // variant of a protected path must never fall through to the handler
    // unauthenticated — the hook answers 404 itself and mints nothing.
    const encoded = await fastify.inject({
      method: 'POST',
      url: '/api/%61gent-grants',
      headers: {},
      payload: { label: 'encoded-probe', defaultDeck: deckA.id },
    });
    expect(encoded.statusCode).toBe(404);
    expect(encoded.json()).toMatchObject({ success: false, error: 'Not found' });
    expect(grants.listGrants().some((g) => g.label === 'encoded-probe')).toBe(false);
    expect(encoded.body).not.toContain('token');
  });

  it('agent session headers do not satisfy the dashboard policy', async () => {
    const { fastify, store, deckA } = await buildApp();
    const session = store.createRuntimeSession({ deckId: deckA.id });
    const response = await fastify.inject({
      method: 'GET',
      url: '/api/agent-grants',
      headers: { [AGENT_DECK_SESSION_HEADER]: session.sessionId },
    });
    expect(response.statusCode).toBe(403);
  });
});
