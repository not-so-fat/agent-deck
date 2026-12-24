/**
 * NOT-1408: documented leader workflow — read
 * `core/leader/operating-instructions.md` from the agent-box checkout, apply
 * it to the bound leader deck through the admin MCP tool
 * `set_operating_instructions` (complete Markdown as data; no server-side
 * file reads), then verify a fresh `get_session_context`.
 *
 * Runs against a temporary deck + fixture agent-box tree on the real MCP
 * server and HTTP policy layer (admin checks strictly on).
 */
import Database from 'better-sqlite3';
import Fastify from 'fastify';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  AGENT_DECK_DECK_ID_HEADER,
  AGENT_DECK_STANDING_ADMIN_HEADER,
  AGENT_DECK_WORKSPACE_HEADER,
  OPERATING_INSTRUCTIONS_MAX_LENGTH,
} from '@agent-deck/shared';

import { isMcpToolDeniedByProfile } from '../agent-run/profiles';
import { AuditStore } from '../audit/store';
import { ClientGrantStore } from '../auth/client-grants';
import { MCP_REQUIRE_BEARER_ENV_VAR, type AgentDeckMCPServer } from '../mcp-server';
import { DatabaseManager } from '../models/database';
import { registerDeckRoutes } from '../routes/decks';
import { registerScopeRoutes } from '../routes/scope';
import { registerTrustedSessionRoutes } from '../routes/trusted-session';
import { LiveDisplayRegistry } from '../scope/live-display-registry';
import { parseDeckMarkdown } from '../store/deck-codec';
import { FileStoreWriter } from '../store/writer';
import { registerHttpPolicyHook } from '../trusted-session/policy-hook';
import { TrustedSessionStore } from '../trusted-session/store';
import { PlaybookManager } from '../playbooks/playbook-manager';
import { callToolMcpResult, listTools, MCP_ACCEPT, openSession, startMcpServer } from './test-harness';

const PREFLIGHT_SCRIPT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../scripts/sync-operating-instructions.mjs',
);

const ADMIN_SECRET = 'not1408-operating-instructions-test-secret-0123456789';

const FIXTURE_V1 =
  '# Leader operating instructions ◆\n\n- Déjà vu — ünïcödé ✓\n- Never mention retired run tools.\n\nBlank line above.\n';
const FIXTURE_V2 = '# Leader operating instructions ◆\n\n- Revised step ✓\n';

