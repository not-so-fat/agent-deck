import {
  AddServiceToDeckInput,
  RemoveServiceFromDeckInput,
  ReorderDeckServicesInput,
  Service,
  CreateServiceInput,
  UpdateServiceInput,
  ServiceTool,
  ServiceCallInput,
  ServiceCallResult,
  CreateServiceSchema,
  UpdateServiceSchema,
  ServiceCallSchema,
  UpdateServiceToolSettingsInput,
  ServiceStatusUpdate,
} from '@agent-deck/shared';
import { DatabaseManager } from '../models/database';
import { MCPClientManager } from './mcp-client-manager';
import { OAuthManager } from './oauth-manager';
import { isGoogleMcpServiceUrl } from './google-oauth-config';
import { OAuthClientSecretVault } from '../vault/oauth-client-secret-vault';
import { CredentialManager } from '../vault/credential-manager';
import { ConfigManager } from './config-manager';
import { IconBackfillCoordinator } from './icon-backfill';
import {
  cacheIconForService,
  withStagedServiceIcon,
  resolveIconForUrl,
  serviceIconApiPath,
  serviceIconFileExists,
} from './icon-resolver';
import {
  classifyMcpErrorCode,
  McpOAuthRejectedError,
  resolveMcpErrorMessage,
} from '../lib/mcp-connection-error';
import { normalizeServiceToolResult } from '../lib/normalize-service-tool-result';
import {
  cleanUpAfterCardDelete,
  deleteCardFromStoreThenDb,
  flushDeckFile,
} from '../store/deck-file';
import { storeServiceFromDb } from '../store/service-codec';
import { FileStoreWriter } from '../store/writer';
import { ServiceHeaderVault } from '../vault/service-header-vault';
import { splitSecretHeaders } from '../export-import/sanitize-for-export';
import {
  destinationGuard,
  DestinationGuardError,
  guardedFetch,
} from '../lib/destination-guard';
import { hostSkippedErrorMessage } from './host-services';

interface A2AManifest {
  endpoints?: Record<string, A2AEndpoint>;
}

interface A2AEndpoint {
  path: string;
  method?: string;
  description?: string;
  inputSchema?: Record<string, any>;
}

export class ServiceManager {
  private configManager: ConfigManager;
  private statusBroadcaster?: (update: ServiceStatusUpdate) => void;
  private readonly iconBackfill: IconBackfillCoordinator;

  constructor(
    private db: DatabaseManager,
    private mcpClient: MCPClientManager,
    private oauthManager: OAuthManager,
    private clientSecrets: OAuthClientSecretVault,
    private credentialManager?: CredentialManager,
    private storeWriter?: FileStoreWriter,
    private headerVault?: ServiceHeaderVault,
    // NOT-1114: ids from <AGENT_DECK_HOME>/host-services.json loaded once at
    // startup. Empty (the default) preserves today's behavior exactly.
    private readonly hostSkippedIds: ReadonlySet<string> = new Set(),
  ) {
    this.configManager = new ConfigManager();
    this.iconBackfill = new IconBackfillCoordinator({
      getService: (id) => this.db.getService(id),
      iconFileExists: serviceIconFileExists,
      resolveBranding: (url) => resolveIconForUrl(url),
      applyIcon: async (id, expectedUrl, resolved) => {
        const applied = await withStagedServiceIcon(id, resolved.buffer, (publish) =>
          this.db.applyGeneratedServiceIcon(id, expectedUrl, serviceIconApiPath(id), publish),
        );
        if (applied) {
          const current = await this.db.getService(id);
          if (current) {
            this.statusBroadcaster?.({
              serviceId: id,
              health: current.health,
              isConnected: current.isConnected,
              lastPing: current.lastPing,
            });
          }
        }
        return applied;
      },
      shouldResolveIcon: (service) => this.shouldResolveIcon(service),
      onError: (error, serviceId) => {
        console.warn(`Failed to resolve icon for service ${serviceId}:`, error);
      },
    });
  }

  /** NOT-761: tests observe in-flight branding work without awaiting list routes. */
  iconBackfillInFlightCount(): number {
    return this.iconBackfill.pendingResolverCount();
  }

