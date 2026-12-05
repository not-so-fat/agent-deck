import { afterEach, describe, expect, it, vi } from 'vitest';

import { guardedFetch } from './destination-guard';
import {
  beginMcpDiscovery,
  MCP_DISCOVERY_BUDGET_MS,
  MCP_DISCOVERY_TIMEOUT_ERROR,
} from './mcp-discovery-budget';
import { discoverMcpOAuthRequirements } from './mcp-oauth-discovery';

vi.mock('./destination-guard', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./destination-guard')>();
  return {
    ...actual,
    guardedFetch: vi.fn(),
  };
});

const mockedFetch = vi.mocked(guardedFetch);

const HARNESS_ALLOWANCE_MS = 250;
const SERVICE_URL = 'https://mcp.hang.example/mcp';

function hangUntilAborted(init?: RequestInit): Promise<Response> {
  return new Promise((_, reject) => {
    const signal = init?.signal;
    if (!signal) return;
    if (signal.aborted) {
      reject(signal.reason ?? new Error('aborted'));
      return;
    }
    signal.addEventListener(
      'abort',
      () => {
        reject(signal.reason ?? new Error('aborted'));
      },
      { once: true },
    );
  });
}

afterEach(() => {
  mockedFetch.mockReset();
});

describe('discoverMcpOAuthRequirements budget (NOT-762)', () => {
  it('caps multi-stage hanging discovery at 3s and stops launching further fetches', async () => {
    let calls = 0;
    mockedFetch.mockImplementation(async (_url, init) => {
      calls += 1;
      return hangUntilAborted(init);
    });

    const started = Date.now();
    const oauth = await discoverMcpOAuthRequirements(SERVICE_URL);
    const elapsed = Date.now() - started;

    expect(elapsed).toBeLessThan(MCP_DISCOVERY_BUDGET_MS + HARNESS_ALLOWANCE_MS);
    expect(oauth.required).toBe(false);
    expect(oauth.error).toBe(MCP_DISCOVERY_TIMEOUT_ERROR);
    expect(calls).toBeGreaterThan(0);
    expect(mockedFetch).toHaveBeenCalledTimes(calls);
    expect(calls).toBeLessThan(20);
  });

  it('distinguishes timeout from definitive no-OAuth', async () => {
    mockedFetch.mockImplementation(async () => new Response(null, { status: 404 }));

    const oauth = await discoverMcpOAuthRequirements(SERVICE_URL);

    expect(oauth.required).toBe(false);
    expect(oauth.error).toBeUndefined();
  });

  it('discovers OAuth from a reachable protected-resource fixture', async () => {
    mockedFetch.mockImplementation(async (url) => {
      const target = String(url);
      if (target.includes('oauth-protected-resource')) {
        return new Response(
          JSON.stringify({
            authorization_servers: ['https://auth.example'],
            scopes_supported: ['read'],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (target.includes('oauth-authorization-server')) {
        return new Response(
          JSON.stringify({
            issuer: 'https://auth.example',
            authorization_endpoint: 'https://auth.example/authorize',
            token_endpoint: 'https://auth.example/token',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(null, { status: 404 });
    });

    const oauth = await discoverMcpOAuthRequirements(SERVICE_URL);

    expect(oauth.required).toBe(true);
    expect(oauth.authorizationUrl).toBe('https://auth.example/authorize');
    expect(oauth.error).toBeUndefined();
  });

  it('aborts when the parent signal is cancelled', async () => {
    const parent = new AbortController();
    let calls = 0;
    mockedFetch.mockImplementation(async (_url, init) => {
      calls += 1;
      return hangUntilAborted(init);
    });

    const discovery = discoverMcpOAuthRequirements(SERVICE_URL, {
      signal: beginMcpDiscovery(parent.signal),
    });
    const abortAt = 80;
    const timer = setTimeout(() => parent.abort(new Error('parent cancelled')), abortAt);

    const started = Date.now();
    const oauth = await discovery;
    clearTimeout(timer);
    const elapsed = Date.now() - started;

    expect(elapsed).toBeLessThan(MCP_DISCOVERY_BUDGET_MS);
    expect(elapsed).toBeGreaterThanOrEqual(abortAt - 50);
    expect(oauth.required).toBe(false);
    expect(calls).toBeGreaterThan(0);
    expect(mockedFetch).toHaveBeenCalledTimes(calls);
  });
});