import Fastify, { type FastifyServerOptions } from 'fastify';
import websocket from '@fastify/websocket';
import { registerCors } from './cors-origins';
import { registerDashboardStatic } from './dashboard-static';
import fs from 'node:fs';
import { DatabaseManager } from '../models/database';
import { ServiceManager } from '../services/service-manager';
import { MCPClientManager } from '../services/mcp-client-manager';
import { OAuthManager } from '../services/oauth-manager';
import { registerServiceRoutes } from '../routes/services';
import { registerDeckRoutes } from '../routes/decks';
import { registerDefaultDeckRoutes } from '../routes/default-deck';
import { registerOAuthRoutes } from '../routes/oauth';
import { installWebSocketBroadcasting, registerWebSocketRoutes } from '../routes/websocket';
import mcpRoutes from '../routes/mcp';
import { registerLocalMCPRoutes } from '../routes/local-mcp';
import { registerCredentialRoutes } from '../routes/credentials';
import { registerScopeRoutes } from '../routes/scope';
import { registerPlaybookRoutes } from '../routes/playbooks';
import { ServiceStatusUpdate, DeckUpdate, WebSocketMessage, assertTestOwnedPath } from '@agent-deck/shared';
import { createSecretStore, CredentialManager, OAuthClientSecretVault, OAuthTokenVault, ServiceHeaderVault } from '../vault';
import { UnavailableSecretStore } from '../vault/secret-store';
import { resolveDatabasePath } from '../lib/paths';
import { CollectionWarningService } from '../services/collection-warning-service';
import { registerCollectionRoutes } from '../routes/collection';
import { registerExportImportRoutes } from '../routes/export-import';
import { registerTrustedSessionRoutes, registerDashboardAuthRoutes } from '../routes/trusted-session';
import { registerAgentGrantRoutes } from '../routes/agent-grants';
import { registerAgentRunRoutes } from '../routes/agent-runs';
import { ClientGrantStore } from '../auth/client-grants';
import { GitHubRepositoryTokenService } from '../auth/github-repository-token';
import { registerLaunchRoutes } from '../routes/launch';
import { registerUsageRoutes } from '../routes/usage';
import { PlaybookManager } from '../playbooks/playbook-manager';
import { PatchManager } from '../playbooks/patch-manager';
import { registerPlaybookPatchRoutes } from '../routes/playbook-patches';
import { registerFeedbackSignalRoutes } from '../routes/feedback-signals';
import { registerEvaluationScenarioRoutes } from '../routes/evaluation-scenarios';
import { getAgentDeckVersion } from '../lib/version';
import { seedDefaultServicesIfEmpty } from '../data/seed-default-services';
import { LiveDisplayRegistry } from '../scope/live-display-registry';
import { startHealthReprobe } from '../services/health-reprobe';
import { startOAuthBackgroundRefresh } from '../services/oauth-background-refresh';
import {
  formatHostSkippedLogLine,
  loadHostServices,
  resolveKnownSkipped,
} from '../services/host-services';
import { FileStoreWriter } from '../store/writer';
import { ensureStoreReady } from '../store/startup';
import { TrustedSessionStore } from '../trusted-session/store';
import { ensureAdminSecret } from '../trusted-session/admin-secret';
import { registerHttpPolicyHook } from '../trusted-session/policy-hook';
import { SqliteOwnerAuthProvider } from '../auth/owner-auth';
import { registerHostedModeGuard, resolveHostedModeConfig } from '../auth/hosted-mode';
import { registerHealthRoutes } from './health';
import { resolveAgentDeckHome } from '../lib/paths';
import { AuditStore } from '../audit/store';
import { registerAuditRoutes } from '../routes/audit';
import { buildFastifyLoggerOptions } from './log-level';

export type CreateServerOptions = {
  logger?: FastifyServerOptions['logger'];
};

/**
 * Dashboard static dir for this process: the `AGENT_DECK_UI_DIST` override
 * when it names an existing dir, else undefined. The override is rejected
 * before any I/O when it escapes test-owned storage (NOT-801 D1).
 */
export function resolveStaticUiDist(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const uiDistRaw = env.AGENT_DECK_UI_DIST?.trim();
  const uiDist = uiDistRaw ? assertTestOwnedPath('AGENT_DECK_UI_DIST', uiDistRaw) : undefined;
  return uiDist && fs.existsSync(uiDist) ? uiDist : undefined;
}

