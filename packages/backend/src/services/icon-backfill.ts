import type { Service } from '@agent-deck/shared';

import type { IconResolveResult } from './icon-resolver';

/** First retry delay after a failed branding lookup. */
export const ICON_BACKFILL_FAILURE_BASE_MS = 60_000;
/** Upper bound between retries for the same normalized lookup key. */
export const ICON_BACKFILL_FAILURE_MAX_MS = 15 * 60_000;

export function computeIconBackfillDelayMs(failures: number): number {
  if (failures < 1) {
    return ICON_BACKFILL_FAILURE_BASE_MS;
  }
  return Math.min(
    ICON_BACKFILL_FAILURE_BASE_MS * 2 ** (failures - 1),
    ICON_BACKFILL_FAILURE_MAX_MS,
  );
}

/** Stable key for branding lookup failure backoff (shared across concurrent list requests). */
export function normalizeBrandingLookupKey(urlString: string): string {
  try {
    const url = new URL(urlString);
    const host = url.hostname.toLowerCase();
    const path = url.pathname.replace(/\/+$/, '') || '';
    return `${url.protocol}//${host}${path}`;
  } catch {
    return urlString.trim().toLowerCase();
  }
}

export interface IconBackfillDeps {
  getService: (serviceId: string) => Promise<Service | null>;
  iconFileExists: (serviceId: string) => Promise<boolean>;
  cacheIcon: (serviceId: string, url: string) => Promise<IconResolveResult>;
  updateIconUrl: (serviceId: string) => Promise<void>;
  shouldResolveIcon: (service: Service) => boolean;
  onError?: (error: unknown, serviceId: string) => void;
}

/**
 * NOT-761: resolve missing service icons in the background so list routes
 * never await outbound branding fetches. Concurrent callers dedupe on
 * service id; failures back off per normalized URL lookup key.
 */
export class IconBackfillCoordinator {
  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly lookupFailures = new Map<
    string,
    { failures: number; nextAttemptAt: number; url: string }
  >();

  constructor(
    private readonly deps: IconBackfillDeps,
    private readonly now: () => number = () => Date.now(),
  ) {}

  clearLookupBackoff(urlString: string): void {
    this.lookupFailures.delete(normalizeBrandingLookupKey(urlString));
  }

  enqueue(services: Iterable<Service>): void {
    for (const service of services) {
      void this.schedule(service);
    }
  }

  async enqueueAll(services: Iterable<Service>): Promise<void> {
    await Promise.all([...services].map((service) => this.schedule(service)));
  }

  inFlightCount(): number {
    return this.inFlight.size;
  }

  pendingResolverCount(): number {
    return this.inFlight.size;
  }

  private isDue(lookupKey: string, url: string): boolean {
    const state = this.lookupFailures.get(lookupKey);
    if (!state) {
      return true;
    }
    if (state.url !== url) {
      return true;
    }
    return this.now() >= state.nextAttemptAt;
  }

  private recordFailure(lookupKey: string, url: string): void {
    const prev = this.lookupFailures.get(lookupKey);
    const failures = prev && prev.url === url ? prev.failures + 1 : 1;
    this.lookupFailures.set(lookupKey, {
      failures,
      nextAttemptAt: this.now() + computeIconBackfillDelayMs(failures),
      url,
    });
  }

  async schedule(service: Service, options?: { force?: boolean }): Promise<void> {
    if (!this.deps.shouldResolveIcon(service)) {
      return;
    }

    if (!options?.force && service.iconUrl && (await this.deps.iconFileExists(service.id))) {
      return;
    }

    const lookupKey = normalizeBrandingLookupKey(service.url);
    if (!options?.force && !this.isDue(lookupKey, service.url)) {
      return;
    }

    const existing = this.inFlight.get(service.id);
    if (existing) {
      return existing;
    }

    const job = this.run(service.id, service.url, lookupKey, Boolean(options?.force));
    this.inFlight.set(service.id, job);
    void job.finally(() => {
      this.inFlight.delete(service.id);
    });
    return job;
  }

  private async run(
    serviceId: string,
    urlAtStart: string,
    lookupKey: string,
    force: boolean,
  ): Promise<void> {
    try {
      if (!force) {
        const before = await this.deps.getService(serviceId);
        if (
          before &&
          before.url === urlAtStart &&
          before.iconUrl &&
          (await this.deps.iconFileExists(serviceId))
        ) {
          return;
        }
      }

      const result = await this.deps.cacheIcon(serviceId, urlAtStart);
      const after = await this.deps.getService(serviceId);
      if (!after || after.url !== urlAtStart) {
        return;
      }

      if (!result.iconPath) {
        this.recordFailure(lookupKey, urlAtStart);
        return;
      }

      if (!force && after.iconUrl && (await this.deps.iconFileExists(serviceId))) {
        return;
      }

      this.lookupFailures.delete(lookupKey);
      await this.deps.updateIconUrl(serviceId);
    } catch (error) {
      this.deps.onError?.(error, serviceId);
      this.recordFailure(lookupKey, urlAtStart);
    }
  }
}