  /**
   * NOT-654: websocket broadcaster for auth-driven health transitions
   * (wired in server/index). Without it the DB status is still updated.
   */
  setStatusBroadcaster(
    broadcaster: (update: ServiceStatusUpdate) => void,
  ): void {
    this.statusBroadcaster = broadcaster;
  }

  /**
   * NOT-654: mark a card `unhealthy` because its OAuth grant needs a human
   * reconnect, and broadcast that so the dashboard stops showing it as
   * healthy. Called by the background refresher for any `needs_reconnect`
   * card, by the OAuth `/status` route when it observes one, and by the
   * discovery/health paths below. Idempotent: a card that already reads
   * `unhealthy`/disconnected is left alone, so repeated sweeps and polls
   * neither churn the row nor rebroadcast.
   */
  async markOAuthNeedsReconnect(serviceId: string): Promise<void> {
    if (this.isHostSkipped(serviceId)) {
      return;
    }
    const current = await this.db.getService(serviceId);
    if (current && current.health === 'unhealthy' && current.isConnected === false) {
      return;
    }
    await this.db.updateServiceStatus(serviceId, false, 'unhealthy');
    this.statusBroadcaster?.({
      serviceId,
      health: 'unhealthy',
      isConnected: false,
      lastPing: new Date().toISOString(),
    });
  }

  /**
   * NOT-654: whether this Google OAuth card's true auth state is
   * `needs_reconnect`. Google answers `tools/list` with 200 even for a dead
   * token, so discovery success must not override this. Non-Google cards
   * always return false (no behavior change for them).
   */
  private async isGoogleNeedsReconnect(service: Service): Promise<boolean> {
    if (!isGoogleMcpServiceUrl(service.url)) {
      return false;
    }
    try {
      const status = await this.oauthManager.getOAuthAuthState(service.id);
      return status?.authState === 'needs_reconnect';
    } catch {
      return false;
    }
  }

  /**
   * Overlay a service's secret headers (Authorization / API keys) from the vault
   * onto its non-secret headers. Secrets live only in the vault, never in SQLite
   * or the git store, so reads must re-merge them for the dashboard + connections.
   */
  private async withVaultHeaders(service: Service): Promise<Service> {
    if (!this.headerVault) {
      return service;
    }
    const secret = await this.headerVault.get(service.id);
    if (!secret) {
      return service;
    }
    return { ...service, headers: { ...(service.headers ?? {}), ...secret } };
  }

  /**
   * Persist a header update: secret headers go to the vault (kept out of SQLite +
   * git), non-secret headers stay on the row. Returns the headers to write to the
   * DB row. No-op passthrough when no vault is configured (legacy path).
   */
  private async persistSecretHeaders(
    serviceId: string,
    headers: Record<string, string> | undefined,
  ): Promise<Record<string, string> | undefined> {
    if (!this.headerVault || headers === undefined) {
      return headers;
    }
    const { secret, nonSecret } = splitSecretHeaders(headers);
    await this.headerVault.set(serviceId, secret);
    // Normalize empty to undefined so the row stores null — matching createService,
    // so "only-secret headers" doesn't write "{}" and dirty the git-synced store.
    return Object.keys(nonSecret).length > 0 ? nonSecret : undefined;
  }

  private async writeToStore(service: Service): Promise<void> {
    if (!this.storeWriter) {
      return;
    }

    try {
      await this.storeWriter.writeService(storeServiceFromDb(service));
    } catch (error) {
      console.error(`Failed to write service ${service.id} to file store:`, error);
      throw error;
    }
  }

  private async deleteFromStore(id: string): Promise<void> {
    if (!this.storeWriter) {
      return;
    }

    try {
      await this.storeWriter.deleteService(id);
    } catch (error) {
      console.error(`Failed to delete service ${id} from file store:`, error);
      throw error;
    }
  }

  get mcpClientManager(): MCPClientManager {
    return this.mcpClient;
  }

  /** NOT-1114: whether this host skips the service (host-services.json). */
  isHostSkipped(serviceId: string): boolean {
    return this.hostSkippedIds.has(serviceId);
  }

