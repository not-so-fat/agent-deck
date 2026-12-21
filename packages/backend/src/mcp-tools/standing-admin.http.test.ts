/**
 * NOT-703: standing deck-admin for loopback launch sessions.
 *
 * A launch MCP session presenting the box's admin secret in
 * `x-agent-deck-standing-admin` gets standing `agent-admin` mode for its
 * whole lifetime: no `request_admin_elevation`, no dashboard approval, and
 * no 30-minute lease lapse. Wrong/empty secrets, run-token workers, and
 * grant sessions stay `normal`, and `switch_deck` still needs approval.
 *
 * Runs against the real MCP server + HTTP policy layer (strict SKIP flags off).
 */
import Database from 'better-sqlite3';
import Fastify from 'fastify';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AGENT_DECK_DECK_ID_HEADER,
  AGENT_DECK_RUN_TOKEN_HEADER,
  AGENT_DECK_STANDING_ADMIN_HEADER,
  AGENT_DECK_WORKSPACE_HEADER,
  generateId,
} from '@agent-deck/shared';

import {
  appendRunLogLine,
  collectRunStatus,
  hashRunToken,
  mintRunToken,
  newRunId,
  readRunMeta,
  runPaths,
  withRunMetaLock,
  writeRunMeta,
  writeRunTokenPointer,
  type RunMeta,
} from '../agent-run/records';
import type { RunToolsProfile } from '../agent-run/profiles';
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
  openSession,
  postInitialize,
  startMcpServer,
} from './test-harness';

/** Fixture stream event (NOT-1313: local stand-in for the retired adapter event). */
type StepEvent =
  | { kind: 'text'; text: string; sessionId?: string }
  | { kind: 'tool'; name: string; sessionId?: string }
  | { kind: 'notice'; message: string; sessionId?: string }
  | { kind: 'result'; subtype: string; result: unknown; sessionId?: string }
  | { kind: 'error'; message: string; sessionId?: string };
type Step = { event: StepEvent; gate?: Promise<void> };

