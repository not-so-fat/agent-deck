import { beforeEach, describe, expect, it } from 'vitest';
import { DatabaseManager } from '../models/database';
import { MCP_DISCOVERY_TIMEOUT_ERROR } from '../lib/mcp-discovery-budget';
import {
  COLLECTION_OAUTH_PROBE_TTL_MS,
  CollectionOAuthProbeCache,
  computeCollectionOAuthDiscoveryIdentity,
} from './collection-oauth-probe-cache';
import { collectionOAuthDiscoveryIdentityMaterial } from './collection-oauth-discovery-identity';

describe('CollectionOAuthProbeCache (NOT-763)', () => {
  let db: DatabaseManager;
  let discoverCalls: number;

  beforeEach(() => {
    db = new DatabaseManager(':memory:');
    discoverCalls = 0;
  });

  function makeCache(
    discover: (url: string) => Promise<{ oauth: { required: boolean; error?: string } }>,
    options?: { blockingProbes?: boolean; maxConcurrent?: number },
  ): CollectionOAuthProbeCache {
    return new CollectionOAuthProbeCache(
      db,
      async (url) => {
        discoverCalls += 1;
        return discover(url);
      },
      options,
    );
  }

  async function createBareGithub(nameSuffix = Date.now()) {
    return db.createService({
      name: `GitHub-${nameSuffix}`,
      type: 'mcp',
      url: 'https://api.githubcopilot.com/mcp/',
    });
  }

  it('serves a persisted definitive value without calling discovery', async () => {
    const service = await createBareGithub();
    const identity = computeCollectionOAuthDiscoveryIdentity(service);
    const now = Date.now();
    db.upsertCollectionOAuthProbeCache({
      discoveryIdentity: identity,
      oauthRequired: true,
      probedAt: new Date(now - 1_000).toISOString(),
      expiresAt: new Date(now + COLLECTION_OAUTH_PROBE_TTL_MS).toISOString(),
      nextRetryAt: null,
      failureCount: 0,
    });

    const cache = makeCache(async () => ({ oauth: { required: false } }));
    await cache.maybeScheduleProbe(service);

    expect(discoverCalls).toBe(0);
    expect(cache.readOAuthRequired(service)).toBe(true);
  });

  it('dedupes concurrent schedules to one in-flight probe per discovery identity', async () => {
    const service = await createBareGithub();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const cache = makeCache(async () => {
      await gate;
      return { oauth: { required: true } };
    });

    void cache.maybeScheduleProbe(service);
    void cache.maybeScheduleProbe(service);
    void cache.maybeScheduleProbe(service);
    expect(cache.inFlightCount).toBe(1);
    expect(discoverCalls).toBe(1);

    release();
    await cache.waitForIdle();
    expect(cache.readOAuthRequired(service)).toBe(true);
  });

  it('dedupes probes across multiple cards that share discovery identity', async () => {
    const serviceA = await createBareGithub('a');
    const serviceB = await createBareGithub('b');
    expect(computeCollectionOAuthDiscoveryIdentity(serviceA)).toBe(
      computeCollectionOAuthDiscoveryIdentity(serviceB),
    );

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const cache = makeCache(async () => {
      await gate;
      return { oauth: { required: true } };
    });

    void cache.maybeScheduleProbe(serviceA);
    void cache.maybeScheduleProbe(serviceB);
    expect(discoverCalls).toBe(1);
    expect(cache.inFlightCount).toBe(1);

    release();
    await cache.waitForIdle();
    expect(cache.readOAuthRequired(serviceA)).toBe(true);
    expect(cache.readOAuthRequired(serviceB)).toBe(true);
  });

  it('invalidates cached values when the discovery identity changes', async () => {
    const service = await createBareGithub();
    const identity = computeCollectionOAuthDiscoveryIdentity(service);
    db.upsertCollectionOAuthProbeCache({
      discoveryIdentity: identity,
      oauthRequired: true,
      probedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + COLLECTION_OAUTH_PROBE_TTL_MS).toISOString(),
      nextRetryAt: null,
      failureCount: 0,
    });

    const moved = { ...service, url: 'https://mcp.example.com/other' };
    const cache = makeCache(async () => ({ oauth: { required: false } }), {
      blockingProbes: true,
    });
    expect(cache.readOAuthRequired(moved)).toBeUndefined();
    await cache.maybeScheduleProbe(moved);
    expect(cache.readOAuthRequired(moved)).toBe(false);
  });

  it('invalidates cached values when request headers change', async () => {
    const service = await createBareGithub();
    const identity = computeCollectionOAuthDiscoveryIdentity(service);
    db.upsertCollectionOAuthProbeCache({
      discoveryIdentity: identity,
      oauthRequired: true,
      probedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + COLLECTION_OAUTH_PROBE_TTL_MS).toISOString(),
      nextRetryAt: null,
      failureCount: 0,
    });

    const secret = 'Bearer token-a';
    const withHeaders = {
      ...service,
      headers: { Authorization: secret },
    };
    const cache = makeCache(async () => ({ oauth: { required: false } }), {
      blockingProbes: true,
    });
    expect(cache.readOAuthRequired(withHeaders)).toBeUndefined();
    await cache.maybeScheduleProbe(withHeaders);
    expect(cache.readOAuthRequired(withHeaders)).toBe(false);
  });

  it('never persists raw header secrets as the discovery identity key', () => {
    const secret = 'Bearer token-a';
    const withHeaders = {
      id: 'svc',
      name: 'GitHub',
      type: 'mcp' as const,
      url: 'https://api.githubcopilot.com/mcp/',
      headers: { Authorization: secret },
    };
    expect(collectionOAuthDiscoveryIdentityMaterial(withHeaders)).toContain(secret);
    const identity = computeCollectionOAuthDiscoveryIdentity(withHeaders);
    expect(identity).toMatch(/^[a-f0-9]{64}$/);
    expect(identity).not.toContain('token-a');
    db.upsertCollectionOAuthProbeCache({
      discoveryIdentity: identity,
      oauthRequired: true,
      probedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + COLLECTION_OAUTH_PROBE_TTL_MS).toISOString(),
      nextRetryAt: null,
      failureCount: 0,
    });
    expect(db.getCollectionOAuthProbeCache(identity)?.oauthRequired).toBe(true);
    expect(db.getCollectionOAuthProbeCache(secret)).toBeNull();
  });

  it('preserves the last definitive value on discovery timeout', async () => {
    const service = await createBareGithub();
    const identity = computeCollectionOAuthDiscoveryIdentity(service);
    db.upsertCollectionOAuthProbeCache({
      discoveryIdentity: identity,
      oauthRequired: true,
      probedAt: new Date(Date.now() - COLLECTION_OAUTH_PROBE_TTL_MS - 1).toISOString(),
      expiresAt: new Date(Date.now() - 1).toISOString(),
      nextRetryAt: null,
      failureCount: 0,
    });

    const cache = makeCache(async () => ({
      oauth: { required: false, error: MCP_DISCOVERY_TIMEOUT_ERROR },
    }), { blockingProbes: true });
    await cache.maybeScheduleProbe(service);

    expect(discoverCalls).toBe(1);
    expect(cache.readOAuthRequired(service)).toBe(true);
    const row = db.getCollectionOAuthProbeCache(identity);
    expect(row?.nextRetryAt).not.toBeNull();
  });

  it('honors persisted retry backoff after timeout instead of probing every request', async () => {
    const service = await createBareGithub();
    const identity = computeCollectionOAuthDiscoveryIdentity(service);
    const futureRetry = new Date(Date.now() + 60_000).toISOString();
    db.upsertCollectionOAuthProbeCache({
      discoveryIdentity: identity,
      oauthRequired: true,
      probedAt: new Date(Date.now() - COLLECTION_OAUTH_PROBE_TTL_MS - 1).toISOString(),
      expiresAt: new Date(Date.now() - 1).toISOString(),
      nextRetryAt: futureRetry,
      failureCount: 1,
    });

    const cache = makeCache(async () => ({ oauth: { required: false } }));
    await cache.maybeScheduleProbe(service);
    await cache.maybeScheduleProbe(service);
    await cache.maybeScheduleProbe(service);

    expect(discoverCalls).toBe(0);
    expect(cache.readOAuthRequired(service)).toBe(true);
  });

  it('preserves stale definitive values on non-timeout discovery errors', async () => {
    const service = await createBareGithub();
    const identity = computeCollectionOAuthDiscoveryIdentity(service);
    db.upsertCollectionOAuthProbeCache({
      discoveryIdentity: identity,
      oauthRequired: true,
      probedAt: new Date(Date.now() - COLLECTION_OAUTH_PROBE_TTL_MS - 1).toISOString(),
      expiresAt: new Date(Date.now() - 1).toISOString(),
      nextRetryAt: null,
      failureCount: 0,
    });

    const cache = makeCache(
      async () => ({
        error: 'Connection failed',
        oauth: { required: false },
      }),
      { blockingProbes: true },
    );
    await cache.maybeScheduleProbe(service);

    expect(cache.readOAuthRequired(service)).toBe(true);
    const row = db.getCollectionOAuthProbeCache(identity);
    expect(row?.nextRetryAt).not.toBeNull();
  });

  it('leaves cold cards unknown on non-timeout discovery errors', async () => {
    const service = await createBareGithub();
    const cache = makeCache(
      async () => ({
        error: 'ECONNREFUSED',
        oauth: { required: false },
      }),
      { blockingProbes: true },
    );
    await cache.maybeScheduleProbe(service);

    expect(cache.readOAuthRequired(service)).toBeUndefined();
    const identity = computeCollectionOAuthDiscoveryIdentity(service);
    const row = db.getCollectionOAuthProbeCache(identity);
    expect(row?.oauthRequired).toBeNull();
    expect(row?.nextRetryAt).not.toBeNull();
  });

  it('replaces stale oauth-required values after a successful refresh', async () => {
    const service = await createBareGithub();
    const identity = computeCollectionOAuthDiscoveryIdentity(service);
    db.upsertCollectionOAuthProbeCache({
      discoveryIdentity: identity,
      oauthRequired: true,
      probedAt: new Date(Date.now() - COLLECTION_OAUTH_PROBE_TTL_MS - 1).toISOString(),
      expiresAt: new Date(Date.now() - 1).toISOString(),
      nextRetryAt: null,
      failureCount: 0,
    });

    const cache = makeCache(async () => ({ oauth: { required: false } }), {
      blockingProbes: true,
    });
    await cache.maybeScheduleProbe(service);

    expect(discoverCalls).toBe(1);
    expect(cache.readOAuthRequired(service)).toBe(false);
  });
});