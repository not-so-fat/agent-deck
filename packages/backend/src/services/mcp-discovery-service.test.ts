import { afterEach, describe, expect, it, vi } from 'vitest';

import { guardedFetch } from '../lib/destination-guard';
import {
  MCP_DISCOVERY_BUDGET_MS,
  MCP_DISCOVERY_TIMEOUT_ERROR,
} from '../lib/mcp-discovery-budget';
import { MCPDiscoveryService } from './mcp-discovery-service';

vi.mock('../lib/destination-guard', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/destination-guard')>();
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

describe('MCPDiscoveryService budget (NOT-762)', () => {
  it('does not start basic discovery after OAuth phase exhausts the budget', async () => {
    const urls: string[] = [];
    mockedFetch.mockImplementation(async (url, init) => {
      urls.push(String(url));
      return hangUntilAborted(init);
    });

    const service = new MCPDiscoveryService();
    const started = Date.now();
    const result = await service.discoverService(SERVICE_URL);
    const elapsed = Date.now() - started;

    expect(elapsed).toBeLessThan(MCP_DISCOVERY_BUDGET_MS + HARNESS_ALLOWANCE_MS);
    expect(result.error).toBe(MCP_DISCOVERY_TIMEOUT_ERROR);
    expect(result.oauth.error).toBe(MCP_DISCOVERY_TIMEOUT_ERROR);
    expect(urls.every((u) => !u.startsWith(SERVICE_URL) || u.includes('well-known'))).toBe(true);
  });
});