  /** NOT-1114: overlay `hostSkipped: true` for API reads; the flag is never stored. */
  private withHostSkipped(service: Service): Service {
    return this.isHostSkipped(service.id)
      ? { ...service, hostSkipped: true }
      : service;
  }

  async createService(input: CreateServiceInput): Promise<Service> {
    // Validate input
    const validatedInput = CreateServiceSchema.parse(input);
    if (validatedInput.type !== 'local-mcp') {
      await destinationGuard.assertUrlAllowed(validatedInput.url);
    }
    
    // Check for name conflicts
    const existingServices = await this.db.getAllServices();
    const nameConflict = existingServices.find(s => s.name === validatedInput.name);
    if (nameConflict) {
      throw new Error(`Service with name "${validatedInput.name}" already exists`);
    }
    
    // Hold secret headers back from the DB row; they belong in the vault.
    let secretHeaders: Record<string, string> = {};
    if (this.headerVault && validatedInput.headers !== undefined) {
      const split = splitSecretHeaders(validatedInput.headers);
      secretHeaders = split.secret;
      validatedInput.headers =
        Object.keys(split.nonSecret).length > 0 ? split.nonSecret : undefined;
    }

    // Create service in database
    const service = await this.db.createService(validatedInput);

    if (this.headerVault && Object.keys(secretHeaders).length > 0) {
      await this.headerVault.set(service.id, secretHeaders);
    }

    // Try to discover OAuth configuration if it's an MCP service
    if (service.type === 'mcp' && !service.oauthClientId) {
      try {
        const oauthDiscovery = await this.oauthManager.discoverOAuth(service.url);
        if (oauthDiscovery.hasOAuth && oauthDiscovery.config) {
          if (oauthDiscovery.config.clientSecret) {
            await this.clientSecrets.set(service.id, oauthDiscovery.config.clientSecret);
          }
          await this.db.updateService(service.id, {
            oauthClientId: oauthDiscovery.config.clientId,
            oauthClientSecret: '',
            oauthAuthorizationUrl: oauthDiscovery.config.authorizationUrl,
            oauthTokenUrl: oauthDiscovery.config.tokenUrl,
            oauthRedirectUri: oauthDiscovery.config.redirectUri,
            oauthScope: oauthDiscovery.config.scope,
          });
        }
      } catch (error) {
        console.warn(`Failed to discover OAuth for service ${service.id}:`, error);
      }
    }
    
    void this.iconBackfill.schedule(service);

    void this.probeInitialHealth(service.id);

    await this.writeToStore((await this.db.getService(service.id)) ?? service);
    // Merge the just-vaulted secret headers back so the 201 body matches get/update.
    return this.withHostSkipped(await this.withVaultHeaders(service));
  }

  /**
   * One-shot upgrade: move secret headers still sitting in the SQLite row into the
   * vault, so a future store reindex can't wipe survivors that predate this feature.
   * Idempotent — after it runs, rows carry only non-secret headers.
   */
  async migrateSecretHeadersToVault(): Promise<void> {
    if (!this.headerVault) {
      return;
    }
    for (const service of await this.db.getAllServices()) {
      if (!service.headers) {
        continue;
      }
      const { secret, nonSecret } = splitSecretHeaders(service.headers);
      if (Object.keys(secret).length === 0) {
        continue;
      }
      // A value already in the vault is newer than the legacy row — keep it.
      const existing = (await this.headerVault.get(service.id)) ?? {};
      await this.headerVault.set(service.id, { ...secret, ...existing });
      await this.db.updateService(service.id, {
        headers: Object.keys(nonSecret).length > 0 ? nonSecret : undefined,
      });
    }
  }

  private probeInitialHealth(serviceId: string): void {
    if (this.isHostSkipped(serviceId)) {
      return;
    }
    void this.discoverServiceTools(serviceId).catch((error) => {
      console.warn(`Initial health probe failed for service ${serviceId}:`, error);
    });
  }

