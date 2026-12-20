/**
 * NOT-318: deck authorization enforced before MCP initialize.
 *
 * These tests drive the real `AgentDeckMCPServer` HTTP routing
 * (`handleMcpPost` / `handleMcpSessionRequest`) with mocked express
 * req/res objects — no TCP listen is required, so they run anywhere.
 * The backend is stubbed at `globalThis.fetch`; only the transport
 * handshake itself is faked, since it needs a real Node req/res pair
 * (covered for the local path by the TCP suites in CI).
 *
 * Evidence map:
 * - unauthenticated initialize rejected before transport/session creation
 * - valid grant binds its default deck and an explicitly allowed deck
 * - out-of-grant decks denied at init and on follow-up (forged header),
 *   without changing the binding
 * - expired/revoked grants fail; revocation invalidates a live session
 * - loopback launcher initialize still works with no bearer
 * - logs/responses carry grant ids but never secrets or Authorization values
 */
import fs from 'node:fs';
import { generateKeyPairSync, verify as verifySignature } from 'node:crypto';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AGENT_DECK_DECK_ID_HEADER, AGENT_DECK_WORKSPACE_HEADER } from '@agent-deck/shared';

import {
  ClientGrantStore,
  JOB_GRANT_CONTRACT_VERSION,
  JOB_GRANT_REPOSITORY_EXTENSION_VERSION,
  RUNNER_GRANT_TTL_MS,
  parseGrantToken,
} from './auth/client-grants';
import {
  GITHUB_APP_ID_ACCOUNT,
  GITHUB_APP_PRIVATE_KEY_ACCOUNT,
  GitHubRepositoryTokenService,
  HttpGitHubInstallationProvider,
} from './auth/github-repository-token';
import { AuditStore } from './audit/store';
import { MemorySecretStore, type SecretStore } from './vault/secret-store';
import {
  AgentDeckMCPServer,
  MCP_INITIALIZE_RATE_LIMIT,
  MCP_INITIALIZE_RATE_WINDOW_MS,
  MCP_REQUIRE_BEARER_ENV_VAR,
} from './mcp-server';

const SKIP_HEADER_ENV_VAR = 'AGENT_DECK_MCP_SKIP_DECK_HEADER';

function initializeBody(id = 1) {
  return {
    jsonrpc: '2.0',
    id,
    method: 'initialize',
    params: {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'vitest', version: '1.0.0' },
    },
  };
}

type SentResponse = {
  status?: number;
  body?: unknown;
  headers: Record<string, string>;
};

function mockRes() {
  const sent: SentResponse = { headers: {} };
  const res: Record<string, (...args: never[]) => unknown> = {};
  res.status = ((code: number) => {
    sent.status = code;
    return res;
  }) as never;
  res.set = ((key: string, value: string) => {
    sent.headers[key] = value;
    return res;
  }) as never;
  res.json = ((body: unknown) => {
    sent.body = body;
    return res;
  }) as never;
  res.send = ((body: unknown) => {
    sent.body = body;
    return res;
  }) as never;
  return { res: res as never, sent };
}

function mockReq(body: unknown, headers: Record<string, string> = {}) {
  return { body, headers, socket: { remoteAddress: '127.0.0.1' } } as never;
}

type McpServerInternals = {
  sessions: Map<string, { transport: { handleRequest: (...args: unknown[]) => Promise<void> } }>;
  sessionBinding: {
    getBinding(sessionId: string): { deckId?: string; workspaceRoot?: string };
    getGrantScope(sessionId: string): { grantId: string } | undefined;
  };
  handleMcpPost(req: never, res: never): Promise<void>;
  handleMcpSessionRequest(req: never, res: never): Promise<void>;
};

