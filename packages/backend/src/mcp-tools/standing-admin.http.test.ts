/**
 * NOT-703: standing deck-admin for loopback launch sessions.
 *
 * A launch MCP session presenting the box's admin secret in
 * `x-agent-deck-standing-admin` gets standing `agent-admin` mode for its
 * whole lifetime: no `request_admin_elevation`, no dashboard approval, and
 * no 30-minute lease lapse. Wrong/empty secrets, and
 * grant sessions stay `normal`, and `switch_deck` still needs approval.
 *
 * Runs against the real MCP server + HTTP policy layer (strict SKIP flags off).
 */
import Database from 'better-sqlite3';
import Fastify from 'fastify';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  AGENT_DECK_DECK_ID_HEADER,
  AGENT_DECK_STANDING_ADMIN_HEADER,
  AGENT_DECK_WORKSPACE_HEADER,
  buildAgentDeckEntry,
  generateId,
} from '@agent-deck/shared';

import { AuditStore } from '../audit/store';
import { ClientGrantStore } from '../auth/client-grants';
import { MCP_REQUIRE_BEARER_ENV_VAR, type AgentDeckMCPServer } from '../mcp-server';
import { DatabaseManager } from '../models/database';
import { LiveDisplayRegistry } from '../scope/live-display-registry';
import { registerAgentRunRoutes } from '../routes/agent-runs';
import { registerCredentialRoutes } from '../routes/credentials';
import { registerDeckRoutes } from '../routes/decks';
import { registerPlaybookRoutes } from '../routes/playbooks';
import { registerScopeRoutes } from '../routes/scope';
import { registerServiceRoutes } from '../routes/services';
import { registerTrustedSessionRoutes } from '../routes/trusted-session';
import type { ServiceManager } from '../services/service-manager';
import { registerHttpPolicyHook } from '../trusted-session/policy-hook';
import { TrustedSessionStore } from '../trusted-session/store';
import {
  callToolMcpResult,
  initializePayload,
  openSession,
  postInitialize,
  startMcpServer,
} from './test-harness';

/** Isolated admin secret for this file (env-backed, never the real box secret). */
const ADMIN_SECRET = 'not703-standing-admin-test-secret-0123456789abcdef';

