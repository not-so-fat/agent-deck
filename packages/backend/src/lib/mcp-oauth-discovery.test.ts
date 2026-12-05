import { afterEach, describe, expect, it, vi } from 'vitest';

import { guardedFetch } from './destination-guard';
import { MCP_DISCOVERY_BUDGET_MS, MCP_DISCOVERY_TIMEOUT_ERROR } from './mcp-discovery-budget';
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

const PROTECTED_ROOT =
  'https://mcp.hang.example/.well-known/oauth-protected-resource';
const PROTECTED_MCP =
  'https://mcp.hang.example/.well-known/oauth-protected-resource/mcp';
const PROTECTED_MCP_SLASH =
  'https://mcp.hang.example/.well-known/oauth-protected-resource/mcp/';
const AUTH_SERVER =
  'https://mcp.hang.example/.well-known/oauth-authorization-server';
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

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

afterEach(() => {
  mockedFetch.mockReset();
});

describe('discoverMcpOAuthRequirements budget (NOT-762)', () => {
  it('caps multi-stage hanging discovery at 3s across successive endpoints', async () => {
    const urls: string[] = [];
    const STAGE_DELAY_MS = 400;

    mockedFetch.mockImplementation(async (url, init) => {
      const target = String(url);
      urls.push(target);
      if (target === PROTECTED_ROOT || target === PROTECTED_MCP) {
        await delay(STAGE_DELAY_MS);
        return new Response(null, { status: 404 });
      }
      return hangUntilAborted(init);
    });

    const started = Date.now();
    const oauth = await discoverMcpOAuthRequirements(SERVICE_URL);
    const elapsed = Date.now() - started;
    const callCountAtEnd = mockedFetch.mock.calls.length;

    expect(elapsed).toBeGreaterThanOrEqual(STAGE_DELAY_MS * 2 - 50);
    expect(elapsed).toBeLessThan(MCP_DISCOVERY_BUDGET_MS + HARNESS_ALLOWANCE_MS);
    expect(oauth.required).toBe(false);
    expect(oauth.error).toBe(MCP_DISCOVERY_TIMEOUT_ERROR);
    expect(urls).toEqual(
      expect.arrayContaining([PROTECTED_ROOT, PROTECTED_MCP]),
    );
    expect(urls.some((u) => u.includes('oauth-protected-resource'))).toBe(true);
    expect(mockedFetch).toHaveBeenCalledTimes(callCountAtEnd);
    expect(mockedFetch.mock.calls.some(([u]) => String(u) === AUTH_SERVER)).toBe(false);
  });

  it('aborts a hanging JSON body read within the shared budget', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      mockedFetch.mockImplementation(async (url, init) => {
        const target = String(url);
        if (target.includes('oauth-protected-resource')) {
          const stream = new ReadableStream({
            start(controller) {
              init?.signal?.addEventListener(
                'abort',
                () => {
                  controller.error(init.signal?.reason ?? new Error('aborted'));
                },
                { once: true },
              );
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(null, { status: 404 });
      });

      const started = Date.now();
      const oauth = await discoverMcpOAuthRequirements(SERVICE_URL);
      const elapsed = Date.now() - started;

      expect(elapsed).toBeLessThan(MCP_DISCOVERY_BUDGET_MS + HARNESS_ALLOWANCE_MS);
      expect(oauth.error).toBe(MCP_DISCOVERY_TIMEOUT_ERROR);
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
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

  it('applies the discovery budget when only a raw parent signal is supplied', async () => {
    const parent = new AbortController();
    let calls = 0;
    mockedFetch.mockImplementation(async (_url, init) => {
      calls += 1;
      return hangUntilAborted(init);
    });

    const started = Date.now();
    const oauth = await discoverMcpOAuthRequirements(SERVICE_URL, {
      signal: parent.signal,
    });
    const elapsed = Date.now() - started;

    expect(elapsed).toBeLessThan(MCP_DISCOVERY_BUDGET_MS + HARNESS_ALLOWANCE_MS);
    expect(oauth.error).toBe(MCP_DISCOVERY_TIMEOUT_ERROR);
    expect(calls).toBeGreaterThan(0);
    expect(parent.signal.aborted).toBe(false);
  });

  it('aborts when the parent signal is cancelled before the wall-clock budget', async () => {
    const parent = new AbortController();
    let calls = 0;
    mockedFetch.mockImplementation(async (_url, init) => {
      calls += 1;
      return hangUntilAborted(init);
    });

    const discovery = discoverMcpOAuthRequirements(SERVICE_URL, {
      signal: parent.signal,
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