function deferred(): { promise: Promise<void>; release: () => void } {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function successSteps(): Step[] {
  return [
    { event: { kind: 'text', text: 'working', sessionId: 'ses_1' } },
    { event: { kind: 'tool', name: 'Read', sessionId: 'ses_1' } },
    { event: { kind: 'notice', message: 'heads up', sessionId: 'ses_1' } },
    { event: { kind: 'result', subtype: 'success', result: 'done', sessionId: 'ses_1' } },
  ];
}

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

  function worktree(): string {
    const dir = makeDir('ad-standing-admin-wt-');
    fs.writeFileSync(path.join(dir, 'README.md'), 'hello\n');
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

  async function setup(options: { steps?: () => Step[] } = {}) {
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

    // Fixture run records (no model) so the worker negative case can mint
    // a real run token through the retained record store (NOT-1313: the
    // start_run MCP tool and the run service are retired).
    const starts: Array<{ runToken?: string }> = [];
    const steps = options.steps ?? successSteps;

    function launchFixtureRun(input: {
      deckId: string;
      deckName: string;
      cwd: string;
      tools: RunToolsProfile;
      client?: RunMeta['client'];
      startedBySessionId?: string;
    }) {
      const runId = newRunId();
      const token = mintRunToken();
      const tokenHash = hashRunToken(token);
      const paths = runPaths(home, runId);
      const meta: RunMeta = {
        runId,
        deck: input.deckId,
        deckName: input.deckName,
        client: input.client ?? 'codex',
        tools: input.tools,
        cwd: input.cwd,
        pid: process.pid,
        startedAt: new Date().toISOString(),
        state: 'running',
        runTokenHash: tokenHash,
        ...(input.startedBySessionId ? { startedBySessionId: input.startedBySessionId } : {}),
      };
      fs.mkdirSync(path.dirname(paths.metaPath), { recursive: true });
      writeRunMeta(paths.metaPath, meta);
      writeRunTokenPointer(home, tokenHash, runId, paths.metaPath);
      starts.push({ runToken: token });
      void (async () => {
        let sessionId: string | null = null;
        let failed = false;
        for (const step of steps()) {
          if (step.gate) {
            await step.gate;
          }
          const ts = new Date().toISOString();
          const event = step.event;
          if (event.sessionId) {
            sessionId = event.sessionId;
          }
          switch (event.kind) {
            case 'text':
              appendRunLogLine(paths.logPath, { t: 'text', ts, text: event.text });
              break;
            case 'tool':
              appendRunLogLine(paths.logPath, { t: 'tool', ts, name: event.name });
              break;
            case 'notice':
              appendRunLogLine(paths.logPath, { t: 'notice', ts, message: event.message, sessionId });
              break;
            case 'result':
              appendRunLogLine(paths.logPath, {
                t: 'result',
                ts,
                sessionId: sessionId ?? event.sessionId ?? null,
                subtype: event.subtype,
                result: event.result,
              });
              break;
            case 'error':
              appendRunLogLine(paths.logPath, { t: 'error', ts, sessionId, message: event.message });
              failed = true;
              break;
          }
          if (failed) {
            break;
          }
        }
        if (!failed) {
          appendRunLogLine(paths.logPath, { t: 'end', ts: new Date().toISOString(), sessionId });
        }
        withRunMetaLock(paths.metaPath, () => {
          const current = readRunMeta(paths.metaPath);
          if (current.ok) {
            writeRunMeta(paths.metaPath, {
              ...current.meta,
              state: failed ? 'error' : 'ended',
              ...(sessionId ? { sessionId } : {}),
            });
          }
        });
      })();
      return { runId, metaPath: paths.metaPath, logPath: paths.logPath, token };
    }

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

    const started = await startMcpServer(backendUrl, 'standard', { homeDir: home, grantStore });
    mcpServer = started.server;

    return {
      backendUrl,
      port: started.port,
      db,
      store,
      audit,
      home,
      starts,
      launchFixtureRun,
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

  async function untilTerminal(ctx: Ctx, _session: Session, runId: string) {
    for (let i = 0; i < 400; i += 1) {
      const status = collectRunStatus(runId, ctx.home);
      const info = status.found ? status.info : null;
      const state = info
        ? info.state === 'running' && info.lastLogTs === null
          ? 'starting'
          : info.state
        : 'died';
      if (['ended', 'error', 'died', 'canceled'].includes(state)) {
        const metaRead = readRunMeta(runPaths(ctx.home, runId).metaPath);
        return { runId, state, effectiveProfile: metaRead.ok ? metaRead.meta.tools : null };
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('run did not reach a terminal state');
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
    const session = await open(ctx, launchHeaders(ctx.deckA.id));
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

  it('wrong secret: session stays normal and list_collection answers ADMIN_REQUIRED', async () => {
    const ctx = await setup();
    const session = await open(
      ctx,
      launchHeaders(ctx.deckA.id, {
        [AGENT_DECK_STANDING_ADMIN_HEADER]: 'wrong-secret-value-that-does-not-match-00',
      }),
    );

    expect(runtimeMode(ctx, session.id)).toBe('normal');
    const collection = await call(ctx, session, 'list_collection', {});
    expect(collection.isError).toBe(true);
    expect(collection.data).toMatchObject({ error_code: 'ADMIN_REQUIRED' });

    const decks = await call(ctx, session, 'get_decks', {});
    expect(decks.isError).toBe(false);
    expect(decks.data).toMatchObject([{ id: ctx.deckA.id }]);
  });

  it('empty secret: session stays normal and list_collection answers ADMIN_REQUIRED', async () => {
    const ctx = await setup();
    const session = await open(
      ctx,
      launchHeaders(ctx.deckA.id, { [AGENT_DECK_STANDING_ADMIN_HEADER]: '' }),
    );

    expect(runtimeMode(ctx, session.id)).toBe('normal');
    const collection = await call(ctx, session, 'list_collection', {});
    expect(collection.isError).toBe(true);
    expect(collection.data).toMatchObject({ error_code: 'ADMIN_REQUIRED' });
  });

  it('run-token worker: header is ignored, list_collection answers PROFILE_DENIED, session stays normal', async () => {
    const hold = deferred();
    const ctx = await setup({
      steps: () => [
        { event: { kind: 'text', text: 'working', sessionId: 'ses_1' }, gate: hold.promise },
        ...successSteps().slice(1),
      ],
    });
    try {
      const wt = worktree();
      const leader = await open(ctx, {
        ...launchHeaders(ctx.deckA.id),
        [AGENT_DECK_WORKSPACE_HEADER]: wt,
      });
      const before = ctx.starts.length;
      const launched = ctx.launchFixtureRun({
        deckId: ctx.deckA.id,
        deckName: ctx.deckA.name,
        client: 'codex',
        cwd: wt,
        tools: 'edit',
        startedBySessionId: leader.id,
      });
      await vi.waitFor(() => {
        expect(ctx.starts.length).toBe(before + 1);
      });
      const token = ctx.starts[before].runToken as string;
      expect(token).toMatch(/^[0-9a-f]{64}$/);

      const worker = await open(ctx, {
        ...launchHeaders(ctx.deckA.id),
        [AGENT_DECK_WORKSPACE_HEADER]: wt,
        [AGENT_DECK_RUN_TOKEN_HEADER]: token,
        [AGENT_DECK_STANDING_ADMIN_HEADER]: ADMIN_SECRET,
      });

      const denied = await call(ctx, worker, 'list_collection', {});
      expect(denied.isError).toBe(true);
      expect(denied.data).toMatchObject({ code: 'PROFILE_DENIED', tool: 'list_collection' });
      expect(runtimeMode(ctx, worker.id)).toBe('normal');
      const workerRuntimeId = runtimeSessionId(ctx, worker.id);
      if (workerRuntimeId) {
        expect(ctx.store.isSessionStandingAdmin(workerRuntimeId)).toBe(false);
      }

      hold.release();
      const finished = await untilTerminal(ctx, leader, launched.runId);
      expect(finished.effectiveProfile).toBe('edit');
    } finally {
      hold.release();
    }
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

  it('the secret never appears in connect-deck or MCP responses', async () => {
    const ctx = await setup();

    const connect = await fetch(`${ctx.backendUrl}/api/trusted-session/mcp/connect-deck`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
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
});
