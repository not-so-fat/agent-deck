import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { DatabaseManager } from '../models/database';
import { OAuthManager } from '../services/oauth-manager';
import { CollectionWarningService } from '../services/collection-warning-service';
import { MemorySecretStore } from '../vault/secret-store';
import { OAuthClientSecretVault } from '../vault/oauth-client-secret-vault';
import { OAuthTokenVault } from '../vault/oauth-token-vault';
import { CredentialManager } from '../vault/credential-manager';
import { TrustedSessionStore } from '../trusted-session/store';
import { dashboardAuthHeaders } from '../test/auth-fixtures';
import { registerCollectionRoutes } from './collection';
import {
  COLLECTION_OAUTH_PROBE_TTL_MS,
  computeCollectionOAuthDiscoveryIdentity,
} from '../services/collection-oauth-probe-cache';

describe('GET /api/collection/warnings (NOT-763)', () => {
  let db: DatabaseManager;
  let app: ReturnType<typeof Fastify>;
  let trustedSessionStore: TrustedSessionStore;
  let discoverCalls: number;

  beforeEach(async () => {
    db = new DatabaseManager(':memory:');
    const secretStore = new MemorySecretStore();
    const clientSecrets = new OAuthClientSecretVault(secretStore, db);
    const tokens = new OAuthTokenVault(secretStore, db);
    const oauthManager = new OAuthManager(db, clientSecrets, tokens);
    const credentialManager = new CredentialManager(db, secretStore);
    trustedSessionStore = new TrustedSessionStore(db.getSqliteDatabase());
    discoverCalls = 0;

    const warnings = new CollectionWarningService(oauthManager, db, {
      blockingProbes: false,
    });

    (warnings as unknown as { discoveryService: unknown }).discoveryService = {
      discoverService: async () => {
        discoverCalls += 1;
        await new Promise<void>(() => {});
        return { oauth: { required: true } };
      },
    };

    app = Fastify();
    app.decorate('db', db);
    app.decorate('credentialManager', credentialManager);
    app.decorate('collectionWarningService', warnings);
    app.decorate('trustedSessionStore', trustedSessionStore);
    await app.register(registerCollectionRoutes, { prefix: '/api/collection' });
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  async function seedHangingGithub() {
    return db.createService({
      name: `GitHub-${Date.now()}`,
      type: 'mcp',
      url: 'https://api.githubcopilot.com/mcp/',
    });
  }

  async function getWarnings() {
    const response = await app.inject({
      method: 'GET',
      url: '/api/collection/warnings',
      headers: dashboardAuthHeaders(trustedSessionStore),
    });
    return response;
  }

  it('returns 200 in under one second on cold start while discovery hangs', async () => {
    await seedHangingGithub();
    const started = performance.now();
    const response = await getWarnings();
    const elapsedMs = performance.now() - started;

    expect(response.statusCode).toBe(200);
    expect(elapsedMs).toBeLessThan(1_000);
    expect(discoverCalls).toBe(1);
  });

  it('serves persisted warnings immediately after a restart without waiting on discovery', async () => {
    const service = await seedHangingGithub();
    const identity = computeCollectionOAuthDiscoveryIdentity(service);
    db.upsertCollectionOAuthProbeCache({
      serviceId: service.id,
      discoveryIdentity: identity,
      oauthRequired: true,
      probedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + COLLECTION_OAUTH_PROBE_TTL_MS).toISOString(),
      nextRetryAt: null,
      failureCount: 0,
    });

    const started = performance.now();
    const response = await getWarnings();
    const body = response.json() as {
      success: boolean;
      data: { services: Record<string, Array<{ kind: string }>> };
    };

    expect(response.statusCode).toBe(200);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(body.data.services[service.id]?.map((w) => w.kind)).toEqual([
      'oauth_required',
    ]);
    expect(discoverCalls).toBe(0);
  });

  it('returns one in-flight probe for concurrent warning GETs', async () => {
    await seedHangingGithub();
    const [a, b, c] = await Promise.all([getWarnings(), getWarnings(), getWarnings()]);

    expect(a.statusCode).toBe(200);
    expect(b.statusCode).toBe(200);
    expect(c.statusCode).toBe(200);
    expect(discoverCalls).toBe(1);
  });

  it('returns quickly on stale cache expiry using the prior definitive value', async () => {
    const service = await seedHangingGithub();
    const identity = computeCollectionOAuthDiscoveryIdentity(service);
    db.upsertCollectionOAuthProbeCache({
      serviceId: service.id,
      discoveryIdentity: identity,
      oauthRequired: true,
      probedAt: new Date(Date.now() - COLLECTION_OAUTH_PROBE_TTL_MS - 5_000).toISOString(),
      expiresAt: new Date(Date.now() - 1_000).toISOString(),
      nextRetryAt: null,
      failureCount: 0,
    });

    const started = performance.now();
    const response = await getWarnings();
    const body = response.json() as {
      data: { services: Record<string, Array<{ kind: string }>> };
    };

    expect(response.statusCode).toBe(200);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(body.data.services[service.id]?.map((w) => w.kind)).toEqual([
      'oauth_required',
    ]);
    expect(discoverCalls).toBe(1);
  });
});