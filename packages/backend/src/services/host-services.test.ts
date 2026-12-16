import Fastify from 'fastify';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Service } from '@agent-deck/shared';

import { DatabaseManager } from '../models/database';
import { PlaybookManager } from '../playbooks/playbook-manager';
import mcpRoutes from '../routes/mcp';
import { registerOAuthRoutes } from '../routes/oauth';
import { registerScopeRoutes } from '../routes/scope';
import { registerServiceRoutes } from '../routes/services';
import { agentSessionHeaders, dashboardAuthHeaders } from '../test/auth-fixtures';
import { createServer } from '../server/index';
import { registerHttpPolicyHook } from '../trusted-session/policy-hook';
import { TrustedSessionStore } from '../trusted-session/store';
vi.mock('./icon-resolver', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./icon-resolver')>();
  return {
    ...actual,
    cacheIconForService: vi.fn().mockResolvedValue({ iconPath: null, source: null, domain: null }),
    resolveIconForUrl: vi.fn().mockResolvedValue(null),
    withStagedServiceIcon: vi.fn().mockResolvedValue('/tmp/icon.ico'),
    serviceIconFileExists: vi.fn().mockResolvedValue(false),
  };
});

import { startHealthReprobe } from './health-reprobe';
import {
  formatHostSkippedLogLine,
  hostServicesPath,
  loadHostServices,
  resolveKnownSkipped,
} from './host-services';
import { startOAuthBackgroundRefresh } from './oauth-background-refresh';
import { ServiceManager } from './service-manager';

/**
 * NOT-1114: host-local `host-services.json` selection. A skipped service
 * stays indexed but this host never probes, re-probes, refreshes, or
 * discovers it, and calls fail fast naming the file.
 */

const tmpHomes: string[] = [];
const databases: DatabaseManager[] = [];

async function tempHome(): Promise<string> {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ad-host-services-'));
  tmpHomes.push(home);
  return home;
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const db of databases.splice(0)) {
    db.close();
  }
  await Promise.all(
    tmpHomes.splice(0).map((home) => fs.rm(home, { recursive: true, force: true })),
  );
});

function fakeMcpClient() {
  return {
    discoverTools: vi.fn(async () => [
      { name: 'list_things', description: 'List things', inputSchema: { type: 'object' } },
    ]),
    callTool: vi.fn(async () => ({ content: [{ type: 'text', text: 'ok' }] })),
    invalidateClient: vi.fn(),
  };
}

function fakeOAuthManager() {
  return {
    discoverOAuth: vi.fn(async () => ({ hasOAuth: false })),
    getOAuthAuthState: vi.fn(async () => ({ authState: 'ok' as const })),
  };
}

async function setupServices() {
  const db = new DatabaseManager(':memory:');
  databases.push(db);
  const docmost = await db.createService({
    name: 'DocMost',
    type: 'mcp',
    url: 'https://docmost.internal.example.com/mcp',
    cardColor: '#112233',
  });
  const linear = await db.createService({
    name: 'Linear',
    type: 'mcp',
    url: 'https://mcp.linear.app/mcp',
    cardColor: '#445566',
  });
  const mcpClient = fakeMcpClient();
  const makeManager = (skipIds: ReadonlySet<string>) =>
    new ServiceManager(
      db,
      mcpClient as never,
      fakeOAuthManager() as never,
      { set: vi.fn(), get: vi.fn() } as never,
      undefined,
      undefined,
      undefined,
      skipIds,
    );
  return { db, docmost, linear, mcpClient, makeManager };
}