  async refreshUnknownServiceHealth(
    onUpdate?: (update: ServiceStatusUpdate) => void,
  ): Promise<void> {
    const services = await this.db.getAllServices();

    await Promise.all(
      services.map(async (service) => {
        if (!this.shouldBackgroundProbe(service)) {
          return;
        }

        const result = await this.checkServiceHealth(service.id);
        if (!onUpdate || !('health' in result) || !result.success) {
          return;
        }

        const health = result.health as ServiceStatusUpdate['health'];
        if (service.health === health && service.isConnected === result.isConnected) {
          return;
        }

        onUpdate({
          serviceId: service.id,
          health: result.health as ServiceStatusUpdate['health'],
          isConnected: result.isConnected,
          lastPing: new Date().toISOString(),
        });
      }),
    );
  }

  private shouldBackgroundProbe(service: Service): boolean {
    if (this.isHostSkipped(service.id) || service.hostSkipped) {
      return false;
    }
    if (service.health !== 'unknown') {
      return false;
    }

    if (service.type === 'local-mcp' || service.type === 'a2a') {
      return true;
    }

    if (service.type !== 'mcp') {
      return false;
    }

    const hasOAuthConfig = Boolean(
      service.oauthClientId ||
        service.oauthAuthorizationUrl ||
        service.oauthTokenUrl,
    );
    const hasAuth = Boolean(
      service.oauthHasToken ||
        service.oauthAccessToken ||
        service.headers?.Authorization,
    );
    if (hasOAuthConfig && !hasAuth) {
      return false;
    }

    return true;
  }

  async refreshServiceIcon(serviceId: string): Promise<Service | null> {
    const service = await this.db.getService(serviceId);
    if (!service) {
      return null;
    }

    if (this.isHostSkipped(serviceId)) {
      return this.withHostSkipped(await this.withVaultHeaders(service));
    }

    if (!this.shouldResolveIcon(service)) {
      return this.withVaultHeaders(service);
    }

    const result = await cacheIconForService(serviceId, service.url);
    if (!result.iconPath) {
      return this.withVaultHeaders(service);
    }

    const updated = await this.db.updateService(serviceId, {
      iconUrl: serviceIconApiPath(serviceId),
    });
    return updated ? this.withVaultHeaders(updated) : null;
  }

  private shouldResolveIcon(service: Service): boolean {
    return (
      !this.isHostSkipped(service.id) &&
      service.type !== 'local-mcp' &&
      !service.url.startsWith('local://')
    );
  }

  async backfillMissingIcons(): Promise<void> {
    const services = await this.db.getAllServices();
    await this.iconBackfill.enqueueAll(
      services.filter((service) => !this.isHostSkipped(service.id)),
    );
  }

  async getService(id: string): Promise<Service | null> {
    const service = await this.db.getService(id);
    return service ? this.withHostSkipped(await this.withVaultHeaders(service)) : null;
  }

  async getAllServices(): Promise<Service[]> {
    const services = await this.db.getAllServices();
    this.iconBackfill.enqueue(
      services.filter((service) => !this.isHostSkipped(service.id)),
    );
    return Promise.all(
      services.map(async (service) =>
        this.withHostSkipped(await this.withVaultHeaders(service)),
      ),
    );
  }

  async updateService(id: string, input: UpdateServiceInput): Promise<Service | null> {
    // Validate input
    const validatedInput = UpdateServiceSchema.parse(input);
    let urlChanged = false;
    if (validatedInput.url) {
      const existing = await this.db.getService(id);
      if ((validatedInput.type ?? existing?.type) !== 'local-mcp') {
        await destinationGuard.assertUrlAllowed(validatedInput.url);
      }
      if (existing && validatedInput.url !== existing.url) {
        urlChanged = true;
        this.iconBackfill.clearLookupBackoff(existing.url);
        this.iconBackfill.clearLookupBackoff(validatedInput.url);
      }
    }

    const headersUpdated = validatedInput.headers !== undefined;
    // Route secret headers to the vault; only non-secret headers reach the row.
    validatedInput.headers = await this.persistSecretHeaders(id, validatedInput.headers);

    const service = await this.db.updateService(id, validatedInput);
    if (service) {
      await this.writeToStore(service);
      // A cached transport retains the previous endpoint and Authorization.
      if ((headersUpdated || urlChanged) && service.type === 'mcp') {
        this.mcpClient.invalidateClient(id);
      }
      if (urlChanged) {
        void this.iconBackfill.schedule(service);
      }
      return this.withHostSkipped(await this.withVaultHeaders(service));
    }
    return service;
  }