export async function createServer(options: CreateServerOptions = {}) {
  const fastify = Fastify({
    logger: options.logger ?? buildFastifyLoggerOptions(),
    // Fastify's default ('idle') also drops a connection whose handler has not
    // written a byte yet; graceful shutdown must let that request finish.
    // Node's server.close() already closes truly idle keep-alive sockets.
    forceCloseConnections: false,
  });

  // Register plugins
  await registerCors(fastify, process.env);

  await fastify.register(websocket);

  // Initialize services
  const databasePath = resolveDatabasePath();
  console.log(`📁 Database: ${databasePath}`);
  const db = new DatabaseManager(databasePath);
  const seededCount = await seedDefaultServicesIfEmpty(db);
  if (seededCount > 0) {
    console.log(`Seeded ${seededCount} default MCP service cards`);
  }
  await ensureStoreReady(db);
  // NOT-1114: host-local service selection, read once at startup (restart to
  // apply). Skipped services stay indexed; this host just never probes them.
  const hostHome = resolveAgentDeckHome();
  const hostSelection = await loadHostServices(hostHome);
  const { known: hostSkippedKnown, unknown: hostSkippedUnknown } =
    resolveKnownSkipped(hostSelection.skipIds, await db.getAllServices());
  for (const unknownId of hostSkippedUnknown) {
    console.warn(
      `host-services.json: unknown service id "${unknownId}" ignored (no such service on this host)`,
    );
  }
  if (hostSkippedKnown.length > 0) {
    console.log(formatHostSkippedLogLine(hostSkippedKnown));
  }
  let secretStore;
  try {
    secretStore = createSecretStore();
  } catch (error) {
    if (process.env.AGENT_DECK_HOSTED_MODE !== '1') throw error;
    // Keep the process live so /readyz can identify missing or malformed vault
    // configuration. The placeholder never stores or returns a secret.
    fastify.log.warn({ err: error }, 'hosted vault unavailable; serving as not ready');
    secretStore = new UnavailableSecretStore();
  }
  const trustedSessionStore = new TrustedSessionStore(db.getSqliteDatabase());
  const ownerAuthProvider = new SqliteOwnerAuthProvider(
    db.getSqliteDatabase(),
    process.env.AGENT_DECK_OWNER_BOOTSTRAP_SECRET,
  );
  const grantStore = new ClientGrantStore(db.getSqliteDatabase());
  // NOT-1289: GitHub App signing material is read from the configured
  // secret store per mint (the dedicated-vault store on the VPS).
  const repositoryTokenService = new GitHubRepositoryTokenService(secretStore);
  const auditStore = new AuditStore(db.getSqliteDatabase());
  await ensureAdminSecret();
  const oauthClientSecretVault = new OAuthClientSecretVault(secretStore, db);
  const oauthTokenVault = new OAuthTokenVault(secretStore, db);
  const serviceHeaderVault = new ServiceHeaderVault(secretStore);
  const hostSkippedIds = new Set(hostSkippedKnown.map((service) => service.id));
  const storeWriter = new FileStoreWriter();
  const oauthManager = new OAuthManager(
    db,
    oauthClientSecretVault,
    oauthTokenVault,
    storeWriter,
    // NOT-1114: the startup Google heal must never rewrite a skipped card.
    (serviceId) => hostSkippedIds.has(serviceId),
  );
  const credentialManager = new CredentialManager(db, secretStore, undefined, storeWriter);
  const mcpClient = new MCPClientManager(
    (serviceId) => oauthManager.getValidAccessToken(serviceId),
    (serviceId) => oauthManager.forceRefreshAccessToken(serviceId),
  );
  const serviceManager = new ServiceManager(
    db,
    mcpClient,
    oauthManager,
    oauthClientSecretVault,
    credentialManager,
    storeWriter,
    serviceHeaderVault,
    // Only resolved known ids reach runtime: ids warned as unknown above are
    // ignored for this process's lifetime, even if such a service appears later.
    hostSkippedIds,
  );
  void serviceManager.backfillMissingIcons();
  // NOT-653: after the startup reindex, restore Google OAuth client config
  // that an earlier restart wiped, so stored refresh tokens can refresh.
  // NOT-1114: host-skipped cards are excluded explicitly here (and again via
  // the OAuthManager predicate above) so startup healing can never rewrite
  // a skipped card's shared service JSON on this host.
  if (!(secretStore instanceof UnavailableSecretStore)) {
    void oauthManager
      .healMissingGoogleOAuthConfigs({
        isHostSkipped: (serviceId) => hostSkippedIds.has(serviceId),
      })
      .catch((error) => {
      fastify.log.warn({ err: error }, 'google OAuth config self-heal failed');
    });
  }
  if (secretStore instanceof UnavailableSecretStore) {
    fastify.log.warn('secret-header migration deferred until the vault is available');
  } else {
    void serviceManager.migrateSecretHeadersToVault().catch((error) => {
      fastify.log.warn({ err: error }, 'secret-header migration failed');
    });
  }
  const playbookManager = new PlaybookManager(db, storeWriter);
  const patchManager = new PatchManager(db, playbookManager);
  const collectionWarningService = new CollectionWarningService(oauthManager, db, {
    onProbeSettled: (serviceId) => {
      void db.getService(serviceId).then((service) => {
        if (!service) return;
        fastify.broadcastServiceUpdate({
          serviceId,
          health: service.health,
          isConnected: service.isConnected,
          lastPing: service.lastPing,
        });
      }).catch((err) => {
        fastify.log.debug({ err, serviceId }, 'Could not publish collection probe update');
      });
    },
  });
  const liveDisplayRegistry = new LiveDisplayRegistry();

  fastify.decorate('db', db);
  fastify.decorate('trustedSessionStore', trustedSessionStore);
  fastify.decorate('ownerAuthProvider', ownerAuthProvider);
  fastify.decorate('grantStore', grantStore);
  fastify.decorate('repositoryTokenService', repositoryTokenService);
  fastify.decorate('auditStore', auditStore);
  registerHostedModeGuard(fastify, resolveHostedModeConfig(process.env));
  registerHttpPolicyHook(fastify);

  registerHealthRoutes(fastify, {
    dataPath: resolveAgentDeckHome(),
    sqliteProbe: () => {
      db.getSqliteDatabase().prepare('SELECT 1').get();
    },
  });

  const sweepStaleSessions = () => {
    try {
      trustedSessionStore.expireStaleSessions();
      trustedSessionStore.expireDashboardNonces();
      trustedSessionStore.expireDashboardSessions();
    } catch (error) {
      fastify.log.warn({ err: error }, 'trusted-session stale sweep failed');
    }
  };
  sweepStaleSessions();
  const staleSessionTimer = setInterval(sweepStaleSessions, 60_000);
  staleSessionTimer.unref?.();
  // NOT-309: drop live-display entries from sessions that died without a
  // clean MCP disconnect, so dead sessions stop counting toward the status
  // line. Reads also sweep lazily, so this timer is belt-and-braces.
  liveDisplayRegistry.startStaleSweep();

  // Broadcast decorators live on the root scope so every route plugin and the
  // NOT-512 health re-probe reach the real WebSocket subscribers; decorating
  // inside the encapsulated `/api/ws` plugin would not be visible here.
  const webSocketHub = installWebSocketBroadcasting(fastify);

  // Register routes
  await fastify.register(registerWebSocketRoutes, { prefix: '/api/ws', hub: webSocketHub });
  await fastify.register(registerServiceRoutes, { prefix: '/api/services' });
  await fastify.register(registerDeckRoutes, { prefix: '/api/decks', storeWriter });
  await fastify.register(registerDefaultDeckRoutes, { prefix: '/api' });
  await fastify.register(registerCredentialRoutes, { prefix: '/api/credentials' });
  await fastify.register(registerScopeRoutes, { prefix: '/api/scope' });
  await fastify.register(registerPlaybookRoutes, { prefix: '/api/playbooks' });
  await fastify.register(registerPlaybookPatchRoutes, { prefix: '/api/playbook-patches' });
  await fastify.register(registerFeedbackSignalRoutes, { prefix: '/api/feedback-signals' });
  await fastify.register(registerEvaluationScenarioRoutes, { prefix: '/api/evaluation-scenarios' });
  await fastify.register(registerCollectionRoutes, { prefix: '/api/collection' });
  await fastify.register(registerExportImportRoutes, { prefix: '/api' });
  await fastify.register(registerOAuthRoutes, { prefix: '/api/oauth' });
  await fastify.register(mcpRoutes, { prefix: '/api/mcp' });
  await fastify.register(registerLocalMCPRoutes, { prefix: '/api/local-mcp' });
  await fastify.register(registerTrustedSessionRoutes, { prefix: '/api/trusted-session' });
  await fastify.register(registerAgentGrantRoutes, { prefix: '/api' });
  // NOT-1313: no run service is constructed at startup — no process
  // launches, memory/isolation checks, reconciliation, drain, or wake
  // dispatch. Legacy execution endpoints answer retired 404s.
  await fastify.register(registerAgentRunRoutes, { prefix: '/api' });
  await fastify.register(registerDashboardAuthRoutes, { prefix: '/api/dashboard-auth' });
  await fastify.register(registerLaunchRoutes, { prefix: '/api/launch' });
  await fastify.register(registerUsageRoutes, { prefix: '/api/usage' });
  await fastify.register(registerAuditRoutes, { prefix: '/api' });

  // Health check endpoint
  fastify.get('/health', async (request, reply) => {
    return {
      status: 'ok',
      service: 'agent-deck-backend',
      timestamp: new Date().toISOString(),
      version: getAgentDeckVersion(),
    };
  });

  const uiDist = resolveStaticUiDist();
  if (uiDist) {
    await registerDashboardStatic(fastify, uiDist);
  } else if (!process.env.AGENT_DECK_UI_DIST?.trim()) {
    // Root endpoint when UI is not bundled (API-only mode)
    fastify.get('/', async () => ({
      name: 'Agent Deck Backend',
      version: getAgentDeckVersion(),
      status: 'running',
    }));
  }

  // Add services to request context
  fastify.decorate('serviceManager', serviceManager);
  fastify.decorate('storeWriter', storeWriter);
  fastify.decorate('mcpClient', mcpClient);
  fastify.decorate('oauthManager', oauthManager);
  fastify.decorate('oauthClientSecretVault', oauthClientSecretVault);
  fastify.decorate('oauthTokenVault', oauthTokenVault);
  fastify.decorate('serviceHeaderVault', serviceHeaderVault);
  fastify.decorate('credentialManager', credentialManager);
  fastify.decorate('playbookManager', playbookManager);
  fastify.decorate('patchManager', patchManager);
  fastify.decorate('collectionWarningService', collectionWarningService);
  fastify.decorate('liveDisplayRegistry', liveDisplayRegistry);

  // NOT-512: re-probe `unhealthy` MCP services with backoff so they
  // self-heal without a dashboard visit. Declared before the onClose hook so
  // shutdown clears the timer; assigned below once all services are wired.
  let stopHealthReprobe: (() => void) | undefined;
  let stopOAuthBackgroundRefresh: (() => void) | undefined;

  fastify.addHook('onClose', async () => {
    clearInterval(staleSessionTimer);
    liveDisplayRegistry.stopStaleSweep();
    stopHealthReprobe?.();
    stopOAuthBackgroundRefresh?.();
    await mcpClient.cleanup();
    db.close();
  });

  // NOT-512: background self-heal for `unhealthy` MCP services. The probe's
  // own token resolution refreshes OAuth on use; idle Google cards are
  // covered by the NOT-654 refresher below instead.
  // `fastify.broadcastServiceUpdate` is the root-scope WebSocket hub
  // broadcaster; the timer is unref'd and cleared on shutdown.
  stopHealthReprobe = startHealthReprobe({
    listServices: () => serviceManager.getAllServices(),
    checkHealth: (serviceId) => serviceManager.checkServiceHealth(serviceId),
    broadcast: (update) => fastify.broadcastServiceUpdate(update),
    isHostSkipped: (serviceId) => serviceManager.isHostSkipped(serviceId),
  });

  // NOT-654: renew Google OAuth access tokens before they expire, even for
  // idle cards, and surface a rejected grant as `unhealthy`. Started here —
  // after the broadcast decorator exists — so the startup tick can already
  // mark and broadcast a dead grant. The timer is unref'd and cleared on
  // shutdown.
  serviceManager.setStatusBroadcaster((update) =>
    fastify.broadcastServiceUpdate(update),
  );
  stopOAuthBackgroundRefresh = startOAuthBackgroundRefresh({
    listServices: () => db.getAllServices(),
    getTokenBundle: (service) =>
      oauthTokenVault.get(
        service.id,
        service.oauthAccessToken,
        service.oauthRefreshToken,
      ),
    refresh: (serviceId, refreshToken) =>
      oauthManager.refreshOAuthToken({ serviceId, refreshToken }),
    isRefreshRejected: (serviceId) =>
      oauthManager.isOAuthRefreshRejected(serviceId),
    getAuthState: (serviceId) => oauthManager.getOAuthAuthState(serviceId),
    invalidateClient: (serviceId) => mcpClient.invalidateClient(serviceId),
    onRefreshRejected: (serviceId) =>
      serviceManager.markOAuthNeedsReconnect(serviceId),
    isHostSkipped: (serviceId) => serviceManager.isHostSkipped(serviceId),
  });

  return fastify;
}

// Extend FastifyInstance to include our services
declare module 'fastify' {
  interface FastifyInstance {
    db: DatabaseManager;
    trustedSessionStore: TrustedSessionStore;
    serviceManager: ServiceManager;
    storeWriter: FileStoreWriter;
    mcpClient: MCPClientManager;
    oauthManager: OAuthManager;
    oauthClientSecretVault: OAuthClientSecretVault;
    oauthTokenVault: OAuthTokenVault;
    serviceHeaderVault: ServiceHeaderVault;
    credentialManager: CredentialManager;
    playbookManager: PlaybookManager;
    patchManager: PatchManager;
    collectionWarningService: CollectionWarningService;
    liveDisplayRegistry: LiveDisplayRegistry;
    auditStore: AuditStore;
    broadcastServiceUpdate: (update: ServiceStatusUpdate) => void;
    broadcastDeckUpdate: (update: DeckUpdate) => void;
    broadcastToAll: (message: WebSocketMessage) => void;
  }
}