describe('host-services.json loader (NOT-1114)', () => {
  it('missing and malformed files load every service; unknown ids warn as ignored at startup', async () => {
    const warn = vi.fn();

    const missingHome = await tempHome();
    await expect(loadHostServices(missingHome, { warn })).resolves.toEqual({
      skipIds: new Set(),
      malformed: false,
    });
    expect(warn).not.toHaveBeenCalled();

    const badJsonHome = await tempHome();
    await fs.writeFile(hostServicesPath(badJsonHome), '{ not json', 'utf8');
    const badJson = await loadHostServices(badJsonHome, { warn });
    expect(badJson.skipIds.size).toBe(0);
    expect(badJson.malformed).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('host-services.json');

    const badShapeHome = await tempHome();
    await fs.writeFile(
      hostServicesPath(badShapeHome),
      JSON.stringify({ skipServices: 'docmost-id' }),
      'utf8',
    );
    const badShape = await loadHostServices(badShapeHome, { warn });
    expect(badShape.skipIds.size).toBe(0);
    expect(badShape.malformed).toBe(true);
    expect(warn).toHaveBeenCalledTimes(2);

    // NOT-1114 repair: a missing or misspelled `skipServices` key is
    // malformed (warn + load every service), not a valid empty selection.
    for (const [label, content] of [
      ['empty object', {}],
      ['misspelled key', { skipService: ['a-id'] }],
    ] as const) {
      const home = await tempHome();
      await fs.writeFile(hostServicesPath(home), JSON.stringify(content), 'utf8');
      const result = await loadHostServices(home, { warn });
      expect(result.skipIds.size, label).toBe(0);
      expect(result.malformed, label).toBe(true);
    }
    expect(warn).toHaveBeenCalledTimes(4);

    const goodHome = await tempHome();
    await fs.writeFile(
      hostServicesPath(goodHome),
      JSON.stringify({ skipServices: ['a-id', 'a-id', 'b-id'] }),
      'utf8',
    );
    const good = await loadHostServices(goodHome, { warn });
    expect(good.malformed).toBe(false);
    expect([...good.skipIds].sort()).toEqual(['a-id', 'b-id']);

    // Unknown ids are split out so startup can warn and ignore them.
    const { known, unknown } = resolveKnownSkipped(
      new Set(['svc-1', 'nope']),
      [
        { id: 'svc-1', name: 'DocMost' },
        { id: 'svc-2', name: 'Linear' },
      ],
    );
    expect(known).toEqual([{ id: 'svc-1', name: 'DocMost' }]);
    expect(unknown).toEqual(['nope']);

    // End to end at startup: the unknown id warns as ignored, the known id
    // is skipped at runtime, and exactly one startup line names it.
    await assertStartupWarnsUnknownAndLogsSkipped();
  });
});

