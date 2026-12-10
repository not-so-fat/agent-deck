/**
 * `create_dashboard_access_url`: origin resolution, eligibility, and handler.
 *
 * Pure-function tests pass explicit env objects; handler tests drive the
 * registered tool through a stub host with a hermetic process.env (all
 * consulted keys snapshotted and restored).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DASHBOARD_NONCE_TTL_MS } from '@agent-deck/shared';

import { formatMcpToolError } from './policy';
import { registerMcpTools, type McpToolHost } from './register';
import {
  bracketDashboardAccessHost,
  buildDashboardAccessUrl,
  checkDashboardAccessEligibility,
  CREATE_DASHBOARD_ACCESS_URL_TOOL,
  handleCreateDashboardAccessUrl,
  isDashboardAccessHostedDeployment,
  isDashboardAccessViaMcpEnabled,
  normalizeDashboardAccessOrigin,
  resolveDashboardAccessBaseUrl,
} from './dashboard-access';

const ENV_KEYS = [
  'AGENT_DECK_MCP_DASHBOARD_ACCESS',
  'AGENT_DECK_HOSTED_MODE',
  'AGENT_DECK_MCP_REQUIRE_BEARER',
  'AGENT_DECK_PUBLIC_URL',
  'AGENT_DECK_DASHBOARD_URL',
  'AGENT_DECK_UI_DIST',
  'HOST',
  'PORT',
  'AGENT_DECK_ADMIN_SECRET',
  'AGENT_DECK_HOME',
] as const;

const TEST_ADMIN_SECRET = `test-admin-secret-${'0'.repeat(46)}`;
const TEST_NONCE = 'test_bootstrap_nonce_opaque';

describe('dashboard access opt-in and hosted detection', () => {
  it('enables only on an explicit 1/true opt-in (default off)', () => {
    expect(isDashboardAccessViaMcpEnabled({})).toBe(false);
    expect(isDashboardAccessViaMcpEnabled({ AGENT_DECK_MCP_DASHBOARD_ACCESS: '' })).toBe(false);
    expect(isDashboardAccessViaMcpEnabled({ AGENT_DECK_MCP_DASHBOARD_ACCESS: '0' })).toBe(false);
    expect(isDashboardAccessViaMcpEnabled({ AGENT_DECK_MCP_DASHBOARD_ACCESS: 'false' })).toBe(false);
    expect(isDashboardAccessViaMcpEnabled({ AGENT_DECK_MCP_DASHBOARD_ACCESS: 'yes' })).toBe(false);
    expect(isDashboardAccessViaMcpEnabled({ AGENT_DECK_MCP_DASHBOARD_ACCESS: '1' })).toBe(true);
    expect(isDashboardAccessViaMcpEnabled({ AGENT_DECK_MCP_DASHBOARD_ACCESS: 'true' })).toBe(true);
    expect(isDashboardAccessViaMcpEnabled({ AGENT_DECK_MCP_DASHBOARD_ACCESS: ' True ' })).toBe(true);
  });

  it('treats hosted mode and bearer-required MCP as hosted deployments', () => {
    expect(isDashboardAccessHostedDeployment({})).toBe(false);
    expect(isDashboardAccessHostedDeployment({ AGENT_DECK_HOSTED_MODE: '1' })).toBe(true);
    expect(isDashboardAccessHostedDeployment({ AGENT_DECK_HOSTED_MODE: '0' })).toBe(false);
    expect(isDashboardAccessHostedDeployment({ AGENT_DECK_MCP_REQUIRE_BEARER: '1' })).toBe(true);
    expect(isDashboardAccessHostedDeployment({ AGENT_DECK_MCP_REQUIRE_BEARER: 'true' })).toBe(true);
    expect(isDashboardAccessHostedDeployment({ AGENT_DECK_MCP_REQUIRE_BEARER: '0' })).toBe(false);
  });
});

describe('normalizeDashboardAccessOrigin', () => {
  it('preserves a proxy mount prefix and drops query, fragment, and trailing slash', () => {
    expect(normalizeDashboardAccessOrigin('https://deck.example.test/app/')).toBe(
      'https://deck.example.test/app',
    );
    expect(normalizeDashboardAccessOrigin('https://deck.example.test/app?x=1#y')).toBe(
      'https://deck.example.test/app',
    );
    expect(normalizeDashboardAccessOrigin('http://127.0.0.1:1111/prefix/')).toBe(
      'http://127.0.0.1:1111/prefix',
    );
    expect(normalizeDashboardAccessOrigin('https://deck.example.test/')).toBe(
      'https://deck.example.test',
    );
    expect(normalizeDashboardAccessOrigin('https://deck.example.test')).toBe(
      'https://deck.example.test',
    );
  });

  it('maps wildcard binds to loopback and rejects non-http(s) input', () => {
    expect(normalizeDashboardAccessOrigin('http://0.0.0.0:8000/')).toBe('http://127.0.0.1:8000');
    expect(normalizeDashboardAccessOrigin('http://[::]:8000/')).toBe('http://127.0.0.1:8000');
    expect(normalizeDashboardAccessOrigin('not a url')).toBeNull();
    expect(normalizeDashboardAccessOrigin('ftp://host.example/app')).toBeNull();
  });
});

describe('bracketDashboardAccessHost', () => {
  it('brackets bare IPv6 literals and leaves everything else alone', () => {
    expect(bracketDashboardAccessHost('::')).toBe('[::]');
    expect(bracketDashboardAccessHost('::1')).toBe('[::1]');
    expect(bracketDashboardAccessHost('[::1]')).toBe('[::1]');
    expect(bracketDashboardAccessHost('127.0.0.1')).toBe('127.0.0.1');
    expect(bracketDashboardAccessHost('localhost')).toBe('localhost');
  });
});

describe('dashboard access origin resolution', () => {
  it('prefers a valid AGENT_DECK_PUBLIC_URL, preserving a proxy mount prefix', () => {
    // Dropping the prefix would mint an unrouted link (or one belonging to
    // another app); the mount-aware dashboard serves the prefixed path.
    expect(
      resolveDashboardAccessBaseUrl({
        AGENT_DECK_PUBLIC_URL: 'https://deck.example.test/app/',
        AGENT_DECK_DASHBOARD_URL: 'https://dashboard.example.test/other',
      }),
    ).toBe('https://deck.example.test/app');
  });

  it('strips query and fragment but keeps the public URL mount prefix', () => {
    expect(
      resolveDashboardAccessBaseUrl({ AGENT_DECK_PUBLIC_URL: 'https://deck.example.test/app?x=1#y' }),
    ).toBe('https://deck.example.test/app');
  });

  it('skips an invalid public URL and falls through to the configured dashboard URL', () => {
    for (const publicUrl of ['not a url', 'ftp://host.example/app', '']) {
      expect(
        resolveDashboardAccessBaseUrl({
          AGENT_DECK_PUBLIC_URL: publicUrl,
          AGENT_DECK_DASHBOARD_URL: 'https://dashboard.example.test/dash/',
        }),
      ).toBe('https://dashboard.example.test/dash');
    }
  });

  it('uses the configured dashboard URL base when no public URL is set', () => {
    expect(
      resolveDashboardAccessBaseUrl({ AGENT_DECK_DASHBOARD_URL: 'http://127.0.0.1:1111/prefix/' }),
    ).toBe('http://127.0.0.1:1111/prefix');
  });

  it('fails closed when the configured dashboard URL is set but unusable', () => {
    expect(resolveDashboardAccessBaseUrl({ AGENT_DECK_DASHBOARD_URL: 'not a url' })).toBeNull();
    expect(resolveDashboardAccessBaseUrl({ AGENT_DECK_DASHBOARD_URL: 'ftp://host.example' })).toBeNull();
  });

  it('falls back to the bundled UI host/port, mapping wildcards to loopback', () => {
    expect(
      resolveDashboardAccessBaseUrl({ AGENT_DECK_UI_DIST: os.tmpdir(), HOST: '0.0.0.0', PORT: '1111' }),
    ).toBe('http://127.0.0.1:1111');
    expect(
      resolveDashboardAccessBaseUrl({ AGENT_DECK_UI_DIST: os.tmpdir(), HOST: '127.0.0.1', PORT: '8000' }),
    ).toBe('http://127.0.0.1:8000');
  });

  it('resolves bracketless IPv6 binds: :: maps to loopback, ::1 stays bracketed', () => {
    expect(
      resolveDashboardAccessBaseUrl({ AGENT_DECK_UI_DIST: os.tmpdir(), HOST: '::', PORT: '8000' }),
    ).toBe('http://127.0.0.1:8000');
    expect(
      resolveDashboardAccessBaseUrl({ AGENT_DECK_UI_DIST: os.tmpdir(), HOST: '::1', PORT: '8000' }),
    ).toBe('http://[::1]:8000');
    expect(
      resolveDashboardAccessBaseUrl({ AGENT_DECK_UI_DIST: os.tmpdir(), HOST: '[::1]', PORT: '8000' }),
    ).toBe('http://[::1]:8000');
  });

  it('fails closed when the local origin is unusable', () => {
    expect(
      resolveDashboardAccessBaseUrl({ AGENT_DECK_UI_DIST: os.tmpdir(), HOST: 'not a host!!', PORT: '8000' }),
    ).toBeNull();
  });

  it('uses the dev-server origin when no dashboard is configured or bundled', () => {
    expect(resolveDashboardAccessBaseUrl({})).toBe('http://localhost:3000');
    // A missing UI dist directory is the same as unset.
    expect(
      resolveDashboardAccessBaseUrl({
        AGENT_DECK_UI_DIST: path.join(os.tmpdir(), 'agent-deck-missing-ui-dist'),
      }),
    ).toBe('http://localhost:3000');
  });

  it('rejects a UI-dist override outside test-owned storage before any I/O', () => {
    const outside = path.join(path.sep, 'agent-deck-canary-outside-tmpdir');
    expect(() => resolveDashboardAccessBaseUrl({ AGENT_DECK_UI_DIST: outside })).toThrow(
      /outside test-owned storage/,
    );
    expect(fs.existsSync(outside)).toBe(false);
  });

  it('ignores everything but trusted server configuration', () => {
    // The resolver takes only an env mapping: there is no parameter for
    // caller input, Host headers, or forwarded headers to flow through.
    expect(resolveDashboardAccessBaseUrl.length).toBe(0);
    expect(
      resolveDashboardAccessBaseUrl({
        AGENT_DECK_PUBLIC_URL: 'https://deck.example.test',
        // Even hostile extra keys cannot change the destination.
        HOSTNAME: 'evil.example',
        Host: 'evil.example',
        'X-Forwarded-Host': 'evil.example',
      } as NodeJS.ProcessEnv),
    ).toBe('https://deck.example.test');
  });
});

describe('buildDashboardAccessUrl', () => {
  it('mints at the dashboard root under a preserved mount prefix', () => {
    expect(buildDashboardAccessUrl('https://deck.example.test/app', TEST_NONCE)).toBe(
      `https://deck.example.test/app/?bootstrap=${TEST_NONCE}`,
    );
    expect(buildDashboardAccessUrl('https://deck.example.test/app/', TEST_NONCE)).toBe(
      `https://deck.example.test/app/?bootstrap=${TEST_NONCE}`,
    );
    expect(buildDashboardAccessUrl('https://deck.example.test', TEST_NONCE)).toBe(
      `https://deck.example.test/?bootstrap=${TEST_NONCE}`,
    );
    // The mount-aware dashboard router serves the prefixed path (see
    // apps/agent-deck/src/App.test.tsx).
    const minted = new URL(buildDashboardAccessUrl('https://deck.example.test/app', TEST_NONCE)!);
    expect(minted.pathname).toBe('/app/');
  });

  it('encodes nonce characters and rejects unusable inputs', () => {
    expect(buildDashboardAccessUrl('https://deck.example.test', 'a+b/c?d')).toBe(
      'https://deck.example.test/?bootstrap=a%2Bb%2Fc%3Fd',
    );
    expect(buildDashboardAccessUrl('https://deck.example.test', '')).toBeNull();
    expect(buildDashboardAccessUrl('https://deck.example.test', '   ')).toBeNull();
    expect(buildDashboardAccessUrl('not a url', TEST_NONCE)).toBeNull();
    expect(buildDashboardAccessUrl('ftp://host.example', TEST_NONCE)).toBeNull();
  });
});

describe('checkDashboardAccessEligibility', () => {
  const ELIGIBLE = { hasRuntimeSession: true, isUnassigned: false, isGrant: false, isWorker: false };
  const OPTED_IN = { AGENT_DECK_MCP_DASHBOARD_ACCESS: '1' };

  it('allows an opted-in bound local leader session', () => {
    expect(checkDashboardAccessEligibility(ELIGIBLE, OPTED_IN)).toEqual({ ok: true });
  });

  it('denies every session while the opt-in is off (default)', () => {
    for (const env of [{}, { AGENT_DECK_MCP_DASHBOARD_ACCESS: '0' }]) {
      const verdict = checkDashboardAccessEligibility(ELIGIBLE, env);
      expect(verdict.ok).toBe(false);
      expect(verdict.ok === false && verdict.reason).toMatch(/disabled.*AGENT_DECK_MCP_DASHBOARD_ACCESS=1/);
    }
  });

  it('denies hosted deployments even with the opt-in', () => {
    for (const env of [
      { ...OPTED_IN, AGENT_DECK_HOSTED_MODE: '1' },
      { ...OPTED_IN, AGENT_DECK_MCP_REQUIRE_BEARER: '1' },
    ]) {
      const verdict = checkDashboardAccessEligibility(ELIGIBLE, env);
      expect(verdict.ok).toBe(false);
      expect(verdict.ok === false && verdict.reason).toMatch(/hosted mode/i);
    }
  });

  it('denies unassigned, unbound, grant, and worker sessions', () => {
    expect(
      checkDashboardAccessEligibility({ ...ELIGIBLE, isUnassigned: true }, OPTED_IN),
    ).toMatchObject({ ok: false });
    expect(
      checkDashboardAccessEligibility({ ...ELIGIBLE, hasRuntimeSession: false }, OPTED_IN),
    ).toMatchObject({ ok: false });
    const grant = checkDashboardAccessEligibility({ ...ELIGIBLE, isGrant: true }, OPTED_IN);
    expect(grant.ok).toBe(false);
    expect(grant.ok === false && grant.reason).toMatch(/grant/i);
    const worker = checkDashboardAccessEligibility({ ...ELIGIBLE, isWorker: true }, OPTED_IN);
    expect(worker.ok).toBe(false);
    expect(worker.ok === false && worker.reason).toMatch(/worker/i);
  });
});

describe('create_dashboard_access_url tool wiring', () => {
  type CapturedTool = {
    config: { title: string; description: string; inputSchema: Record<string, unknown> };
    handler: (...args: any[]) => Promise<any>;
  };

  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
    vi.restoreAllMocks();
  });

  function buildStubHost(overrides?: {
    runtimeSessionId?: string | null;
    isUnassigned?: boolean | null;
    isGrant?: boolean | null;
    worker?: object | null;
    omitSessionPredicates?: boolean;
    minted?: unknown;
    mintError?: unknown;
    refreshError?: unknown;
  }): {
    host: McpToolHost;
    tools: Map<string, CapturedTool>;
    spies: { callBackendAPI: ReturnType<typeof vi.fn>; refreshRuntimeSession: ReturnType<typeof vi.fn> };
  } {
    const tools = new Map<string, CapturedTool>();
    const callBackendAPI = vi.fn(async () => {
      if (overrides?.mintError !== undefined) {
        throw overrides.mintError;
      }
      return overrides?.minted ?? { nonce: TEST_NONCE, expiresInMs: DASHBOARD_NONCE_TTL_MS };
    });
    const refreshRuntimeSession = vi.fn(async () => {
      if (overrides?.refreshError !== undefined) {
        throw overrides.refreshError;
      }
      return { mode: 'normal' as const, deckId: 'deck_a' };
    });
    const sessionBinding: Record<string, unknown> = {
      getBinding: () => ({
        workspaceRoot: '/work/test',
        deckId: 'deck_a',
        runtimeSessionId:
          overrides?.runtimeSessionId === undefined ? 'rs_test' : (overrides.runtimeSessionId ?? undefined),
      }),
      setWorkspace: vi.fn(),
      setDeckId: vi.fn(),
      setTrustedSession: vi.fn(),
      isLaunchSession: () => true,
      hasSessionDeckOverride: () => false,
    };
    if (!overrides?.omitSessionPredicates) {
      sessionBinding.isUnassigned = () => overrides?.isUnassigned ?? false;
      sessionBinding.isGrantSession = () => overrides?.isGrant ?? false;
      sessionBinding.getWorkerSession = () => overrides?.worker ?? undefined;
    }
    const host = {
      registerTool: (name: string, config: CapturedTool['config'], handler: CapturedTool['handler']) => {
        tools.set(name, { config, handler });
      },
      profile: 'standard' as const,
      getSessionId: () => 'mcp_test',
      getMode: () => 'normal' as const,
      refreshRuntimeSession,
      getAgentHeaders: () => ({}),
      getBoundDeckId: async () => 'deck_a',
      callBackendAPI,
      fetchDeck: async () => ({ id: 'deck_a', name: 'alpha' }),
      buildBindingPayload: async () => ({}),
      registerLiveDisplay: async () => {},
      syncWorkspaceOnBind: async () => null,
      sessionBinding,
      badgeBySession: new Map<string, string>(),
      backendUrl: 'http://127.0.0.1:9',
      toolResult: (data: unknown) => ({
        content: [{ type: 'text' as const, text: JSON.stringify(data) }],
      }),
      toolError: (error: unknown) => formatMcpToolError(error),
    } as unknown as McpToolHost;
    return { host, tools, spies: { callBackendAPI, refreshRuntimeSession } };
  }

  function optIn() {
    process.env.AGENT_DECK_MCP_DASHBOARD_ACCESS = '1';
    process.env.AGENT_DECK_ADMIN_SECRET = TEST_ADMIN_SECRET;
  }

  function readResult(result: { content: Array<{ text?: string }>; isError?: boolean }) {
    return JSON.parse(String(result.content[0]?.text ?? '{}')) as Record<string, unknown>;
  }

  it('registers on every assigned profile with a no-argument schema and discovery description', () => {
    for (const profile of ['runtime', 'standard', 'legacy'] as const) {
      const { host, tools } = buildStubHost();
      registerMcpTools({ ...host, profile });
      const tool = tools.get(CREATE_DASHBOARD_ACCESS_URL_TOOL);
      expect(tool, `registered for ${profile}`).toBeDefined();
      expect(tool!.config.title.length).toBeGreaterThan(0);
      expect(tool!.config.description).toMatch(/dashboard/i);
      expect(tool!.config.description).toMatch(/owner/i);
      expect(tool!.config.inputSchema).toEqual({});
    }
  });

  it('stays hidden from unassigned sessions', () => {
    const { host, tools } = buildStubHost();
    registerMcpTools({ ...host, unassigned: true });
    expect(tools.has(CREATE_DASHBOARD_ACCESS_URL_TOOL)).toBe(false);
  });

  it('mints through the trusted-writer endpoint and returns a complete one-time URL', async () => {
    optIn();
    process.env.AGENT_DECK_PUBLIC_URL = 'https://deck.example.test/app/';
    const { host, tools, spies } = buildStubHost();
    registerMcpTools(host);

    const result = await tools.get(CREATE_DASHBOARD_ACCESS_URL_TOOL)!.handler({});
    expect(result.isError).toBeFalsy();
    const data = readResult(result);
    expect(data.url).toBe(`https://deck.example.test/app/?bootstrap=${TEST_NONCE}`);
    expect(data.oneTime).toBe(true);
    expect(data.expiresInMs).toBe(120000);
    expect(typeof data.instructions).toBe('string');
    expect(String(data.instructions)).toMatch(/promptly/i);
    expect(String(data.instructions)).toMatch(/2 minutes/);

    // The lease is re-validated live before the mint: the refresh lands
    // before the nonce issuance.
    expect(spies.refreshRuntimeSession).toHaveBeenCalledTimes(1);
    expect(spies.callBackendAPI).toHaveBeenCalledTimes(1);
    expect(
      spies.refreshRuntimeSession.mock.invocationCallOrder[0],
    ).toBeLessThan(spies.callBackendAPI.mock.invocationCallOrder[0]);

    // The admin secret authenticates server-side; the response carries no
    // secret or dashboard cookie.
    const [endpoint, init] = spies.callBackendAPI.mock.calls[0] as [string, RequestInit];
    expect(endpoint).toBe('/api/dashboard-auth/bootstrap/nonce');
    expect((init as { method?: string }).method).toBe('POST');
    expect(((init as { headers?: Record<string, string> }).headers ?? {}).Authorization).toBe(
      `Bearer ${TEST_ADMIN_SECRET}`,
    );
    const serialized = JSON.stringify(data);
    expect(serialized).not.toContain(TEST_ADMIN_SECRET);
    expect(serialized).not.toContain('agent_deck_dashboard');
  });

  it('ignores caller-supplied URL arguments: the destination never comes from the call', async () => {
    optIn();
    const { host, tools } = buildStubHost();
    registerMcpTools(host);

    const data = readResult(
      await tools
        .get(CREATE_DASHBOARD_ACCESS_URL_TOOL)!
        .handler({ url: 'https://evil.example/pwned', bootstrap: 'forged-nonce' }),
    );
    expect(data.url).toBe(`http://localhost:3000/?bootstrap=${TEST_NONCE}`);
  });

  it('falls back to the shared nonce TTL when the backend omits or corrupts the expiry', async () => {
    optIn();
    for (const minted of [{ nonce: TEST_NONCE }, { nonce: TEST_NONCE, expiresInMs: 'soon' }, { nonce: TEST_NONCE, expiresInMs: -5 }]) {
      const { host, tools } = buildStubHost({ minted });
      registerMcpTools(host);
      const data = readResult(await tools.get(CREATE_DASHBOARD_ACCESS_URL_TOOL)!.handler({}));
      expect(data.expiresInMs).toBe(DASHBOARD_NONCE_TTL_MS);
    }
  });

  it.each([
    ['opt-in off', {}, /disabled.*AGENT_DECK_MCP_DASHBOARD_ACCESS=1/],
    ['hosted mode', { hosted: true }, /hosted mode/i],
    ['bearer-required MCP', { bearerRequired: true }, /hosted mode/i],
    ['unassigned session', { isUnassigned: true }, /No deck selected/],
    ['unbound session', { runtimeSessionId: null }, /No deck selected/],
    ['grant session', { isGrant: true }, /grant/i],
    ['worker session', { worker: { runId: 'run_1' } }, /worker/i],
  ])('denies without minting: %s', async (_label, session, pattern) => {
    process.env.AGENT_DECK_ADMIN_SECRET = TEST_ADMIN_SECRET;
    if (!('hosted' in session) && !('bearerRequired' in session) && _label !== 'opt-in off') {
      process.env.AGENT_DECK_MCP_DASHBOARD_ACCESS = '1';
    }
    if ('hosted' in session) {
      process.env.AGENT_DECK_MCP_DASHBOARD_ACCESS = '1';
      process.env.AGENT_DECK_HOSTED_MODE = '1';
    }
    if ('bearerRequired' in session) {
      process.env.AGENT_DECK_MCP_DASHBOARD_ACCESS = '1';
      process.env.AGENT_DECK_MCP_REQUIRE_BEARER = '1';
    }
    const { host, tools, spies } = buildStubHost(session as never);
    registerMcpTools(host);

    const result = await tools.get(CREATE_DASHBOARD_ACCESS_URL_TOOL)!.handler({});
    expect(result.isError).toBe(true);
    expect(String(result.content[0]?.text ?? '')).toMatch(pattern as RegExp);
    expect(spies.callBackendAPI).not.toHaveBeenCalled();
    expect(spies.refreshRuntimeSession).not.toHaveBeenCalled();
  });

  it('fails closed when the host cannot prove the session predicates', async () => {
    optIn();
    const { host, tools, spies } = buildStubHost({ omitSessionPredicates: true });
    registerMcpTools(host);

    const result = await tools.get(CREATE_DASHBOARD_ACCESS_URL_TOOL)!.handler({});
    expect(result.isError).toBe(true);
    expect(spies.callBackendAPI).not.toHaveBeenCalled();
  });

  it('denies an expired or revoked lease without minting, despite a bound snapshot', async () => {
    // The binding snapshot still names the runtime session (assignment
    // follow-ups swallow refresh failures at the transport layer), so the
    // tool's own live refresh is the denial point.
    optIn();
    for (const refreshError of [
      new Error('SESSION_REVOKED: Session was revoked'),
      new Error('SESSION_INVALID: Runtime session absent or expired'),
      new Error('GRANT_REQUIRED'),
    ]) {
      const { host, tools, spies } = buildStubHost({ refreshError });
      registerMcpTools(host);

      const result = await tools.get(CREATE_DASHBOARD_ACCESS_URL_TOOL)!.handler({});
      expect(result.isError).toBe(true);
      const text = String(result.content[0]?.text ?? '');
      expect(text).toMatch(/live session/);
      expect(text).toMatch(/expired or was revoked/);
      expect(spies.refreshRuntimeSession).toHaveBeenCalledTimes(1);
      expect(spies.callBackendAPI).not.toHaveBeenCalled();
      // The stale-lease error carries no credential material.
      expect(text).not.toContain(TEST_ADMIN_SECRET);
      expect(text).not.toContain(TEST_NONCE);
      expect(text).not.toContain('bootstrap=');
    }
  });

  it('denies an agent-admin grant session: elevation is not owner proof', async () => {
    optIn();
    const { host, spies } = buildStubHost({ isGrant: true });
    const grantTools = new Map<string, CapturedTool>();
    // The same grant session viewed through an elevated lease.
    registerMcpTools({
      ...host,
      getMode: () => 'agent-admin' as const,
      refreshRuntimeSession: async () => ({ mode: 'agent-admin' as const, deckId: 'deck_a' }),
      registerTool: ((name: string, config: never, handler: never) => {
        grantTools.set(name, { config: config as never, handler: handler as never });
      }) as never,
    });

    const result = await grantTools.get(CREATE_DASHBOARD_ACCESS_URL_TOOL)!.handler({});
    expect(result.isError).toBe(true);
    expect(String(result.content[0]?.text ?? '')).toMatch(/grant/i);
    expect(spies.callBackendAPI).not.toHaveBeenCalled();
  });

  it('fails safe when the dashboard origin configuration is unusable', async () => {
    optIn();
    process.env.AGENT_DECK_DASHBOARD_URL = 'not a url';
    const { host, tools, spies } = buildStubHost();
    registerMcpTools(host);

    const result = await tools.get(CREATE_DASHBOARD_ACCESS_URL_TOOL)!.handler({});
    expect(result.isError).toBe(true);
    expect(String(result.content[0]?.text ?? '')).toMatch(/configuration is unusable/);
    expect(spies.callBackendAPI).not.toHaveBeenCalled();
  });

  it('fails safe when the MCP server holds no minting credential', async () => {
    process.env.AGENT_DECK_MCP_DASHBOARD_ACCESS = '1';
    // An empty Agent Deck home guarantees no admin-secret file fallback.
    const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-no-secret-'));
    process.env.AGENT_DECK_HOME = emptyHome;
    try {
      const { host, tools, spies } = buildStubHost();
      registerMcpTools(host);

      const result = await tools.get(CREATE_DASHBOARD_ACCESS_URL_TOOL)!.handler({});
      expect(result.isError).toBe(true);
      expect(String(result.content[0]?.text ?? '')).toMatch(/no credential to mint/);
      expect(spies.callBackendAPI).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(emptyHome, { recursive: true, force: true });
    }
  });

  it('fails safe when issuance is refused or returns no nonce, leaking nothing', async () => {
    optIn();
    const refused = buildStubHost({ mintError: new Error('403 DASHBOARD_REQUIRED') });
    registerMcpTools(refused.host);
    const refusedResult = await refused.tools.get(CREATE_DASHBOARD_ACCESS_URL_TOOL)!.handler({});
    expect(refusedResult.isError).toBe(true);
    expect(String(refusedResult.content[0]?.text ?? '')).toMatch(/minting failed/);

    const empty = buildStubHost({ minted: { nonce: '  ', expiresInMs: 120000 } });
    registerMcpTools(empty.host);
    const emptyResult = await empty.tools.get(CREATE_DASHBOARD_ACCESS_URL_TOOL)!.handler({});
    expect(emptyResult.isError).toBe(true);
    expect(String(emptyResult.content[0]?.text ?? '')).toMatch(/no sign-in nonce/);

    for (const text of [
      String(refusedResult.content[0]?.text ?? ''),
      String(emptyResult.content[0]?.text ?? ''),
    ]) {
      expect(text).not.toContain(TEST_ADMIN_SECRET);
      expect(text).not.toContain(TEST_NONCE);
      expect(text).not.toContain('agent_deck_dashboard');
      expect(text).not.toContain('bootstrap=');
    }
  });

  it('exposes the handler directly with the same contract', async () => {
    optIn();
    const { host } = buildStubHost();
    const data = readResult((await handleCreateDashboardAccessUrl(host)) as never);
    expect(data.url).toBe(`http://localhost:3000/?bootstrap=${TEST_NONCE}`);
    expect(data).toMatchObject({ oneTime: true, expiresInMs: 120000 });
  });
});
