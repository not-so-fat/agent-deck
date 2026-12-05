import { describe, expect, it, vi } from 'vitest';

import type { Service } from '@agent-deck/shared';

import {
  computeIconBackfillDelayMs,
  hasExplicitServiceIcon,
  IconBackfillCoordinator,
  normalizeBrandingLookupKey,
  type IconBackfillDeps,
} from './icon-backfill';

function service(overrides: Partial<Service> = {}): Service {
  return {
    id: '123e4567-e89b-12d3-a456-426614174001',
    name: 'Test',
    type: 'mcp',
    url: 'https://mcp.example.com/mcp',
    health: 'unknown',
    cardColor: '#92E4DD',
    isConnected: false,
    registeredAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function deps(overrides: Partial<IconBackfillDeps> = {}): IconBackfillDeps {
  return {
    getService: async () => service(),
    iconFileExists: async () => false,
    resolveBranding: async () => null,
    persistIcon: async () => ({
      iconPath: '/tmp/icon.ico',
      source: 'x',
      domain: 'example.com',
    }),
    updateIconUrl: async () => true,
    shouldResolveIcon: () => true,
    ...overrides,
  };
}

describe('icon backfill coordinator (NOT-761)', () => {
  it('normalizes branding lookup keys from hostname candidates', () => {
    expect(normalizeBrandingLookupKey('https://MCP.Example.COM/mcp/')).toBe('example.com');
    expect(
      normalizeBrandingLookupKey('https://api.example.com/other-path'),
    ).toBe('example.com');
  });

  it('does not collapse unrelated multi-label public suffix hosts to one key', () => {
    expect(normalizeBrandingLookupKey('https://api.foo.co.uk/mcp')).toBe('foo.co.uk');
    expect(normalizeBrandingLookupKey('https://api.bar.co.uk/mcp')).toBe('bar.co.uk');
    expect(
      normalizeBrandingLookupKey('https://api.foo.co.uk/mcp'),
    ).not.toBe(normalizeBrandingLookupKey('https://api.bar.co.uk/mcp'));
  });

  it('records one lookup failure for concurrent consumers of the same miss', async () => {
    let now = 0;
    let resolveCalls = 0;
    const left = service({ id: 'left', url: 'https://mcp.example.com/a' });
    const right = service({ id: 'right', url: 'https://api.example.com/b' });
    const rows = new Map<string, Service>([
      ['left', left],
      ['right', right],
    ]);

    const coordinator = new IconBackfillCoordinator(
      deps({
        getService: async (id) => rows.get(id) ?? null,
        resolveBranding: async () => {
          resolveCalls += 1;
          return null;
        },
      }),
      () => now,
    );

    await Promise.all([coordinator.schedule(left), coordinator.schedule(right)]);
    expect(resolveCalls).toBe(1);

    now += 30_000;
    await coordinator.schedule(left);
    expect(resolveCalls).toBe(1);

    now += 31_000;
    await coordinator.schedule(left);
    expect(resolveCalls).toBe(2);
  });

  it('detects explicit non-generated icon URLs', () => {
    const card = service({ iconUrl: 'https://cdn.example.com/icon.png' });
    expect(hasExplicitServiceIcon(card)).toBe(true);
    expect(
      hasExplicitServiceIcon({
        ...card,
        iconUrl: `/api/services/${card.id}/icon`,
      }),
    ).toBe(false);
  });

  it('backs off failed lookups with a capped delay', () => {
    expect(computeIconBackfillDelayMs(1)).toBe(60_000);
    expect(computeIconBackfillDelayMs(3)).toBe(240_000);
    expect(computeIconBackfillDelayMs(10)).toBe(15 * 60_000);
  });

  it('dedupes concurrent schedules for the same service', async () => {
    const now = 0;
    let resolveCalls = 0;
    const hanging = new Promise<{ buffer: Buffer; source: string; domain: string } | null>(
      () => {},
    );

    const coordinator = new IconBackfillCoordinator(
      deps({
        resolveBranding: async () => {
          resolveCalls += 1;
          return hanging;
        },
      }),
      () => now,
    );

    const card = service();
    void coordinator.schedule(card);
    void coordinator.schedule(card);
    await Promise.resolve();

    expect(resolveCalls).toBe(1);
    expect(coordinator.pendingResolverCount()).toBe(1);
  });

  it('shares branding resolution across services on the same domain', async () => {
    let resolveCalls = 0;

    const left = service({ id: 'left', url: 'https://mcp.example.com/a' });
    const right = service({ id: 'right', url: 'https://api.example.com/b' });
    const rows = new Map<string, Service>([
      ['left', left],
      ['right', right],
    ]);
    const sharingCoordinator = new IconBackfillCoordinator(
      deps({
        getService: async (id) => rows.get(id) ?? null,
        resolveBranding: async () => {
          resolveCalls += 1;
          await new Promise((resolve) => setTimeout(resolve, 10));
          return {
            buffer: Buffer.from('x'),
            source: 'https://example.com/favicon.ico',
            domain: 'example.com',
          };
        },
        persistIcon: async () => ({
          iconPath: '/tmp/icon.ico',
          source: 'x',
          domain: 'example.com',
        }),
      }),
    );
    await Promise.all([
      sharingCoordinator.schedule(left),
      sharingCoordinator.schedule(right),
    ]);

    expect(resolveCalls).toBe(1);
  });

  it('starts a new resolve when the URL changes while the previous resolve is pending', async () => {
    let releaseFirst: (() => void) | undefined;
    const firstHang = new Promise<{ buffer: Buffer; source: string; domain: string } | null>(
      (resolve) => {
        releaseFirst = () =>
          resolve({
            buffer: Buffer.from('a'),
            source: 'x',
            domain: 'hang.example',
          });
      },
    );
    let resolveCalls = 0;
    const rows = new Map<string, Service>();
    rows.set('svc', service({ id: 'svc', url: 'https://hang.example/mcp' }));

    const coordinator = new IconBackfillCoordinator(
      deps({
        getService: async (id) => rows.get(id) ?? null,
        resolveBranding: async (url) => {
          resolveCalls += 1;
          if (url === 'https://hang.example/mcp') {
            return firstHang;
          }
          return {
            buffer: Buffer.from('b'),
            source: 'y',
            domain: 'fresh.example',
          };
        },
        persistIcon: async () => ({
          iconPath: '/tmp/icon.ico',
          source: 'x',
          domain: 'fresh.example',
        }),
      }),
    );

    void coordinator.schedule(rows.get('svc')!);
    await Promise.resolve();
    expect(resolveCalls).toBe(1);

    rows.set('svc', { ...rows.get('svc')!, url: 'https://fresh.example/mcp' });
    coordinator.clearLookupBackoff('https://fresh.example/mcp');
    void coordinator.schedule(rows.get('svc')!);
    await Promise.resolve();
    expect(resolveCalls).toBe(2);

    releaseFirst?.();
    await new Promise((resolve) => setImmediate(resolve));
  });

  it('skips until retry eligibility, then allows an immediate retry after URL change', async () => {
    let now = 0;
    const resolveCalls: string[] = [];
    const rows = new Map<string, Service>();
    rows.set('svc', service({ id: 'svc', url: 'https://hang.example/mcp' }));

    const coordinator = new IconBackfillCoordinator(
      deps({
        getService: async (id) => rows.get(id) ?? null,
        resolveBranding: async (url) => {
          resolveCalls.push(url);
          return null;
        },
      }),
      () => now,
    );

    await coordinator.schedule(rows.get('svc')!);
    expect(resolveCalls).toHaveLength(1);

    now += 30_000;
    await coordinator.schedule(rows.get('svc')!);
    expect(resolveCalls).toHaveLength(1);

    rows.set('svc', { ...rows.get('svc')!, url: 'https://fresh.example/mcp' });
    coordinator.clearLookupBackoff('https://fresh.example/mcp');
    await coordinator.schedule(rows.get('svc')!);
    expect(resolveCalls).toEqual([
      'https://hang.example/mcp',
      'https://fresh.example/mcp',
    ]);
  });

  it('does not apply icon updates when the URL changed during resolution', async () => {
    const rows = new Map<string, Service>();
    rows.set('svc', service({ id: 'svc', url: 'https://old.example/mcp' }));
    const updateIconUrl = vi.fn();

    const coordinator = new IconBackfillCoordinator({
      ...deps({
        getService: async (id) => rows.get(id) ?? null,
        resolveBranding: async () => {
          rows.set('svc', { ...rows.get('svc')!, url: 'https://new.example/mcp' });
          return {
            buffer: Buffer.from('x'),
            source: 'x',
            domain: 'old.example',
          };
        },
        persistIcon: async () => ({
          iconPath: '/tmp/icon.ico',
          source: 'x',
          domain: 'old.example',
        }),
      }),
      updateIconUrl,
    });

    await coordinator.schedule(rows.get('svc')!);
    expect(updateIconUrl).not.toHaveBeenCalled();
  });

  it('drops cached files when compare-and-update rejects a stale row', async () => {
    const rows = new Map<string, Service>();
    rows.set('svc', service({ id: 'svc', url: 'https://race.example/mcp' }));
    const updateIconUrl = vi.fn().mockResolvedValue(false);

    const coordinator = new IconBackfillCoordinator(
      deps({
        getService: async (id) => rows.get(id) ?? null,
        resolveBranding: async () => ({
          buffer: Buffer.from('x'),
          source: 'x',
          domain: 'race.example',
        }),
        persistIcon: async () => ({
          iconPath: '/tmp/icon.ico',
          source: 'x',
          domain: 'race.example',
        }),
        updateIconUrl,
      }),
    );

    await coordinator.schedule(rows.get('svc')!);
    expect(updateIconUrl).toHaveBeenCalledWith('svc', {
      url: 'https://race.example/mcp',
    });
  });

  it('does not overwrite an explicit icon installed before backfill finishes', async () => {
    const rows = new Map<string, Service>();
    rows.set('svc', service({ id: 'svc', url: 'https://slow.example/mcp' }));
    const updateIconUrl = vi.fn();
    const persistIcon = vi.fn().mockResolvedValue({
      iconPath: '/tmp/icon.ico',
      source: 'x',
      domain: 'slow.example',
    });

    const coordinator = new IconBackfillCoordinator(
      deps({
        getService: async (id) => rows.get(id) ?? null,
        resolveBranding: async () => {
          rows.set('svc', {
            ...rows.get('svc')!,
            iconUrl: 'https://cdn.example.com/manual.png',
          });
          return {
            buffer: Buffer.from('x'),
            source: 'x',
            domain: 'slow.example',
          };
        },
        persistIcon,
        updateIconUrl,
      }),
    );

    await coordinator.schedule(rows.get('svc')!);
    expect(persistIcon).not.toHaveBeenCalled();
    expect(updateIconUrl).not.toHaveBeenCalled();
  });

  it('does not backfill when an explicit iconUrl is set without a cached file', async () => {
    const resolveBranding = vi.fn();
    const coordinator = new IconBackfillCoordinator(
      deps({
        resolveBranding,
      }),
    );

    await coordinator.schedule(
      service({ iconUrl: 'https://cdn.example.com/manual.png' }),
    );
    expect(resolveBranding).not.toHaveBeenCalled();
  });
});