describe('sync leader operating instructions via MCP (NOT-1408)', () => {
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
    for (const key of envKeys) savedEnv[key] = process.env[key];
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
    while (servers.length) await servers.pop()?.close();
    while (grantDbs.length) grantDbs.pop()?.close();
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  async function setup() {
    const db = new DatabaseManager(':memory:');
    const leaderDeck = await db.createDeck({
      name: 'leader',
      operatingInstructions: '# Stale leader instructions\n',
    });
    const otherDeck = await db.createDeck({
      name: 'other',
      operatingInstructions: '# Other deck\n',
    });

    const store = new TrustedSessionStore(db.getSqliteDatabase());
    const audit = new AuditStore(db.getSqliteDatabase());
    const home = makeDir('ad-opinstr-home-');
    const grantDb = new Database(':memory:');
    grantDbs.push(grantDb);
    const grantStore = new ClientGrantStore(grantDb);

    const storeHome = makeDir('ad-opinstr-store-');
    const realWriter = new FileStoreWriter(storeHome);
    await realWriter.ensureLayout();
    let writeCount = 0;
    const countingWriter = {
      writeDeck: async (deck: unknown) => {
        writeCount += 1;
        return realWriter.writeDeck(deck as Parameters<FileStoreWriter['writeDeck']>[0]);
      },
      deleteDeck: async (id: string) => realWriter.deleteDeck(id),
    } as unknown as FileStoreWriter;

    const fastify = Fastify();
    fastify.decorate('db', db);
    fastify.decorate('trustedSessionStore', store);
    fastify.decorate('auditStore', audit);
    fastify.decorate('grantStore', grantStore);
    fastify.decorate('serviceManager', {
      isHostSkipped: () => false,
    });
    fastify.decorate('credentialManager', {
      applySecretStatus: async (credentials: unknown[]) => credentials,
    });
    fastify.decorate('serviceHeaderVault', undefined);
    fastify.decorate('playbookManager', new PlaybookManager(db));
    fastify.decorate('broadcastServiceUpdate', () => {});
    fastify.decorate('liveDisplayRegistry', new LiveDisplayRegistry());

    registerHttpPolicyHook(fastify);
    await fastify.register(registerDeckRoutes, { prefix: '/api/decks', storeWriter: countingWriter });
    await fastify.register(registerTrustedSessionRoutes, { prefix: '/api/trusted-session' });
    await fastify.register(registerScopeRoutes, { prefix: '/api/scope' });
    await fastify.listen({ port: 0, host: '127.0.0.1' });
    servers.push(fastify);
    const address = fastify.server.address();
    const backendPort = typeof address === 'object' && address && 'port' in address ? address.port : 0;

    const started = await startMcpServer(`http://127.0.0.1:${backendPort}`, 'standard', {
      homeDir: home,
      grantStore,
    });
    mcpServer = started.server;

    return {
      port: started.port,
      db,
      grantStore,
      leaderDeck,
      otherDeck,
      storeHome,
      writeCount: () => writeCount,
    };
  }

  type Ctx = Awaited<ReturnType<typeof setup>>;
  let rpcId = 2000;
  const nextId = () => (rpcId += 1);

  async function openLeaderSession(ctx: Ctx, agentBox: string) {
    const headers = {
      [AGENT_DECK_DECK_ID_HEADER]: ctx.leaderDeck.id,
      [AGENT_DECK_STANDING_ADMIN_HEADER]: ADMIN_SECRET,
    };
    const sessionId = await openSession(ctx.port, nextId(), headers);
    const bound = await callToolMcpResult(
      ctx.port, sessionId, 'bind_workspace',
      { workspaceRoot: agentBox, deckId: ctx.leaderDeck.id },
      nextId(), headers,
    );
    expect(bound.isError, JSON.stringify(bound.data)).toBe(false);
    return { sessionId, headers };
  }

  async function call(
    ctx: Ctx,
    session: { sessionId: string; headers: Record<string, string> },
    name: string,
    args: unknown,
  ) {
    return callToolMcpResult(ctx.port, session.sessionId, name, args, nextId(), session.headers);
  }

  /** The documented workflow's client side: read the repo file, refuse missing/empty before any MCP write. */
  function readSource(agentBox: string): string {
    const sourcePath = path.join(agentBox, 'core', 'leader', 'operating-instructions.md');
    if (!fs.existsSync(sourcePath)) {
      throw new Error(`Missing operating instructions source: ${sourcePath}`);
    }
    const text = fs.readFileSync(sourcePath, 'utf8');
    if (!text.trim()) {
      throw new Error(`Empty operating instructions source: ${sourcePath}`);
    }
    return text;
  }

  /** Spawn the documented preflight script exactly as the leader workflow runs it. */
  function runPreflight(agentBox: string) {
    return spawnSync(process.execPath, [PREFLIGHT_SCRIPT, '--agent-box', agentBox], {
      encoding: 'utf8',
    });
  }

  function normalized(text: string): string {
    if (text === '' || text === '\n') return '';
    return text.endsWith('\n') ? text : `${text}\n`;
  }

  function writeFixture(agentBox: string, text: string) {
    const sourcePath = path.join(agentBox, 'core', 'leader', 'operating-instructions.md');
    fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
    fs.writeFileSync(sourcePath, text, 'utf8');
  }

  it('applies the repo fixture, verifies exact text fresh and after reload, and is idempotent', async () => {
    const ctx = await setup();
    const agentBox = makeDir('ad-opinstr-agent-box-');
    writeFixture(agentBox, FIXTURE_V1);
    const leader = await openLeaderSession(ctx, agentBox);

    // Step 1 of the documented workflow: the real preflight script passes
    // and reports the normalized SHA-256 used for verification.
    const preflight = runPreflight(agentBox);
    expect(preflight.status, preflight.stderr).toBe(0);
    expect(preflight.stdout).toContain(`normalized_chars: ${normalized(FIXTURE_V1).length}`);
    expect(preflight.stdout).toContain(
      `sha256: ${createHash('sha256').update(normalized(FIXTURE_V1), 'utf8').digest('hex')}`,
    );

    const tools = await call(ctx, leader, 'get_session_context', {});
    expect(tools.data.operatingInstructions).toBe('# Stale leader instructions\n');

    const applied = await call(ctx, leader, 'set_operating_instructions', {
      operatingInstructions: readSource(agentBox),
    });
    expect(applied.isError, JSON.stringify(applied.data)).toBe(false);
    expect(applied.data).toMatchObject({ changed: true, operatingInstructions: FIXTURE_V1 });

    // Fresh read in the same session returns the exact persisted text.
    const fresh = await call(ctx, leader, 'get_session_context', {});
    expect(fresh.isError).toBe(false);
    expect(fresh.data.operatingInstructions).toBe(FIXTURE_V1);

    // A brand-new MCP session (reload) reads the same exact text.
    const reopened = await openLeaderSession(ctx, agentBox);
    const reloaded = await call(ctx, reopened, 'get_session_context', {});
    expect(reloaded.data.operatingInstructions).toBe(FIXTURE_V1);

    // The deck file on disk round-trips the exact text too.
    const raw = fs.readFileSync(path.join(ctx.storeHome, 'decks', `${ctx.leaderDeck.id}.md`), 'utf8');
    expect(parseDeckMarkdown(raw).operatingInstructions).toBe(FIXTURE_V1);

    // Repeat unchanged input: no duplicate write.
    const writesBefore = ctx.writeCount();
    const repeated = await call(ctx, leader, 'set_operating_instructions', {
      operatingInstructions: readSource(agentBox),
    });
    expect(repeated.isError).toBe(false);
    expect(repeated.data).toMatchObject({ changed: false });
    expect(ctx.writeCount()).toBe(writesBefore);

    // Change the file: new text persists; other deck and unrelated fields unchanged.
    writeFixture(agentBox, FIXTURE_V2);
    const updated = await call(ctx, leader, 'set_operating_instructions', {
      operatingInstructions: readSource(agentBox),
    });
    expect(updated.data).toMatchObject({ changed: true, operatingInstructions: FIXTURE_V2 });
    const afterChange = await call(ctx, leader, 'get_session_context', {});
    expect(afterChange.data.operatingInstructions).toBe(FIXTURE_V2);
    expect(afterChange.data.effective_deck_name).toBe('leader');
    expect((await ctx.db.getDeck(ctx.otherDeck.id))?.operatingInstructions).toBe('# Other deck\n');
  });

  it('denies unprivileged and worker sessions without changing stored instructions', async () => {
    const ctx = await setup();
    const agentBox = makeDir('ad-opinstr-agent-box-');
    writeFixture(agentBox, FIXTURE_V1);
    const leader = await openLeaderSession(ctx, agentBox);
    await call(ctx, leader, 'set_operating_instructions', {
      operatingInstructions: readSource(agentBox),
    });

    // Normal (non-admin) session on the same deck.
    const normalHeaders = { [AGENT_DECK_DECK_ID_HEADER]: ctx.leaderDeck.id };
    const normalSessionId = await openSession(ctx.port, nextId(), normalHeaders);
    const denied = await callToolMcpResult(
      ctx.port, normalSessionId, 'set_operating_instructions',
      { operatingInstructions: FIXTURE_V2 }, nextId(), normalHeaders,
    );
    expect(denied.isError).toBe(true);
    expect(denied.data).toMatchObject({ error_code: 'ADMIN_REQUIRED' });
    expect((await ctx.db.getDeck(ctx.leaderDeck.id))?.operatingInstructions).toBe(FIXTURE_V1);

    // Worker profiles deny the tool outright (partition classification).
    expect(isMcpToolDeniedByProfile('readonly', 'set_operating_instructions')).toBe(true);
    expect(isMcpToolDeniedByProfile('edit', 'set_operating_instructions')).toBe(true);

    // A live worker-granted session (edit profile — the broader worker
    // profile) is denied at the transport with PROFILE_DENIED, the tool is
    // not advertised, and stored instructions do not change.
    const issued = ctx.grantStore.issueRunnerGrant({
      label: 'opinstr-worker',
      defaultDeck: ctx.leaderDeck.id,
      runId: 'run-opinstr-1',
      workspaceRoot: agentBox,
      profile: 'edit',
      submitter: 'test',
      issuer: 'test',
    });
    const workerHeaders = {
      authorization: `Bearer ${issued.token}`,
      [AGENT_DECK_DECK_ID_HEADER]: ctx.leaderDeck.id,
      [AGENT_DECK_WORKSPACE_HEADER]: agentBox,
    };
    const workerSessionId = await openSession(ctx.port, nextId(), workerHeaders);
    const workerToolNames = (await listTools(ctx.port, workerSessionId, nextId(), workerHeaders)).map(
      (tool) => tool.name,
    );
    expect(workerToolNames).not.toContain('set_operating_instructions');

    const workerResponse = await fetch(`http://127.0.0.1:${ctx.port}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: MCP_ACCEPT,
        authorization: workerHeaders.authorization,
        'mcp-session-id': workerSessionId,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: nextId(),
        method: 'tools/call',
        params: {
          name: 'set_operating_instructions',
          arguments: { operatingInstructions: FIXTURE_V2 },
        },
      }),
    });
    expect(workerResponse.status).toBe(403);
    const workerBody = (await workerResponse.json()) as { error?: { message?: string } };
    expect(workerBody.error?.message).toContain('PROFILE_DENIED');
    expect((await ctx.db.getDeck(ctx.leaderDeck.id))?.operatingInstructions).toBe(FIXTURE_V1);
  });

  it('rejects invalid and empty input, and missing source never reaches the tool', async () => {
    const ctx = await setup();
    const agentBox = makeDir('ad-opinstr-agent-box-');
    writeFixture(agentBox, FIXTURE_V1);
    const leader = await openLeaderSession(ctx, agentBox);
    await call(ctx, leader, 'set_operating_instructions', {
      operatingInstructions: readSource(agentBox),
    });
    const writesBefore = ctx.writeCount();

    for (const bad of ['', '   \n\n', 'x'.repeat(16_001)]) {
      const result = await call(ctx, leader, 'set_operating_instructions', {
        operatingInstructions: bad,
      });
      expect(result.isError, `input ${JSON.stringify(bad.slice(0, 20))}`).toBe(true);
    }
    expect((await ctx.db.getDeck(ctx.leaderDeck.id))?.operatingInstructions).toBe(FIXTURE_V1);
    expect(ctx.writeCount()).toBe(writesBefore);

    // Missing and empty sources: the documented preflight script (spawned
    // for real) refuses before any MCP write.
    const emptyBox = makeDir('ad-opinstr-empty-box-');
    let preflight = runPreflight(emptyBox);
    expect(preflight.status).toBe(2);
    expect(preflight.stderr).toMatch(/missing operating instructions source/);
    writeFixture(emptyBox, '  \n\n');
    preflight = runPreflight(emptyBox);
    expect(preflight.status).toBe(2);
    expect(preflight.stderr).toMatch(/empty operating instructions source/);
    expect((await ctx.db.getDeck(ctx.leaderDeck.id))?.operatingInstructions).toBe(FIXTURE_V1);
    expect(ctx.writeCount()).toBe(writesBefore);
  });

  it('preflight script refuses missing, empty, and over-limit sources and reports SHA for valid ones', () => {
    const agentBox = makeDir('ad-opinstr-preflight-box-');

    // Missing source file.
    let result = runPreflight(agentBox);
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/missing operating instructions source/);

    // Empty / whitespace-only source.
    writeFixture(agentBox, '  \n\n');
    result = runPreflight(agentBox);
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/empty operating instructions source/);

    // Valid source: normalized length + SHA-256 over the normalized text.
    writeFixture(agentBox, FIXTURE_V1);
    result = runPreflight(agentBox);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(`normalized_chars: ${normalized(FIXTURE_V1).length}`);
    expect(result.stdout).toContain(
      `sha256: ${createHash('sha256').update(normalized(FIXTURE_V1), 'utf8').digest('hex')}`,
    );

    // Over the shared bound (bound to OPERATING_INSTRUCTIONS_MAX_LENGTH so
    // the script's hardcoded mirror cannot drift silently), then exactly
    // at the bound after normalization.
    writeFixture(agentBox, 'x'.repeat(OPERATING_INSTRUCTIONS_MAX_LENGTH));
    result = runPreflight(agentBox);
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/exceed .* characters after normalization/);

    writeFixture(agentBox, `${'x'.repeat(OPERATING_INSTRUCTIONS_MAX_LENGTH - 1)}\n`);
    result = runPreflight(agentBox);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(`normalized_chars: ${OPERATING_INSTRUCTIONS_MAX_LENGTH}`);
  });
});