describe('ServiceManager with a host-skipped service (NOT-1114)', () => {
  it('makes zero probe, re-probe, refresh, discovery, and call attempts for the skipped id and normal ones for others', async () => {
    const { db, docmost, linear, mcpClient, makeManager } = await setupServices();
    const skippedManager = makeManager(new Set([docmost.id]));

    // Registration-style initial probe + explicit discovery + health check.
    const probe = (
      skippedManager as unknown as {
        probeInitialHealth: (id: string) => void;
      }
    ).probeInitialHealth.bind(skippedManager);
    probe(docmost.id);
    probe(linear.id);
    await vi.waitFor(() => {
      expect(mcpClient.discoverTools).toHaveBeenCalledTimes(1);
    });
    expect(mcpClient.discoverTools.mock.calls[0][0].id).toBe(linear.id);

    const discovered = await skippedManager.discoverServiceTools(docmost.id);
    expect(discovered).toEqual({
      success: false,
      error: 'Service "DocMost" is not loaded on this host (host-services.json)',
    });
    const health = await skippedManager.checkServiceHealth(docmost.id);
    expect(health.success).toBe(false);
    expect(mcpClient.discoverTools).toHaveBeenCalledTimes(1);

    // Background unknown-health refresh probes only the reachable service.
    // (Reset health: the successful probe above already marked Linear healthy.)
    await db.updateServiceStatus(docmost.id, false, 'unknown');
    await db.updateServiceStatus(linear.id, false, 'unknown');
    mcpClient.discoverTools.mockClear();
    await skippedManager.refreshUnknownServiceHealth();
    const probedIds = mcpClient.discoverTools.mock.calls.map(
      (call) => (call[0] as { id: string }).id,
    );
    expect(probedIds).not.toContain(docmost.id);
    expect(probedIds).toContain(linear.id);

    // Tool calls fail fast without touching the client; other services call.
    const skippedCall = await skippedManager.callServiceTool({
      serviceId: docmost.id,
      toolName: 'list_pages',
      arguments: {},
    });
    expect(skippedCall.success).toBe(false);
    expect(skippedCall.error).toBe(
      'Service "DocMost" is not loaded on this host (host-services.json)',
    );
    expect(mcpClient.callTool).not.toHaveBeenCalled();

    const okCall = await skippedManager.callServiceTool({
      serviceId: linear.id,
      toolName: 'list_issues',
      arguments: {},
    });
    expect(okCall.success).toBe(true);
    expect(mcpClient.callTool).toHaveBeenCalledTimes(1);

    // The same zero-call guarantee at the ID-aware routes and in both
    // background loops (helpers below keep this case to one test).
    await assertIdAwareRoutesSkipHostSkipped();
    await assertHealthReprobeSkipsHostSkipped();
    await assertOAuthBackgroundRefreshSkipsHostSkipped();
  });

  it('startup line names skipped services and reads flag hostSkipped:true in GET /api/services', async () => {
    const { known } = resolveKnownSkipped(new Set(['svc-1']), [
      { id: 'svc-1', name: 'DocMost' },
      { id: 'svc-2', name: 'Linear' },
    ]);
    const line = formatHostSkippedLogLine(known);
    expect(line).not.toContain('\n');
    expect(line).toContain('DocMost');
    expect(line).toContain('svc-1');
    expect(line).toContain('host-services.json');

    const { db, docmost, linear, makeManager } = await setupServices();
    const manager = makeManager(new Set([docmost.id]));

    const all = await manager.getAllServices();
    expect(all.find((s) => s.id === docmost.id)?.hostSkipped).toBe(true);
    expect(all.find((s) => s.id === linear.id)?.hostSkipped).toBeUndefined();
    expect((await manager.getService(docmost.id))?.hostSkipped).toBe(true);

    const deck = await db.createDeck({ name: 'kite-planner' });
    await db.addServiceToDeck({ deckId: deck.id, serviceId: docmost.id, position: 0 });
    await db.addServiceToDeck({ deckId: deck.id, serviceId: linear.id, position: 1 });

    const store = new TrustedSessionStore(db.getSqliteDatabase());
    const fastify = Fastify();
    fastify.decorate('db', db);
    fastify.decorate('serviceManager', manager);
    fastify.decorate('trustedSessionStore', store);
    fastify.decorate('broadcastServiceUpdate', () => {});
    fastify.decorate('credentialManager', {
      applySecretStatus: async (credentials: unknown[]) => credentials,
    });
    fastify.decorate('playbookManager', new PlaybookManager(db));
    fastify.decorate('liveDisplayRegistry', { list: () => [] });
    registerHttpPolicyHook(fastify);
    await fastify.register(registerServiceRoutes, { prefix: '/api/services' });
    await fastify.register(registerScopeRoutes, { prefix: '/api/scope' });
    try {
      const response = await fastify.inject({
        method: 'GET',
        url: '/api/services',
        headers: dashboardAuthHeaders(store),
      });
      expect(response.statusCode).toBe(200);
      const data = response.json().data as Service[];
      expect(data.find((s) => s.id === docmost.id)?.hostSkipped).toBe(true);
      expect(data.find((s) => s.id === linear.id)?.hostSkipped).toBeUndefined();

      // Session-facing deck read omits the skipped service entirely.
      const scoped = await fastify.inject({
        method: 'GET',
        url: '/api/scope/deck',
        headers: agentSessionHeaders(db, deck.id),
      });
      expect(scoped.statusCode).toBe(200);
      const scopedServiceIds = (
        scoped.json().data.services as Array<{ id: string }>
      ).map((s) => s.id);
      expect(scopedServiceIds).toEqual([linear.id]);
    } finally {
      await fastify.close();
    }
  });
});