  async deleteService(id: string): Promise<boolean> {
    // First, get the service to check if it's a local MCP server
    const service = await this.db.getService(id);
    if (!service) {
      return false; // Service doesn't exist
    }
    
    // If it's a local MCP server, stop it first
    if (service.type === 'local-mcp') {
      try {
        console.log(`🛑 Stopping local MCP server before deletion: ${service.name}`);
        await this.stopLocalServer(id);
      } catch (error) {
        console.warn(`⚠️ Failed to stop local MCP server ${service.name}:`, error);
      }
    }

    const dependents = await this.db.getPlaybooksDependingOnService(id);
    if (dependents.length > 0) {
      const { PlaybookDependencyError } = await import('../playbooks/playbook-manager');
      throw new PlaybookDependencyError(
        `Cannot delete MCP "${service.name}": referenced by playbook(s): ${dependents.map((p) => p.title).join(', ')}`,
        dependents.map(({ id: playbookId, title }) => ({ id: playbookId, title })),
      );
    }
    
    // Store first, row last: the deck links are still readable here, and a deck
    // file left naming a deleted service fails every later reindex.
    const deleted = await deleteCardFromStoreThenDb(
      this.db,
      { kind: 'service', id },
      this.storeWriter,
      () => this.deleteFromStore(id),
      () => this.db.deleteService(id),
    );
    if (deleted) {
      // After the delete commits — dropping the headers of a service that
      // survived a failed write would be the worse outcome.
      await cleanUpAfterCardDelete(`stored headers for service ${id}`, async () => {
        await this.headerVault?.delete(id);
      });
    }
    return deleted;
  }

  // Deck membership — these own the deck file flush so every caller (routes,
  // agents, imports) leaves `decks/<id>.md` matching the DB.
  async addToDeck(input: AddServiceToDeckInput): Promise<void> {
    await this.db.addServiceToDeck(input);
    await flushDeckFile(this.db, input.deckId, this.storeWriter);
  }

  async removeFromDeck(input: RemoveServiceFromDeckInput): Promise<void> {
    await this.db.removeServiceFromDeck(input);
    await flushDeckFile(this.db, input.deckId, this.storeWriter);
  }

  async reorderOnDeck(input: ReorderDeckServicesInput): Promise<void> {
    await this.db.reorderDeckServices(input);
    await flushDeckFile(this.db, input.deckId, this.storeWriter);
  }

  async clearFromDeck(deckId: string): Promise<void> {
    await this.db.clearDeckServices(deckId);
    await flushDeckFile(this.db, deckId, this.storeWriter);
  }

  private async prepareServiceForRemoteCall(service: Service): Promise<Service> {
    const headers =
      typeof service.headers === 'string'
        ? (JSON.parse(service.headers) as Record<string, string>)
        : { ...(service.headers ?? {}) };

    // Secret headers live in the vault, not on the row — merge them for the call.
    if (this.headerVault) {
      const secret = await this.headerVault.get(service.id);
      if (secret) {
        Object.assign(headers, secret);
      }
    }

    if (service.credentialId && this.credentialManager) {
      const credentialHeaders = await this.credentialManager.resolveHttpHeaders(service.credentialId);
      Object.assign(headers, credentialHeaders);
    }

    return { ...service, headers };
  }

  /**
   * NOT-511: whether a failed MCP operation is worth retrying with a fresh
   * client. A cached client's Authorization header is resolved at connect
   * time, so an expired OAuth token fails the first attempt even though the
   * resolver could refresh it — the retry rebuilds the client and re-resolves.
   * When the service needs OAuth but has no token at all, the failure is real
   * and a retry cannot help.
   */
  private shouldRetryMcpCall(service: Service): boolean {
    const needsOAuth = Boolean(
      service.oauthClientId ||
        service.oauthAuthorizationUrl ||
        service.oauthTokenUrl,
    );
    if (!needsOAuth) {
      return true;
    }
    return Boolean(service.oauthHasToken || service.oauthAccessToken);
  }

