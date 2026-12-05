import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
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

async function buildWarningsApp(
  db: DatabaseManager,
  discoverCalls: { value: number },
): Promise<{
  app: ReturnType<typeof Fastify>;
  trustedSessionStore: TrustedSessionStore;
  warnings: CollectionWarningService;
}> {
  const secretStore = new MemorySecretStore();
  const clientSecrets = new OAuthClientSecretVault(secretStore, db);
  const tokens = new OAuthTokenVault(secretStore, db);
  const oauthManager = new OAuthManager(db, clientSecrets, tokens);
  const credentialManager = new CredentialManager(db, secretStore);
  const trustedSessionStore = new TrustedSessionStore(db.getSqliteDatabase());

  const warnings = new CollectionWarningService(oauthManager, db, {
    blockingProbes: false,
  });

  (warnings as unknown as { discoveryService: unknown }).discoveryService = {
    discoverService: async () => {
      discoverCalls.value += 1;
      await new Promise<void>(() => {});
      return { oauth: { required: true } };
    },
  };

  const app = Fastify();
  app.decorate('db', db);
  app.decorate('credentialManager', credentialManager);
  app.decorate('collectionWarningService', warnings);
  app.decorate('trustedSessionStore', trustedSessionStore);
  await app.register(registerCollectionRoutes, { prefix: '/api/collection' });

  return { app, trustedSessionStore, warnings };
}

describe('GET /api/collection/warnings (NOT-763)', () => {
  let db: DatabaseManager;
  let app: ReturnType<typeof Fastify>;
  let trustedSessionStore: TrustedSessionStore;
  let discoverCalls: { value: number };

  beforeEach(async () => {
    db = new DatabaseManager(':memory:');
    discoverCalls = { value: 0 };
    const built = await buildWarningsApp(db, discoverCalls);
    app = built.app;
    trustedSessionStore = built.trustedSessionStore;
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  async function seedHangingGithub(nameSuffix = Date.now()) {
    return db.createService({
      name: `GitHub-${nameSuffix}`,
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
    console.info('Cold warnings GET ms:', elapsedMs, 'probes:', discoverCalls.value);
    expect(discoverCalls.value).toBe(1);
  });

  it('serves persisted warnings after reopening a file-backed database', async () => {
    const scratchRoot = mkdtempSync(join(tmpdir(), 'agent-deck-warnings-'));
    const dbPath = join(scratchRoot, `warnings-${Date.now()}.db`);

    const service = await (async () => {
      const seedDb = new DatabaseManager(dbPath);
      const created = await seedDb.createService({
        name: `GitHub-persist-${Date.now()}`,
        type: 'mcp',
        url: 'https://api.githubcopilot.com/mcp/',
      });
      const identity = computeCollectionOAuthDiscoveryIdentity(created);
      seedDb.upsertCollectionOAuthProbeCache({
        discoveryIdentity: identity,
        oauthRequired: true,
        probedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + COLLECTION_OAUTH_PROBE_TTL_MS).toISOString(),
        nextRetryAt: null,
        failureCount: 0,
      });
      seedDb.close();
      return created;
    })();

    const restartDb = new DatabaseManager(dbPath);
    const restartDiscover = { value: 0 };
    const restarted = await buildWarningsApp(restartDb, restartDiscover);

    try {
      const started = performance.now();
      const response = await restarted.app.inject({
        method: 'GET',
        url: '/api/collection/warnings',
        headers: dashboardAuthHeaders(restarted.trustedSessionStore),
      });
      const body = response.json() as {
        success: boolean;
        data: { services: Record<string, Array<{ kind: string }>> };
      };

      expect(response.statusCode).toBe(200);
      const elapsedMs = performance.now() - started;
      expect(elapsedMs).toBeLessThan(1_000);
      console.info('Restart warnings GET ms:', elapsedMs, 'probes:', restartDiscover.value);
      expect(body.data.services[service.id]?.map((w) => w.kind)).toEqual([
        'oauth_required',
      ]);
      expect(restartDiscover.value).toBe(0);
    } finally {
      await restarted.app.close();
      restartDb.close();
      rmSync(scratchRoot, { recursive: true, force: true });
    }
  });

  it('returns one in-flight probe for concurrent warning GETs', async () => {
    await seedHangingGithub();
    const timings = await Promise.all(Array.from({ length: 3 }, async () => {
      const started = performance.now();
      const response = await getWarnings();
      return { response, elapsedMs: performance.now() - started };
    }));
    const [a, b, c] = timings.map(({ response }) => response);
    const elapsed = timings.map(({ elapsedMs }) => elapsedMs);
    expect(Math.max(...elapsed)).toBeLessThan(1_000);
    console.info('Concurrent warnings GET ms:', elapsed, 'probes:', discoverCalls.value);

    expect(a.statusCode).toBe(200);
    expect(b.statusCode).toBe(200);
    expect(c.statusCode).toBe(200);
    expect(discoverCalls.value).toBe(1);
  });

  it('dedupes discovery across two cards with the same URL on concurrent GETs', async () => {
    await seedHangingGithub('dup-a');
    await seedHangingGithub('dup-b');
    const [a, b] = await Promise.all([getWarnings(), getWarnings()]);

    expect(a.statusCode).toBe(200);
    expect(b.statusCode).toBe(200);
    expect(discoverCalls.value).toBe(1);
  });

  it('returns quickly on stale cache expiry using the prior definitive value', async () => {
    const service = await seedHangingGithub();
    const identity = computeCollectionOAuthDiscoveryIdentity(service);
    db.upsertCollectionOAuthProbeCache({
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
    const elapsedMs = performance.now() - started;
    expect(elapsedMs).toBeLessThan(1_000);
    console.info('Stale warnings GET ms:', elapsedMs, 'probes:', discoverCalls.value);
    expect(body.data.services[service.id]?.map((w) => w.kind)).toEqual([
      'oauth_required',
    ]);
    expect(discoverCalls.value).toBe(1);
  });
});