/** Assertions folded into the zero-calls case above (NOT-1114 repair). */
async function assertIdAwareRoutesSkipHostSkipped() {
    const { db, docmost, linear, mcpClient } = await setupServices();
    const oauthManager = {
      discoverOAuth: vi.fn(async () => ({ hasOAuth: false })),
      getOAuthAuthState: vi.fn(async () => ({ authState: 'ok' as const })),
      hasOAuthTokens: vi.fn(async () => true),
      hasRefreshToken: vi.fn(async () => true),
      getValidAccessToken: vi.fn(async () => 'token-1'),
      isTokenExpired: vi.fn(async () => false),
    };
    const manager = new ServiceManager(
      db,
      mcpClient as never,
      oauthManager as never,
      { set: vi.fn(), get: vi.fn() } as never,
      undefined,
      undefined,
      undefined,
      new Set([docmost.id]),
    );

    const fetchSpy = vi.fn(async () => {
      throw new Error('network must not be called for a host-skipped service');
    });
    vi.stubGlobal('fetch', fetchSpy);

    const fastify = Fastify();
    fastify.decorate('db', db);
    fastify.decorate('serviceManager', manager);
    fastify.decorate('oauthManager', oauthManager as never);
    fastify.decorate('oauthClientSecretVault', { set: vi.fn(), get: vi.fn() } as never);
    fastify.decorate('storeWriter', {} as never);
    await fastify.register(registerOAuthRoutes, { prefix: '/api/oauth' });
    await fastify.register(mcpRoutes, { prefix: '/api/mcp' });
    try {
      // OAuth status answers from local state without refreshing a token.
      const status = await fastify.inject({
        method: 'GET',
        url: `/api/oauth/${docmost.id}/status`,
      });
      expect(status.statusCode).toBe(200);
      expect(status.json().data.hostSkipped).toBe(true);
      expect(oauthManager.getValidAccessToken).not.toHaveBeenCalled();

      // OAuth discovery and setup fail fast naming the file.
      for (const url of [`/api/oauth/${docmost.id}/discover`, `/api/oauth/${docmost.id}/setup`]) {
        const res = await fastify.inject({ method: 'GET', url });
        expect(res.statusCode, url).toBe(400);
        expect(res.json().error).toBe(
          'Service "DocMost" is not loaded on this host (host-services.json)',
        );
      }
      expect(oauthManager.discoverOAuth).not.toHaveBeenCalled();

      // MCP discovery from the details modal carries the card id and fails fast.
      const discovered = await fastify.inject({
        method: 'POST',
        url: '/api/mcp/discover',
        payload: { url: docmost.url, serviceId: docmost.id },
      });
      expect(discovered.statusCode).toBe(400);
      expect(discovered.json().error).toBe(
        'Service "DocMost" is not loaded on this host (host-services.json)',
      );
      expect(fetchSpy).not.toHaveBeenCalled();

      // The skip is per id, not per URL: a non-skipped card sharing the
      // skipped card's endpoint, and URL-only add-service discovery, are
      // not rejected as host-skipped.
      for (const payload of [{ url: docmost.url, serviceId: linear.id }, { url: docmost.url }]) {
        const res = await fastify.inject({ method: 'POST', url: '/api/mcp/discover', payload });
        expect(res.json().data?.hostSkipped, JSON.stringify(payload)).toBeUndefined();
        expect(res.json().error ?? '', JSON.stringify(payload)).not.toContain('host-services.json');
      }

      // Control: a non-skipped service behaves exactly as before.
      const okStatus = await fastify.inject({
        method: 'GET',
        url: `/api/oauth/${linear.id}/status`,
      });
      expect(okStatus.statusCode).toBe(200);
      expect(okStatus.json().data.hostSkipped).toBeUndefined();
      expect(oauthManager.getValidAccessToken).toHaveBeenCalledTimes(1);

      const okDiscover = await fastify.inject({
        method: 'GET',
        url: `/api/oauth/${linear.id}/discover`,
      });
      expect(okDiscover.statusCode).toBe(200);
      expect(oauthManager.discoverOAuth).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
      await fastify.close();
    }
}

function makeUnhealthyService(overrides: Partial<Service> & { id: string }): Service {
  return {
    name: overrides.id,
    type: 'mcp',
    url: 'https://example.com/mcp',
    health: 'unhealthy',
    cardColor: '#000000',
    isConnected: false,
    registeredAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    ...overrides,
  };
}

