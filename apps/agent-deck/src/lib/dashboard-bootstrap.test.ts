import { afterEach, describe, expect, it, vi } from 'vitest';

import { bootstrapDashboardSession } from './dashboard-bootstrap';

describe('bootstrapDashboardSession', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    window.history.replaceState({}, '', '/');
  });

  it('removes a consumed bootstrap credential while preserving other URL state', async () => {
    window.history.replaceState({}, '', '/deck-switch/approve?request=one&bootstrap=nonce#review');
    vi.mocked(fetch).mockResolvedValueOnce(new Response('{}', { status: 200 }));

    await bootstrapDashboardSession();

    expect(window.location.pathname).toBe('/deck-switch/approve');
    expect(window.location.search).toBe('?request=one');
    expect(window.location.hash).toBe('#review');
  });

  it('removes an expired bootstrap credential after a failed exchange', async () => {
    window.history.replaceState({}, '', '/?bootstrap=expired');
    vi.mocked(fetch).mockResolvedValueOnce(new Response('{}', { status: 410 }));

    await bootstrapDashboardSession();

    expect(window.location.search).toBe('');
  });

  it('exchanges at the API root when the dashboard is served at /', async () => {
    window.history.replaceState({}, '', '/?bootstrap=nonce');
    vi.mocked(fetch).mockResolvedValueOnce(new Response('{}', { status: 200 }));

    await bootstrapDashboardSession();

    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(fetch).mock.calls[0]?.[0]).toBe('/api/dashboard-auth/bootstrap/session');
  });

  it('exchanges under the proxy mount when the link carries a prefix', async () => {
    window.history.replaceState({}, '', '/app/?bootstrap=nonce');
    vi.mocked(fetch).mockResolvedValueOnce(new Response('{}', { status: 200 }));

    await bootstrapDashboardSession();

    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(fetch).mock.calls[0]?.[0]).toBe('/app/api/dashboard-auth/bootstrap/session');
    // The consumed credential leaves the mount-root address bar.
    expect(window.location.pathname).toBe('/app/');
    expect(window.location.search).toBe('');
  });
});
