/**
 * NOT-318: owner-only per-agent grant issuance API.
 *
 * Covers create/list/revoke, dashboard-only enforcement (a remote Bearer [REDACTED]
 * can never mint grants), and API redaction (ids/labels visible, secrets never).
 */
import { generateKeyPairSync } from 'node:crypto';

import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { AGENT_DECK_SESSION_HEADER } from '@agent-deck/shared';

import { ClientGrantStore, JOB_GRANT_DISPATCHER_HEADER, parseGrantToken } from '../auth/client-grants';
import {
  GITHUB_APP_ID_ACCOUNT,
  GITHUB_APP_PRIVATE_KEY_ACCOUNT,
  GitHubRepositoryTokenService,
  type CreateInstallationTokenInput,
  type GitHubInstallationProvider,
} from '../auth/github-repository-token';
import { AuditStore } from '../audit/store';
import { MemorySecretStore, type SecretStore } from '../vault/secret-store';
import { DatabaseManager } from '../models/database';
import { dashboardAuthHeaders } from '../test/auth-fixtures';
import { registerHttpPolicyHook } from '../trusted-session/policy-hook';
import { TrustedSessionStore } from '../trusted-session/store';
import { registerAgentGrantRoutes } from './agent-grants';

describe('owner-only agent grants (NOT-318)', () => {
  const servers: Array<Awaited<ReturnType<typeof Fastify>>> = [];

  afterEach(async () => {
    while (servers.length) {
      await servers.pop()?.close();
    }
  });

  async function buildApp(repositoryTokenService?: GitHubRepositoryTokenService) {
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
    if (repositoryTokenService) {
      fastify.decorate('repositoryTokenService', repositoryTokenService);
    }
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

  it('grants are MCP-only by default; only the owner enables runs (NOT-480); runner grants stay capability-locked (NOT-1268)', async () => {
    const { fastify, store, grants, audit, deckA } = await buildApp();
    const auth = dashboardAuthHeaders(store);

    const created = await fastify.inject({
      method: 'POST',
      url: '/api/agent-grants',
      headers: auth,
      payload: { label: 'coordinator', defaultDeck: deckA.id },
    });
    expect(created.statusCode).toBe(201);
    const { grant, token } = created.json().data;
    expect(grant.runsEnabled).toBe(false);

    const optedIn = await fastify.inject({
      method: 'POST',
      url: '/api/agent-grants',
      headers: auth,
      payload: { label: 'runner', defaultDeck: deckA.id, runsEnabled: true },
    });
    expect(optedIn.json().data.grant.runsEnabled).toBe(true);

    // A remote grant cannot raise its own capability.
    const selfServe = await fastify.inject({
      method: 'PUT',
      url: `/api/agent-grants/${grant.id}/capabilities`,
      headers: { authorization: `Bearer ${token}` },
      payload: { runsEnabled: true },
    });
    expect(selfServe.statusCode).toBe(401);
    expect(grants.getGrant(grant.id)?.runsEnabled).toBe(false);

    const invalid = await fastify.inject({
      method: 'PUT',
      url: `/api/agent-grants/${grant.id}/capabilities`,
      headers: auth,
      payload: { runsEnabled: 'yes' },
    });
    expect(invalid.statusCode).toBe(400);

    const enabled = await fastify.inject({
      method: 'PUT',
      url: `/api/agent-grants/${grant.id}/capabilities`,
      headers: auth,
      payload: { runsEnabled: true },
    });
    expect(enabled.statusCode).toBe(200);
    expect(enabled.json().data).toMatchObject({ id: grant.id, runsEnabled: true, allowedDecks: [deckA.id] });
    expect(enabled.body).not.toContain(token);
    expect(audit.list({ limit: 10 }).filter((row) => row.event === 'grant.runs_enabled')).toMatchObject([
      { actor: 'owner', targetId: grant.id, outcome: 'succeeded', reasonCode: null },
    ]);

    grants.revokeGrant(grant.id);
    const revoked = await fastify.inject({
      method: 'PUT',
      url: `/api/agent-grants/${grant.id}/capabilities`,
      headers: auth,
      payload: { runsEnabled: false },
    });
    expect(revoked.statusCode).toBe(409);
    const unknown = await fastify.inject({
      method: 'PUT',
      url: '/api/agent-grants/ag_nope/capabilities',
      headers: auth,
      payload: { runsEnabled: true },
    });
    expect(unknown.statusCode).toBe(404);

    // NOT-1268 runner phase, folded into this scenario to hold the
    // +1-scenario test budget: runner issuance derives its issuer from
    // the authenticated dispatcher, renewal refuses body issuers and
    // legacy grants, and the capabilities endpoint stays locked (409).
    {
    const adminSecret = `route-test-admin-secret-${'0'.repeat(24)}`;
    const savedSecret = process.env.AGENT_DECK_ADMIN_SECRET;
    process.env.AGENT_DECK_ADMIN_SECRET = adminSecret;
    try {
      const { fastify, store, grants, deckA, deckB } = await buildApp();
      const ownerAuth = dashboardAuthHeaders(store);
      const dispatcherAuth = {
        authorization: `Bearer ${adminSecret}`,
        [JOB_GRANT_DISPATCHER_HEADER]: 'dispatcher-a',
      };
      const runnerPayload = {
        label: 'route-runner',
        defaultDeck: deckA.id,
        runId: 'run-route-1268',
        workspaceRoot: '/ws/runner',
        profile: 'edit',
        submitter: 'submitter-1',
      };

      // The local dispatcher issues under its authenticated identity.
      const issued = await fastify.inject({
        method: 'POST',
        url: '/api/agent-grants',
        headers: dispatcherAuth,
        payload: runnerPayload,
      });
      expect(issued.statusCode).toBe(201);
      const issuedBody = issued.json();
      expect(issuedBody.data.grant).toMatchObject({
        grantKind: 'runner',
        issuer: 'dispatcher-a',
        submitter: 'submitter-1',
        profile: 'edit',
      });
      const runnerGrantId = issuedBody.data.grant.id as string;
      const runnerToken = issuedBody.data.token as string;
      // Single-deck binding: the persisted allowlist is exactly the
      // default deck, and both run capabilities stay off.
      expect(issuedBody.data.grant.allowedDecks).toEqual([deckA.id]);
      expect(issuedBody.data.grant).toMatchObject({ runsEnabled: false, finalizationEnabled: false });

      // An extra deck in allowedDecks is rejected at issuance (400), never
      // persisted for the bearer to switch to later; the store throws on
      // the same input as defense in depth. Exactly-the-default is fine.
      const extraDeck = await fastify.inject({
        method: 'POST',
        url: '/api/agent-grants',
        headers: dispatcherAuth,
        payload: { ...runnerPayload, label: 'extra-deck-runner', runId: 'run-extra-deck-1268', allowedDecks: [deckA.id, deckB.id] },
      });
      expect(extraDeck.statusCode).toBe(400);
      expect(grants.listGrants().some((grant) => grant.label === 'extra-deck-runner')).toBe(false);
      expect(() =>
        grants.issueRunnerGrant({
          label: 'store-extra-deck',
          defaultDeck: deckA.id,
          allowedDecks: [deckA.id, deckB.id],
          runId: 'run-store-extra',
          workspaceRoot: '/ws/runner',
          profile: 'edit',
          submitter: 'submitter-1',
          issuer: 'dispatcher-a',
        }),
      ).toThrow(/single deck/);
      const singleDeck = await fastify.inject({
        method: 'POST',
        url: '/api/agent-grants',
        headers: dispatcherAuth,
        payload: { ...runnerPayload, label: 'single-deck-runner', runId: 'run-single-deck-1268', allowedDecks: [deckA.id] },
      });
      expect(singleDeck.statusCode).toBe(201);
      expect(singleDeck.json().data.grant.allowedDecks).toEqual([deckA.id]);

      // Runs/finalization cannot be enabled at runner issuance either.
      const runsAtIssue = await fastify.inject({
        method: 'POST',
        url: '/api/agent-grants',
        headers: dispatcherAuth,
        payload: { ...runnerPayload, label: 'runs-at-issue', runId: 'run-runs-issue-1268', runsEnabled: true },
      });
      expect(runsAtIssue.statusCode).toBe(400);
      expect(grants.listGrants().some((grant) => grant.label === 'runs-at-issue')).toBe(false);

      // A body-supplied issuer is refused on issuance and renewal alike:
      // the stored issuer string is never the caller's proof of identity.
      const spoofedCreate = await fastify.inject({
        method: 'POST',
        url: '/api/agent-grants',
        headers: dispatcherAuth,
        payload: { ...runnerPayload, issuer: 'dispatcher-b' },
      });
      expect(spoofedCreate.statusCode).toBe(400);
      const spoofedRenew = await fastify.inject({
        method: 'POST',
        url: `/api/agent-grants/${runnerGrantId}/renew`,
        headers: ownerAuth,
        payload: { issuer: 'dispatcher-a' },
      });
      expect(spoofedRenew.statusCode).toBe(400);
      expect(grants.authenticateToken(runnerToken)).not.toBeNull();

      // The owner dashboard is a different authenticated issuer: it cannot
      // renew the dispatcher's grant, but the dispatcher itself can.
      const ownerRenew = await fastify.inject({
        method: 'POST',
        url: `/api/agent-grants/${runnerGrantId}/renew`,
        headers: ownerAuth,
      });
      expect(ownerRenew.statusCode).toBe(403);
      const renewed = await fastify.inject({
        method: 'POST',
        url: `/api/agent-grants/${runnerGrantId}/renew`,
        headers: dispatcherAuth,
      });
      expect(renewed.statusCode).toBe(200);
      expect(renewed.json().data.token).not.toBe(runnerToken);
      expect(grants.authenticateToken(runnerToken)).toBeNull();
      expect(grants.authenticateToken(renewed.json().data.token)).not.toBeNull();
      expect(JSON.stringify(renewed.json().data.grant)).not.toContain(renewed.json().data.token);

      // The legacy capabilities endpoint cannot turn this scoped runner
      // grant into a general run grant: every mutation is rejected (409)
      // for runner grants, and the store refuses to enable either flag —
      // so the bearer can never present on /api/agent-runs (which requires
      // runsEnabled) with a caller-supplied run/cwd/profile.
      for (const payload of [
        { runsEnabled: true },
        { finalizationEnabled: true },
        { runsEnabled: false },
      ]) {
        const capabilityMutation = await fastify.inject({
          method: 'PUT',
          url: `/api/agent-grants/${runnerGrantId}/capabilities`,
          headers: ownerAuth,
          payload,
        });
        expect(capabilityMutation.statusCode).toBe(409);
      }
      expect(grants.setRunsEnabled(runnerGrantId, true)).toBe(false);
      expect(grants.setFinalizationEnabled(runnerGrantId, true)).toBe(false);
      expect(grants.getGrant(runnerGrantId)).toMatchObject({
        allowedDecks: [deckA.id],
        runsEnabled: false,
        finalizationEnabled: false,
      });
      expect(grants.authenticateToken(renewed.json().data.token)).toMatchObject({
        allowedDecks: [deckA.id],
        runsEnabled: false,
        finalizationEnabled: false,
      });

      // Owner-dashboard issuance derives `owner` the same way.
      const ownerIssued = await fastify.inject({
        method: 'POST',
        url: '/api/agent-grants',
        headers: ownerAuth,
        payload: { ...runnerPayload, label: 'owner-runner', runId: 'run-owner-1268' },
      });
      expect(ownerIssued.statusCode).toBe(201);
      expect(ownerIssued.json().data.grant).toMatchObject({ grantKind: 'runner', issuer: 'owner' });

      // Legacy agent grants are never renewed into five-minute credentials.
      const legacy = grants.issueGrant({ label: 'legacy-route', defaultDeck: deckA.id });
      const legacyRenew = await fastify.inject({
        method: 'POST',
        url: `/api/agent-grants/${legacy.grant.id}/renew`,
        headers: ownerAuth,
      });
      expect(legacyRenew.statusCode).toBe(409);
      expect(grants.getGrant(legacy.grant.id)?.expiresAt).toBeNull();
      expect(grants.authenticateToken(legacy.token)).not.toBeNull();
    } finally {
      if (savedSecret === undefined) {
        delete process.env.AGENT_DECK_ADMIN_SECRET;
      } else {
        process.env.AGENT_DECK_ADMIN_SECRET = savedSecret;
      }
    }
    }

    // NOT-1289 phase, folded into this scenario to hold the +1-scenario
    // test budget: repository-scoped runner issuance mints before
    // persisting (denials issue no grant), renewal re-mints, and a
    // revoked grant never reaches the provider again.
    {
      const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
      const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
      const secretStore = new MemorySecretStore();
      await secretStore.set(GITHUB_APP_ID_ACCOUNT, '987654');
      await secretStore.set(GITHUB_APP_PRIVATE_KEY_ACCOUNT, privateKeyPem);
      const createInputs: CreateInstallationTokenInput[] = [];
      const revokeInputs: string[] = [];
      const provider: GitHubInstallationProvider = {
        async createInstallationToken(input) {
          createInputs.push(input);
          // The mock installation only holds `worker-repo`: asking for
          // any other name comes back wider than approved, which the
          // service must deny (and revoke the discarded token).
          const approved = input.repositoryName === 'worker-repo';
          return {
            token: 'ghs_route_mock_token_do_not_leak',
            expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
            repositories: approved
              ? [{ id: 424242, fullName: `octo-owner/${input.repositoryName}` }]
              : [
                  { id: 424242, fullName: 'octo-owner/worker-repo' },
                  { id: 777001, fullName: 'octo-owner/unrelated-repo' },
                ],
            permissions: approved
              ? input.permissions
              : { contents: input.permissions.contents, issues: 'write' },
          };
        },
        async revokeInstallationToken(input) {
          revokeInputs.push(input.token);
        },
      };
      const { fastify, store, grants, audit, deckA } = await buildApp(
        new GitHubRepositoryTokenService(secretStore, provider),
      );
      const ownerAuth = dashboardAuthHeaders(store);
      const repoPayload = {
        label: 'repo-route-runner',
        defaultDeck: deckA.id,
        runId: 'run-route-1289',
        workspaceRoot: '/ws/runner',
        profile: 'readonly',
        submitter: 'submitter-1',
        repository: { owner: 'octo-owner', repo: 'worker-repo', installationId: '123456' },
      };

      // Readonly push and unknown extension versions fail at the route
      // before any mint or persistence.
      const readonlyPush = await fastify.inject({
        method: 'POST',
        url: '/api/agent-grants',
        headers: ownerAuth,
        payload: {
          ...repoPayload,
          label: 'repo-readonly-push',
          runId: 'run-route-1289-push',
          repository: { ...repoPayload.repository, operation: 'push' },
        },
      });
      expect(readonlyPush.statusCode).toBe(400);
      const badVersion = await fastify.inject({
        method: 'POST',
        url: '/api/agent-grants',
        headers: ownerAuth,
        payload: {
          ...repoPayload,
          label: 'repo-bad-version',
          runId: 'run-route-1289-v9',
          repository: { ...repoPayload.repository, extensionVersion: 'v9' },
        },
      });
      expect(badVersion.statusCode).toBe(400);
      // A repository outside the installation denies at mint (403) and
      // issues no grant — the provider's wider-than-approved selection
      // is a scope mismatch, and its token is revoked before dropping.
      const wrongRepo = await fastify.inject({
        method: 'POST',
        url: '/api/agent-grants',
        headers: ownerAuth,
        payload: {
          ...repoPayload,
          label: 'repo-wrong-repo',
          runId: 'run-route-1289-wrong',
          repository: { ...repoPayload.repository, repo: 'other-repo' },
        },
      });
      expect(wrongRepo.statusCode).toBe(403);
      expect(wrongRepo.json().error).toContain('provider_scope_mismatch');
      expect(createInputs).toHaveLength(1);
      expect(createInputs[0].repositoryName).toBe('other-repo');
      expect(revokeInputs).toHaveLength(1);
      expect(grants.listGrants()).toHaveLength(0);

      // Approved read issuance (operation omitted = read default):
      // 201 carries the grant bearer and the one repository token.
      const issued = await fastify.inject({
        method: 'POST',
        url: '/api/agent-grants',
        headers: ownerAuth,
        payload: repoPayload,
      });
      expect(issued.statusCode).toBe(201);
      const issuedBody = issued.json();
      expect(issuedBody.data.grant.repositoryScope).toEqual({
        extensionVersion: 'v1',
        owner: 'octo-owner',
        repo: 'worker-repo',
        operation: 'read',
        installationId: '123456',
      });
      expect(issuedBody.data.repositoryToken).toMatchObject({
        token: 'ghs_route_mock_token_do_not_leak',
        repositoryId: 424242,
        permissions: { contents: 'read' },
      });
      expect(createInputs).toHaveLength(2);
      expect(createInputs[1].repositoryName).toBe('worker-repo');
      expect(createInputs[0].permissions).toEqual({ contents: 'read' });
      expect(issued.body).not.toContain(privateKeyPem);
      const repoGrantId = issuedBody.data.grant.id as string;

      // Renewal re-mints and rotates; revoke then blocks renewal with
      // no further creates, and revokes the issued credential itself
      // at the provider (second revoke input: the first was the
      // discarded wrong-repo token above).
      const renewed = await fastify.inject({
        method: 'POST',
        url: `/api/agent-grants/${repoGrantId}/renew`,
        headers: ownerAuth,
      });
      expect(renewed.statusCode).toBe(200);
      expect(renewed.json().data.repositoryToken.token).toBe('ghs_route_mock_token_do_not_leak');
      expect(createInputs).toHaveLength(3);
      expect(renewed.body).not.toContain(privateKeyPem);

      const revoked = await fastify.inject({
        method: 'POST',
        url: `/api/agent-grants/${repoGrantId}/revoke`,
        headers: ownerAuth,
      });
      expect(revoked.statusCode).toBe(200);
      expect(revoked.json().data).toMatchObject({ revoked: true, repositoryRevoked: true });
      expect(revokeInputs).toHaveLength(2);
      expect(revokeInputs[1]).toBe(issuedBody.data.repositoryToken.token);
      const renewAfterRevoke = await fastify.inject({
        method: 'POST',
        url: `/api/agent-grants/${repoGrantId}/renew`,
        headers: ownerAuth,
      });
      expect(renewAfterRevoke.statusCode).toBe(409);
      expect(createInputs).toHaveLength(3);
      expect(JSON.stringify(audit.list({ limit: 20 }))).not.toContain('ghs_route_mock_token_do_not_leak');
      expect(JSON.stringify(audit.list({ limit: 20 }))).not.toContain(privateKeyPem);
      expect(
        audit.list({ limit: 20 }).filter((row) => row.event === 'grant.repository_token_denied'),
      ).toMatchObject([
        expect.objectContaining({
          targetId: 'run-route-1289-wrong',
          outcome: 'denied',
          reasonCode: 'repository_token_denied',
        }),
      ]);
    }
  });

  it('NOT-1289 lifecycle fail-closed: registry write failure denies issuance without handing out a token; a revoke racing renewal revokes the minted token', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
    const baseStore = new MemorySecretStore();
    await baseStore.set(GITHUB_APP_ID_ACCOUNT, '987654');
    await baseStore.set(GITHUB_APP_PRIVATE_KEY_ACCOUNT, privateKeyPem);

    const revokeInputs: string[] = [];
    let mintedToken = 'route-persist-sentinel';
    // When armed, the next provider create blocks until released, so a
    // revoke can land while a renewal mint is in flight.
    let createArmed = false;
    const startSignal: { resolve: (() => void) | null } = { resolve: null };
    const startedPromise = new Promise<void>((resolve) => {
      startSignal.resolve = resolve;
    });
    const releaseSignal: { resolve: (() => void) | null } = { resolve: null };
    const releasePromise = new Promise<void>((resolve) => {
      releaseSignal.resolve = resolve;
    });
    const provider: GitHubInstallationProvider = {
      async createInstallationToken(input) {
        if (createArmed) {
          createArmed = false;
          startSignal.resolve?.();
          await releasePromise;
        }
        return {
          token: mintedToken,
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          repositories: [{ id: 424242, fullName: `octo-owner/${input.repositoryName}` }],
          permissions: input.permissions,
        };
      },
      async revokeInstallationToken(input) {
        revokeInputs.push(input.token);
      },
    };
    const repoPayload = (label: string, runId: string) => ({
      label,
      defaultDeck: '',
      runId,
      workspaceRoot: '/ws/runner',
      profile: 'readonly',
      submitter: 'submitter-1',
      repository: { owner: 'octo-owner', repo: 'worker-repo', installationId: '123456' },
    });

    // Phase 1: the secret store rejects the issued-token registry
    // write. Issuance must deny without handing out either credential:
    // the minted installation token is revoked at the provider and
    // the just-persisted grant is revoked locally.
    const failingStore: SecretStore = {
      get: (account) => baseStore.get(account),
      set: async (account, value) => {
        if (account.includes('issued-token')) {
          throw new Error('registry write failed');
        }
        await baseStore.set(account, value);
      },
      delete: (account) => baseStore.delete(account),
      has: (account) => baseStore.has(account),
    };
    const deniedApp = await buildApp(new GitHubRepositoryTokenService(failingStore, provider));
    const denied = await deniedApp.fastify.inject({
      method: 'POST',
      url: '/api/agent-grants',
      headers: dashboardAuthHeaders(deniedApp.store),
      payload: { ...repoPayload('repo-persist-failure', 'run-route-persist'), defaultDeck: deniedApp.deckA.id },
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.body).not.toContain('route-persist-sentinel');
    expect(denied.body).not.toContain('repositoryToken');
    expect(revokeInputs).toEqual(['route-persist-sentinel']);
    const deniedGrants = deniedApp.grants.listGrants();
    expect(deniedGrants).toHaveLength(1);
    expect(deniedGrants[0].revokedAt).toBeTruthy();

    // Phase 2: a revoke lands while the renewal mint is in flight.
    // The renewal must refuse (409) and the token minted mid-race must
    // be revoked at the provider, never left live or handed out.
    mintedToken = 'route-issued-sentinel';
    const raceApp = await buildApp(new GitHubRepositoryTokenService(baseStore, provider));
    const raceAuth = dashboardAuthHeaders(raceApp.store);
    const issued = await raceApp.fastify.inject({
      method: 'POST',
      url: '/api/agent-grants',
      headers: raceAuth,
      payload: { ...repoPayload('repo-renew-race', 'run-route-race'), defaultDeck: raceApp.deckA.id },
    });
    expect(issued.statusCode).toBe(201);
    const raceGrantId = issued.json().data.grant.id as string;

    mintedToken = 'route-renew-race-sentinel';
    createArmed = true;
    const renewPromise = raceApp.fastify.inject({
      method: 'POST',
      url: `/api/agent-grants/${raceGrantId}/renew`,
      headers: raceAuth,
    });
    await startedPromise;
    const revoked = await raceApp.fastify.inject({
      method: 'POST',
      url: `/api/agent-grants/${raceGrantId}/revoke`,
      headers: raceAuth,
    });
    expect(revoked.statusCode).toBe(200);
    expect(revoked.json().data).toMatchObject({ revoked: true, repositoryRevoked: true });
    releaseSignal.resolve?.();
    const renewed = await renewPromise;
    expect(renewed.statusCode).toBe(409);
    expect(renewed.body).not.toContain('route-renew-race-sentinel');
    expect(revokeInputs.filter((token) => token === 'route-renew-race-sentinel')).toHaveLength(1);
    expect(raceApp.grants.getGrant(raceGrantId)?.revokedAt).toBeTruthy();
  });

  it('finalization is a separate opt-in capability toggled by the owner (NOT-486)', async () => {
    const { fastify, store, grants, audit, deckA } = await buildApp();
    const auth = dashboardAuthHeaders(store);
    const created = await fastify.inject({
      method: 'POST',
      url: '/api/agent-grants',
      headers: auth,
      payload: { label: 'coordinator', defaultDeck: deckA.id, runsEnabled: true },
    });
    const { grant } = created.json().data;
    expect(grant).toMatchObject({ runsEnabled: true, finalizationEnabled: false });

    const invalid = await fastify.inject({
      method: 'PUT',
      url: `/api/agent-grants/${grant.id}/capabilities`,
      headers: auth,
      payload: { finalizationEnabled: 'yes' },
    });
    expect(invalid.statusCode).toBe(400);
    const empty = await fastify.inject({
      method: 'PUT',
      url: `/api/agent-grants/${grant.id}/capabilities`,
      headers: auth,
      payload: {},
    });
    expect(empty.statusCode).toBe(400);

    const enabled = await fastify.inject({
      method: 'PUT',
      url: `/api/agent-grants/${grant.id}/capabilities`,
      headers: auth,
      payload: { finalizationEnabled: true },
    });
    expect(enabled.statusCode).toBe(200);
    // Toggling finalization leaves the run capability as it was.
    expect(enabled.json().data).toMatchObject({ runsEnabled: true, finalizationEnabled: true });
    expect(audit.list({ limit: 20 }).filter((row) => row.event === 'grant.finalization_enabled')).toMatchObject([
      { actor: 'owner', targetId: grant.id, outcome: 'succeeded', reasonCode: null },
    ]);

    const runsOff = await fastify.inject({
      method: 'PUT',
      url: `/api/agent-grants/${grant.id}/capabilities`,
      headers: auth,
      payload: { runsEnabled: false },
    });
    expect(runsOff.json().data).toMatchObject({ runsEnabled: false, finalizationEnabled: true });
    expect(grants.getGrant(grant.id)).toMatchObject({ runsEnabled: false, finalizationEnabled: true });

    const legacy = grants.issueGrant({ label: 'legacy', defaultDeck: deckA.id, runsEnabled: true });
    expect(legacy.grant.finalizationEnabled).toBe(false);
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
