import type { Service } from '@agent-deck/shared';
import { MCP_DISCOVERY_TIMEOUT_ERROR } from '../lib/mcp-discovery-budget';
import type { DatabaseManager } from '../models/database';
import type { CollectionOAuthProbeRecord } from '../models/collection-oauth-probe-record';
import { computeCollectionOAuthDiscoveryIdentity } from './collection-oauth-discovery-identity';

export { computeCollectionOAuthDiscoveryIdentity } from './collection-oauth-discovery-identity';

/** Wall-clock freshness for a definitive OAuth-required probe (NOT-763). */
export const COLLECTION_OAUTH_PROBE_TTL_MS = 5 * 60 * 1000;

/** Cap concurrent background MCP OAuth discovery probes. */
export const COLLECTION_OAUTH_PROBE_MAX_CONCURRENT = 3;

const BASE_RETRY_MS = 30_000;
const MAX_RETRY_MS = 5 * 60_000;

function computeRetryDelayMs(failureCount: number): number {
  if (failureCount < 1) {
    return BASE_RETRY_MS;
  }
  return Math.min(BASE_RETRY_MS * 2 ** (failureCount - 1), MAX_RETRY_MS);
}

export type CollectionOAuthProbeDiscovery = (
  url: string,
) => Promise<{ oauth: { required: boolean; error?: string } }>;

export type CollectionOAuthProbeCacheOptions = {
  blockingProbes?: boolean;
  maxConcurrent?: number;
  onProbeSettled?: (serviceId: string) => void;
};

/**
 * NOT-763: persisted OAuth-required discovery with bounded background refresh.
 * `summarize` reads this store only; probes never block the request path unless
 * `blockingProbes` is enabled (unit tests).
 */
export class CollectionOAuthProbeCache {
  private readonly inFlight = new Map<string, Promise<void>>();
  private running = 0;
  private readonly waiters: Array<() => void> = [];
  private readonly maxConcurrent: number;

  constructor(
    private readonly db: DatabaseManager,
    private readonly discover: CollectionOAuthProbeDiscovery,
    private readonly options: CollectionOAuthProbeCacheOptions = {},
  ) {
    this.maxConcurrent =
      options.maxConcurrent ?? COLLECTION_OAUTH_PROBE_MAX_CONCURRENT;
  }

  private get blockingProbes(): boolean {
    return this.options.blockingProbes === true;
  }

  readOAuthRequired(service: Service): boolean | undefined {
    const identity = computeCollectionOAuthDiscoveryIdentity(service);
    const row = this.db.getCollectionOAuthProbeCache(identity);
    if (!row || row.oauthRequired === null) {
      return undefined;
    }
    return row.oauthRequired;
  }

  /**
   * Schedule a refresh when the row is missing, expired (unless retry backoff),
   * or past its retry deadline. Dedupes one in-flight probe per discovery identity.
   */
  async maybeScheduleProbe(service: Service): Promise<void> {
    if (service.type !== 'mcp') {
      return;
    }

    const identity = computeCollectionOAuthDiscoveryIdentity(service);
    const row = this.db.getCollectionOAuthProbeCache(identity);
    const now = Date.now();

    const shouldRefresh = ((): boolean => {
      if (!row) {
        return true;
      }
      const retryDue =
        row.nextRetryAt !== null && Date.parse(row.nextRetryAt) <= now;
      if (retryDue) {
        return true;
      }
      const expired = Date.parse(row.expiresAt) <= now;
      if (!expired) {
        return false;
      }
      if (row.nextRetryAt !== null && Date.parse(row.nextRetryAt) > now) {
        return false;
      }
      return true;
    })();

    if (!shouldRefresh) {
      return;
    }

    if (this.inFlight.has(identity)) {
      if (this.blockingProbes) {
        await this.inFlight.get(identity);
      }
      return;
    }

    const run = () => this.runProbe(service, identity, row);
    const promise = this.enqueue(run);
    this.inFlight.set(identity, promise);
    void promise.finally(() => {
      this.inFlight.delete(identity);
      this.options.onProbeSettled?.(service.id);
    });

    if (this.blockingProbes) {
      await promise;
    }
  }

  invalidate(serviceId?: string): void {
    if (serviceId) {
      this.db.deleteCollectionOAuthProbeCacheForService(serviceId);
      return;
    }
    this.db.clearCollectionOAuthProbeCache();
  }

  get inFlightCount(): number {
    return this.inFlight.size;
  }

  async waitForIdle(): Promise<void> {
    const pending = [...this.inFlight.values()];
    if (pending.length > 0) {
      await Promise.all(pending);
    }
  }

  private enqueue(job: () => Promise<void>): Promise<void> {
    return new Promise((resolve, reject) => {
      const start = (): void => {
        this.running++;
        job()
          .then(resolve, reject)
          .finally(() => {
            this.running--;
            const next = this.waiters.shift();
            next?.();
          });
      };
      if (this.running < this.maxConcurrent) {
        start();
      } else {
        this.waiters.push(start);
      }
    });
  }

  private async runProbe(
    service: Service,
    identity: string,
    previous: CollectionOAuthProbeRecord | null,
  ): Promise<void> {
    const nowIso = new Date().toISOString();
    const previousValid =
      previous && previous.discoveryIdentity === identity
        ? previous
        : null;

    try {
      const discovery = await this.discover(service.url);
      const timedOut = discovery.oauth?.error === MCP_DISCOVERY_TIMEOUT_ERROR;
      const oauthRequired = Boolean(discovery.oauth?.required);

      if (
        timedOut &&
        previousValid !== null &&
        previousValid.oauthRequired !== null
      ) {
        const failures = (previousValid.failureCount ?? 0) + 1;
        this.persist({
          discoveryIdentity: identity,
          oauthRequired: previousValid.oauthRequired,
          probedAt: previousValid.probedAt,
          expiresAt: previousValid.expiresAt,
          nextRetryAt: new Date(
            Date.now() + computeRetryDelayMs(failures),
          ).toISOString(),
          failureCount: failures,
        });
        return;
      }

      this.persist({
        discoveryIdentity: identity,
        oauthRequired: timedOut ? (previousValid?.oauthRequired ?? null) : oauthRequired,
        probedAt: nowIso,
        expiresAt: new Date(
          Date.now() + COLLECTION_OAUTH_PROBE_TTL_MS,
        ).toISOString(),
        nextRetryAt: null,
        failureCount: 0,
      });
    } catch {
      if (previousValid !== null && previousValid.oauthRequired !== null) {
        const failures = (previousValid.failureCount ?? 0) + 1;
        this.persist({
          discoveryIdentity: identity,
          oauthRequired: previousValid.oauthRequired,
          probedAt: previousValid.probedAt,
          expiresAt: previousValid.expiresAt,
          nextRetryAt: new Date(
            Date.now() + computeRetryDelayMs(failures),
          ).toISOString(),
          failureCount: failures,
        });
        return;
      }

      const failures = 1;
      this.persist({
        discoveryIdentity: identity,
        oauthRequired: null,
        probedAt: nowIso,
        expiresAt: new Date(Date.now() + COLLECTION_OAUTH_PROBE_TTL_MS).toISOString(),
        nextRetryAt: new Date(
          Date.now() + computeRetryDelayMs(failures),
        ).toISOString(),
        failureCount: failures,
      });
    }
  }

  private persist(record: CollectionOAuthProbeRecord): void {
    this.db.upsertCollectionOAuthProbeCache(record);
  }
}