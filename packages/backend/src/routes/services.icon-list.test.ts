import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DatabaseManager } from '../models/database';
import { MCPClientManager } from '../services/mcp-client-manager';
import { OAuthManager } from '../services/oauth-manager';
import { ServiceManager } from '../services/service-manager';
import { TrustedSessionStore } from '../trusted-session/store';
import { OAuthClientSecretVault } from '../vault/oauth-client-secret-vault';
import { OAuthTokenVault } from '../vault/oauth-token-vault';
import { MemorySecretStore } from '../vault/secret-store';
import { dashboardAuthHeaders } from '../test/auth-fixtures';
import * as iconResolver from '../services/icon-resolver';
import { registerServiceRoutes } from './services';

vi.mock('../services/mcp-client-manager');
vi.mock('../services/oauth-manager');

describe('GET /api/services icon list latency (NOT-761)', () => {
  const servers: Array<Awaited<ReturnType<typeof Fastify>>> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (servers.length) {
      await servers.pop()?.close();
    }
  });

  async function buildApp() {
    let resolveCalls = 0;
    vi.spyOn(iconResolver, 'resolveIconForUrl').mockImplementation(
      () =>
        new Promise(() => {
          resolveCalls += 1;
        }),
    );

    const db = new DatabaseManager(':memory:');
    await db.createService({
      name: 'hang',
      type: 'mcp',
      url: 'https://hang.example.com/mcp',
    });

    const secretStore = new MemorySecretStore();
    const clientSecrets = new OAuthClientSecretVault(secretStore, db);
    const tokens = new OAuthTokenVault(secretStore, db);
    const oauthManager = new OAuthManager(db, clientSecrets, tokens);
    const mcpClient = new MCPClientManager(async () => null, async () => null);
    const serviceManager = new ServiceManager(db, mcpClient, oauthManager, clientSecrets);

    const store = new TrustedSessionStore(db.getSqliteDatabase());
    const fastify = Fastify();
    fastify.decorate('db', db);
    fastify.addHook('onClose', async () => db.close());
    fastify.decorate('trustedSessionStore', store);
    fastify.decorate('serviceManager', serviceManager);
    fastify.decorate('broadcastServiceUpdate', () => {});

    await fastify.register(registerServiceRoutes, { prefix: '/api/services' });
    await fastify.ready();
    servers.push(fastify);

    return {
      fastify,
      serviceManager,
      headers: dashboardAuthHeaders(store),
      getResolveCalls: () => resolveCalls,
    };
  }

  it('returns 200 in under one second while branding resolution stays pending', async () => {
    const { fastify, serviceManager, headers, getResolveCalls } = await buildApp();

    const started = Date.now();
    const response = await fastify.inject({
      method: 'GET',
      url: '/api/services',
      headers,
    });
    const elapsed = Date.now() - started;

    expect(response.statusCode).toBe(200);
    expect(elapsed).toBeLessThan(1_000);
    expect(getResolveCalls()).toBe(1);
    expect(serviceManager.iconBackfillInFlightCount()).toBe(1);

    const burstStarted = Date.now();
    const burst = await Promise.all(
      Array.from({ length: 4 }, () =>
        fastify.inject({ method: 'GET', url: '/api/services', headers }),
      ),
    );
    const burstElapsed = Date.now() - burstStarted;
    expect(burst.every((r) => r.statusCode === 200)).toBe(true);
    expect(burstElapsed).toBeLessThan(1_000);
    console.info('Services GET ms:', elapsed, 'four concurrent GETs ms:', burstElapsed, 'resolver calls:', getResolveCalls());
    expect(getResolveCalls()).toBe(1);
  });
});