  /**
   * NOT-511: run an MCP operation, retrying exactly once with a fresh client
   * after `invalidateClient` when the first attempt fails. The rebuilt client
   * re-resolves the access token (refreshing it if expired). No backoff.
   */
  private async withFreshMcpClientOnRetry<T>(
    service: Service,
    operation: () => Promise<T>,
  ): Promise<{ value: T; retried: boolean }> {
    try {
      return { value: await operation(), retried: false };
    } catch (firstError) {
      // NOT-639: the client already refreshed the rejected OAuth token and
      // retried once; another attempt would only loop.
      if (firstError instanceof McpOAuthRejectedError || !this.shouldRetryMcpCall(service)) {
        throw firstError;
      }
      this.mcpClient.invalidateClient(service.id);
      return { value: await operation(), retried: true };
    }
  }

  async discoverServiceTools(
    serviceId: string,
    options?: { forAgent?: boolean },
  ): Promise<ServiceTool[] | { success: false; error: string }> {
    const service = await this.db.getService(serviceId);
    if (!service) {
      return { success: false, error: 'Service not found' };
    }

    if (this.isHostSkipped(serviceId)) {
      return { success: false, error: hostSkippedErrorMessage(service.name) };
    }

    try {
      let tools: ServiceTool[];
      const prepared = await this.prepareServiceForRemoteCall(service);

      if (service.type === 'mcp' || service.type === 'local-mcp') {
        ({ value: tools } = await this.withFreshMcpClientOnRetry(service, () =>
          this.mcpClient.discoverTools(prepared),
        ));
      } else if (service.type === 'a2a') {
        tools = await this.discoverA2ATools(service);
      } else {
        return { success: false, error: `Unsupported service type: ${service.type}` };
      }

      const annotated = this.annotateToolEnabledState(tools, service.disabledToolNames ?? []);
      // NOT-654: Google serves `tools/list` without auth, so a successful
      // discovery must not resurrect a card whose grant is dead.
      if (await this.isGoogleNeedsReconnect(service)) {
        await this.markOAuthNeedsReconnect(serviceId);
        if (options?.forAgent) {
          return annotated.filter((tool) => tool.enabled !== false);
        }
        return annotated;
      }
      await this.db.updateServiceStatus(serviceId, true, 'healthy');

      if (options?.forAgent) {
        return annotated.filter((tool) => tool.enabled !== false);
      }

      return annotated;
    } catch (error) {
      console.error(`Failed to discover tools for service ${serviceId}:`, error);
      if (service.type === 'mcp' || service.type === 'local-mcp') {
        this.mcpClient.invalidateClient(serviceId);
      }
      await this.db.updateServiceStatus(serviceId, false, 'unhealthy');
      const message = error instanceof Error ? error.message : 'Failed to discover tools';
      return { success: false, error: message };
    }
  }

  async updateToolSettings(
    serviceId: string,
    input: UpdateServiceToolSettingsInput,
  ): Promise<Service | null> {
    const service = await this.db.getService(serviceId);
    if (!service) {
      return null;
    }

    const discovered = await this.discoverServiceTools(serviceId);
    let updated: Service | null;
    if (!Array.isArray(discovered)) {
      updated = await this.db.updateServiceDisabledTools(serviceId, input.disabledTools);
    } else {
      const knownNames = new Set(discovered.map((tool) => tool.name));
      const pruned = input.disabledTools.filter((name) => knownNames.has(name));
      updated = await this.db.updateServiceDisabledTools(serviceId, pruned);
    }
    if (updated) {
      await this.writeToStore(updated);
      return this.withHostSkipped(await this.withVaultHeaders(updated));
    }
    return updated;
  }

  private annotateToolEnabledState(
    tools: ServiceTool[],
    disabledToolNames: string[],
  ): ServiceTool[] {
    const disabled = new Set(disabledToolNames);
    return tools.map((tool) => ({
      ...tool,
      enabled: !disabled.has(tool.name),
    }));
  }

