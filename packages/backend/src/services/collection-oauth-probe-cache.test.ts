import { beforeEach, describe, expect, it } from 'vitest';
import { DatabaseManager } from '../models/database';
import { MCP_DISCOVERY_TIMEOUT_ERROR } from '../lib/mcp-discovery-budget';
import {
  COLLECTION_OAUTH_PROBE_TTL_MS,
  CollectionOAuthProbeCache,
  computeCollectionOAuthDiscoveryIdentity,
} from './collection-oauth-probe-cache';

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

  async function createBareGithub() {
    return db.createService({
      name: `GitHub-${Date.now()}`,
      type: 'mcp',
      url: 'https://api.githubcopilot.com/mcp/',
    });
  }

  it('serves a persisted definitive value without calling discovery', async () => {
    const service = await createBareGithub();
    const identity = computeCollectionOAuthDiscoveryIdentity(service);
    const now = Date.now();
    db.upsertCollectionOAuthProbeCache({
      serviceId: service.id,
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

  it('dedupes concurrent schedules to one in-flight probe per service', async () => {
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

  it('invalidates cached values when the discovery identity changes', async () => {
    const service = await createBareGithub();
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

    const moved = { ...service, url: 'https://mcp.example.com/other' };
    const cache = makeCache(async () => ({ oauth: { required: false } }), {
      blockingProbes: true,
    });
    expect(cache.readOAuthRequired(moved)).toBeUndefined();
    await cache.maybeScheduleProbe(moved);
    expect(cache.readOAuthRequired(moved)).toBe(false);
  });

  it('preserves the last definitive value on discovery timeout', async () => {
    const service = await createBareGithub();
    const identity = computeCollectionOAuthDiscoveryIdentity(service);
    db.upsertCollectionOAuthProbeCache({
      serviceId: service.id,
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
    const row = db.getCollectionOAuthProbeCache(service.id);
    expect(row?.nextRetryAt).not.toBeNull();
  });
});