describe('MCP remote grant authorization (NOT-318)', () => {
  const dbs: Database.Database[] = [];
  let savedBearerFlag: string | undefined;
  let savedSkipFlag: string | undefined;
  let savedHostedFlag: string | undefined;
  let fetchStub: ReturnType<typeof vi.fn> | null = null;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    savedBearerFlag = process.env[MCP_REQUIRE_BEARER_ENV_VAR];
    savedSkipFlag = process.env[SKIP_HEADER_ENV_VAR];
    savedHostedFlag = process.env.AGENT_DECK_HOSTED_MODE;
    process.env[MCP_REQUIRE_BEARER_ENV_VAR] = '1';
    delete process.env[SKIP_HEADER_ENV_VAR];
  });

  afterEach(() => {
    if (savedBearerFlag === undefined) {
      delete process.env[MCP_REQUIRE_BEARER_ENV_VAR];
    } else {
      process.env[MCP_REQUIRE_BEARER_ENV_VAR] = savedBearerFlag;
    }
    if (savedSkipFlag === undefined) {
      delete process.env[SKIP_HEADER_ENV_VAR];
    } else {
      process.env[SKIP_HEADER_ENV_VAR] = savedSkipFlag;
    }
    if (savedHostedFlag === undefined) {
      delete process.env.AGENT_DECK_HOSTED_MODE;
    } else {
      process.env.AGENT_DECK_HOSTED_MODE = savedHostedFlag;
    }
    if (fetchStub) {
      fetchStub.mockRestore();
      fetchStub = null;
    } else {
      globalThis.fetch = originalFetch;
    }
    while (dbs.length) {
      dbs.pop()?.close();
    }
    vi.restoreAllMocks();
  });

  function buildServer(now?: () => number) {
    const db = new Database(':memory:');
    dbs.push(db);
    // NOT-1268: the store shares the server's (possibly fake) clock so
    // expiry/renewal replay deterministically; undefined keeps real time.
    const grantStore = new ClientGrantStore(db, undefined, now);
    const auditStore = new AuditStore(db);
    const server = new AgentDeckMCPServer(0, 'http://127.0.0.1:1', undefined, '127.0.0.1', {
      grantStore,
      auditStore,
      now,
    });
    return {
      server: server as unknown as McpServerInternals & { [k: string]: unknown },
      grantStore,
      auditStore,
    };
  }

  /** Stub the backend connect-deck + runtime-session endpoints. */
  function stubBackend(deckIdFor?: (requested: string) => string) {
    fetchStub = vi.fn(async (url: unknown, init?: { body?: string }) => {
      const target = String(url);
      if (target.endsWith('/api/trusted-session/mcp/connect-deck')) {
        const payload = JSON.parse(String(init?.body ?? '{}')) as { deckId: string };
        const deckId = deckIdFor ? deckIdFor(payload.deckId) : payload.deckId;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            data: { sessionId: 'ses_stub', deckId, mode: 'normal' },
          }),
          text: async () => '{}',
        };
      }
      if (target.endsWith('/api/trusted-session/runtime-session')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            data: { sessionId: 'ses_stub', deckId: 'deck-a', mode: 'normal' },
          }),
          text: async () => '{}',
        };
      }
      throw new Error(`unexpected backend call: ${target}`);
    });
    globalThis.fetch = fetchStub as unknown as typeof fetch;
  }

  /**
   * Fake the transport handshake tail only: record the minted session and
   * make follow-up delivery observable, without needing a real socket.
   */
  function fakeTransport(server: McpServerInternals & { [k: string]: unknown }) {
    const established: string[] = [];
    const delivered: unknown[] = [];
    (server as { establishTransportSession: unknown }).establishTransportSession = async (
      _req: unknown,
      _res: unknown,
      sessionId: string,
    ) => {
      established.push(sessionId);
      server.sessions.set(sessionId, {
        transport: {
          handleRequest: async (...args: unknown[]) => {
            delivered.push(args[2] ?? args[0]);
          },
        },
      });
    };
    return { established, delivered };
  }

  async function postMcp(
    server: McpServerInternals,
    body: unknown,
    headers: Record<string, string> = {},
  ): Promise<SentResponse> {
    const { res, sent } = mockRes();
    await server.handleMcpPost(mockReq(body, headers), res);
    return sent;
  }

  it('rejects unauthenticated initialize before transport/session creation', async () => {
    const { server } = buildServer();
    stubBackend();

    for (const authorization of [
      undefined,
      'Basic abcdef',
      'Bearer',
      'Bearer   ',
      'Bearer adg_no-such-grant_secret',
    ]) {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      };
      if (authorization !== undefined) {
        headers.authorization = authorization;
      }
      const sent = await postMcp(server, initializeBody(), headers);
      expect(sent.status).toBe(401);
      expect(sent.body).toMatchObject({ error: { message: 'GRANT_REQUIRED' } });
      expect(sent.headers['WWW-Authenticate']).toBe('Bearer');
    }
    expect(server.sessions.size).toBe(0);
  });

  it('returns byte-identical 401 bodies for every credential failure (no oracle)', async () => {
    const { server, grantStore, auditStore } = buildServer();
    stubBackend();
    const issued = grantStore.issueGrant({ label: 'oracle', defaultDeck: 'deck-a' });
    const grantId = parseGrantToken(issued.token)!.grantId;
    const expired = grantStore.issueGrant({
      label: 'expired',
      defaultDeck: 'deck-a',
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    });
    const revoked = grantStore.issueGrant({ label: 'revoked', defaultDeck: 'deck-a' });
    grantStore.revokeGrant(revoked.grant.id);

    const attempts = [
      {},
      { authorization: 'Bearer malformed' },
      { authorization: 'Bearer adg_unknown_x' },
      { authorization: `Bearer adg_${grantId}_wrongsecret` },
      { authorization: `Bearer ${expired.token}` },
      { authorization: `Bearer ${revoked.token}` },
    ];
    const bodies = [];
    for (const extra of attempts) {
      const sent = await postMcp(server, initializeBody(), {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...extra,
      });
      expect(sent.status).toBe(401);
      bodies.push(JSON.stringify(sent.body));
    }
    expect(new Set(bodies).size).toBe(1);
    expect(server.sessions.size).toBe(0);
  });

  it('a valid grant initializes on its default deck, then on an allowed deck', async () => {
    const { server, grantStore, auditStore } = buildServer();
    stubBackend();
    const { established } = fakeTransport(server as McpServerInternals & { [k: string]: unknown });
    const issued = grantStore.issueGrant({
      label: 'two-decks',
      defaultDeck: 'deck-a',
      allowedDecks: ['deck-a', 'deck-b'],
    });
    const auth = { authorization: `Bearer ${issued.token}` };

    const onDefault = await postMcp(server, initializeBody(1), { ...auth });
    expect(established).toHaveLength(1);
    expect(server.sessionBinding.getBinding(established[0]).deckId).toBe('deck-a');
    expect(server.sessionBinding.getGrantScope(established[0])?.grantId).toBe(issued.grant.id);

    const onAllowed = await postMcp(server, initializeBody(2), {
      ...auth,
      [AGENT_DECK_DECK_ID_HEADER]: 'deck-b',
    });
    expect(established).toHaveLength(2);
    expect(server.sessionBinding.getBinding(established[1]).deckId).toBe('deck-b');
    expect(auditStore.list({ limit: 10 })).toMatchObject([
      { actor: issued.grant.id, event: 'grant.used', targetId: 'invalid-deck-id', outcome: 'succeeded' },
      { actor: issued.grant.id, event: 'grant.used', targetId: 'invalid-deck-id', outcome: 'succeeded' },
    ]);
    void onDefault;
    void onAllowed;
  });

  it('limits initialize per authenticated grant, recovers, and leaves live traffic alone', async () => {
    process.env.AGENT_DECK_HOSTED_MODE = '1';
    let now = 50_000;
    const { server, grantStore } = buildServer(() => now);
    stubBackend();
    const { established, delivered } = fakeTransport(
      server as McpServerInternals & { [k: string]: unknown },
    );
    const issued = grantStore.issueGrant({ label: 'rate-limited', defaultDeck: 'deck-a' });
    const otherGrant = grantStore.issueGrant({ label: 'independent', defaultDeck: 'deck-b' });
    const auth = { authorization: `Bearer ${issued.token}` };

    for (let attempt = 0; attempt < MCP_INITIALIZE_RATE_LIMIT; attempt += 1) {
      await postMcp(server, initializeBody(attempt + 1), auth);
    }
    expect(established).toHaveLength(MCP_INITIALIZE_RATE_LIMIT);

    const limited = await postMcp(server, initializeBody(100), auth);
    expect(limited.status).toBe(429);
    expect(limited.headers['Retry-After']).toBe('60');

    await postMcp(server, initializeBody(101), {
      authorization: `Bearer ${otherGrant.token}`,
    });
    expect(established).toHaveLength(MCP_INITIALIZE_RATE_LIMIT + 1);

    const existingSession = established[0];
    await postMcp(
      server,
      { jsonrpc: '2.0', id: 102, method: 'tools/list', params: {} },
      { ...auth, 'mcp-session-id': existingSession },
    );
    expect(delivered).toHaveLength(1);

    now += MCP_INITIALIZE_RATE_WINDOW_MS;
    await postMcp(server, initializeBody(103), auth);
    expect(established).toHaveLength(MCP_INITIALIZE_RATE_LIMIT + 2);
  });

  it('two grants with different scopes each bind only their own decks', async () => {
    const { server, grantStore, auditStore } = buildServer();
    stubBackend();
    const { established } = fakeTransport(server as McpServerInternals & { [k: string]: unknown });
    const grantA = grantStore.issueGrant({ label: 'a', defaultDeck: 'deck-a' });
    const grantB = grantStore.issueGrant({
      label: 'b',
      defaultDeck: 'deck-b',
      allowedDecks: ['deck-b', 'deck-c'],
    });

    // A cannot reach B's deck, even though that deck exists.
    const denied = await postMcp(server, initializeBody(1), {
      authorization: `Bearer ${grantA.token}`,
      [AGENT_DECK_DECK_ID_HEADER]: 'deck-b',
    });
    expect(denied.status).toBe(403);
    expect(denied.body).toMatchObject({ error: { message: 'RESOURCE_OUT_OF_SCOPE' } });
    expect(auditStore.list({ limit: 10 })).toMatchObject([
      {
        actor: grantA.grant.id,
        event: 'deck.selection_denied',
        targetId: 'invalid-deck-id',
        outcome: 'denied',
        reasonCode: 'resource_out_of_scope',
      },
    ]);

    const allowed = await postMcp(server, initializeBody(2), {
      authorization: `Bearer ${grantB.token}`,
      [AGENT_DECK_DECK_ID_HEADER]: 'deck-c',
    });
    expect(established).toHaveLength(1);
    expect(server.sessionBinding.getBinding(established[0]).deckId).toBe('deck-c');
    expect(server.sessionBinding.getGrantScope(established[0])?.grantId).toBe(grantB.grant.id);
    expect(server.sessions.size).toBe(1);
    void denied;
    void allowed;
  });

  it('a forged deck header on follow-up is denied without moving the binding', async () => {
    const { server, grantStore } = buildServer();
    stubBackend();
    const { established, delivered } = fakeTransport(
      server as McpServerInternals & { [k: string]: unknown },
    );
    const issued = grantStore.issueGrant({
      label: 'forged',
      defaultDeck: 'deck-a',
      allowedDecks: ['deck-a', 'deck-b'],
    });
    const auth = { authorization: `Bearer ${issued.token}` };
    await postMcp(server, initializeBody(1), { ...auth });
    const sessionId = established[0];

    const forged = await postMcp(
      server,
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      { ...auth, 'mcp-session-id': sessionId, [AGENT_DECK_DECK_ID_HEADER]: 'deck-evil' },
    );
    expect(forged.status).toBe(403);
    expect(delivered).toHaveLength(0);
    expect(server.sessionBinding.getBinding(sessionId).deckId).toBe('deck-a');

    const legit = await postMcp(
      server,
      { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} },
      { ...auth, 'mcp-session-id': sessionId },
    );
    expect(delivered).toHaveLength(1);
    expect(server.sessionBinding.getBinding(sessionId).deckId).toBe('deck-a');
    void forged;
    void legit;
  });

  it('never copies bearer or tool-payload sentinels into audit rows', async () => {
    const { server, grantStore, auditStore } = buildServer();
    stubBackend();
    const { established } = fakeTransport(server as McpServerInternals & { [k: string]: unknown });
    const issued = grantStore.issueGrant({ label: 'redaction', defaultDeck: 'deck-a' });
    const payloadSentinel = 'SENTINEL_TOOL_PAYLOAD_DO_NOT_STORE';
    const headerSentinel = 'SENTINEL_HEADER_DO_NOT_STORE';
    const auth = { authorization: `Bearer ${issued.token}` };
    await postMcp(server, initializeBody(1), auth);
    await postMcp(
      server,
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'probe', arguments: { secret: payloadSentinel } },
      },
      { ...auth, 'mcp-session-id': established[0] },
    );
    await postMcp(
      server,
      { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} },
      {
        ...auth,
        'mcp-session-id': established[0],
        [AGENT_DECK_DECK_ID_HEADER]: headerSentinel,
      },
    );

    const serialized = JSON.stringify(auditStore.list({ limit: 10 }));
    expect(serialized).not.toContain(issued.token);
    expect(serialized).not.toContain(auth.authorization);
    expect(serialized).not.toContain(payloadSentinel);
    expect(serialized).not.toContain(headerSentinel);
    expect(auditStore.list({ limit: 10 }).filter((row) => row.event === 'grant.used')).toHaveLength(1);
  });

  it('revocation invalidates a live session on its next request', async () => {
    const { server, grantStore } = buildServer();
    stubBackend();
    const { established, delivered } = fakeTransport(
      server as McpServerInternals & { [k: string]: unknown },
    );
    const issued = grantStore.issueGrant({ label: 'live', defaultDeck: 'deck-a' });
    const auth = { authorization: `Bearer ${issued.token}` };
    await postMcp(server, initializeBody(1), { ...auth });
    const sessionId = established[0];

    const before = await postMcp(
      server,
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      { ...auth, 'mcp-session-id': sessionId },
    );
    expect(delivered).toHaveLength(1);

    grantStore.revokeGrant(issued.grant.id);
    const after = await postMcp(
      server,
      { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} },
      { ...auth, 'mcp-session-id': sessionId },
    );
    expect(after.status).toBe(401);
    expect(after.body).toMatchObject({ error: { message: 'GRANT_REQUIRED' } });
    expect(delivered).toHaveLength(1);

    // New sessions with the revoked secret fail too.
    const retry = await postMcp(server, initializeBody(4), { ...auth });
    expect(retry.status).toBe(401);
    expect(server.sessions.size).toBe(1);
    void before;
  });

  it('an expired grant fails on follow-up inside the promised window', async () => {
    const { server, grantStore } = buildServer();
    stubBackend();
    const { established, delivered } = fakeTransport(
      server as McpServerInternals & { [k: string]: unknown },
    );
    const issued = grantStore.issueGrant({
      label: 'short-lived',
      defaultDeck: 'deck-a',
      expiresAt: new Date(Date.now() + 400).toISOString(),
    });
    const auth = { authorization: `Bearer ${issued.token}` };
    await postMcp(server, initializeBody(1), { ...auth });
    const sessionId = established[0];
    expect(server.sessions.size).toBe(1);

    await new Promise((resolve) => setTimeout(resolve, 600));
    const after = await postMcp(
      server,
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      { ...auth, 'mcp-session-id': sessionId },
    );
    expect(after.status).toBe(401);
    expect(delivered).toHaveLength(0);
  });

  it('a backend-revoked runtime session fails closed on follow-up', async () => {
    const { server, grantStore } = buildServer();
    stubBackend();
    // The grant is live but the backend lease is gone: fail closed anyway.
    fetchStub!.mockImplementation(async (url: unknown) => {
      const target = String(url);
      if (target.endsWith('/api/trusted-session/mcp/connect-deck')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            data: { sessionId: 'ses_stub', deckId: 'deck-a', mode: 'normal' },
          }),
          text: async () => '{}',
        };
      }
      return { ok: false, status: 401, json: async () => ({}), text: async () => 'revoked' };
    });
    const { established } = fakeTransport(server as McpServerInternals & { [k: string]: unknown });
    const issued = grantStore.issueGrant({ label: 'lease', defaultDeck: 'deck-a' });
    const auth = { authorization: `Bearer ${issued.token}` };
    await postMcp(server, initializeBody(1), { ...auth });
    const followUp = await postMcp(
      server,
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      { ...auth, 'mcp-session-id': established[0] },
    );
    expect(followUp.status).toBe(401);
  });

  it('hosted GET/DELETE checks the Bearer [REDACTED] a session exists', async () => {
    const { server, grantStore } = buildServer();
    stubBackend();
    const issued = grantStore.issueGrant({ label: 'stream', defaultDeck: 'deck-a' });

    const unauthenticated = mockRes();
    await server.handleMcpSessionRequest(
      mockReq(undefined, { 'mcp-session-id': 'no-such-session' }),
      unauthenticated.res,
    );
    expect(unauthenticated.sent.status).toBe(401);

    const authenticated = mockRes();
    await server.handleMcpSessionRequest(
      mockReq(undefined, {
        'mcp-session-id': 'no-such-session',
        authorization: `Bearer ${issued.token}`,
      }),
      authenticated.res,
    );
    // Authenticated but unknown: the restart 404, never the 401 body.
    expect(authenticated.sent.status).toBe(404);
  });

  it('loopback launcher initialize needs no Bearer [REDACTED] local mode', async () => {
    delete process.env[MCP_REQUIRE_BEARER_ENV_VAR];
    const { server } = buildServer();
    stubBackend();
    const { established } = fakeTransport(server as McpServerInternals & { [k: string]: unknown });

    const sent = await postMcp(server, initializeBody(1), {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      [AGENT_DECK_DECK_ID_HEADER]: 'deck-local',
    });
    expect(established).toHaveLength(1);
    expect(server.sessionBinding.getBinding(established[0]).deckId).toBe('deck-local');
    expect(server.sessionBinding.getGrantScope(established[0])).toBeUndefined();
    void sent;
  });

  it('local mode still rejects session-less non-initialize posts with 400, not 401', async () => {
    delete process.env[MCP_REQUIRE_BEARER_ENV_VAR];
    const { server } = buildServer();
    stubBackend();
    const sent = await postMcp(
      server,
      { jsonrpc: '2.0', id: 9, method: 'tools/list', params: {} },
      { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    );
    expect(sent.status).toBe(400);
  });

  it('never logs Bearer [REDACTED] Authorization values on success or failure', async () => {
    const { server, grantStore } = buildServer();
    stubBackend();
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      lines.push(args.map((arg) => String(arg)).join(' '));
    });
    try {
      const issued = grantStore.issueGrant({ label: 'SENTINEL-LABEL', defaultDeck: 'deck-a' });
      const grantId = parseGrantToken(issued.token)!.grantId;
      const wrongSecret = 'SENTINELWRONGSECRET_value_that_must_never_appear';
      const forged = `adg_${grantId}_${wrongSecret}`;
      const authorizationValue = `Bearer ${forged}`;

      const denied = await postMcp(server, initializeBody(1), {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        authorization: authorizationValue,
      });
      expect(denied.status).toBe(401);

      // Grant ids and labels may appear; the secret and full header never do.
      expect(lines.some((line) => line.includes(grantId))).toBe(true);
      for (const line of lines) {
        expect(line).not.toContain(wrongSecret);
        expect(line).not.toContain(authorizationValue);
      }
      expect(JSON.stringify(denied.body)).not.toContain(wrongSecret);
      expect(JSON.stringify(denied.body)).not.toContain(authorizationValue);
    } finally {
      spy.mockRestore();
    }
  });

  it('NOT-1268 runner grant: scoped playbook read, credential/cross-deck/workspace denials, issuer renew under a fake clock', async () => {
    // NOT-1267 v1 consumer fixture: this scenario is driven by the
    // producer fixture data, not handwritten literals, and the contract
    // version/TTL it pins must match the consumed contract constants.
    const fixture = JSON.parse(
      fs.readFileSync(new URL('./auth/job-grant-v1.fixture.json', import.meta.url), 'utf8'),
    ) as {
      contractVersion: string;
      ttlMs: number;
      scenario: {
        issue: {
          label: string; defaultDeck: string; runId: string; workspaceRoot: string;
          profile: 'readonly' | 'edit'; submitter: string; issuer: string;
        };
        allowedTools: string[];
        deniedTools: string[];
        crossDeck: string;
        foreignWorkspace: string;
        editProfile: {
          issue: {
            label: string; defaultDeck: string; runId: string; workspaceRoot: string;
            profile: 'readonly' | 'edit'; submitter: string; issuer: string;
          };
          deniedTools: string[];
          foreignWorkspace: string;
        };
        renewal: { wrongIssuer: string; renewAfterMs: number; expireAfterMs: number };
        legacy: { label: string; defaultDeck: string };
      };
    };
    expect(fixture.contractVersion).toBe(JOB_GRANT_CONTRACT_VERSION);
    expect(fixture.ttlMs).toBe(RUNNER_GRANT_TTL_MS);
    const fx = fixture.scenario;

    let now = Date.now();
    const { server, grantStore, auditStore } = buildServer(() => now);
    stubBackend();
    const { established, delivered } = fakeTransport(
      server as McpServerInternals & { [k: string]: unknown },
    );
    const issued = grantStore.issueRunnerGrant({ ...fx.issue });
    // Bound scope + five-minute expiry from the fake clock; the public
    // persisted view carries no bearer or secret material.
    expect(issued.grant).toMatchObject({
      grantKind: 'runner',
      runId: fx.issue.runId,
      workspaceRoot: fx.issue.workspaceRoot,
      profile: fx.issue.profile,
      submitter: fx.issue.submitter,
      issuer: fx.issue.issuer,
      runsEnabled: false,
      finalizationEnabled: false,
    });
    expect(Date.parse(issued.grant.expiresAt!)).toBe(now + RUNNER_GRANT_TTL_MS);
    // Single-deck binding: persisted allowlist is exactly the bound deck,
    // an extra deck is refused at the store, and neither run capability
    // can be enabled on a runner grant (store + authenticated principal).
    expect(issued.grant.allowedDecks).toEqual([fx.issue.defaultDeck]);
    expect(() =>
      grantStore.issueRunnerGrant({
        ...fx.issue,
        label: 'extra-deck-runner',
        allowedDecks: [fx.issue.defaultDeck, fx.crossDeck],
      }),
    ).toThrow(/single deck/);
    expect(grantStore.setRunsEnabled(issued.grant.id, true)).toBe(false);
    expect(grantStore.setFinalizationEnabled(issued.grant.id, true)).toBe(false);
    expect(grantStore.authenticateToken(issued.token)).toMatchObject({
      allowedDecks: [fx.issue.defaultDeck],
      runsEnabled: false,
      finalizationEnabled: false,
    });
    expect(JSON.stringify(issued.grant)).not.toContain(issued.token);
    expect(JSON.stringify(issued.grant)).not.toContain(parseGrantToken(issued.token)!.secret);

    const auth = { authorization: `Bearer ${issued.token}` };
    const ws = { [AGENT_DECK_WORKSPACE_HEADER]: fx.issue.workspaceRoot };
    const init = await postMcp(server, initializeBody(1), { ...auth, ...ws });
    expect(established).toHaveLength(1);
    expect(server.sessionBinding.getBinding(established[0]).deckId).toBe(fx.issue.defaultDeck);
    expect(server.sessionBinding.getGrantScope(established[0])).toMatchObject({
      grantId: issued.grant.id,
      runId: fx.issue.runId,
      workspaceRoot: fx.issue.workspaceRoot,
      profile: fx.issue.profile,
    });
    void init;
    const sessionId = established[0];

    // Allowed scope reads a playbook on the bound deck — through the grant
    // alone, with no local Deck process/pid or run token behind the session.
    await postMcp(
      server,
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: fx.allowedTools[0], arguments: { playbook_id: 'pb-1' } },
      },
      { ...auth, ...ws, 'mcp-session-id': sessionId },
    );
    expect(delivered).toHaveLength(1);

    // Unauthorized credential tools are denied before delivery.
    const credentialDenied = await postMcp(
      server,
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: fx.deniedTools[0], arguments: {} },
      },
      { ...auth, ...ws, 'mcp-session-id': sessionId },
    );
    expect(credentialDenied.status).toBe(403);
    expect(credentialDenied.body).toMatchObject({ error: { message: 'PROFILE_DENIED' } });
    expect(delivered).toHaveLength(1);

    // Cross-deck escalation and a foreign workspace fail closed as well.
    const crossDeck = await postMcp(
      server,
      { jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} },
      { ...auth, ...ws, 'mcp-session-id': sessionId, [AGENT_DECK_DECK_ID_HEADER]: fx.crossDeck },
    );
    expect(crossDeck.status).toBe(403);
    const foreignWs = await postMcp(
      server,
      { jsonrpc: '2.0', id: 5, method: 'tools/list', params: {} },
      { ...auth, [AGENT_DECK_WORKSPACE_HEADER]: fx.foreignWorkspace, 'mcp-session-id': sessionId },
    );
    expect(foreignWs.status).toBe(403);
    expect(delivered).toHaveLength(1);
    expect(server.sessionBinding.getBinding(sessionId).deckId).toBe(fx.issue.defaultDeck);

    // Edit-profile escape (repair): the `edit` worker profile allows
    // `bind_workspace` for local workers, but a runner grant's workspace
    // is bound immutably at issuance. A headerless `bind_workspace` to a
    // foreign workspace — and even to the bound workspace — is denied
    // before delivery, the live binding never moves, and a headerless
    // follow-up still serves the bound workspace.
    const editIssued = grantStore.issueRunnerGrant({ ...fx.editProfile.issue });
    const editAuth = { authorization: `Bearer ${editIssued.token}` };
    const editWs = { [AGENT_DECK_WORKSPACE_HEADER]: fx.editProfile.issue.workspaceRoot };
    await postMcp(server, initializeBody(10), { ...editAuth, ...editWs });
    expect(established).toHaveLength(2);
    const editSessionId = established[1];
    expect(server.sessionBinding.getBinding(editSessionId).workspaceRoot).toBe(
      fx.editProfile.issue.workspaceRoot,
    );
    const deliveredBeforeEditBind = delivered.length;
    for (const [id, target] of [
      [11, fx.editProfile.foreignWorkspace],
      [12, fx.editProfile.issue.workspaceRoot],
    ] as const) {
      const bindDenied = await postMcp(
        server,
        {
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: {
            name: fx.editProfile.deniedTools[0],
            arguments: { workspaceRoot: target, deckId: fx.editProfile.issue.defaultDeck },
          },
        },
        { ...editAuth, 'mcp-session-id': editSessionId },
      );
      expect(bindDenied.status).toBe(403);
      expect(bindDenied.body).toMatchObject({ error: { message: 'PROFILE_DENIED' } });
      expect(delivered).toHaveLength(deliveredBeforeEditBind);
      expect(server.sessionBinding.getBinding(editSessionId).workspaceRoot).toBe(
        fx.editProfile.issue.workspaceRoot,
      );
      expect(server.sessionBinding.getBinding(editSessionId).deckId).toBe(
        fx.editProfile.issue.defaultDeck,
      );
    }
    await postMcp(
      server,
      { jsonrpc: '2.0', id: 13, method: 'tools/list', params: {} },
      { ...editAuth, 'mcp-session-id': editSessionId },
    );
    expect(delivered).toHaveLength(deliveredBeforeEditBind + 1);
    expect(server.sessionBinding.getBinding(editSessionId).workspaceRoot).toBe(
      fx.editProfile.issue.workspaceRoot,
    );

    // A wrong issuer cannot renew; the live bearer is untouched by the attempt.
    expect(grantStore.renewGrant(issued.grant.id, fx.renewal.wrongIssuer)).toEqual({
      ok: false,
      reason: 'wrong_issuer',
    });
    expect(grantStore.authenticateToken(issued.token)).not.toBeNull();

    // Renewal is runner-only (repair): a legacy agent grant keeps its
    // established (here custom) expiry and secret — the five-minute TTL
    // must never silently replace it, even for its owner issuer.
    const legacy = grantStore.issueGrant({
      label: fx.legacy.label,
      defaultDeck: fx.legacy.defaultDeck,
      expiresAt: new Date(now + 3_600_000).toISOString(),
    });
    expect(grantStore.renewGrant(legacy.grant.id, 'owner')).toEqual({
      ok: false,
      reason: 'not_runner',
    });
    expect(grantStore.getGrant(legacy.grant.id)?.expiresAt).toBe(legacy.grant.expiresAt);
    expect(grantStore.authenticateToken(legacy.token)).not.toBeNull();

    // Renew before expiry extends access and rotates the secret: the old
    // bearer is rejected on reuse, the new one initializes.
    const establishedBeforeRenew = established.length;
    const deliveredBeforeRenew = delivered.length;
    now += fx.renewal.renewAfterMs;
    const renewed = grantStore.renewGrant(issued.grant.id, fx.issue.issuer);
    expect(renewed.ok).toBe(true);
    const renewedToken = renewed.ok ? renewed.token : '';
    expect(renewedToken).not.toBe(issued.token);
    if (renewed.ok) {
      expect(Date.parse(renewed.grant.expiresAt!)).toBe(now + RUNNER_GRANT_TTL_MS);
    }
    const reuse = await postMcp(server, initializeBody(6), { ...auth, ...ws });
    expect(reuse.status).toBe(401);
    expect(established).toHaveLength(establishedBeforeRenew);
    const renewedAuth = { authorization: `Bearer ${renewedToken}` };
    await postMcp(server, initializeBody(7), { ...renewedAuth, ...ws });
    expect(established).toHaveLength(establishedBeforeRenew + 1);
    const renewedSessionId = established[established.length - 1];

    // Past the renewed expiry the bearer fails closed and renewal is refused.
    now += fx.renewal.expireAfterMs;
    const expiredFollowUp = await postMcp(
      server,
      { jsonrpc: '2.0', id: 8, method: 'tools/list', params: {} },
      { ...renewedAuth, ...ws, 'mcp-session-id': renewedSessionId },
    );
    expect(expiredFollowUp.status).toBe(401);
    expect(delivered).toHaveLength(deliveredBeforeRenew);
    expect(grantStore.renewGrant(issued.grant.id, fx.issue.issuer)).toEqual({
      ok: false,
      reason: 'expired',
    });

    // Revocation is terminal: no renewal, no initialize, no reuse.
    expect(grantStore.revokeGrant(issued.grant.id)).toBe(true);
    expect(grantStore.renewGrant(issued.grant.id, fx.issue.issuer)).toEqual({
      ok: false,
      reason: 'revoked',
    });
    const afterRevoke = await postMcp(server, initializeBody(9), { ...renewedAuth, ...ws });
    expect(afterRevoke.status).toBe(401);
    expect(established).toHaveLength(establishedBeforeRenew + 1);

    // Audit rows carry ids/tool names only — never a bearer or Authorization value.
    const serializedAudit = JSON.stringify(auditStore.list({ limit: 50 }));
    expect(serializedAudit).not.toContain(issued.token);
    expect(serializedAudit).not.toContain(editIssued.token);
    expect(serializedAudit).not.toContain(renewedToken);
    expect(serializedAudit).not.toContain(parseGrantToken(issued.token)!.secret);
    expect(serializedAudit).not.toContain('Bearer');
    const toolDenials = auditStore
      .list({ limit: 50 })
      .filter((row) => row.event === 'grant.tool_denied');
    expect(toolDenials).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          actor: issued.grant.id,
          targetId: fx.deniedTools[0],
          outcome: 'denied',
        }),
        expect.objectContaining({
          actor: editIssued.grant.id,
          targetId: fx.editProfile.deniedTools[0],
          outcome: 'denied',
        }),
      ]),
    );
    expect(toolDenials.filter((row) => row.targetId === fx.editProfile.deniedTools[0])).toHaveLength(2);
  });

  it('NOT-1289 repository grant: one approved repo at least privilege, approval/expiry/revoke denials mint nothing', async () => {
    // NOT-1289 extension fixture: versioned scope values come from the
    // fixture, and the compatibility case (a v1 grant with no repository
    // request) must behave exactly as before the extension existed.
    const fixture = JSON.parse(
      fs.readFileSync(
        new URL('./auth/job-grant-repository-v1.fixture.json', import.meta.url),
        'utf8',
      ),
    ) as {
      contractVersion: string;
      extensionVersion: string;
      compatibility: {
        issue: {
          label: string; defaultDeck: string; runId: string; workspaceRoot: string;
          profile: 'readonly' | 'edit'; submitter: string; issuer: string;
        };
      };
      approvedRead: {
        issue: {
          label: string; defaultDeck: string; runId: string; workspaceRoot: string;
          profile: 'readonly' | 'edit'; submitter: string; issuer: string;
        };
        repository: { owner: string; repo: string; operation: 'read'; installationId: string };
      };
      approvedPush: {
        issue: {
          label: string; defaultDeck: string; runId: string; workspaceRoot: string;
          profile: 'readonly' | 'edit'; submitter: string; issuer: string;
        };
        repository: { owner: string; repo: string; operation: 'push'; installationId: string };
      };
      wrongRepository: { owner: string; repo: string };
      provider: {
        repositoryId: number;
        unrelatedRepositoryId: number;
        token: string;
        expiredToken: string;
      };
    };
    expect(fixture.contractVersion).toBe(JOB_GRANT_CONTRACT_VERSION);
    expect(fixture.extensionVersion).toBe(JOB_GRANT_REPOSITORY_EXTENSION_VERSION);
    const fx = fixture;

    const logLines: string[] = [];
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      logLines.push(args.map((arg) => String(arg)).join(' '));
    });

    let now = Date.now();
    const { server, grantStore, auditStore } = buildServer(() => now);
    stubBackend();
    const { established } = fakeTransport(server as McpServerInternals & { [k: string]: unknown });

    // Signing material lives only in the (mock) configured secret store.
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
    const appIdSentinel = '987654';
    const secretStore = new MemorySecretStore();
    await secretStore.set(GITHUB_APP_ID_ACCOUNT, appIdSentinel);
    await secretStore.set(GITHUB_APP_PRIVATE_KEY_ACCOUNT, privateKeyPem);

    // Mock GitHub installation: token creation must name exactly the
    // one approved repository. Only App-JWT-supported endpoints exist
    // here (`POST .../access_tokens`, `DELETE /installation/token`) —
    // a JWT-authenticated repository listing is not a real GitHub
    // route, so any other call (including the former invented listing
    // path) throws and fails the scenario.
    type GhCall = { method: string; url: string; authorization: string; body: string };
    const ghCalls: GhCall[] = [];
    let providerMode: 'ok' | 'expired' | 'wide' = 'ok';
    // Token the mock installation returns for a successful create;
    // the renewal-cleanup block below rotates it so the superseded
    // and replacement credentials are distinguishable.
    let mintedToken = fx.provider.token;
    // When set, `DELETE /installation/token` for this token fails (500).
    let failRevokeForToken: string | null = null;
    const ghFetch = async (
      url: string,
      init?: { method?: string; headers?: Record<string, string>; body?: string },
    ) => {
      ghCalls.push({
        method: init?.method ?? 'GET',
        url,
        authorization: init?.headers?.Authorization ?? '',
        body: init?.body ?? '',
      });
      const respond = (body: unknown) => ({
        ok: true,
        status: 200,
        headers: { get: (_name: string) => null },
        json: async () => body,
      });
      if (url.endsWith('/installation/token')) {
        if (
          failRevokeForToken &&
          init?.headers?.Authorization === `Bearer ${failRevokeForToken}`
        ) {
          return {
            ok: false,
            status: 500,
            headers: { get: (_name: string) => null },
            json: async () => ({}),
          };
        }
        return respond({});
      }
      if (url.endsWith('/access_tokens')) {
        const requested = JSON.parse(init?.body ?? '{}') as {
          repositories?: string[];
          repository_ids?: number[];
          permissions: { contents: string };
        };
        const approvedFullName = `${fx.approvedRead.repository.owner}/${fx.approvedRead.repository.repo}`;
        // Model GitHub's contract faithfully: only `repositories`
        // (names) or `repository_ids` select the token's scope. Any
        // other shape — including an unsupported `repository_names`
        // field, which GitHub ignores — grants every repository the
        // installation can access, i.e. a wider-than-approved token.
        const nameOk =
          Array.isArray(requested.repositories) &&
          requested.repositories.length === 1 &&
          requested.repositories[0].toLowerCase() ===
            fx.approvedRead.repository.repo.toLowerCase();
        const idOk =
          Array.isArray(requested.repository_ids) &&
          requested.repository_ids.length === 1 &&
          requested.repository_ids[0] === fx.provider.repositoryId;
        const wideResponse = !(nameOk || idOk) || providerMode === 'wide';
        return respond({
          token: providerMode === 'expired' ? fx.provider.expiredToken : mintedToken,
          expires_at:
            providerMode === 'expired'
              ? new Date(now - 1000).toISOString()
              : new Date(now + 3_600_000).toISOString(),
          permissions:
            wideResponse
              ? { contents: requested.permissions.contents, issues: 'write' }
              : requested.permissions,
          repository_selection: 'selected',
          repositories: wideResponse
            ? [
                { id: fx.provider.repositoryId, full_name: approvedFullName },
                { id: fx.provider.unrelatedRepositoryId, full_name: 'octo-owner/unrelated-repo' },
              ]
            : [{ id: fx.provider.repositoryId, full_name: approvedFullName }],
        });
      }
      throw new Error(`unexpected GitHub mock call: ${url}`);
    };
    const mint = new GitHubRepositoryTokenService(
      secretStore,
      new HttpGitHubInstallationProvider(ghFetch),
      () => now,
    );
    const createCalls = () => ghCalls.filter((call) => call.method === 'POST');
    const deleteCalls = () => ghCalls.filter((call) => call.method === 'DELETE');

    // Compatibility: a v1 grant with no repository request carries a
    // null scope on the row and the principal, and minting denies for
    // missing approval with zero provider calls (no PAT fallback).
    const compat = grantStore.issueRunnerGrant({ ...fx.compatibility.issue });
    expect(compat.grant.repositoryScope).toBeNull();
    expect(grantStore.authenticateToken(compat.token)).toMatchObject({
      kind: 'grant',
      repositoryScope: null,
    });
    expect(await mint.mintForGrant(compat.grant)).toEqual({
      ok: false,
      reason: 'missing_repository_approval',
    });
    expect(ghCalls).toHaveLength(0);

    // Approved read: persisted scope is exactly the fixture request, and
    // the mock installation sees exactly one repository at read.
    const readIssued = grantStore.issueRunnerGrant({
      ...fx.approvedRead.issue,
      repository: fx.approvedRead.repository,
    });
    expect(readIssued.grant.repositoryScope).toEqual({
      extensionVersion: JOB_GRANT_REPOSITORY_EXTENSION_VERSION,
      owner: fx.approvedRead.repository.owner,
      repo: fx.approvedRead.repository.repo,
      operation: 'read',
      installationId: fx.approvedRead.repository.installationId,
    });
    expect(() =>
      grantStore.issueRunnerGrant({
        ...fx.approvedRead.issue,
        label: 'repo-1289-readonly-push',
        runId: 'run-1289-readonly-push',
        repository: { ...fx.approvedRead.repository, operation: 'push' },
      }),
    ).toThrow(/push requires the edit profile/);

    const readMint = await mint.mintForGrant(readIssued.grant);
    expect(readMint).toEqual({
      ok: true,
      token: fx.provider.token,
      expiresAt: new Date(now + 3_600_000).toISOString(),
      repositoryId: fx.provider.repositoryId,
      permissions: { contents: 'read' },
    });
    // Exactly one provider call: the App-JWT token creation restricted
    // via GitHub's supported `repositories` name selection — no
    // repository listing at all. (An unsupported field such as
    // `repository_names` would be ignored by GitHub and widen the
    // token to every installation repository; the mock models that,
    // and the exact-body assertion pins the supported field.)
    expect(ghCalls).toHaveLength(1);
    expect(ghCalls.every((call) => call.method !== 'GET')).toBe(true);
    expect(createCalls()).toHaveLength(1);
    expect(JSON.parse(createCalls()[0].body)).toEqual({
      repositories: [fx.approvedRead.repository.repo],
      permissions: { contents: 'read' },
    });
    // The provider call is JWT-authenticated (never a PAT) and the JWT
    // verifies against the secret-store key with the store's app id.
    for (const call of ghCalls) {
      expect(call.authorization.startsWith('Bearer eyJ')).toBe(true);
      expect(call.authorization).not.toContain(fx.provider.token);
    }
    const jwtParts = createCalls()[0].authorization.replace('Bearer ', '').split('.');
    expect(jwtParts).toHaveLength(3);
    expect(
      verifySignature(
        'RSA-SHA256',
        Buffer.from(`${jwtParts[0]}.${jwtParts[1]}`),
        publicKey,
        Buffer.from(jwtParts[2], 'base64url'),
      ),
    ).toBe(true);
    const jwtPayload = JSON.parse(Buffer.from(jwtParts[1], 'base64url').toString('utf8')) as {
      iss: string;
      iat: number;
      exp: number;
    };
    expect(jwtPayload.iss).toBe(appIdSentinel);
    expect(jwtPayload.exp - jwtPayload.iat).toBe(600);

    // Wrong repository, wrong installation, and a push request on the
    // readonly/read grant all deny with no token and no provider call.
    const callsBeforeDenials = ghCalls.length;
    expect(
      await mint.mintForGrant(readIssued.grant, {
        owner: fx.wrongRepository.owner,
        repo: fx.wrongRepository.repo,
      }),
    ).toEqual({ ok: false, reason: 'repository_mismatch' });
    expect(
      await mint.mintForGrant(readIssued.grant, { installationId: '654321' }),
    ).toEqual({ ok: false, reason: 'installation_mismatch' });
    expect(await mint.mintForGrant(readIssued.grant, { operation: 'push' })).toEqual({
      ok: false,
      reason: 'operation_not_approved',
    });
    expect(ghCalls).toHaveLength(callsBeforeDenials);

    // Missing signing material denies the same way: no provider call,
    // no fallback credential of any kind.
    const unkeyedMint = new GitHubRepositoryTokenService(
      new MemorySecretStore(),
      new HttpGitHubInstallationProvider(ghFetch),
      () => now,
    );
    expect(await unkeyedMint.mintForGrant(readIssued.grant)).toEqual({
      ok: false,
      reason: 'signing_material_unavailable',
    });
    expect(ghCalls).toHaveLength(callsBeforeDenials);

    // Approved push: edit profile + push scope mints contents write —
    // and still exactly one repository, exactly one permission key.
    const pushIssued = grantStore.issueRunnerGrant({
      ...fx.approvedPush.issue,
      repository: fx.approvedPush.repository,
    });
    const pushMint = await mint.mintForGrant(pushIssued.grant);
    expect(pushMint.ok && pushMint.permissions).toEqual({ contents: 'write' });
    expect(JSON.parse(createCalls()[createCalls().length - 1].body)).toEqual({
      repositories: [fx.approvedPush.repository.repo],
      permissions: { contents: 'write' },
    });

    // Provider expiry is respected: an already-expired provider token
    // and a scope-widened provider response both deny, and the created
    // token is revoked at the provider before being dropped.
    const deletesBeforeDiscards = deleteCalls().length;
    providerMode = 'expired';
    const expiredMint = await mint.mintForGrant(readIssued.grant);
    expect(expiredMint).toEqual({ ok: false, reason: 'provider_token_expired' });
    providerMode = 'wide';
    const wideMint = await mint.mintForGrant(readIssued.grant);
    expect(wideMint).toEqual({ ok: false, reason: 'provider_scope_mismatch' });
    providerMode = 'ok';
    expect(deleteCalls()).toHaveLength(deletesBeforeDiscards + 2);
    expect(deleteCalls()[deletesBeforeDiscards].url.endsWith('/installation/token')).toBe(true);
    expect(deleteCalls()[deletesBeforeDiscards].authorization).toBe(
      `Bearer ${fx.provider.expiredToken}`,
    );
    expect(deleteCalls()[deletesBeforeDiscards + 1].authorization).toBe(
      `Bearer ${fx.provider.token}`,
    );
    expect(JSON.stringify([expiredMint, wideMint])).not.toContain(fx.provider.token);
    expect(JSON.stringify([expiredMint, wideMint])).not.toContain(fx.provider.expiredToken);

    // The grant bearer authenticates with its repository scope intact
    // through MCP, and a repository token never enters MCP/audit rows.
    await postMcp(server, initializeBody(21), {
      authorization: `Bearer ${readIssued.token}`,
      [AGENT_DECK_WORKSPACE_HEADER]: fx.approvedRead.issue.workspaceRoot,
    });
    expect(established).toHaveLength(1);
    expect(grantStore.authenticateToken(readIssued.token)).toMatchObject({
      repositoryScope: readIssued.grant.repositoryScope,
    });

    // Renewal before expiry rotates the bearer, preserves the scope,
    // and re-mints; past expiry renewal and minting both refuse.
    now += 240_000;
    const renewed = grantStore.renewGrant(readIssued.grant.id, fx.approvedRead.issue.issuer);
    expect(renewed.ok).toBe(true);
    if (renewed.ok) {
      expect(renewed.grant.repositoryScope).toEqual(readIssued.grant.repositoryScope);
      expect(grantStore.authenticateToken(readIssued.token)).toBeNull();
      const renewedMint = await mint.mintForGrant(renewed.grant);
      expect(renewedMint.ok).toBe(true);
    }
    now += 360_000;
    expect(grantStore.renewGrant(readIssued.grant.id, fx.approvedRead.issue.issuer)).toEqual({
      ok: false,
      reason: 'expired',
    });
    const callsBeforeExpiredMint = ghCalls.length;
    expect(
      await mint.mintForGrant({ ...readIssued.grant, expiresAt: new Date(now - 1000).toISOString() }),
    ).toEqual({ ok: false, reason: 'grant_expired' });
    expect(ghCalls).toHaveLength(callsBeforeExpiredMint);

    // Revocation invalidates issued access immediately: authentication,
    // minting, and MCP initialize all refuse — and the already-issued
    // repository credential is revoked at the provider itself
    // (`DELETE /installation/token` with the issued token), not merely
    // blocked from re-minting. A repeat revoke is a provider-free no-op.
    //
    // The revoke is driven by a fresh service instance over the same
    // configured secret store — a simulated VPS process restart. It
    // still finds and revokes the credential minted by its predecessor
    // because the revocable reference was persisted in the secret
    // store at mint time, not held only in the old process's memory.
    const restartedMint = new GitHubRepositoryTokenService(
      secretStore,
      new HttpGitHubInstallationProvider(ghFetch),
      () => now,
    );
    expect(grantStore.revokeGrant(pushIssued.grant.id)).toBe(true);
    expect(grantStore.authenticateToken(pushIssued.token)).toBeNull();
    const deletesBeforeRevoke = deleteCalls().length;
    expect(await restartedMint.revokeForGrant(pushIssued.grant.id)).toBe(true);
    expect(deleteCalls()).toHaveLength(deletesBeforeRevoke + 1);
    expect(deleteCalls()[deleteCalls().length - 1].url.endsWith('/installation/token')).toBe(true);
    expect(deleteCalls()[deleteCalls().length - 1].authorization).toBe(
      `Bearer ${fx.provider.token}`,
    );
    // The pre-restart instance shares the persisted registry: the
    // revocation is not repeated, and a repeat revoke is a no-op.
    expect(await mint.revokeForGrant(pushIssued.grant.id)).toBe(false);
    expect(await restartedMint.revokeForGrant(pushIssued.grant.id)).toBe(false);
    expect(deleteCalls()).toHaveLength(deletesBeforeRevoke + 1);
    const callsBeforeRevokedMint = ghCalls.length;
    expect(await mint.mintForGrant(grantStore.getGrant(pushIssued.grant.id)!)).toEqual({
      ok: false,
      reason: 'grant_revoked',
    });
    expect(ghCalls).toHaveLength(callsBeforeRevokedMint);
    const afterRevoke = await postMcp(server, initializeBody(22), {
      authorization: `Bearer ${pushIssued.token}`,
      [AGENT_DECK_WORKSPACE_HEADER]: fx.approvedPush.issue.workspaceRoot,
    });
    expect(afterRevoke.status).toBe(401);
    expect(JSON.stringify(afterRevoke.body)).not.toContain(fx.provider.token);
    expect(established).toHaveLength(1);

    // Failed renewal cleanup is atomic and retryable: when revoking
    // the superseded token fails, the renewal denies without handing
    // out the new token (which is revoked at the provider), the old
    // credential's reference is preserved — including across a
    // restart — and a later revoke retries and completes it. The
    // grant never ends up with a second live credential it cannot
    // revoke, nor loses track of the first.
    const trackedIssued = grantStore.issueRunnerGrant({
      ...fx.approvedRead.issue,
      label: 'repo-1289-renew-cleanup',
      runId: 'run-1289-renew-cleanup',
      repository: fx.approvedRead.repository,
    });
    mintedToken = 'gho_renew_old_token';
    const trackedMint = await mint.mintForGrant(trackedIssued.grant);
    expect(trackedMint.ok).toBe(true);
    mintedToken = 'gho_renew_new_token';
    failRevokeForToken = 'gho_renew_old_token';
    const failedRenewalMint = await mint.mintForGrant(trackedIssued.grant);
    expect(failedRenewalMint).toEqual({ ok: false, reason: 'provider_denied' });
    expect(JSON.stringify(failedRenewalMint)).not.toContain('gho_renew_new_token');
    const deletesFor = (token: string) =>
      deleteCalls().filter((call) => call.authorization === `Bearer ${token}`);
    // The replacement was revoked exactly once and never handed out;
    // the superseded token's failed revocation was attempted once.
    expect(deletesFor('gho_renew_new_token')).toHaveLength(1);
    expect(deletesFor('gho_renew_old_token')).toHaveLength(1);
    // After a simulated restart the preserved reference is still
    // there: revoke retries it (still failing → false, entry kept)…
    const restartedTrackedMint = new GitHubRepositoryTokenService(
      secretStore,
      new HttpGitHubInstallationProvider(ghFetch),
      () => now,
    );
    expect(await restartedTrackedMint.revokeForGrant(trackedIssued.grant.id)).toBe(false);
    expect(deletesFor('gho_renew_old_token')).toHaveLength(2);
    // …and once the provider recovers, the retry revokes it for real.
    failRevokeForToken = null;
    expect(await restartedTrackedMint.revokeForGrant(trackedIssued.grant.id)).toBe(true);
    expect(deletesFor('gho_renew_old_token')).toHaveLength(3);
    expect(deletesFor('gho_renew_new_token')).toHaveLength(1);
    mintedToken = fx.provider.token;

    // A secret-store write failure is fail-closed: when the
    // issued-token registry cannot be persisted, the created token is
    // revoked at the provider and the mint denies — it is never handed
    // out as an unrecoverable credential (a restart would lose the
    // only revocation reference). The issuance path, which retains
    // after minting via rememberIssuedToken, denies the same way.
    const failingStore: SecretStore = {
      get: (account) => secretStore.get(account),
      set: async (account, value) => {
        if (account.includes('issued-token')) {
          throw new Error('registry write failed');
        }
        await secretStore.set(account, value);
      },
      delete: (account) => secretStore.delete(account),
      has: (account) => secretStore.has(account),
    };
    const failingMint = new GitHubRepositoryTokenService(
      failingStore,
      new HttpGitHubInstallationProvider(ghFetch),
      () => now,
    );
    const persistIssued = grantStore.issueRunnerGrant({
      ...fx.approvedRead.issue,
      label: 'repo-1289-persist-failure',
      runId: 'run-1289-persist-failure',
      repository: fx.approvedRead.repository,
    });
    mintedToken = 'persist-denied-sentinel';
    const persistDeniedMint = await failingMint.mintForGrant(persistIssued.grant);
    expect(persistDeniedMint).toEqual({ ok: false, reason: 'provider_denied' });
    expect(JSON.stringify(persistDeniedMint)).not.toContain('persist-denied-sentinel');
    expect(deletesFor('persist-denied-sentinel')).toHaveLength(1);
    mintedToken = 'persist-remember-sentinel';
    const issuanceMint = await failingMint.mintForScope({
      scope: persistIssued.grant.repositoryScope,
      profile: 'readonly',
    });
    expect(issuanceMint.ok).toBe(true);
    if (issuanceMint.ok) {
      expect(
        await failingMint.rememberIssuedToken(
          persistIssued.grant.id,
          issuanceMint.token,
          issuanceMint.expiresAt,
        ),
      ).toBe(false);
    }
    expect(deletesFor('persist-remember-sentinel')).toHaveLength(1);
    mintedToken = fx.provider.token;

    // Boundary assertions: no signing key, no repository token, and no
    // grant secret appears in audit rows, logs, or MCP responses.
    const serializedAudit = JSON.stringify(auditStore.list({ limit: 50 }));
    const serializedLogs = logLines.join('\n');
    for (const secret of [
      fx.provider.token,
      fx.provider.expiredToken,
      'gho_renew_old_token',
      'gho_renew_new_token',
      privateKeyPem,
      readIssued.token,
      pushIssued.token,
      parseGrantToken(readIssued.token)!.secret,
    ]) {
      expect(serializedAudit).not.toContain(secret);
      expect(serializedLogs).not.toContain(secret);
    }
    expect(JSON.stringify(readIssued.grant)).not.toContain(fx.provider.token);
    expect(JSON.stringify(pushIssued.grant)).not.toContain(privateKeyPem);
    for (const secret of [
      'persist-denied-sentinel',
      'persist-remember-sentinel',
      persistIssued.token,
    ]) {
      expect(serializedAudit).not.toContain(secret);
      expect(serializedLogs).not.toContain(secret);
    }
    expect(JSON.stringify(persistIssued.grant)).not.toContain('persist-denied-sentinel');
    expect(JSON.stringify(persistIssued.grant)).not.toContain('persist-remember-sentinel');
    expect(JSON.stringify(trackedIssued.grant)).not.toContain('gho_renew_old_token');
    expect(JSON.stringify(trackedIssued.grant)).not.toContain('gho_renew_new_token');
  });
});
