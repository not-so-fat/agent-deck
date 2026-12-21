/**
 * NOT-1313: credential-run execution is retired. POSTing a credential run
 * answers a stable retired 404 — no process spawns, no secret resolves,
 * no pending row is created. Legacy pending rows stay readable and can
 * be drained (resolved) by the owner, but resolving one executes nothing.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { AGENT_DECK_SESSION_HEADER, AGENT_DECK_WORKSPACE_HEADER } from '@agent-deck/shared';

import { AuditStore } from '../audit/store';
import { DatabaseManager } from '../models/database';
import { registerTrustedSessionRoutes } from '../routes/trusted-session';
import { registerHttpPolicyHook } from '../trusted-session/policy-hook';
import { TrustedSessionStore } from '../trusted-session/store';
import { dashboardAuthHeaders } from '../test/auth-fixtures';
import { CredentialManager } from '../vault/credential-manager';
import type { SecretStore } from '../vault/secret-store';

const SECRET = 'fake-hf-secret-value-1';

/** Fake vault: counts `get` so tests prove retirement resolves no secrets. */
class FakeSecretStore implements SecretStore {
  values = new Map<string, string>();
  getCalls: string[] = [];
  async set(account: string, value: string): Promise<void> {
    this.values.set(account, value);
  }
  async get(account: string): Promise<string | null> {
    this.getCalls.push(account);
    return this.values.get(account) ?? null;
  }
  async delete(account: string): Promise<void> {
    this.values.delete(account);
  }
  async has(account: string): Promise<boolean> {
    return this.values.has(account);
  }
}

describe('trusted-session credential-run retirement (NOT-1313)', () => {
  const servers: Array<ReturnType<typeof Fastify>> = [];

  afterEach(async () => {
    while (servers.length) {
      await servers.pop()?.close();
    }
  });

  async function buildApp() {
    const db = new DatabaseManager(':memory:');
    const deck = await db.createDeck({ name: 'deck-a' });
    await db.createCredential({
      id: 'cred_huggingface',
      label: 'Hugging Face',
      scheme: 'bearer',
      envName: 'HUGGINGFACE_API_KEY',
      keychainAccount: 'cred_huggingface',
      tags: [],
      hasSecret: true,
    });
    await db.addCredentialToDeck({ deckId: deck.id, credentialId: 'cred_huggingface' });
    const store = new TrustedSessionStore(db.getSqliteDatabase());
    const session = store.createRuntimeSession({ deckId: deck.id, mcpSessionId: 'mcp-test-1' });
    const fakeSecrets = new FakeSecretStore();
    await fakeSecrets.set('cred_huggingface', SECRET);
    const credentialManager = new CredentialManager(db, fakeSecrets);
    const auditStore = new AuditStore(db.getSqliteDatabase());

    const fastify = Fastify();
    fastify.decorate('db', db);
    fastify.decorate('trustedSessionStore', store);
    fastify.decorate('credentialManager', credentialManager);
    fastify.decorate('auditStore', auditStore);
    registerHttpPolicyHook(fastify);
    await fastify.register(registerTrustedSessionRoutes, { prefix: '/api/trusted-session' });
    await fastify.ready();
    servers.push(fastify);

    const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-cred-retired-'));
    const agentHeaders = {
      [AGENT_DECK_SESSION_HEADER]: session.sessionId,
      [AGENT_DECK_WORKSPACE_HEADER]: workspaceRoot,
    };
    const postRun = (payload: Record<string, unknown>) =>
      fastify.inject({
        method: 'POST',
        url: '/api/trusted-session/credential-run',
        headers: agentHeaders,
        payload,
      });
    return { db, deck, store, session, fakeSecrets, fastify, workspaceRoot, agentHeaders, postRun };
  }

  it('retires POST /credential-run with no spawn, secret resolution, or pending row', async () => {
    const app = await buildApp();
    const response = await app.postRun({
      argv: [process.execPath, '-e', 'process.exit(0)'],
      credentials: ['cred_huggingface'],
    });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ success: false, error_code: 'RUN_NOT_FOUND' });
    expect(response.body).not.toContain(SECRET);
    expect(app.fakeSecrets.getCalls).toEqual([]);
    expect(app.store.listPendingCredentialRunRequests()).toEqual([]);
  });

  it('lets a legacy pending row drain by resolve but never executes it', async () => {
    const app = await buildApp();
    const record = app.store.createCredentialRunRequest({
      runtimeSessionId: app.session.sessionId,
      deckId: app.deck.id,
      binding: {
        argv: [process.execPath, '-e', 'process.exit(0)'],
        credentials: ['cred_huggingface'],
        env: null,
        cwd: app.workspaceRoot,
      },
      timeoutSec: 300,
    });

    const pending = await app.fastify.inject({
      method: 'GET',
      url: '/api/trusted-session/credential-run/pending',
    });
    expect(pending.statusCode).toBe(200);
    expect(pending.json().data.map((row: { requestId: string }) => row.requestId)).toContain(record.requestId);

    const resolved = await app.fastify.inject({
      method: 'POST',
      url: `/api/trusted-session/credential-run/${record.requestId}/resolve`,
      headers: dashboardAuthHeaders(app.store),
      payload: { runtimeSessionId: app.session.sessionId, decision: 'approve' },
    });
    expect(resolved.statusCode).toBe(200);

    // The identical retry that used to execute an approved run now 404s.
    const retry = await app.postRun({
      argv: [process.execPath, '-e', 'process.exit(0)'],
      credentials: ['cred_huggingface'],
    });
    expect(retry.statusCode).toBe(404);
    expect(app.fakeSecrets.getCalls).toEqual([]);
    expect(app.store.getCredentialRunRequest(record.requestId)?.status).toBe('approved');
  });
});
