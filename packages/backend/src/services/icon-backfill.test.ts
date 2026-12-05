import { describe, expect, it, vi } from 'vitest';

import type { Service } from '@agent-deck/shared';

import {
  computeIconBackfillDelayMs,
  IconBackfillCoordinator,
  normalizeBrandingLookupKey,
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

describe('icon backfill coordinator (NOT-761)', () => {
  it('normalizes branding lookup keys', () => {
    expect(normalizeBrandingLookupKey('https://MCP.Example.COM/mcp/')).toBe(
      'https://mcp.example.com/mcp',
    );
  });

  it('backs off failed lookups with a capped delay', () => {
    expect(computeIconBackfillDelayMs(1)).toBe(60_000);
    expect(computeIconBackfillDelayMs(3)).toBe(240_000);
    expect(computeIconBackfillDelayMs(10)).toBe(15 * 60_000);
  });

  it('dedupes concurrent schedules for the same service', async () => {
    const now = 0;
    let resolveCalls = 0;
    const hanging = new Promise<{
      iconPath: string | null;
      source: string | null;
      domain: string | null;
    }>(() => {});

    const coordinator = new IconBackfillCoordinator(
      {
        getService: async () => service(),
        iconFileExists: async () => false,
        cacheIcon: async () => {
          resolveCalls += 1;
          return hanging;
        },
        updateIconUrl: async () => {},
        shouldResolveIcon: () => true,
      },
      () => now,
    );

    const card = service();
    void coordinator.schedule(card);
    void coordinator.schedule(card);
    await Promise.resolve();

    expect(resolveCalls).toBe(1);
    expect(coordinator.pendingResolverCount()).toBe(1);
  });

  it('skips until retry eligibility, then allows an immediate retry after URL change', async () => {
    let now = 0;
    const resolveCalls: string[] = [];
    const rows = new Map<string, Service>();
    rows.set('svc', service({ id: 'svc', url: 'https://hang.example/mcp' }));

    const coordinator = new IconBackfillCoordinator(
      {
        getService: async (id) => rows.get(id) ?? null,
        iconFileExists: async () => false,
        cacheIcon: async (_id, url) => {
          resolveCalls.push(url);
          return { iconPath: null, source: null, domain: null };
        },
        updateIconUrl: async () => {},
        shouldResolveIcon: () => true,
      },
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
      getService: async (id) => rows.get(id) ?? null,
      iconFileExists: async () => false,
      cacheIcon: async () => {
        rows.set('svc', { ...rows.get('svc')!, url: 'https://new.example/mcp' });
        return { iconPath: '/tmp/icon.ico', source: 'x', domain: 'old.example' };
      },
      updateIconUrl,
      shouldResolveIcon: () => true,
    });

    await coordinator.schedule(rows.get('svc')!);
    expect(updateIconUrl).not.toHaveBeenCalled();
  });
});