/** Assertions folded into the zero-calls case above. */
async function assertHealthReprobeSkipsHostSkipped() {
    const skipped = makeUnhealthyService({ id: 'svc-skip', hostSkipped: true });
    const normal = makeUnhealthyService({ id: 'svc-ok' });
    let tickCallback: (() => Promise<void>) | undefined;
    const clock = {
      now: () => 0,
      setInterval: (cb: () => void) => {
        tickCallback = cb as () => Promise<void>;
        return { unref: vi.fn() };
      },
      clearInterval: vi.fn(),
    };
    const checkHealth = vi.fn(async () => ({
      success: true as const,
      health: 'healthy',
      isConnected: true,
    }));
    const stop = startHealthReprobe(
      {
        listServices: async () => [skipped, normal],
        checkHealth,
        broadcast: vi.fn(),
        isHostSkipped: (id) => id === 'svc-skip',
      },
      { clock: clock as never },
    );
    try {
      expect(tickCallback).toBeDefined();
      await tickCallback!();
      expect(checkHealth.mock.calls.map(([id]) => id)).toEqual(['svc-ok']);
    } finally {
      stop();
    }
}

async function assertOAuthBackgroundRefreshSkipsHostSkipped() {
    const googleUrl = 'https://gmailmcp.googleapis.com/mcp/v1';
    const skipped = makeUnhealthyService({
      id: 'svc-skip',
      name: 'Skipped Gmail',
      url: googleUrl,
      hostSkipped: true,
    });
    const normal = makeUnhealthyService({
      id: 'svc-ok',
      name: 'Gmail',
      url: googleUrl,
    });
    const refresh = vi.fn(async () => ({}));
    const stop = startOAuthBackgroundRefresh({
      listServices: async () => [skipped, normal],
      getTokenBundle: async () => ({
        refreshToken: 'refresh-1',
        expiresAt: new Date(Date.now() - 60_000).toISOString(),
      }),
      refresh,
      isRefreshRejected: async () => false,
      getAuthState: async () => ({ authState: 'ok' as const }),
      invalidateClient: vi.fn(),
      onRefreshRejected: vi.fn(),
      isHostSkipped: (id) => id === 'svc-skip',
    });
    try {
      await vi.waitFor(() => {
        expect(refresh).toHaveBeenCalledTimes(1);
      });
      expect(refresh.mock.calls[0][0]).toBe('svc-ok');
    } finally {
      stop();
    }
}

/** Assertions folded into the malformed/unknown case above. */
async function assertStartupWarnsUnknownAndLogsSkipped() {
    const home = await tempHome();
    const originalHome = process.env.AGENT_DECK_HOME;
    process.env.AGENT_DECK_HOME = home;
    try {
      // First boot seeds the default services into this temp home.
      const seeded = await createServer({ logger: false });
      const [service] = await seeded.db.getAllServices();
      expect(service).toBeDefined();
      await seeded.close();

      await fs.writeFile(
        hostServicesPath(home),
        `${JSON.stringify({ skipServices: [service.id, 'unknown-service-id'] })}\n`,
        'utf8',
      );
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const app = await createServer({ logger: false });
      try {
        // The known id is effective; the warned-as-ignored unknown id is not,
        // so it would not be skipped if such a service appeared later.
        expect(app.serviceManager.isHostSkipped(service.id)).toBe(true);
        expect(app.serviceManager.isHostSkipped('unknown-service-id')).toBe(false);
        const warned = warn.mock.calls.map((call) => String(call[0]));
        expect(
          warned.some(
            (line) => line.includes('unknown-service-id') && line.includes('ignored'),
          ),
        ).toBe(true);
        // Exactly one startup line names the skipped service (name and id).
        const logged = log.mock.calls
          .map((call) => String(call[0]))
          .filter((line) => line.includes('host-services.json'));
        expect(logged).toHaveLength(1);
        expect(logged[0]).toContain(service.name);
        expect(logged[0]).toContain(service.id);
      } finally {
        await app.close();
      }
    } finally {
      if (originalHome === undefined) {
        delete process.env.AGENT_DECK_HOME;
      } else {
        process.env.AGENT_DECK_HOME = originalHome;
      }
    }
}