  async callServiceTool(input: ServiceCallInput): Promise<ServiceCallResult> {
    // Validate input
    const validatedInput = ServiceCallSchema.parse(input);
    
    const service = await this.db.getService(validatedInput.serviceId);
    if (!service) {
      return {
        success: false,
        error: 'Service not found',
      };
    }

    if (this.isHostSkipped(service.id)) {
      return {
        success: false,
        error: hostSkippedErrorMessage(service.name),
        serviceName: service.name,
        toolName: validatedInput.toolName,
      };
    }

    if ((service.disabledToolNames ?? []).includes(validatedInput.toolName)) {
      return {
        success: false,
        error: `Tool "${validatedInput.toolName}" is disabled for this service`,
      };
    }

    try {
      const prepared = await this.prepareServiceForRemoteCall(service);

      if (service.type === 'mcp' || service.type === 'local-mcp') {
        const { value: result, retried } = await this.withFreshMcpClientOnRetry(
          service,
          () =>
            this.mcpClient.callTool(
              prepared,
              validatedInput.toolName,
              validatedInput.arguments,
            ),
        );
        if (retried) {
          await this.db.updateServiceStatus(validatedInput.serviceId, true, 'healthy');
        }
        return normalizeServiceToolResult({
          result,
          service,
          toolName: validatedInput.toolName,
        });
      } else if (service.type === 'a2a') {
        const result = await this.callA2ATool(service, validatedInput.toolName, validatedInput.arguments || {});
        return {
          success: true,
          result: result,
        };
      } else {
        return {
          success: false,
          error: `Unsupported service type: ${service.type}`,
        };
      }
    } catch (error) {
      console.error(`Failed to call tool for service ${validatedInput.serviceId}:`, error);

      if (service.type === 'mcp' || service.type === 'local-mcp') {
        this.mcpClient.invalidateClient(validatedInput.serviceId);
      }
      await this.db.updateServiceStatus(validatedInput.serviceId, false, 'unhealthy');

      const cause = resolveMcpErrorMessage(error);
      const blockedCategory =
        error instanceof DestinationGuardError ? error.category : undefined;
      return {
        success: false,
        error: 'Failed to call tool',
        error_code: classifyMcpErrorCode(cause),
        details: {
          service_id: service.id,
          service_name: service.name,
          remote_url: blockedCategory ? `blocked:${blockedCategory}` : service.url,
          tool_name: validatedInput.toolName,
          cause,
          phase: 'callTool',
          ...(error instanceof McpOAuthRejectedError && error.needsReconnect
            ? { hint: 'OAuth token refresh failed — reconnect this service in Agent Deck' }
            : {}),
        },
        serviceName: service.name,
        toolName: validatedInput.toolName,
      };
    }
  }

  async checkServiceHealth(serviceId: string): Promise<{ success: boolean; health: string; isConnected: boolean } | { success: false; error: string }> {
    const service = await this.db.getService(serviceId);
    if (!service) {
      return { success: false, error: 'Service not found' };
    }

    if (this.isHostSkipped(serviceId)) {
      return { success: false, error: hostSkippedErrorMessage(service.name) };
    }

    const result = await this.discoverServiceTools(serviceId);
    if (!Array.isArray(result)) {
      return {
        success: true,
        health: 'unhealthy',
        isConnected: false,
      };
    }

    // NOT-654: discovery already marked the DB row; mirror a dead grant here
    // too so the probe result never reports `healthy` for it.
    if (await this.isGoogleNeedsReconnect(service)) {
      return {
        success: true,
        health: 'unhealthy',
        isConnected: false,
      };
    }

    return {
      success: true,
      health: 'healthy',
      isConnected: true,
    };
  }

  private async discoverA2ATools(service: Service): Promise<ServiceTool[]> {
    try {
      const response = await guardedFetch(`${service.url}/manifest`);
      if (!response.ok) {
        throw new Error(`Failed to fetch A2A manifest: ${response.statusText}`);
      }

      const manifest: A2AManifest = await response.json() as A2AManifest;
      const tools: ServiceTool[] = [];

      if (manifest.endpoints) {
        for (const [name, endpoint] of Object.entries(manifest.endpoints)) {
          tools.push({
            name,
            description: endpoint.description || `A2A endpoint: ${name}`,
            inputSchema: endpoint.inputSchema || {},
          });
        }
      }

      return tools;
    } catch (error) {
      console.error(`Failed to discover A2A tools for service ${service.id}:`, error);
      throw error;
    }
  }