describe('MCP standing deck-admin (NOT-703)', () => {
  const servers: Array<Awaited<ReturnType<typeof Fastify>>> = [];
  const grantDbs: Database.Database[] = [];
  const tmpDirs: string[] = [];
  let mcpServer: AgentDeckMCPServer | undefined;
  const savedEnv: Record<string, string | undefined> = {};
  const envKeys = [
    'AGENT_DECK_MCP_SKIP_DECK_HEADER',
    'AGENT_DECK_MCP_SKIP_ADMIN_CHECK',
    'AGENT_DECK_STUB_SYNC',
    'AGENT_DECK_WORKSPACE',
    'AGENT_DECK_ADMIN_SECRET',
    MCP_REQUIRE_BEARER_ENV_VAR,
  ];

  function makeDir(prefix: string): string {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    tmpDirs.push(dir);
    return dir;
  }

  beforeEach(() => {
    for (const key of envKeys) {
      savedEnv[key] = process.env[key];
    }
    process.env.AGENT_DECK_MCP_SKIP_DECK_HEADER = '0';
    process.env.AGENT_DECK_MCP_SKIP_ADMIN_CHECK = '0';
    process.env.AGENT_DECK_STUB_SYNC = 'off';
    process.env.AGENT_DECK_ADMIN_SECRET = ADMIN_SECRET;
    delete process.env.AGENT_DECK_WORKSPACE;
    delete process.env[MCP_REQUIRE_BEARER_ENV_VAR];
  });

  afterEach(async () => {
    if (mcpServer) {
      await mcpServer.stop();
      mcpServer = undefined;
    }
    while (servers.length) {
      await servers.pop()?.close();
    }
    while (grantDbs.length) {
      grantDbs.pop()?.close();
    }
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
    for (const dir of tmpDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  async function setup() {
    const db = new DatabaseManager(':memory:');
    const deckA = await db.createDeck({ name: 'alpha' });
    const deckB = await db.createDeck({ name: 'beta' });

    const serviceOnA = await db.createService({
      name: 'svc-a',
      type: 'mcp',
      url: 'http://127.0.0.1:9/mcp-a',
    });
    const serviceOnB = await db.createService({
      name: 'svc-b',
      type: 'mcp',
      url: 'http://127.0.0.1:9/mcp-b',
    });
    await db.addServiceToDeck({ deckId: deckA.id, serviceId: serviceOnA.id, position: 0 });
    await db.addServiceToDeck({ deckId: deckB.id, serviceId: serviceOnB.id, position: 0 });

    const store = new TrustedSessionStore(db.getSqliteDatabase());
    const audit = new AuditStore(db.getSqliteDatabase());
    const home = makeDir('ad-standing-admin-home-');
    const grantDb = new Database(':memory:');
    grantDbs.push(grantDb);
    const grantStore = new ClientGrantStore(grantDb);

    const fastify = Fastify();
    fastify.decorate('db', db);
    fastify.decorate('trustedSessionStore', store);
    fastify.decorate('auditStore', audit);
    fastify.decorate('grantStore', grantStore);
    fastify.decorate('serviceManager', {
      discoverServiceTools: async () => [{ name: 'ping', description: 'Ping' }],
      callServiceTool: async () => ({ success: true, result: { ok: true } }),
      getAllServices: async () => [serviceOnA, serviceOnB],
      getService: async (id: string) =>
        id === serviceOnA.id ? serviceOnA : id === serviceOnB.id ? serviceOnB : null,
      updateToolSettings: async (id: string) =>
        id === serviceOnA.id ? serviceOnA : null,
    } as unknown as ServiceManager);
    // Full-collection fixtures: one card per deck per type, so the happy
    // path can prove the whole collection is listed — not just the bound
    // deck's cards. Credential rows carry no secret values.
    const collectionCredentials = [
      { id: 'cred_alpha', label: 'Alpha key', envName: 'ALPHA_API_KEY' },
      { id: 'cred_beta', label: 'Beta key', envName: 'BETA_API_KEY' },
    ];
    const collectionPlaybooks = [
      { id: 'pb_alpha', title: 'Alpha runbook', body: '# alpha', triggers: ['alpha'] },
      { id: 'pb_beta', title: 'Beta runbook', body: '# beta', triggers: ['beta'] },
    ];
    fastify.decorate('credentialManager', {
      get: async (id: string) => ({ id, name: 'key', type: 'api_key' }),
      list: async () => collectionCredentials,
      listForDeck: async () => [],
      isCredentialOnDeck: async () => false,
      applySecretStatus: async (credentials: unknown[]) => credentials,
    });
    fastify.decorate('playbookManager', {
      getWithDependencies: async () => null,
      list: async () => collectionPlaybooks,
      listSummariesForDeck: async () => [],
      listForDeck: async () => [],
      isPlaybookOnDeck: async () => false,
      createWithDependencies: async () => ({
        id: generateId(),
        title: 'pb',
        body: 'body',
        triggers: ['t'],
      }),
      updateWithDependencies: async () => null,
      delete: async () => true,
    });
    fastify.decorate('patchManager', {
      listOpenPatchSummaries: async () => [],
      snapshotVersion: async () => {},
    });
    fastify.decorate('broadcastServiceUpdate', () => {});
    fastify.decorate('storeWriter', { writeDeck: async () => {} });
    fastify.decorate('liveDisplayRegistry', new LiveDisplayRegistry());

    registerHttpPolicyHook(fastify);
    await fastify.register(registerServiceRoutes, { prefix: '/api/services' });
    await fastify.register(registerPlaybookRoutes, { prefix: '/api/playbooks' });
    await fastify.register(registerCredentialRoutes, { prefix: '/api/credentials' });
    await fastify.register(registerDeckRoutes, {
      prefix: '/api/decks',
      storeWriter: { writeDeck: async () => {} },
    });
    await fastify.register(registerTrustedSessionRoutes, { prefix: '/api/trusted-session' });
    await fastify.register(registerScopeRoutes, { prefix: '/api/scope' });
    await fastify.register(registerAgentRunRoutes, { prefix: '/api' });
    await fastify.listen({ port: 0, host: '127.0.0.1' });
    servers.push(fastify);
    const address = fastify.server.address();
    const backendPort =
      typeof address === 'object' && address && 'port' in address ? address.port : 0;
    const backendUrl = `http://127.0.0.1:${backendPort}`;

    const started = await startMcpServer(backendUrl, 'standard', {
      homeDir: home,
      grantStore,
      auditStore: audit,
      trustedSessionStore: store,
    });
    mcpServer = started.server;

    return {
      backendUrl,
      port: started.port,
      db,
      store,
      audit,
      home,
      deckA,
      deckB,
      grantStore,
    };
  }

  type Ctx = Awaited<ReturnType<typeof setup>>;
  type Session = { id: string; headers: Record<string, string> };

  function launchHeaders(deckId: string, extra?: Record<string, string>): Record<string, string> {
    return { [AGENT_DECK_DECK_ID_HEADER]: deckId, ...extra };
  }

  function standingHeaders(deckId: string, extra?: Record<string, string>): Record<string, string> {
    return launchHeaders(deckId, { [AGENT_DECK_STANDING_ADMIN_HEADER]: ADMIN_SECRET, ...extra });
  }

  let rpcId = 1000;
  async function open(ctx: Ctx, headers: Record<string, string>): Promise<Session> {
    rpcId += 1;
    return { id: await openSession(ctx.port, rpcId, headers), headers };
  }

  async function call(ctx: Ctx, session: Session, name: string, args: unknown) {
    rpcId += 1;
    return callToolMcpResult(ctx.port, session.id, name, args, rpcId, session.headers);
  }

  function runtimeMode(ctx: Ctx, mcpSessionId: string): string | null {
    return ctx.store.findActiveRuntimeSessionByMcpSessionId(mcpSessionId)?.mode ?? null;
  }

  function runtimeSessionId(ctx: Ctx, mcpSessionId: string): string | null {
    return ctx.store.findActiveRuntimeSessionByMcpSessionId(mcpSessionId)?.sessionId ?? null;
  }

  it('correct secret: list_collection and full get_decks succeed with no elevation', async () => {
    const ctx = await setup();
    const session = await open(ctx, standingHeaders(ctx.deckA.id));

    expect(runtimeMode(ctx, session.id)).toBe('agent-admin');
    const sessionRowId = runtimeSessionId(ctx, session.id);
    expect(sessionRowId).toBeTruthy();
    expect(ctx.store.isSessionStandingAdmin(sessionRowId!)).toBe(true);
    expect(ctx.store.listPendingAdminChallenges()).toEqual([]);

    // The unfiltered call reads the full collection — every segment, both
    // decks' cards — with no elevation request.
    const collection = await call(ctx, session, 'list_collection', {});
    expect(collection.isError, JSON.stringify(collection.data)).toBe(false);
    expect(JSON.stringify(collection.data)).not.toContain('ADMIN_REQUIRED');
    const segments = collection.data as {
      services?: Array<{ id: string; name: string }>;
      credentials?: Array<{ id: string }>;
      playbooks?: Array<{ id: string }>;
    };
    expect(segments.services?.map((service) => service.name).sort()).toEqual([
      'svc-a',
      'svc-b',
    ]);
    expect(segments.credentials?.map((credential) => credential.id).sort()).toEqual(
      ['cred_alpha', 'cred_beta'].sort(),
    );
    expect(segments.playbooks?.map((playbook) => playbook.id).sort()).toEqual(
      ['pb_alpha', 'pb_beta'].sort(),
    );

    const decks = await call(ctx, session, 'get_decks', {});
    expect(decks.isError, JSON.stringify(decks.data)).toBe(false);
    const listed = decks.data as Array<{ id: string }>;
    expect(listed.length).toBeGreaterThan(1);
    expect(listed.map((deck) => deck.id).sort()).toEqual(
      [ctx.deckA.id, ctx.deckB.id].sort(),
    );

    // Standing admin grants agent-admin, not dashboard: the dashboard-only
    // mutation tools are unchanged.
    const dashboardOnly = await call(ctx, session, 'update_playbook', {
      playbook_id: 'pb-does-not-exist',
    });
    expect(dashboardOnly.isError).toBe(true);
    expect(dashboardOnly.data).toMatchObject({ error_code: 'DASHBOARD_REQUIRED' });
  });

  it('dashboard-approved elevation unlocks the same unfiltered list_collection', async () => {
    const ctx = await setup();
    // NOT-1439: a bearer-free connection now proves the admin secret (and
    // is standing admin); exit_admin_mode reaches the normal session the
    // approval path then elevates.
    const session = await open(ctx, standingHeaders(ctx.deckA.id));
    const exited = await call(ctx, session, 'exit_admin_mode', {});
    expect(exited.isError, JSON.stringify(exited.data)).toBe(false);
    expect(runtimeMode(ctx, session.id)).toBe('normal');

    const denied = await call(ctx, session, 'list_collection', {});
    expect(denied.isError).toBe(true);
    expect(denied.data).toMatchObject({ error_code: 'ADMIN_REQUIRED' });

    // Collection reads are gated on agent-admin mode — not on the standing
    // flag — so a dashboard-approved elevation qualifies too.
    const sessionRowId = runtimeSessionId(ctx, session.id);
    expect(sessionRowId).toBeTruthy();
    expect(ctx.store.elevateSessionToAdmin(sessionRowId!)).not.toBeNull();
    expect(ctx.store.isSessionStandingAdmin(sessionRowId!)).toBe(false);

    const collection = await call(ctx, session, 'list_collection', {});
    expect(collection.isError, JSON.stringify(collection.data)).toBe(false);
    const segments = collection.data as {
      services?: Array<{ id: string }>;
      credentials?: Array<{ id: string }>;
      playbooks?: Array<{ id: string }>;
    };
    expect(segments.services).toHaveLength(2);
    expect(segments.credentials).toHaveLength(2);
    expect(segments.playbooks).toHaveLength(2);
  });

  it('wrong secret: initialize is refused 401 with no session (NOT-1439)', async () => {
    const ctx = await setup();
    rpcId += 1;
    const init = await postInitialize(ctx.port, rpcId, 'vitest', {
      [AGENT_DECK_DECK_ID_HEADER]: ctx.deckA.id,
      [AGENT_DECK_STANDING_ADMIN_HEADER]: 'wrong-secret-value-that-does-not-match-00',
    });
    expect(init.status).toBe(401);
    expect(init.headers.get('www-authenticate')).toBe('Bearer');
    expect(init.headers.get('mcp-session-id')).toBeNull();
    await expect(init.json()).resolves.toMatchObject({
      error: {
        code: -32001,
        message: 'GRANT_REQUIRED: connect with the admin secret (run `agent-deck setup`) or with a key',
      },
    });
    expect(ctx.store.findActiveRuntimeSessionByMcpSessionId('no-session-created')).toBeNull();
  });

  it('empty secret: initialize is refused 401 with no session (NOT-1439)', async () => {
    const ctx = await setup();
    rpcId += 1;
    const init = await postInitialize(ctx.port, rpcId, 'vitest', {
      [AGENT_DECK_DECK_ID_HEADER]: ctx.deckA.id,
      [AGENT_DECK_STANDING_ADMIN_HEADER]: '',
    });
    expect(init.status).toBe(401);
    expect(init.headers.get('mcp-session-id')).toBeNull();
    await init.json();
  });

  it('grant session: header is ignored, list_collection answers ADMIN_REQUIRED, session stays normal', async () => {
    process.env[MCP_REQUIRE_BEARER_ENV_VAR] = '1';
    const ctx = await setup();
    const issued = ctx.grantStore.issueGrant({
      label: 'standing-probe',
      defaultDeck: ctx.deckA.id,
      allowedDecks: [ctx.deckA.id, ctx.deckB.id],
    });
    const auth = {
      authorization: `Bearer ${issued.token}`,
      [AGENT_DECK_STANDING_ADMIN_HEADER]: ADMIN_SECRET,
    };
    const session = await open(ctx, auth);

    expect(runtimeMode(ctx, session.id)).toBe('normal');
    const collection = await call(ctx, session, 'list_collection', {});
    expect(collection.isError).toBe(true);
    expect(collection.data).toMatchObject({ error_code: 'ADMIN_REQUIRED' });
  });

  it('switch_deck from a standing-admin session still pends approval and keeps the deck', async () => {
    const ctx = await setup();
    const session = await open(ctx, standingHeaders(ctx.deckA.id));
    expect(runtimeMode(ctx, session.id)).toBe('agent-admin');

    const requested = await call(ctx, session, 'switch_deck', { target: 'beta' });
    expect(requested.isError, JSON.stringify(requested.data)).toBe(false);
    expect(requested.data).toMatchObject({
      status: 'pending',
      currentDeckName: 'alpha',
      requestedDeckName: 'beta',
    });
    expect(requested.data).toMatchObject({
      presentation: { kind: 'deck_switch_request' },
    });
    expect(typeof requested.data.requestId).toBe('string');

    const bound = await call(ctx, session, 'get_bound_deck', {});
    expect(bound.isError).toBe(false);
    expect(bound.data.id).toBe(ctx.deckA.id);

    const pending = ctx.store.listPendingDeckSwitchRequests();
    expect(pending).toHaveLength(1);
    expect(pending[0].requestedDeckId).toBe(ctx.deckB.id);
  });

  it('standing admin survives lease lapse, and exit_admin_mode ends it', async () => {
    const ctx = await setup();
    const session = await open(ctx, standingHeaders(ctx.deckA.id));
    const sqlite = ctx.db.getSqliteDatabase();
    const lapseLease = () => {
      sqlite
        .prepare('UPDATE runtime_sessions SET admin_expires_at = ? WHERE mcp_session_id = ?')
        .run('2000-01-01T00:00:00.000Z', session.id);
    };

    // Past the 30-minute lease: touch-path and sweeper-path both keep admin,
    // and the unfiltered full-collection read keeps working.
    lapseLease();
    const afterTouch = await call(ctx, session, 'list_collection', {});
    expect(afterTouch.isError, JSON.stringify(afterTouch.data)).toBe(false);
    expect(afterTouch.data).toMatchObject({
      services: expect.any(Array),
      credentials: expect.any(Array),
      playbooks: expect.any(Array),
    });
    expect(runtimeMode(ctx, session.id)).toBe('agent-admin');

    lapseLease();
    ctx.store.expireStaleSessions();
    const afterSweep = await call(ctx, session, 'list_collection', {});
    expect(afterSweep.isError, JSON.stringify(afterSweep.data)).toBe(false);
    expect(afterSweep.data).toMatchObject({
      services: expect.any(Array),
      credentials: expect.any(Array),
      playbooks: expect.any(Array),
    });
    expect(runtimeMode(ctx, session.id)).toBe('agent-admin');

    const exited = await call(ctx, session, 'exit_admin_mode', {});
    expect(exited.isError, JSON.stringify(exited.data)).toBe(false);
    expect(runtimeMode(ctx, session.id)).toBe('normal');
    const sessionRowId = runtimeSessionId(ctx, session.id);
    expect(sessionRowId).toBeTruthy();
    expect(ctx.store.isSessionStandingAdmin(sessionRowId!)).toBe(false);

    const afterExit = await call(ctx, session, 'list_collection', {});
    expect(afterExit.isError).toBe(true);
    expect(afterExit.data).toMatchObject({ error_code: 'ADMIN_REQUIRED' });
  });

  it('NOT-1428: admin issue_key by deck name mints a key that binds only that deck and gets 403 on the other', async () => {
    const ctx = await setup();
    const admin = await open(ctx, standingHeaders(ctx.deckA.id));

    const issued = await call(ctx, admin, 'issue_key', {
      label: 'worker-alpha',
      decks: ['alpha'],
    });
    expect(issued.isError, JSON.stringify(issued.data)).toBe(false);
    const key = String(issued.data.key);
    expect(key).toMatch(/^adg_/);
    expect(issued.data).toMatchObject({
      label: 'worker-alpha',
      decks: [ctx.deckA.id],
    });
    expect(typeof issued.data.id).toBe('string');
    // Same audit event the owner API writes for an issuance (id only).
    expect(ctx.audit.list({ limit: 50 })).toContainEqual(
      expect.objectContaining({
        actor: 'owner',
        event: 'grant.created',
        targetId: issued.data.id,
        outcome: 'succeeded',
      }),
    );

    // A new connection with the key binds deck A...
    process.env[MCP_REQUIRE_BEARER_ENV_VAR] = '1';
    const authA = {
      authorization: `Bearer ${key}`,
      [AGENT_DECK_DECK_ID_HEADER]: ctx.deckA.id,
    };
    rpcId += 1;
    const initA = await postInitialize(ctx.port, rpcId, 'vitest', authA);
    expect(initA.status).toBe(200);
    await initA.json();
    const sessionA = initA.headers.get('mcp-session-id');
    expect(sessionA).toBeTruthy();
    rpcId += 1;
    const bound = await callToolMcpResult(ctx.port, sessionA!, 'get_bound_deck', {}, rpcId, authA);
    expect(bound.isError, JSON.stringify(bound.data)).toBe(false);
    expect(bound.data.id).toBe(ctx.deckA.id);

    // ...and the same key with deck B is denied 403 with no session.
    rpcId += 1;
    const initB = await postInitialize(ctx.port, rpcId, 'vitest', {
      authorization: `Bearer ${key}`,
      [AGENT_DECK_DECK_ID_HEADER]: ctx.deckB.id,
    });
    expect(initB.status).toBe(403);
    expect(initB.headers.get('mcp-session-id')).toBeNull();
    await initB.json();
  });

  it('NOT-1428: list_keys shows id, label and deck UUIDs (name input listed by UUID) and never a key value', async () => {
    const ctx = await setup();
    const admin = await open(ctx, standingHeaders(ctx.deckA.id));

    // A deck name carrying URL-significant characters must still resolve
    // through fetchDeck (the ref is URL-encoded into /api/decks/:id).
    const weirdDeck = await ctx.db.createDeck({ name: 'gamma/delta?x#y' });

    const issued = await call(ctx, admin, 'issue_key', {
      label: 'worker-beta',
      decks: ['beta', weirdDeck.name],
    });
    expect(issued.isError, JSON.stringify(issued.data)).toBe(false);

    const listed = await call(ctx, admin, 'list_keys', {});
    expect(listed.isError, JSON.stringify(listed.data)).toBe(false);
    const keys = listed.data.keys as Array<Record<string, unknown>>;
    expect(Array.isArray(keys)).toBe(true);
    const entry = keys.find((candidate) => candidate.id === issued.data.id);
    expect(entry).toMatchObject({
      label: 'worker-beta',
      decks: [ctx.deckB.id, weirdDeck.id],
      revoked: false,
    });
    expect(typeof entry?.createdAt).toBe('string');
    expect(JSON.stringify(listed.data)).not.toContain(String(issued.data.key));
  });

  it('NOT-1428: revoke_key ends the key at its next request and list_keys shows it revoked', async () => {
    const ctx = await setup();
    const admin = await open(ctx, standingHeaders(ctx.deckA.id));

    const issued = await call(ctx, admin, 'issue_key', {
      label: 'worker-revoke',
      decks: ['alpha'],
    });
    expect(issued.isError, JSON.stringify(issued.data)).toBe(false);
    const key = String(issued.data.key);

    process.env[MCP_REQUIRE_BEARER_ENV_VAR] = '1';
    const auth = {
      authorization: `Bearer ${key}`,
      [AGENT_DECK_DECK_ID_HEADER]: ctx.deckA.id,
    };
    rpcId += 1;
    const init = await postInitialize(ctx.port, rpcId, 'vitest', auth);
    expect(init.status).toBe(200);
    await init.json();
    const grantSessionId = init.headers.get('mcp-session-id');
    expect(grantSessionId).toBeTruthy();
    rpcId += 1;
    const bound = await callToolMcpResult(ctx.port, grantSessionId!, 'get_bound_deck', {}, rpcId, auth);
    expect(bound.isError, JSON.stringify(bound.data)).toBe(false);

    // The key's live runtime session row (parity with the HTTP revoke
    // route's revokeRuntimeSessionsByGrant second layer).
    const runtimeRowId = ctx.store.findActiveRuntimeSessionByMcpSessionId(grantSessionId!)?.sessionId;
    expect(runtimeRowId).toBeTruthy();
    expect(ctx.store.getRuntimeSessionRow(runtimeRowId!)?.revoked_at).toBeNull();

    process.env[MCP_REQUIRE_BEARER_ENV_VAR] = '0';
    const revoked = await call(ctx, admin, 'revoke_key', { id: issued.data.id });
    expect(revoked.isError, JSON.stringify(revoked.data)).toBe(false);
    expect(revoked.data).toMatchObject({
      id: issued.data.id,
      label: 'worker-revoke',
      revoked: true,
    });
    expect(revoked.data.sessionsRevoked).toBeGreaterThanOrEqual(1);
    expect(ctx.store.getRuntimeSessionRow(runtimeRowId!)?.revoked_at).toBeTruthy();
    expect(ctx.audit.list({ limit: 50 })).toContainEqual(
      expect.objectContaining({
        actor: 'owner',
        event: 'grant.revoked',
        targetId: issued.data.id,
        outcome: 'succeeded',
      }),
    );

    // The next request on the key's live session fails closed with 401.
    rpcId += 1;
    const after = await fetch(`http://127.0.0.1:${ctx.port}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'mcp-session-id': grantSessionId!,
        ...auth,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: rpcId,
        method: 'tools/list',
        params: {},
      }),
    });
    expect(after.status).toBe(401);
    await expect(after.json()).resolves.toMatchObject({
      error: { message: 'GRANT_REQUIRED' },
    });

    const listed = await call(ctx, admin, 'list_keys', {});
    expect(listed.isError, JSON.stringify(listed.data)).toBe(false);
    const keys = listed.data.keys as Array<Record<string, unknown>>;
    const entry = keys.find((candidate) => candidate.id === issued.data.id);
    expect(entry).toMatchObject({ revoked: true });
    expect(entry?.revokedAt).toBeTruthy();
  });

  it('NOT-1428: non-admin and key-connected sessions get ADMIN_REQUIRED from all three tools and change nothing', async () => {
    const ctx = await setup();
    const preExisting = ctx.grantStore.issueGrant({
      label: 'pre-existing',
      defaultDeck: ctx.deckA.id,
      allowedDecks: [ctx.deckA.id],
    });
    const idsBefore = ctx.grantStore.listGrants().map((grant) => grant.id);

    const attempts: Array<{ name: string; args: unknown }> = [
      { name: 'issue_key', args: { label: 'nope', decks: ['alpha'] } },
      { name: 'revoke_key', args: { id: preExisting.grant.id } },
      { name: 'list_keys', args: {} },
    ];

    // NOT-1439: bearer-free connections prove the admin secret; exit to normal.
    const normal = await open(ctx, standingHeaders(ctx.deckA.id));
    const exitedNormal = await call(ctx, normal, 'exit_admin_mode', {});
    expect(exitedNormal.isError, JSON.stringify(exitedNormal.data)).toBe(false);
    expect(runtimeMode(ctx, normal.id)).toBe('normal');
    for (const { name, args } of attempts) {
      const denied = await call(ctx, normal, name, args);
      expect(denied.isError, `${name}: ${JSON.stringify(denied.data)}`).toBe(true);
      expect(denied.data).toMatchObject({ error_code: 'ADMIN_REQUIRED' });
    }

    process.env[MCP_REQUIRE_BEARER_ENV_VAR] = '1';
    const auth = {
      authorization: `Bearer ${preExisting.token}`,
      [AGENT_DECK_DECK_ID_HEADER]: ctx.deckA.id,
    };
    rpcId += 1;
    const init = await postInitialize(ctx.port, rpcId, 'vitest', auth);
    expect(init.status).toBe(200);
    await init.json();
    const grantSessionId = init.headers.get('mcp-session-id');
    expect(grantSessionId).toBeTruthy();

    process.env[MCP_REQUIRE_BEARER_ENV_VAR] = '0';
    for (const { name, args } of attempts) {
      rpcId += 1;
      const denied = await callToolMcpResult(ctx.port, grantSessionId!, name, args, rpcId, auth);
      expect(denied.isError, `${name}: ${JSON.stringify(denied.data)}`).toBe(true);
      expect(denied.data).toMatchObject({ error_code: 'ADMIN_REQUIRED' });
    }

    expect(ctx.grantStore.listGrants().map((grant) => grant.id)).toEqual(idsBefore);
    expect(ctx.grantStore.getGrant(preExisting.grant.id)?.revokedAt).toBeNull();
  });

  it('the secret never appears in connect-deck or MCP responses', async () => {
    const ctx = await setup();

    const connect = await fetch(`${ctx.backendUrl}/api/trusted-session/mcp/connect-deck`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        authorization: `Bearer ${ADMIN_SECRET}`,
      },
      body: JSON.stringify({
        deckId: ctx.deckA.id,
        mcpSessionId: 'mcp-standing-leak-probe',
        standingAdminSecret: ADMIN_SECRET,
      }),
    });
    expect(connect.status).toBe(200);
    const connectText = await connect.text();
    expect(connectText).not.toContain(ADMIN_SECRET);
    expect(JSON.parse(connectText)).toMatchObject({
      success: true,
      data: { deckId: ctx.deckA.id, mode: 'agent-admin' },
    });

    rpcId += 1;
    const init = await postInitialize(ctx.port, rpcId, 'vitest', standingHeaders(ctx.deckA.id));
    expect(init.status).toBe(200);
    const initText = await init.text();
    expect(initText).not.toContain(ADMIN_SECRET);
    const sessionId = init.headers.get('mcp-session-id');
    expect(sessionId).toBeTruthy();

    const collection = await callToolMcpResult(
      ctx.port,
      sessionId!,
      'list_collection',
      {},
      rpcId + 1,
      standingHeaders(ctx.deckA.id),
    );
    expect(collection.isError, JSON.stringify(collection.data)).toBe(false);
    expect(JSON.stringify(collection.data)).not.toContain(ADMIN_SECRET);
  });
  it('NOT-1427: a connection built from a written entry is standing admin (admin-only tool, no elevation)', async () => {
    const ctx = await setup();
    // The entry `agent-deck setup` writes for a literal-header client:
    // build the connect headers straight from it, as the client would.
    const entry = buildAgentDeckEntry(
      'cursor',
      { host: '127.0.0.1', mcpPort: 1110 },
      { standingAdmin: { kind: 'literal', secret: ADMIN_SECRET } },
    );
    const writtenHeaders = entry.headers as Record<string, string>;
    expect(writtenHeaders[AGENT_DECK_STANDING_ADMIN_HEADER]).toBe(ADMIN_SECRET);

    const session = await open(ctx, {
      [AGENT_DECK_DECK_ID_HEADER]: ctx.deckA.id,
      ...writtenHeaders,
    });
    expect(runtimeMode(ctx, session.id)).toBe('agent-admin');
    const collection = await call(ctx, session, 'list_collection', {});
    expect(collection.isError, JSON.stringify(collection.data)).toBe(false);
    expect(ctx.store.listPendingAdminChallenges()).toEqual([]);
  });


  // NOT-1439: one table-driven proof list (10 rows). Raw fetch is used
  // deliberately: the shared harness helper injects the test admin
  // secret, which would hide the no-proof rows.
  type ProofRow = {
    label: string;
    kind:
      | 'no-proof-deck'
      | 'wrong-secret-deck'
      | 'no-proof-no-deck'
      | 'no-proof-folder-pin'
      | 'correct-secret-admin'
      | 'key-out-of-scope'
      | 'wrong-key'
      | 'key-plus-admin-secret'
      | 'stale-no-proof'
      | 'stale-correct-recovers';
  };

  it.each([
    { label: 'no key, no secret, naming deck A', kind: 'no-proof-deck' },
    { label: 'wrong admin secret, naming deck A', kind: 'wrong-secret-deck' },
    { label: 'no proof, no deck named (+ REQUIRE_BEARER refuses even the secret)', kind: 'no-proof-no-deck' },
    { label: 'no proof, folder pin would resolve deck A', kind: 'no-proof-folder-pin' },
    { label: 'correct admin secret, naming deck A', kind: 'correct-secret-admin' },
    { label: 'key listing A naming B', kind: 'key-out-of-scope' },
    { label: 'wrong key (byte-identical envelope)', kind: 'wrong-key' },
    { label: 'key plus correct admin secret', kind: 'key-plus-admin-secret' },
    { label: 'stale session id, no proof', kind: 'stale-no-proof' },
    { label: 'stale session id, correct admin secret recovers', kind: 'stale-correct-recovers' },
  ] as ProofRow[])('NOT-1439 proof table: $label', async ({ kind }) => {
    const ctx = await setup();
    const sessionCount = () =>
      (ctx.db.getSqliteDatabase().prepare('SELECT COUNT(*) AS n FROM runtime_sessions').get() as { n: number }).n;
    const rawInit = async (headers: Record<string, string>) => {
      rpcId += 1;
      return fetch(`http://127.0.0.1:${ctx.port}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
        body: JSON.stringify(initializePayload(rpcId)),
      });
    };
    const expectProof401 = async (response: Response) => {
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toBe('Bearer');
      expect(response.headers.get('mcp-session-id')).toBeNull();
      await expect(response.json()).resolves.toMatchObject({
        error: {
          code: -32001,
          message:
            'GRANT_REQUIRED: connect with the admin secret (run `agent-deck setup`) or with a key',
        },
        id: null,
      });
    };

    switch (kind) {
      case 'no-proof-deck': {
        const before = sessionCount();
        await expectProof401(await rawInit(launchHeaders(ctx.deckA.id)));
        expect(sessionCount()).toBe(before);
        break;
      }
      case 'wrong-secret-deck': {
        const before = sessionCount();
        await expectProof401(
          await rawInit(
            launchHeaders(ctx.deckA.id, {
              [AGENT_DECK_STANDING_ADMIN_HEADER]: 'wrong-secret-value-that-does-not-match-00',
            }),
          ),
        );
        expect(sessionCount()).toBe(before);
        break;
      }
      case 'no-proof-no-deck': {
        await expectProof401(await rawInit({}));
        process.env[MCP_REQUIRE_BEARER_ENV_VAR] = '1';
        const refused = await rawInit(standingHeaders(ctx.deckA.id));
        expect(refused.status).toBe(401);
        expect(refused.headers.get('mcp-session-id')).toBeNull();
        await expect(refused.json()).resolves.toMatchObject({
          error: { message: 'GRANT_REQUIRED' },
        });
        break;
      }
      case 'no-proof-folder-pin': {
        const workspace = makeDir('ad-not1439-pin-');
        fs.mkdirSync(path.join(workspace, '.agent-deck'), { recursive: true });
        fs.writeFileSync(
          path.join(workspace, '.agent-deck', 'use.json'),
          JSON.stringify({ version: 3, deckId: ctx.deckA.id, deckName: 'alpha' }),
        );
        const before = sessionCount();
        await expectProof401(await rawInit({ [AGENT_DECK_WORKSPACE_HEADER]: workspace }));
        expect(sessionCount()).toBe(before);
        break;
      }
      case 'correct-secret-admin': {
        const init = await rawInit(standingHeaders(ctx.deckA.id));
        expect(init.status).toBe(200);
        const sessionId = init.headers.get('mcp-session-id');
        expect(sessionId).toBeTruthy();
        await init.json();
        expect(runtimeMode(ctx, sessionId!)).toBe('agent-admin');
        const collection = await call(
          ctx,
          { id: sessionId!, headers: standingHeaders(ctx.deckA.id) },
          'list_collection',
          {},
        );
        expect(collection.isError, JSON.stringify(collection.data)).toBe(false);
        break;
      }
      case 'key-out-of-scope': {
        const issued = ctx.grantStore.issueGrant({
          label: 'proof-a',
          defaultDeck: ctx.deckA.id,
          allowedDecks: [ctx.deckA.id],
        });
        const before = sessionCount();
        const denied = await rawInit({
          authorization: `Bearer ${issued.token}`,
          [AGENT_DECK_DECK_ID_HEADER]: ctx.deckB.id,
        });
        expect(denied.status).toBe(403);
        expect(denied.headers.get('mcp-session-id')).toBeNull();
        await denied.json();
        expect(sessionCount()).toBe(before);
        break;
      }
      case 'wrong-key': {
        const noProof = await rawInit(launchHeaders(ctx.deckA.id));
        const noProofBody = (await noProof.json()) as Record<string, unknown>;
        const wrongKey = await rawInit({
          authorization: 'Bearer adg_wrong_wrong-secret-value-0123456789',
          [AGENT_DECK_DECK_ID_HEADER]: ctx.deckA.id,
        });
        expect(wrongKey.status).toBe(noProof.status);
        expect(wrongKey.headers.get('www-authenticate')).toBe(
          noProof.headers.get('www-authenticate'),
        );
        expect(wrongKey.headers.get('mcp-session-id')).toBeNull();
        const wrongKeyBody = (await wrongKey.json()) as {
          jsonrpc: string;
          error: { code: number; message: string };
          id: null;
        };
        const normalized = {
          ...(wrongKeyBody as unknown as Record<string, unknown>),
          error: { ...(wrongKeyBody.error), message: '<message>' },
        };
        const expected = {
          ...(noProofBody as Record<string, unknown>),
          error: {
            ...((noProofBody.error as Record<string, unknown>) ?? {}),
            message: '<message>',
          },
        };
        expect(normalized).toEqual(expected);
        break;
      }
      case 'key-plus-admin-secret': {
        const issued = ctx.grantStore.issueGrant({
          label: 'proof-key-admin',
          defaultDeck: ctx.deckA.id,
          allowedDecks: [ctx.deckA.id],
        });
        const headers = {
          authorization: `Bearer ${issued.token}`,
          [AGENT_DECK_STANDING_ADMIN_HEADER]: ADMIN_SECRET,
          [AGENT_DECK_DECK_ID_HEADER]: ctx.deckA.id,
        };
        const init = await rawInit(headers);
        expect(init.status).toBe(200);
        const sessionId = init.headers.get('mcp-session-id');
        expect(sessionId).toBeTruthy();
        await init.json();
        rpcId += 1;
        const collection = await callToolMcpResult(
          ctx.port,
          sessionId!,
          'list_collection',
          {},
          rpcId,
          headers,
        );
        expect(collection.isError).toBe(true);
        expect(collection.data).toMatchObject({ error_code: 'ADMIN_REQUIRED' });
        expect(runtimeMode(ctx, sessionId!)).toBe('normal');
        break;
      }
      case 'stale-no-proof':
      case 'stale-correct-recovers': {
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'mcp-session-id': 'stale-not1439-session',
          [AGENT_DECK_DECK_ID_HEADER]: ctx.deckA.id,
          ...(kind === 'stale-correct-recovers'
            ? { [AGENT_DECK_STANDING_ADMIN_HEADER]: ADMIN_SECRET }
            : {}),
        };
        rpcId += 1;
        const response = await fetch(`http://127.0.0.1:${ctx.port}/mcp`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ jsonrpc: '2.0', id: rpcId, method: 'tools/list', params: {} }),
        });
        if (kind === 'stale-no-proof') {
          await expectProof401(response);
        } else {
          expect(response.status).toBe(200);
          const body = (await response.json()) as { result?: { tools?: unknown[] } };
          expect(body.result?.tools?.length).toBeGreaterThan(0);
        }
        break;
      }
    }
  });
});
