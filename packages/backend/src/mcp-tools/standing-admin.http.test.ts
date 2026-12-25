/**
 * NOT-703: standing deck-admin for loopback launch sessions.
 *
 * A launch MCP session presenting the box's admin secret in
 * `x-agent-deck-standing-admin` gets standing `agent-admin` mode for its
 * whole lifetime: no elevation request, no dashboard approval, and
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
  listTools,
  MCP_ACCEPT,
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
    'AGENT_DECK_HOME',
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


  it('NOT-1441: tools/list offers no admin-elevation tools to an admin session or a key session', async () => {
    const ctx = await setup();
    const admin = await open(ctx, standingHeaders(ctx.deckA.id));
    rpcId += 1;
    const adminNames = (await listTools(ctx.port, admin.id, rpcId, admin.headers)).map(
      (tool) => tool.name,
    );
    expect(adminNames).not.toContain('request_admin_elevation');
    expect(adminNames).not.toContain('exit_admin_mode');

    const issued = ctx.grantStore.issueGrant({
      label: 'tools-list-absence',
      defaultDeck: ctx.deckA.id,
      allowedDecks: [ctx.deckA.id],
    });
    process.env[MCP_REQUIRE_BEARER_ENV_VAR] = '1';
    try {
      const auth = {
        authorization: `Bearer ${issued.token}`,
        [AGENT_DECK_DECK_ID_HEADER]: ctx.deckA.id,
      };
      rpcId += 1;
      const init = await postInitialize(ctx.port, rpcId, 'vitest', auth);
      expect(init.status).toBe(200);
      await init.json();
      const keySessionId = init.headers.get('mcp-session-id');
      expect(keySessionId).toBeTruthy();
      rpcId += 1;
      const keyNames = (await listTools(ctx.port, keySessionId!, rpcId, auth)).map(
        (tool) => tool.name,
      );
      expect(keyNames).not.toContain('request_admin_elevation');
      expect(keyNames).not.toContain('exit_admin_mode');
    } finally {
      process.env[MCP_REQUIRE_BEARER_ENV_VAR] = '0';
    }
  });

  it('wrong secret: initialize is refused 401 with no session (NOT-1439)', async () => {
    const ctx = await setup();
    rpcId += 1;
    const init = await postInitialize(ctx.port, rpcId, 'vitest', launchHeaders(ctx.deckA.id, {
      [AGENT_DECK_STANDING_ADMIN_HEADER]: 'wrong-secret-value-that-does-not-match-00',
    }));
    expect(init.status).toBe(401);
    expect(init.headers.get('mcp-session-id')).toBeNull();
    await init.json();
  });

  it('empty secret: initialize is refused 401 with no session (NOT-1439)', async () => {
    const ctx = await setup();
    rpcId += 1;
    const init = await postInitialize(ctx.port, rpcId, 'vitest', launchHeaders(ctx.deckA.id, {
      [AGENT_DECK_STANDING_ADMIN_HEADER]: '',
    }));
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

  it('standing admin survives lease lapse', async () => {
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

    const sessionRowId = runtimeSessionId(ctx, session.id);
    expect(sessionRowId).toBeTruthy();
    expect(ctx.store.downgradeSessionToNormal(sessionRowId!)?.mode).toBe('normal');
    expect(runtimeMode(ctx, session.id)).toBe('normal');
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

    // NOT-1439: the non-admin bearer-free session is a standing session
    // downgraded to normal in the store.
    const normal = await open(ctx, standingHeaders(ctx.deckA.id));
    const normalRowId = runtimeSessionId(ctx, normal.id);
    expect(normalRowId).toBeTruthy();
    ctx.store.downgradeSessionToNormal(normalRowId!);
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
        // NOT-1439: connect-deck requires the admin secret as a Bearer.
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
  });

  // NOT-1439: one table for the connection-proof rule — a connection that
  // shows neither a key nor the admin secret is refused (401, no session),
  // in every deck-resolution path; the admin secret makes an admin
  // session; a key makes a normal session on its decks only.
  it('NOT-1439: connection proof table (neither / admin secret / key / stale id)', async () => {
    const ctx = await setup();
    const runtimeRows = () =>
      (
        ctx.db
          .getSqliteDatabase()
          .prepare('SELECT COUNT(*) AS n FROM runtime_sessions')
          .get() as { n: number }
      ).n;
    let seq = 5000;
    const rawPost = async (payload: unknown, headers: Record<string, string>) => {
      seq += 1;
      return fetch(`http://127.0.0.1:${ctx.port}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: MCP_ACCEPT, ...headers },
        body: JSON.stringify(payload),
      });
    };
    const initPayload = () => ({
      jsonrpc: '2.0',
      id: seq + 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'vitest-not1439', version: '1.0.0' },
      },
    });
    const envelope = (body: unknown) => {
      const parsed = body as { jsonrpc?: string; error?: { code?: number; message?: string }; id?: unknown };
      return { ...parsed, error: { ...parsed.error, message: '' } };
    };
    const grantA = ctx.grantStore.issueGrant({
      label: 'not1439-key',
      defaultDeck: ctx.deckA.id,
      allowedDecks: [ctx.deckA.id],
    });
    const pinWorkspace = makeDir('ad-not1439-pin-');
    fs.mkdirSync(path.join(pinWorkspace, '.agent-deck'), { recursive: true });
    fs.writeFileSync(
      path.join(pinWorkspace, '.agent-deck', 'use.json'),
      JSON.stringify({ version: 3, deckId: ctx.deckA.id, deckName: 'alpha' }),
    );

    // Row 0 (envelope oracle): a bad key's uniform 401.
    const badKey = await rawPost(initPayload(), { authorization: 'Bearer adg_nope_wrong' });
    expect(badKey.status).toBe(401);
    const badKeyBody = await badKey.json();
    expect(badKey.headers.get('www-authenticate')).toBe('Bearer');

    type Row = {
      name: string;
      run: () => Promise<void>;
    };
    const expectNoProof401 = async (response: Response) => {
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toBe('Bearer');
      expect(response.headers.get('mcp-session-id')).toBeNull();
      const body = await response.json();
      // Byte-identical to the bad-key envelope apart from the message text.
      expect(envelope(body)).toEqual(envelope(badKeyBody));
      expect(String((body as { error: { message: string } }).error.message)).toContain('agent-deck setup');
      expect(String((body as { error: { message: string } }).error.message)).toContain('key');
    };
    const rows: Row[] = [
      {
        name: 'no key + no admin secret, deck A header -> 401, no session row',
        run: async () => {
          const before = runtimeRows();
          await expectNoProof401(
            await rawPost(initPayload(), { [AGENT_DECK_DECK_ID_HEADER]: ctx.deckA.id }),
          );
          expect(runtimeRows()).toBe(before);
        },
      },
      {
        name: 'no key + wrong admin secret, deck A header -> 401, no session row',
        run: async () => {
          const before = runtimeRows();
          await expectNoProof401(
            await rawPost(initPayload(), {
              [AGENT_DECK_DECK_ID_HEADER]: ctx.deckA.id,
              [AGENT_DECK_STANDING_ADMIN_HEADER]: 'wrong-secret-value-that-does-not-match-00',
            }),
          );
          expect(runtimeRows()).toBe(before);
        },
      },
      {
        name: 'no key + no admin secret, folder pin / headerless / default deck would resolve -> 401',
        run: async () => {
          const before = runtimeRows();
          await expectNoProof401(
            await rawPost(initPayload(), { [AGENT_DECK_WORKSPACE_HEADER]: pinWorkspace }),
          );
          expect(runtimeRows()).toBe(before);
          // No deck named at all: still 401, still nothing stored.
          await expectNoProof401(await rawPost(initPayload(), {}));
          expect(runtimeRows()).toBe(before);
          // A default deck would resolve one (NOT-600 file in the isolated
          // home): still 401, still nothing stored.
          const savedHome = process.env.AGENT_DECK_HOME;
          process.env.AGENT_DECK_HOME = ctx.home;
          fs.writeFileSync(
            path.join(ctx.home, 'default-deck.json'),
            JSON.stringify({
              version: 1,
              deckId: ctx.deckA.id,
              deckName: ctx.deckA.name,
              updatedAt: new Date().toISOString(),
            }),
          );
          try {
            await expectNoProof401(await rawPost(initPayload(), {}));
            expect(runtimeRows()).toBe(before);
          } finally {
            fs.rmSync(path.join(ctx.home, 'default-deck.json'), { force: true });
            if (savedHome === undefined) {
              delete process.env.AGENT_DECK_HOME;
            } else {
              process.env.AGENT_DECK_HOME = savedHome;
            }
          }
        },
      },
      {
        name: 'no key + correct admin secret, deck A -> admin session, admin-only tool works',
        run: async () => {
          const init = await rawPost(initPayload(), {
            [AGENT_DECK_DECK_ID_HEADER]: ctx.deckA.id,
            [AGENT_DECK_STANDING_ADMIN_HEADER]: ADMIN_SECRET,
          });
          expect(init.status).toBe(200);
          await init.json();
          const sessionId = init.headers.get('mcp-session-id');
          expect(sessionId).toBeTruthy();
          expect(runtimeMode(ctx, sessionId!)).toBe('agent-admin');
          const collection = await callToolMcpResult(
            ctx.port,
            sessionId!,
            'list_collection',
            {},
            (seq += 1),
            {
              [AGENT_DECK_DECK_ID_HEADER]: ctx.deckA.id,
              [AGENT_DECK_STANDING_ADMIN_HEADER]: ADMIN_SECRET,
            },
          );
          expect(collection.isError, JSON.stringify(collection.data)).toBe(false);
        },
      },
      {
        name: 'key listing A binds A',
        run: async () => {
          const init = await rawPost(initPayload(), {
            authorization: `Bearer ${grantA.token}`,
            [AGENT_DECK_DECK_ID_HEADER]: ctx.deckA.id,
          });
          expect(init.status).toBe(200);
          await init.json();
          const sessionId = init.headers.get('mcp-session-id');
          expect(sessionId).toBeTruthy();
          expect(runtimeMode(ctx, sessionId!)).toBe('normal');
        },
      },
      {
        name: 'key listing A with deck B header -> 403, no session',
        run: async () => {
          const init = await rawPost(initPayload(), {
            authorization: `Bearer ${grantA.token}`,
            [AGENT_DECK_DECK_ID_HEADER]: ctx.deckB.id,
          });
          expect(init.status).toBe(403);
          expect(init.headers.get('mcp-session-id')).toBeNull();
          await init.json();
        },
      },
      {
        name: 'key + correct admin secret is a key session (admin tool ADMIN_REQUIRED)',
        run: async () => {
          const headers = {
            authorization: `Bearer ${grantA.token}`,
            [AGENT_DECK_DECK_ID_HEADER]: ctx.deckA.id,
            [AGENT_DECK_STANDING_ADMIN_HEADER]: ADMIN_SECRET,
          };
          const init = await rawPost(initPayload(), headers);
          expect(init.status).toBe(200);
          await init.json();
          const sessionId = init.headers.get('mcp-session-id');
          expect(sessionId).toBeTruthy();
          expect(runtimeMode(ctx, sessionId!)).toBe('normal');
          const collection = await callToolMcpResult(
            ctx.port,
            sessionId!,
            'list_collection',
            {},
            (seq += 1),
            headers,
          );
          expect(collection.isError).toBe(true);
          expect(collection.data).toMatchObject({ error_code: 'ADMIN_REQUIRED' });
        },
      },
      {
        name: 'stale session id + no proof -> 401',
        run: async () => {
          const response = await rawPost(
            { jsonrpc: '2.0', id: seq + 1, method: 'tools/list', params: {} },
            {
              'mcp-session-id': 'not1439-stale-no-proof',
              [AGENT_DECK_DECK_ID_HEADER]: ctx.deckA.id,
            },
          );
          await expectNoProof401(response);
          // No resolvable deck either: still the uniform 401, not the
          // NOT-101 404 (which echoes the session id and instance metadata).
          const bare = await rawPost(
            { jsonrpc: '2.0', id: seq + 1, method: 'tools/list', params: {} },
            { 'mcp-session-id': 'not1439-stale-no-proof-no-deck' },
          );
          await expectNoProof401(bare);
        },
      },
      {
        name: 'stale session id + correct admin secret recovers',
        run: async () => {
          const response = await rawPost(
            {
              jsonrpc: '2.0',
              id: seq + 1,
              method: 'tools/call',
              params: { name: 'get_bound_deck', arguments: {} },
            },
            {
              'mcp-session-id': 'not1439-stale-with-proof',
              [AGENT_DECK_DECK_ID_HEADER]: ctx.deckA.id,
              [AGENT_DECK_STANDING_ADMIN_HEADER]: ADMIN_SECRET,
            },
          );
          expect(response.status).toBe(200);
          const body = (await response.json()) as {
            result?: { isError?: boolean; content?: Array<{ text?: string }> };
          };
          expect(body.result?.isError).not.toBe(true);
          const data = JSON.parse(body.result?.content?.[0]?.text ?? '{}') as { id?: string };
          expect(data.id).toBe(ctx.deckA.id);
        },
      },
      {
        name: 'AGENT_DECK_MCP_REQUIRE_BEARER=1 + admin secret + no key -> still refused',
        run: async () => {
          process.env[MCP_REQUIRE_BEARER_ENV_VAR] = '1';
          try {
            const init = await rawPost(initPayload(), {
              [AGENT_DECK_DECK_ID_HEADER]: ctx.deckA.id,
              [AGENT_DECK_STANDING_ADMIN_HEADER]: ADMIN_SECRET,
            });
            expect(init.status).toBe(401);
            expect(init.headers.get('mcp-session-id')).toBeNull();
            await init.json();
          } finally {
            delete process.env[MCP_REQUIRE_BEARER_ENV_VAR];
          }
        },
      },
    ];
    expect(rows.length).toBeLessThanOrEqual(10);
    for (const row of rows) {
      await row.run();
    }
  });

  // NOT-1440: the admin secret is re-checked on every request of a
  // bearer-free (admin-secret) session. Raw fetches are used for the
  // file-backed cases so the harness's env-secret injection cannot mask
  // the file replacement.
  const FILE_OLD_SECRET = 'not1440-old-admin-secret-file-value-0123456789abcdef';
  const FILE_NEW_SECRET = 'not1440-new-admin-secret-file-value-0123456789abcdef-extra';

  function useFileAdminSecret(ctx: Ctx, secret: string): string {
    process.env.AGENT_DECK_HOME = ctx.home;
    delete process.env.AGENT_DECK_ADMIN_SECRET;
    const secretPath = path.join(ctx.home, 'admin-secret');
    fs.writeFileSync(secretPath, `${secret}\n`, { encoding: 'utf8', mode: 0o600 });
    return secretPath;
  }

  function replaceFileAdminSecret(secretPath: string, secret: string): void {
    fs.writeFileSync(secretPath, `${secret}\n`, { encoding: 'utf8', mode: 0o600 });
    // Make the replacement unmissable for mtime-cached readers even on
    // coarse-timestamp filesystems.
    const bumped = new Date(Date.now() + 5_000);
    fs.utimesSync(secretPath, bumped, bumped);
  }

  async function rawMcpPost(
    ctx: Ctx,
    payload: unknown,
    headers: Record<string, string>,
  ): Promise<Response> {
    return fetch(`http://127.0.0.1:${ctx.port}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: MCP_ACCEPT, ...headers },
      body: JSON.stringify(payload),
    });
  }

  it('ignores the retired run-token header without granting access', async () => {
    const ctx = await setup();
    useFileAdminSecret(ctx, FILE_OLD_SECRET);
    const headers = { 'x-agent-deck-run-token': 'obsolete', [AGENT_DECK_DECK_ID_HEADER]: ctx.deckA.id };
    const denied = await rawMcpPost(ctx, rawInitPayload(9401), headers);
    expect(denied.status).toBe(401);
    expect(denied.headers.get('mcp-session-id')).toBeNull();
    const allowed = await rawMcpPost(ctx, rawInitPayload(9402), {
      ...headers,
      [AGENT_DECK_STANDING_ADMIN_HEADER]: FILE_OLD_SECRET,
    });
    expect(allowed.status).toBe(200);
    await allowed.json();
  });

  function rawInitPayload(id: number) {
    return {
      jsonrpc: '2.0',
      id,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'vitest-not1440', version: '1.0.0' },
      },
    };
  }

  function rawToolCallPayload(id: number, name: string) {
    return {
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: {} },
    };
  }

  async function expectRawToolOk(response: Response, deckId: string): Promise<void> {
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      result?: { isError?: boolean; content?: Array<{ text?: string }> };
    };
    expect(body.result?.isError, JSON.stringify(body)).not.toBe(true);
    const data = JSON.parse(body.result?.content?.[0]?.text ?? '{}') as { id?: string };
    expect(data.id).toBe(deckId);
  }

  it('NOT-1440: replaced admin secret ends the admin session at its next request; new connection with the new secret works', async () => {
    const ctx = await setup();
    const secretPath = useFileAdminSecret(ctx, FILE_OLD_SECRET);
    const oldHeaders = {
      [AGENT_DECK_DECK_ID_HEADER]: ctx.deckA.id,
      [AGENT_DECK_STANDING_ADMIN_HEADER]: FILE_OLD_SECRET,
    };

    const init = await rawMcpPost(ctx, rawInitPayload(9101), oldHeaders);
    expect(init.status).toBe(200);
    await init.json();
    const sessionId = init.headers.get('mcp-session-id');
    expect(sessionId).toBeTruthy();
    expect(runtimeMode(ctx, sessionId!)).toBe('agent-admin');

    // A successful tool call under the old secret.
    await expectRawToolOk(
      await rawMcpPost(ctx, rawToolCallPayload(9102, 'get_bound_deck'), {
        'mcp-session-id': sessionId!,
        ...oldHeaders,
      }),
      ctx.deckA.id,
    );

    // Replace the admin secret file; the live session still presents the old one.
    replaceFileAdminSecret(secretPath, FILE_NEW_SECRET);
    const rotated = await rawMcpPost(ctx, rawToolCallPayload(9103, 'get_bound_deck'), {
      'mcp-session-id': sessionId!,
      ...oldHeaders,
    });
    expect(rotated.status).toBe(401);
    expect(rotated.headers.get('www-authenticate')).toBe('Bearer');
    const rotatedBody = (await rotated.json()) as { error: { message: string } };
    expect(rotatedBody.error.message).toContain('GRANT_REQUIRED');

    // The 401 closed the session (cleanup is async — poll for it).
    await expect.poll(() => runtimeMode(ctx, sessionId!)).toBeNull();

    // A later request on the same session id is not served — even carrying
    // the *new* secret, which a still-open session would accept. (With the
    // old secret it would 401 whether or not the session was closed.)
    const later = await rawMcpPost(ctx, rawToolCallPayload(9104, 'get_bound_deck'), {
      'mcp-session-id': sessionId!,
      [AGENT_DECK_DECK_ID_HEADER]: ctx.deckA.id,
      [AGENT_DECK_STANDING_ADMIN_HEADER]: FILE_NEW_SECRET,
    });
    expect(later.status).not.toBe(200);
    await later.json();

    // A new connection presenting the new secret gets an admin session.
    const newHeaders = {
      [AGENT_DECK_DECK_ID_HEADER]: ctx.deckA.id,
      [AGENT_DECK_STANDING_ADMIN_HEADER]: FILE_NEW_SECRET,
    };
    const newInit = await rawMcpPost(ctx, rawInitPayload(9105), newHeaders);
    expect(newInit.status).toBe(200);
    await newInit.json();
    const newSessionId = newInit.headers.get('mcp-session-id');
    expect(newSessionId).toBeTruthy();
    expect(newSessionId).not.toBe(sessionId);
    expect(runtimeMode(ctx, newSessionId!)).toBe('agent-admin');
    await expectRawToolOk(
      await rawMcpPost(ctx, rawToolCallPayload(9106, 'get_bound_deck'), {
        'mcp-session-id': newSessionId!,
        ...newHeaders,
      }),
      ctx.deckA.id,
    );
  });

  it('NOT-1440: follow-up of an admin session with the secret header missing or wrong gets the uniform 401', async () => {
    const ctx = await setup();

    // Missing header.
    const missingSession = await open(ctx, standingHeaders(ctx.deckA.id));
    const ok = await call(ctx, missingSession, 'get_bound_deck', {});
    expect(ok.isError, JSON.stringify(ok.data)).toBe(false);
    const missing = await rawMcpPost(ctx, rawToolCallPayload(9201, 'get_bound_deck'), {
      'mcp-session-id': missingSession.id,
      [AGENT_DECK_DECK_ID_HEADER]: ctx.deckA.id,
    });
    expect(missing.status).toBe(401);
    expect(missing.headers.get('www-authenticate')).toBe('Bearer');
    const missingBody = (await missing.json()) as { error: { message: string } };
    expect(missingBody.error.message).toContain('GRANT_REQUIRED');

    // Wrong header.
    const wrongSession = await open(ctx, standingHeaders(ctx.deckA.id));
    const wrong = await rawMcpPost(ctx, rawToolCallPayload(9202, 'get_bound_deck'), {
      'mcp-session-id': wrongSession.id,
      [AGENT_DECK_DECK_ID_HEADER]: ctx.deckA.id,
      [AGENT_DECK_STANDING_ADMIN_HEADER]: 'wrong-secret-value-that-does-not-match-00',
    });
    expect(wrong.status).toBe(401);
    expect(wrong.headers.get('www-authenticate')).toBe('Bearer');
    const wrongBody = (await wrong.json()) as { error: { message: string } };
    expect(wrongBody.error.message).toContain('GRANT_REQUIRED');

    // No-deck (unassigned) sessions are admin-secret sessions too: they
    // were opened with the secret, so a follow-up without it gets the same
    // uniform 401 — the check runs before any assignment promotion. (Raw
    // initialize: the harness opener waits for a trusted deck session.)
    const unassignedInit = await rawMcpPost(ctx, rawInitPayload(9203), {
      [AGENT_DECK_STANDING_ADMIN_HEADER]: ADMIN_SECRET,
    });
    expect(unassignedInit.status).toBe(200);
    await unassignedInit.json();
    const unassignedId = unassignedInit.headers.get('mcp-session-id');
    expect(unassignedId).toBeTruthy();
    const unassignedOk = await rawMcpPost(
      ctx,
      { jsonrpc: '2.0', id: 9204, method: 'tools/list', params: {} },
      { 'mcp-session-id': unassignedId!, [AGENT_DECK_STANDING_ADMIN_HEADER]: ADMIN_SECRET },
    );
    expect(unassignedOk.status).toBe(200);
    await unassignedOk.json();
    const unassignedMissing = await rawMcpPost(
      ctx,
      { jsonrpc: '2.0', id: 9205, method: 'tools/list', params: {} },
      { 'mcp-session-id': unassignedId! },
    );
    expect(unassignedMissing.status).toBe(401);
    expect(unassignedMissing.headers.get('www-authenticate')).toBe('Bearer');
    const unassignedBody = (await unassignedMissing.json()) as { error: { message: string } };
    expect(unassignedBody.error.message).toContain('GRANT_REQUIRED');
  });

  it('NOT-1440: a key session succeeds before and after the admin secret file is replaced', async () => {
    const ctx = await setup();
    const secretPath = useFileAdminSecret(ctx, FILE_OLD_SECRET);
    // Normal local mode (no REQUIRE_BEARER): key and admin sessions exist
    // side by side here, which is the coexistence this guard protects.
    const issued = ctx.grantStore.issueGrant({
      label: 'not1440-key',
      defaultDeck: ctx.deckA.id,
      allowedDecks: [ctx.deckA.id],
    });
    const keyHeaders = {
      authorization: `Bearer ${issued.token}`,
      [AGENT_DECK_DECK_ID_HEADER]: ctx.deckA.id,
    };

    const init = await rawMcpPost(ctx, rawInitPayload(9301), keyHeaders);
    expect(init.status).toBe(200);
    await init.json();
    const sessionId = init.headers.get('mcp-session-id');
    expect(sessionId).toBeTruthy();
    expect(runtimeMode(ctx, sessionId!)).toBe('normal');

    await expectRawToolOk(
      await rawMcpPost(ctx, rawToolCallPayload(9302, 'get_bound_deck'), {
        'mcp-session-id': sessionId!,
        ...keyHeaders,
      }),
      ctx.deckA.id,
    );

    replaceFileAdminSecret(secretPath, FILE_NEW_SECRET);

    await expectRawToolOk(
      await rawMcpPost(ctx, rawToolCallPayload(9303, 'get_bound_deck'), {
        'mcp-session-id': sessionId!,
        ...keyHeaders,
      }),
      ctx.deckA.id,
    );
    expect(runtimeMode(ctx, sessionId!)).toBe('normal');
  });

});