  private async callA2ATool(service: Service, toolName: string, arguments_: Record<string, any>): Promise<any> {
    try {
      const response = await guardedFetch(`${service.url}/${toolName}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...service.headers,
        },
        body: JSON.stringify(arguments_),
      });

      if (!response.ok) {
        throw new Error(`A2A tool call failed: ${response.statusText}`);
      }

      return await response.json();
    } catch (error) {
      console.error(`Failed to call A2A tool ${toolName} for service ${service.id}:`, error);
      throw error;
    }
  }

  /**
   * Import local MCP servers from JSON configuration
   */
  async importLocalServersFromConfig(jsonContent: string): Promise<Service[]> {
    try {
      const manifest = this.configManager.parseManifest(jsonContent);
      const services = this.configManager.manifestToServices(manifest);
      
      const createdServices: Service[] = [];
      
      for (const serviceInput of services) {
        // Check if service already exists (any type with same name)
        const existingServices = await this.db.getAllServices();
        const existingService = existingServices.find(s => s.name === serviceInput.name);
        
        if (existingService) {
          console.log(`⚠️ Service with name "${serviceInput.name}" already exists (type: ${existingService.type}), skipping`);
          throw new Error(`Service with name "${serviceInput.name}" already exists`);
        }
        
        // Validate command safety
        if (!this.configManager.isCommandSafe(serviceInput.localCommand!)) {
          console.warn(`⚠️ Skipping potentially unsafe command: ${serviceInput.localCommand}`);
          continue;
        }
        
        // Sanitize environment variables
        if (serviceInput.localEnv) {
          serviceInput.localEnv = this.configManager.sanitizeEnvironment(serviceInput.localEnv);
        }
        
        const service = await this.createService(serviceInput);
        createdServices.push(service);
        console.log(`✅ Created local MCP server: ${service.name}`);
      }
      
      return createdServices;
    } catch (error) {
      console.error('❌ Failed to import local servers from config:', error);
      throw error;
    }
  }

  /**
   * Get sample configuration
   */
  getSampleConfig(): string {
    const sampleManifest = this.configManager.generateSampleManifest();
    return this.configManager.manifestToJson(sampleManifest);
  }

  /**
   * Start a local MCP server
   */
  async startLocalServer(serviceId: string): Promise<void> {
    const service = await this.db.getService(serviceId);
    if (!service) {
      throw new Error('Service not found');
    }

    if (this.isHostSkipped(serviceId)) {
      throw new Error(hostSkippedErrorMessage(service.name));
    }
    
    if (service.type !== 'local-mcp') {
      throw new Error('Service is not a local MCP server');
    }
    
    // The MCP client manager will handle starting the server when needed
    await this.mcpClient.discoverTools(service);
  }

  /**
   * Stop a local MCP server
   */
  async stopLocalServer(serviceId: string): Promise<void> {
    const service = await this.db.getService(serviceId);
    if (!service) {
      throw new Error('Service not found');
    }
    
    if (service.type !== 'local-mcp') {
      throw new Error('Service is not a local MCP server');
    }
    
    // Get the local server manager from the MCP client manager
    const localManager = (this.mcpClient as any).localServerManager;
    if (localManager) {
      await localManager.stopLocalServer(serviceId);
    }
  }

  /**
   * Get local MCP server status
   */
  async getLocalServerStatus(serviceId: string): Promise<any> {
    const service = await this.db.getService(serviceId);
    if (!service) {
      throw new Error('Service not found');
    }
    
    if (service.type !== 'local-mcp') {
      throw new Error('Service is not a local MCP server');
    }
    
    // Get the local server manager from the MCP client manager
    const localManager = (this.mcpClient as any).localServerManager;
    if (localManager) {
      const processRecord = localManager.getLocalServer(serviceId);
      if (processRecord) {
        return {
          isRunning: processRecord.isRunning,
          startTime: processRecord.startTime,
          lastActivity: processRecord.lastActivity,
          capabilities: processRecord.capabilities
        };
      }
    }
    
    return {
      isRunning: false,
      startTime: null,
      lastActivity: null,
      capabilities: null
    };
  }
}
