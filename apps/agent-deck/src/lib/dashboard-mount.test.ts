import { describe, expect, it } from 'vitest';

import { resolveDashboardMountPrefix, withDashboardMountPrefix } from './dashboard-mount';

describe('resolveDashboardMountPrefix', () => {
  it('returns no mount at the origin root', () => {
    expect(resolveDashboardMountPrefix('/')).toBe('');
    expect(resolveDashboardMountPrefix('/deck-switch/approve')).toBe('');
    expect(resolveDashboardMountPrefix('/deck-switch/approve')).toBe('');
    expect(resolveDashboardMountPrefix('/grants')).toBe('');
    expect(resolveDashboardMountPrefix('/deck-switch/approve/')).toBe('');
  });

  it('detects the mount root and routes under a proxy prefix', () => {
    expect(resolveDashboardMountPrefix('/app/')).toBe('/app');
    expect(resolveDashboardMountPrefix('/app/deck-switch/approve')).toBe('/app');
    expect(resolveDashboardMountPrefix('/app/deck-switch/approve')).toBe('/app');
    expect(resolveDashboardMountPrefix('/app/deck-switch/approve/')).toBe('/app');
  });

  it('supports nested mounts', () => {
    expect(resolveDashboardMountPrefix('/a/b/')).toBe('/a/b');
    expect(resolveDashboardMountPrefix('/a/b/grants')).toBe('/a/b');
  });

  it('keeps unknown paths mount-free so they render NotFound', () => {
    expect(resolveDashboardMountPrefix('/unknown')).toBe('');
    expect(resolveDashboardMountPrefix('/app')).toBe('');
    expect(resolveDashboardMountPrefix('not a path')).toBe('');
  });

  it('reads an unknown trailing-slash path as a mount root', () => {
    // Ambiguous with a mount root by shape; minted links always target
    // `<prefix>/`, so the mount reading wins here (documented).
    expect(resolveDashboardMountPrefix('/unknown/')).toBe('/unknown');
  });
});

describe('withDashboardMountPrefix', () => {
  it('leaves API paths alone at the origin root', () => {
    expect(withDashboardMountPrefix('/api/decks', '/')).toBe('/api/decks');
    expect(
      withDashboardMountPrefix('/api/dashboard-auth/bootstrap/session', '/deck-switch/approve'),
    ).toBe('/api/dashboard-auth/bootstrap/session');
  });

  it('prefixes API paths under a mount', () => {
    expect(withDashboardMountPrefix('/api/decks', '/app/')).toBe('/app/api/decks');
    expect(
      withDashboardMountPrefix('/api/dashboard-auth/bootstrap/session', '/app/?bootstrap=x'.split('?')[0]),
    ).toBe('/app/api/dashboard-auth/bootstrap/session');
    expect(withDashboardMountPrefix('/api/ws/events', '/a/b/grants')).toBe('/a/b/api/ws/events');
  });

  it('passes non-API paths through untouched', () => {
    expect(withDashboardMountPrefix('/grants', '/app/')).toBe('/grants');
    expect(withDashboardMountPrefix('api/decks', '/app/')).toBe('api/decks');
    expect(withDashboardMountPrefix('https://host.example/api/decks', '/app/')).toBe(
      'https://host.example/api/decks',
    );
  });

  it('reads the current location when no pathname is given', () => {
    window.history.replaceState({}, '', '/app/?bootstrap=x');
    try {
      expect(withDashboardMountPrefix('/api/decks')).toBe('/app/api/decks');
    } finally {
      window.history.replaceState({}, '', '/');
    }
  });
});
