import type { Service } from '@agent-deck/shared';

import {
  brandingDomainsFromUrl,
  removeCachedIcon,
  serviceIconApiPath,
  type IconResolveResult,
} from './icon-resolver';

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

export type BrandingIconPayload = {
  buffer: Buffer;
  source: string;
  domain: string;
};

/** Stable key for shared branding resolver work and failure backoff. */
export function normalizeBrandingLookupKey(urlString: string): string {
  const domains = brandingDomainsFromUrl(urlString);
  if (domains.length === 0) {
    try {
      return new URL(urlString).hostname.toLowerCase();
    } catch {
      return urlString.trim().toLowerCase();
    }
  }

  try {
    const hostname = new URL(urlString).hostname.toLowerCase();
    return hostname
      .replace(/^mcp\./, '')
      .replace(/^api\./, '')
      .replace(/^remote\./, '');
  } catch {
    const registrable = [...domains]
      .filter((d) => d.split('.').filter(Boolean).length >= 3)
      .sort((a, b) => b.length - a.length)[0];
    if (registrable) {
      return registrable;
    }
    return [...domains].sort((a, b) => b.length - a.length)[0]!;
  }
}

export function hasExplicitServiceIcon(service: Service): boolean {
  if (!service.iconUrl) {
    return false;
  }
  return service.iconUrl !== serviceIconApiPath(service.id);
}

export interface IconBackfillDeps {
  getService: (serviceId: string) => Promise<Service | null>;
  iconFileExists: (serviceId: string) => Promise<boolean>;
  resolveBranding: (url: string) => Promise<BrandingIconPayload | null>;
  persistIcon: (serviceId: string, resolved: BrandingIconPayload) => Promise<IconResolveResult>;
  /**
   * Atomically set the generated icon URL only when the row still matches
   * `expected` (same URL, no explicit icon). Returns whether the update ran.
   */
  updateIconUrl: (
    serviceId: string,
    expected: { url: string },
  ) => Promise<boolean>;
  shouldResolveIcon: (service: Service) => boolean;
  onError?: (error: unknown, serviceId: string) => void;
}

/**
 * NOT-761: resolve missing service icons in the background so list routes
 * never await outbound branding fetches. Branding fetches dedupe on normalized
 * lookup keys; per-service apply work dedupes on service id + URL.
 */
export class IconBackfillCoordinator {
  private readonly serviceInFlight = new Map<string, { url: string; promise: Promise<void> }>();
  private readonly brandingInFlight = new Map<string, Promise<BrandingIconPayload | null>>();
  private readonly lookupFailures = new Map<
    string,
    { failures: number; nextAttemptAt: number }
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
    return this.serviceInFlight.size;
  }

  pendingResolverCount(): number {
    return this.serviceInFlight.size;
  }

  private isDue(lookupKey: string): boolean {
    const state = this.lookupFailures.get(lookupKey);
    if (!state) {
      return true;
    }
    return this.now() >= state.nextAttemptAt;
  }

  private recordFailure(lookupKey: string): void {
    const prev = this.lookupFailures.get(lookupKey);
    const failures = prev ? prev.failures + 1 : 1;
    this.lookupFailures.set(lookupKey, {
      failures,
      nextAttemptAt: this.now() + computeIconBackfillDelayMs(failures),
    });
  }

  async schedule(service: Service, options?: { force?: boolean }): Promise<void> {
    if (!this.deps.shouldResolveIcon(service)) {
      return;
    }

    if (!options?.force && hasExplicitServiceIcon(service)) {
      return;
    }

    if (
      !options?.force &&
      service.iconUrl &&
      (await this.deps.iconFileExists(service.id))
    ) {
      return;
    }

    const lookupKey = normalizeBrandingLookupKey(service.url);
    if (!options?.force && !this.isDue(lookupKey)) {
      return;
    }

    const existing = this.serviceInFlight.get(service.id);
    if (existing) {
      if (existing.url === service.url) {
        return existing.promise;
      }
    }

    const job = this.run(service.id, service.url, lookupKey, Boolean(options?.force));
    this.serviceInFlight.set(service.id, { url: service.url, promise: job });
    void job.finally(() => {
      const current = this.serviceInFlight.get(service.id);
      if (current?.promise === job) {
        this.serviceInFlight.delete(service.id);
      }
    });
    return job;
  }

  private async resolveBrandingShared(
    lookupKey: string,
    url: string,
  ): Promise<BrandingIconPayload | null> {
    const existing = this.brandingInFlight.get(lookupKey);
    if (existing) {
      return existing;
    }

    const job = this.deps
      .resolveBranding(url)
      .then((result) => {
        if (result === null) {
          this.recordFailure(lookupKey);
        }
        return result;
      })
      .catch((error) => {
        this.recordFailure(lookupKey);
        throw error;
      });
    this.brandingInFlight.set(lookupKey, job);
    void job.catch(() => {}).finally(() => {
      if (this.brandingInFlight.get(lookupKey) === job) {
        this.brandingInFlight.delete(lookupKey);
      }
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
        if (!before || before.url !== urlAtStart) {
          return;
        }
        if (hasExplicitServiceIcon(before)) {
          return;
        }
        if (before.iconUrl && (await this.deps.iconFileExists(serviceId))) {
          return;
        }
      }

      const branding = await this.resolveBrandingShared(lookupKey, urlAtStart);
      const after = await this.deps.getService(serviceId);
      if (!after || after.url !== urlAtStart) {
        return;
      }

      if (!branding) {
        return;
      }

      if (!force && hasExplicitServiceIcon(after)) {
        return;
      }

      if (!force && after.iconUrl && (await this.deps.iconFileExists(serviceId))) {
        return;
      }

      const result = await this.deps.persistIcon(serviceId, branding);
      if (!result.iconPath) {
        this.recordFailure(lookupKey);
        return;
      }

      const applied = await this.deps.updateIconUrl(serviceId, { url: urlAtStart });
      if (!applied) {
        await removeCachedIcon(serviceId);
        return;
      }

      this.lookupFailures.delete(lookupKey);
    } catch (error) {
      this.deps.onError?.(error, serviceId);
    }
  }
}