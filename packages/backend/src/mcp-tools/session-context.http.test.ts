/**
 * NOT-189: one-call session context bootstrap (get_session_context).
 *
 * A single read-only call must return the binding identity plus the deck
 * cards that previously required get_session_binding + get_bound_deck.
 */
import Fastify from 'fastify';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AGENT_DECK_DECK_ID_HEADER,
  AGENT_DECK_WORKSPACE_HEADER,
  readDefaultDeck,
  writeDefaultDeck,
} from '@agent-deck/shared';

import { DatabaseManager } from '../models/database';
import type { AgentDeckMCPServer } from '../mcp-server';
import { PatchManager } from '../playbooks/patch-manager';
import { PlaybookManager } from '../playbooks/playbook-manager';
import { registerCredentialRoutes } from '../routes/credentials';
import { registerDeckRoutes } from '../routes/decks';
import { registerPlaybookPatchRoutes } from '../routes/playbook-patches';
import { registerPlaybookRoutes } from '../routes/playbooks';
import { registerScopeRoutes } from '../routes/scope';
import { registerServiceRoutes } from '../routes/services';
import { registerTrustedSessionRoutes } from '../routes/trusted-session';
import { LiveDisplayRegistry } from '../scope/live-display-registry';
import { registerHttpPolicyHook } from '../trusted-session/policy-hook';
import { TrustedSessionStore } from '../trusted-session/store';
import { dashboardAuthHeaders } from '../test/auth-fixtures';
import { ServiceManager } from '../services/service-manager';
import {
  callToolMcpResult,
  listTools,
  openSession,
  postInitialize,
  startMcpServer,
} from './test-harness';
import { UNASSIGNED_DECK_MESSAGE, unassignedDeckBinding } from '../mcp-unassigned';

const REQUIRED_CONTEXT_FIELDS = [
  'workspaceRoot',
  'effective_deck_id',
  'effective_deck_name',
  'effective_deck_source',
  'active_source',
  'badge',
  'display_summary',
  'services',
  'credentials',
  'playbooks',
  'operatingInstructions',
] as const;

/** Sorted exact key sets of the compact default projection. */
const COMPACT_SERVICE_KEYS = ['health', 'id', 'isConnected', 'name'];
const COMPACT_CREDENTIAL_KEYS = ['envName', 'id', 'label'];
const PLAYBOOK_SUMMARY_KEYS = ['id', 'title', 'triggers'];

type CompactEntry = Record<string, unknown>;

/**
 * Assert the default-mode allowlists exactly: every entry carries only the
 * allowed keys, and each allowed value matches the full authorized record
 * (so IDs still pair with list_service_tools / call_service_tool).
 */
function expectCompactInventories(
  data: Record<string, unknown>,
  full: { services: unknown; credentials: unknown },
) {
  const services = data.services as CompactEntry[];
  const credentials = data.credentials as CompactEntry[];
  const fullServices = full.services as CompactEntry[];
  const fullCredentials = full.credentials as CompactEntry[];
  expect(services.map((s) => s.id)).toEqual(fullServices.map((s) => s.id));
  expect(credentials.map((c) => c.id)).toEqual(fullCredentials.map((c) => c.id));
  for (const [index, service] of services.entries()) {
    expect(
      Object.keys(service).sort(),
      `services[${index}] must carry exactly the compact allowlist keys`,
    ).toEqual(COMPACT_SERVICE_KEYS);
    for (const key of COMPACT_SERVICE_KEYS) {
      expect(service[key], `services[${index}].${key}`).toEqual(fullServices[index]?.[key]);
    }
  }
  for (const [index, credential] of credentials.entries()) {
    expect(
      Object.keys(credential).sort(),
      `credentials[${index}] must carry exactly the compact allowlist keys`,
    ).toEqual(COMPACT_CREDENTIAL_KEYS);
    for (const key of COMPACT_CREDENTIAL_KEYS) {
      expect(credential[key], `credentials[${index}].${key}`).toEqual(fullCredentials[index]?.[key]);
    }
  }
}

function utf8Bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

describe('MCP session context bootstrap (NOT-189)', () => {
  const servers: Array<Awaited<ReturnType<typeof Fastify>>> = [];
  const tmpDirs: string[] = [];
  let mcpServer: AgentDeckMCPServer | undefined;
  let previousSkipDeckHeader: string | undefined;
  let previousSkipAdmin: string | undefined;
  let previousStubSync: string | undefined;
  let previousHome: string | undefined;

  beforeEach(() => {
    previousSkipDeckHeader = process.env.AGENT_DECK_MCP_SKIP_DECK_HEADER;
    previousSkipAdmin = process.env.AGENT_DECK_MCP_SKIP_ADMIN_CHECK;
    previousStubSync = process.env.AGENT_DECK_STUB_SYNC;
    previousHome = process.env.AGENT_DECK_HOME;
    process.env.AGENT_DECK_MCP_SKIP_DECK_HEADER = '0';
    process.env.AGENT_DECK_MCP_SKIP_ADMIN_CHECK = '0';
    process.env.AGENT_DECK_STUB_SYNC = 'off';
  });

  afterEach(async () => {
    if (mcpServer) {
      await mcpServer.stop();
      mcpServer = undefined;
    }
    while (servers.length) {
      await servers.pop()?.close();
    }
    while (tmpDirs.length) {
      fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
    }
    if (previousHome === undefined) {
      delete process.env.AGENT_DECK_HOME;
    } else {
      process.env.AGENT_DECK_HOME = previousHome;
    }
    if (previousSkipDeckHeader === undefined) {
      delete process.env.AGENT_DECK_MCP_SKIP_DECK_HEADER;
    } else {
      process.env.AGENT_DECK_MCP_SKIP_DECK_HEADER = previousSkipDeckHeader;
    }
    if (previousSkipAdmin === undefined) {
      delete process.env.AGENT_DECK_MCP_SKIP_ADMIN_CHECK;
    } else {
      process.env.AGENT_DECK_MCP_SKIP_ADMIN_CHECK = previousSkipAdmin;
    }
    if (previousStubSync === undefined) {
      delete process.env.AGENT_DECK_STUB_SYNC;
    } else {
      process.env.AGENT_DECK_STUB_SYNC = previousStubSync;
    }
  });

  async function buildListeningBackend() {
    const db = new DatabaseManager(':memory:');
    const deckAlpha = await db.createDeck({ name: 'alpha' });
    const service = await db.createService({
      name: 'linear',
      type: 'mcp',
      url: 'http://127.0.0.1:9/mcp',
    });
    await db.addServiceToDeck({ deckId: deckAlpha.id, serviceId: service.id, position: 0 });
    const credential = await db.createCredential({
      id: 'cred_alpha_test',
      label: 'Alpha key',
      scheme: 'bearer',
      envName: 'ALPHA_API_KEY',
      keychainAccount: 'cred_alpha_test',
      tags: [],
      hasSecret: false,
    });
    await db.addCredentialToDeck({
      deckId: deckAlpha.id,
      credentialId: credential.id,
      position: 0,
    });
    const playbook = await db.createPlaybook({
      id: 'pb_context_http_test',
      title: 'context-pb',
      body: '## Gotchas\n- Keep it short.\n',
      triggers: ['context trigger'],
    });
    await db.addPlaybookToDeck({ deckId: deckAlpha.id, playbookId: playbook.id, position: 0 });

    const store = new TrustedSessionStore(db.getSqliteDatabase());
    const liveDisplayRegistry = new LiveDisplayRegistry();

    const playbookManager = new PlaybookManager(db);
    const patchManager = new PatchManager(db, playbookManager);

    const fastify = Fastify();
    fastify.decorate('db', db);
    fastify.decorate('trustedSessionStore', store);
    fastify.decorate('liveDisplayRegistry', liveDisplayRegistry);
    fastify.decorate('serviceManager', {
      discoverServiceTools: async () => [],
      callServiceTool: async () => ({ success: true, result: {} }),
      getAllServices: async () => [service],
      getService: async (id: string) => (id === service.id ? service : null),
      updateToolSettings: async () => null,
    } as unknown as ServiceManager);
    fastify.decorate('credentialManager', {
      get: async () => null,
      listForDeck: async () => [],
      isCredentialOnDeck: async () => false,
      applySecretStatus: async (credentials: unknown[]) => credentials,
    });
    fastify.decorate('playbookManager', playbookManager);
    fastify.decorate('patchManager', patchManager);
    fastify.decorate('broadcastServiceUpdate', () => {});
    fastify.decorate('storeWriter', { writeDeck: async () => {} });

    registerHttpPolicyHook(fastify);
    await fastify.register(registerServiceRoutes, { prefix: '/api/services' });
    await fastify.register(registerPlaybookRoutes, { prefix: '/api/playbooks' });
    await fastify.register(registerPlaybookPatchRoutes, { prefix: '/api/playbook-patches' });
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

    return {
      backendUrl: `http://127.0.0.1:${backendPort}`,
      db,
      deckAlpha,
      store,
    };
  }

  it('one call returns all eleven fields with values equal to the two-call results', async () => {
    const { backendUrl, deckAlpha } = await buildListeningBackend();
    const started = await startMcpServer(backendUrl, 'standard');
    mcpServer = started.server;

    const deckHeaders = { [AGENT_DECK_DECK_ID_HEADER]: deckAlpha.id };
    const sessionId = await openSession(started.port, 1, deckHeaders);

    const tools = await listTools(started.port, sessionId, 2, deckHeaders);
    expect(tools.map((tool) => tool.name)).toContain('get_session_context');
    const bound = await callToolMcpResult(
      started.port,
      sessionId,
      'bind_workspace',
      { workspaceRoot: '/tmp/agent-deck-context', deckId: deckAlpha.id },
      11,
      deckHeaders,
    );
    expect(bound.isError).toBe(false);

    const binding = await callToolMcpResult(
      started.port,
      sessionId,
      'get_session_binding',
      {},
      12,
      deckHeaders,
    );
    const deck = await callToolMcpResult(
      started.port,
      sessionId,
      'get_bound_deck',
      {},
      13,
      deckHeaders,
    );
    const context = await callToolMcpResult(
      started.port,
      sessionId,
      'get_session_context',
      {},
      14,
      deckHeaders,
    );
    const compactFalse = await callToolMcpResult(
      started.port,
      sessionId,
      'get_session_context',
      { verbose: false },
      15,
      deckHeaders,
    );
    const verbose = await callToolMcpResult(
      started.port,
      sessionId,
      'get_session_context',
      { verbose: true },
      16,
      deckHeaders,
    );

    expect(context.isError).toBe(false);
    expect(compactFalse.isError).toBe(false);
    expect(verbose.isError).toBe(false);
    for (const field of REQUIRED_CONTEXT_FIELDS) {
      expect(context.data, `missing field ${field}`).toHaveProperty(field);
    }

    // Binding identity matches the get_session_binding result.
    expect(context.data.workspaceRoot).toBe(binding.data.workspaceRoot);
    expect(context.data.effective_deck_id).toBe(binding.data.effective_deck_id);
    expect(context.data.effective_deck_name).toBe(binding.data.effective_deck_name);
    expect(context.data.effective_deck_source).toBe(binding.data.effective_deck_source);
    expect(context.data.active_source).toBe(binding.data.active_source);
    expect(context.data.badge).toBe(binding.data.badge);
    expect(context.data.display_summary).toBe(binding.data.display_summary);

    // Default (omitted or verbose:false) is the compact projection: exact
    // allowlist keys per entry, values still equal to the full records.
    expect(compactFalse.data).toEqual(context.data);
    expectCompactInventories(context.data, deck.data);
    expectCompactInventories(compactFalse.data, deck.data);

    // verbose:true preserves the prior full authorized payload, including
    // full array equality with get_bound_deck.
    expect(verbose.data.services).toEqual(deck.data.services);
    expect(verbose.data.credentials).toEqual(deck.data.credentials);
    expect(verbose.data.playbooks).toEqual(deck.data.playbooks);
    // Every non-inventory field is identical across modes.
    for (const field of REQUIRED_CONTEXT_FIELDS) {
      if (field === 'services' || field === 'credentials') continue;
      expect(verbose.data[field], `verbose ${field}`).toEqual(context.data[field]);
    }

    // Playbooks stay lazy summaries in both modes: id/title/triggers only.
    expect(context.data.playbooks).toEqual(deck.data.playbooks);
    const playbooks = context.data.playbooks as Array<Record<string, unknown>>;
    expect(playbooks.length).toBeGreaterThan(0);
    for (const playbook of playbooks) {
      expect(Object.keys(playbook).sort()).toEqual(PLAYBOOK_SUMMARY_KEYS);
    }
    expect(JSON.stringify(context.data)).not.toContain('Keep it short');
    expect(JSON.stringify(verbose.data)).not.toContain('Keep it short');

    // NOT-375: empty instructions read as '' on both tools — never null, never omitted.
    expect(context.data.operatingInstructions).toBe('');
    expect(deck.data.operatingInstructions).toBe('');
  });

  it('default compact response omits OAuth, local-launch, keychain, and header sentinels; verbose keeps them', async () => {
    const { backendUrl, db, deckAlpha } = await buildListeningBackend();
    const sentinelService = await db.createService({
      name: 'sentinel-svc',
      type: 'local-mcp',
      url: 'https://sentinel.internal.invalid/mcp',
      description: 'SENTINEL-DESCRIPTION',
      oauthClientId: 'SENTINEL-OAUTH-CLIENT-ID',
      oauthAuthorizationUrl: 'https://sentinel.internal.invalid/SENTINEL-OAUTH-AUTH-URL',
      localCommand: 'SENTINEL-LOCAL-COMMAND',
      localWorkingDir: '/tmp/SENTINEL-LOCAL-WORKDIR',
      headers: { 'x-sentinel-trace': 'SENTINEL-HEADER-VALUE' },
    });
    await db.addServiceToDeck({ deckId: deckAlpha.id, serviceId: sentinelService.id, position: 1 });
    const sentinelCredential = await db.createCredential({
      id: 'cred_sentinel_test',
      label: 'Sentinel key',
      scheme: 'bearer',
      envName: 'SENTINEL_API_KEY',
      keychainAccount: 'SENTINEL-KEYCHAIN-ACCOUNT',
      tags: ['SENTINEL-TAG'],
      hasSecret: false,
    });
    await db.addCredentialToDeck({
      deckId: deckAlpha.id,
      credentialId: sentinelCredential.id,
      position: 1,
    });

    const started = await startMcpServer(backendUrl, 'standard');
    mcpServer = started.server;
    const deckHeaders = { [AGENT_DECK_DECK_ID_HEADER]: deckAlpha.id };
    const sessionId = await openSession(started.port, 1, deckHeaders);

    const bound = await callToolMcpResult(started.port, sessionId, 'get_bound_deck', {}, 2, deckHeaders);
    const compact = await callToolMcpResult(started.port, sessionId, 'get_session_context', {}, 3, deckHeaders);
    const verbose = await callToolMcpResult(
      started.port, sessionId, 'get_session_context', { verbose: true }, 4, deckHeaders,
    );
    expect(compact.isError).toBe(false);
    expect(verbose.isError).toBe(false);

    const sentinels = [
      'SENTINEL-OAUTH-CLIENT-ID',
      'SENTINEL-OAUTH-AUTH-URL',
      'SENTINEL-LOCAL-COMMAND',
      'SENTINEL-LOCAL-WORKDIR',
      'SENTINEL-HEADER-VALUE',
      'SENTINEL-KEYCHAIN-ACCOUNT',
      'SENTINEL-TAG',
      'SENTINEL-DESCRIPTION',
      'sentinel.internal.invalid',
    ];
    const compactText = JSON.stringify(compact.data);
    for (const sentinel of sentinels) {
      expect(compactText, `compact response must omit sentinel ${sentinel}`).not.toContain(sentinel);
    }
    // Integration configuration survives in verbose mode (prior payload).
    const verboseText = JSON.stringify(verbose.data);
    for (const sentinel of [
      'SENTINEL-OAUTH-CLIENT-ID',
      'SENTINEL-LOCAL-COMMAND',
      'SENTINEL-HEADER-VALUE',
    ]) {
      expect(verboseText, `verbose response must retain sentinel ${sentinel}`).toContain(sentinel);
    }
    expect(verbose.data.services).toEqual(bound.data.services);
    expect(verbose.data.credentials).toEqual(bound.data.credentials);
    expectCompactInventories(compact.data, bound.data);
  });

  it('empty deck returns empty arrays in both modes', async () => {
    const { backendUrl, db } = await buildListeningBackend();
    const emptyDeck = await db.createDeck({ name: 'empty-deck' });
    const started = await startMcpServer(backendUrl, 'standard');
    mcpServer = started.server;

    const headers = { [AGENT_DECK_DECK_ID_HEADER]: emptyDeck.id };
    const sessionId = await openSession(started.port, 1, headers);
    const compact = await callToolMcpResult(started.port, sessionId, 'get_session_context', {}, 2, headers);
    const verbose = await callToolMcpResult(
      started.port, sessionId, 'get_session_context', { verbose: true }, 3, headers,
    );
    expect(compact.isError).toBe(false);
    expect(verbose.isError).toBe(false);
    for (const [mode, result] of [['default', compact], ['verbose', verbose]] as const) {
      expect(result.data.services, `${mode} services`).toEqual([]);
      expect(result.data.credentials, `${mode} credentials`).toEqual([]);
      expect(result.data.playbooks, `${mode} playbooks`).toEqual([]);
      expect(result.data.operatingInstructions, `${mode} operatingInstructions`).toBe('');
      expect(result.data.effective_deck_id, `${mode} effective_deck_id`).toBe(emptyDeck.id);
    }
  });

  it('leader-shaped fixture: compact default is at least 50% smaller and under 10,000 bytes', async () => {
    const { backendUrl, db, deckAlpha } = await buildListeningBackend();
    const longText = 'x'.repeat(120);
    for (let i = 0; i < 20; i += 1) {
      const service = await db.createService({
        name: `sized-svc-${i}`,
        type: 'mcp',
        url: `https://sized-service-${i}.internal.invalid/${'p'.repeat(80)}/mcp`,
        description: `Sized service ${i} ${longText}`,
        oauthClientId: `sized-oauth-client-${i}`,
        oauthAuthorizationUrl: `https://sized-service-${i}.internal.invalid/oauth/authorize?state=${longText}`,
        oauthTokenUrl: `https://sized-service-${i}.internal.invalid/oauth/token?state=${longText}`,
        headers: { 'x-trace': `${longText}-${i}` },
      });
      await db.addServiceToDeck({ deckId: deckAlpha.id, serviceId: service.id, position: 10 + i });
    }
    for (let i = 0; i < 16; i += 1) {
      const credential = await db.createCredential({
        id: `cred_sized_${i}`,
        label: `Sized credential label number ${i} ${longText.slice(0, 40)}`,
        scheme: 'bearer',
        envName: `SIZED_CREDENTIAL_${i}_API_KEY`,
        keychainAccount: `cred_sized_${i}`,
        tags: [`tag-alpha-${i}`, `tag-beta-${i}`, `tag-gamma-${i}`],
        hasSecret: false,
      });
      await db.addCredentialToDeck({ deckId: deckAlpha.id, credentialId: credential.id, position: 10 + i });
    }
    for (let i = 0; i < 8; i += 1) {
      const playbook = await db.createPlaybook({
        id: `pb_sized_${i}`,
        title: `Sized playbook ${i} with a reasonably long title`,
        body: '## Gotchas\n- Sized body never ships in summaries.\n',
        triggers: [`sized trigger alpha ${i}`, `sized trigger beta ${i}`, `sized trigger gamma ${i}`],
      });
      await db.addPlaybookToDeck({ deckId: deckAlpha.id, playbookId: playbook.id, position: 10 + i });
    }
    await db.updateDeck(deckAlpha.id, {
      operatingInstructions: `Sized instructions. ${'Follow the sized playbook carefully. '.repeat(24)}\n`,
    });

    const started = await startMcpServer(backendUrl, 'standard');
    mcpServer = started.server;
    const deckHeaders = { [AGENT_DECK_DECK_ID_HEADER]: deckAlpha.id };
    const sessionId = await openSession(started.port, 1, deckHeaders);

    const getDeckSpy = vi.spyOn(db, 'getDeck');
    const readsFor = async (tool: string, args: Record<string, unknown>, id: number) => {
      getDeckSpy.mockClear();
      const result = await callToolMcpResult(started.port, sessionId, tool, args, id, deckHeaders);
      return { result, deckReads: getDeckSpy.mock.calls.length };
    };
    const compact = await readsFor('get_session_context', {}, 2);
    const verbose = await readsFor('get_session_context', { verbose: true }, 3);
    const bound = await readsFor('get_bound_deck', {}, 4);
    getDeckSpy.mockRestore();

    expect(compact.result.isError).toBe(false);
    expect(verbose.result.isError).toBe(false);
    // One authorized deck read per call in every mode — the compact
    // projection adds no startup request.
    expect(compact.deckReads, 'compact deck reads').toBeGreaterThan(0);
    expect(compact.deckReads, 'compact must read the deck exactly as verbose does').toBe(verbose.deckReads);
    expect(verbose.deckReads, 'verbose must read the deck exactly as get_bound_deck does').toBe(bound.deckReads);

    const compactBytes = utf8Bytes(compact.result.data);
    const verboseBytes = utf8Bytes(verbose.result.data);
    const reduction = 1 - compactBytes / verboseBytes;
    expect(
      compactBytes,
      `compact ${compactBytes}B vs verbose ${verboseBytes}B (reduction ${(reduction * 100).toFixed(1)}%)`,
    ).toBeLessThan(10_000);
    expect(reduction, `reduction ${(reduction * 100).toFixed(1)}% (${verboseBytes}B -> ${compactBytes}B)`).toBeGreaterThanOrEqual(0.5);

    // Returned service IDs still pair with the full records for discovery.
    expectCompactInventories(compact.result.data, bound.result.data);
  });

  it('NOT-375: both tools return the bound deck exact operatingInstructions without leaking another deck', async () => {
    const { backendUrl, db, deckAlpha } = await buildListeningBackend();
    await db.updateDeck(deckAlpha.id, { operatingInstructions: 'ALPHA-OPERATING-INSTRUCTIONS\n' });
    await db.createDeck({ name: 'beta', operatingInstructions: 'BETA-OPERATING-INSTRUCTIONS\n' });
    const started = await startMcpServer(backendUrl, 'standard');
    mcpServer = started.server;

    const headersA = { [AGENT_DECK_DECK_ID_HEADER]: deckAlpha.id };
    const sessionA = await openSession(started.port, 1, headersA);
    const context = await callToolMcpResult(
      started.port,
      sessionA,
      'get_session_context',
      {},
      2,
      headersA,
    );
    const bound = await callToolMcpResult(
      started.port,
      sessionA,
      'get_bound_deck',
      {},
      3,
      headersA,
    );

    expect(context.isError).toBe(false);
    expect(bound.isError).toBe(false);
    expect(context.data.operatingInstructions).toBe('ALPHA-OPERATING-INSTRUCTIONS\n');
    expect(bound.data.operatingInstructions).toBe('ALPHA-OPERATING-INSTRUCTIONS\n');
    // No other deck's value leaks into this session.
    expect(JSON.stringify(context.data)).not.toContain('BETA-OPERATING-INSTRUCTIONS');
    expect(JSON.stringify(bound.data)).not.toContain('BETA-OPERATING-INSTRUCTIONS');
  });

  it('NOT-375: concurrent sessions keep isolated operatingInstructions before and after one session switches', async () => {
    const { backendUrl, db, deckAlpha, store } = await buildListeningBackend();
    await db.updateDeck(deckAlpha.id, { operatingInstructions: 'ALPHA-OPERATING-INSTRUCTIONS\n' });
    const deckBeta = await db.createDeck({ name: 'beta', operatingInstructions: 'BETA-OPERATING-INSTRUCTIONS\n' });
    const deckGamma = await db.createDeck({ name: 'gamma', operatingInstructions: 'GAMMA-OPERATING-INSTRUCTIONS\n' });
    const started = await startMcpServer(backendUrl, 'standard');
    mcpServer = started.server;

    const headersA = { [AGENT_DECK_DECK_ID_HEADER]: deckAlpha.id };
    const headersG = { [AGENT_DECK_DECK_ID_HEADER]: deckGamma.id };
    const sessionA = await openSession(started.port, 1, headersA);
    const sessionG = await openSession(started.port, 10, headersG);

    const [contextA, contextG] = await Promise.all([
      callToolMcpResult(started.port, sessionA, 'get_session_context', {}, 2, headersA),
      callToolMcpResult(started.port, sessionG, 'get_session_context', {}, 12, headersG),
    ]);
    expect(contextA.isError).toBe(false);
    expect(contextG.isError).toBe(false);
    expect(contextA.data.operatingInstructions).toBe('ALPHA-OPERATING-INSTRUCTIONS\n');
    expect(contextG.data.operatingInstructions).toBe('GAMMA-OPERATING-INSTRUCTIONS\n');

    // Session A requests a session-only switch to beta; the dashboard commits it.
    const requested = await callToolMcpResult(
      started.port,
      sessionA,
      'switch_deck',
      { target: 'beta' },
      3,
      headersA,
    );
    expect(requested.isError).toBe(false);
    expect(requested.data.status).toBe('pending');

    const runtimeSessionId = store.findActiveRuntimeSessionByMcpSessionId(sessionA)?.sessionId;
    expect(runtimeSessionId).toBeTruthy();
    const resolve = await fetch(
      `${backendUrl}/api/trusted-session/deck-switch/${requested.data.requestId}/resolve`,
      {
        method: 'POST',
        headers: {
          ...dashboardAuthHeaders(store),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ runtimeSessionId, decision: 'session' }),
      },
    );
    expect(resolve.status).toBe(200);

    // Same transports — no reconnect — one live refresh each.
    const [afterA, afterG] = await Promise.all([
      callToolMcpResult(started.port, sessionA, 'get_session_context', {}, 4, headersA),
      callToolMcpResult(started.port, sessionG, 'get_session_context', {}, 13, headersG),
    ]);
    expect(afterA.isError).toBe(false);
    expect(afterA.data.effective_deck_id).toBe(deckBeta.id);
    expect(afterA.data.operatingInstructions).toBe('BETA-OPERATING-INSTRUCTIONS\n');
    expect(JSON.stringify(afterA.data)).not.toContain('ALPHA-OPERATING-INSTRUCTIONS');
    // Switched session, verbose mode: same binding fields and instructions,
    // inventories still the new deck's (beta carries no cards).
    const afterAVerbose = await callToolMcpResult(
      started.port,
      sessionA,
      'get_session_context',
      { verbose: true },
      5,
      headersA,
    );
    expect(afterAVerbose.isError).toBe(false);
    expect(afterAVerbose.data.effective_deck_id).toBe(deckBeta.id);
    expect(afterAVerbose.data.display_summary).toBe(afterA.data.display_summary);
    expect(afterAVerbose.data.operatingInstructions).toBe('BETA-OPERATING-INSTRUCTIONS\n');
    expect(afterAVerbose.data.services).toEqual(afterA.data.services);
    expect(afterAVerbose.data.credentials).toEqual(afterA.data.credentials);
    // The concurrent session is untouched by the switch.
    expect(afterG.isError).toBe(false);
    expect(afterG.data.effective_deck_id).toBe(deckGamma.id);
    expect(afterG.data.operatingInstructions).toBe('GAMMA-OPERATING-INSTRUCTIONS\n');
    expect(JSON.stringify(afterG.data)).not.toContain('BETA-OPERATING-INSTRUCTIONS');
    expect(JSON.stringify(afterG.data)).not.toContain('ALPHA-OPERATING-INSTRUCTIONS');
  });

  it('NOT-298: two concurrent launch sessions keep independent get_session_context defaults', async () => {
    const { backendUrl, db, deckAlpha } = await buildListeningBackend();
    const deckBeta = await db.createDeck({ name: 'beta' });
    const started = await startMcpServer(backendUrl, 'standard');
    mcpServer = started.server;

    const headersA = { [AGENT_DECK_DECK_ID_HEADER]: deckAlpha.id };
    const headersB = { [AGENT_DECK_DECK_ID_HEADER]: deckBeta.id };
    const sessionA = await openSession(started.port, 1, headersA);
    const sessionB = await openSession(started.port, 10, headersB);

    const [contextA, contextB] = await Promise.all([
      callToolMcpResult(started.port, sessionA, 'get_session_context', {}, 2, headersA),
      callToolMcpResult(started.port, sessionB, 'get_session_context', {}, 12, headersB),
    ]);

    expect(contextA.isError).toBe(false);
    expect(contextB.isError).toBe(false);
    expect(contextA.data.effective_deck_id).toBe(deckAlpha.id);
    expect(contextA.data.effective_deck_name).toBe('alpha');
    expect(contextA.data.effective_deck_source).toBe('launch');
    expect(contextA.data.display_summary).toContain('alpha');
    expect(contextB.data.effective_deck_id).toBe(deckBeta.id);
    expect(contextB.data.effective_deck_name).toBe('beta');
    expect(contextB.data.effective_deck_source).toBe('launch');
    expect(contextB.data.display_summary).toContain('beta');
    // Neither launch default leaks into the other concurrent session.
    expect(contextA.data.effective_deck_id).not.toBe(contextB.data.effective_deck_id);
    expect(contextA.data.display_summary).not.toBe(contextB.data.display_summary);
  });

  it('NOT-298: changing agent A launch header leaves live agent B default unchanged', async () => {
    const { backendUrl, db, deckAlpha } = await buildListeningBackend();
    const deckBeta = await db.createDeck({ name: 'beta' });
    const deckGamma = await db.createDeck({ name: 'gamma' });
    const started = await startMcpServer(backendUrl, 'standard');
    mcpServer = started.server;

    const headersA = { [AGENT_DECK_DECK_ID_HEADER]: deckAlpha.id };
    const headersB = { [AGENT_DECK_DECK_ID_HEADER]: deckBeta.id };
    const headersAUpdated = { [AGENT_DECK_DECK_ID_HEADER]: deckGamma.id };
    const sessionA = await openSession(started.port, 1, headersA);
    const sessionB = await openSession(started.port, 10, headersB);

    const contextBBefore = await callToolMcpResult(
      started.port,
      sessionB,
      'get_session_context',
      {},
      11,
      headersB,
    );
    expect(contextBBefore.isError).toBe(false);
    expect(contextBBefore.data.effective_deck_id).toBe(deckBeta.id);

    // Agent A's durable default is the connector header, not a server-side store.
    // A new session with A's updated header must not rebind B, and A's live
    // session keeps the header it connected with.
    const sessionAUpdated = await openSession(started.port, 20, headersAUpdated);
    const [contextALive, contextAUpdated, contextBAfter] = await Promise.all([
      callToolMcpResult(started.port, sessionA, 'get_session_context', {}, 2, headersA),
      callToolMcpResult(
        started.port,
        sessionAUpdated,
        'get_session_context',
        {},
        21,
        headersAUpdated,
      ),
      callToolMcpResult(started.port, sessionB, 'get_session_context', {}, 12, headersB),
    ]);

    expect(contextALive.isError).toBe(false);
    expect(contextALive.data.effective_deck_id).toBe(deckAlpha.id);
    expect(contextAUpdated.isError).toBe(false);
    expect(contextAUpdated.data.effective_deck_id).toBe(deckGamma.id);
    expect(contextBAfter.isError).toBe(false);
    expect(contextBAfter.data.effective_deck_id).toBe(deckBeta.id);
    expect(contextBAfter.data.display_summary).toBe(contextBBefore.data.display_summary);
  });

  it('unassigned session returns GRANT_REQUIRED with no deck metadata', async () => {
    const { backendUrl } = await buildListeningBackend();
    const started = await startMcpServer(backendUrl, 'standard');
    mcpServer = started.server;

    const init = await postInitialize(started.port, 1);
    expect(init.status).toBe(200);
    const sessionId = init.headers.get('mcp-session-id');
    expect(sessionId).toBeTruthy();

    const tools = await listTools(started.port, sessionId!, 2);
    expect(tools.map((tool) => tool.name)).toContain('get_session_context');

    const context = await callToolMcpResult(
      started.port,
      sessionId!,
      'get_session_context',
      {},
      3,
    );
    const verboseUnassigned = await callToolMcpResult(
      started.port,
      sessionId!,
      'get_session_context',
      { verbose: true },
      4,
    );
    expect(context.isError).toBe(true);
    expect(context.data).toEqual(unassignedDeckBinding());
    expect(context.data.error_code).toBe('GRANT_REQUIRED');
    expect(String(context.data.message ?? '')).toContain(UNASSIGNED_DECK_MESSAGE.slice(0, 20));
    // verbose:true keeps the same unassigned error — no mode widens access.
    expect(verboseUnassigned.isError).toBe(true);
    expect(verboseUnassigned.data).toEqual(context.data);
    expect(verboseUnassigned.data.error_code).toBe('GRANT_REQUIRED');
    // No deck metadata leaks through the bootstrap read.
    for (const field of ['effective_deck_id', 'effective_deck_name', 'services', 'credentials', 'playbooks', 'operatingInstructions'] as const) {
      expect(context.data, `leaked field ${field}`).not.toHaveProperty(field);
    }
  });

  it('NOT-1411: unknown launch deck answers 404 LAUNCH_DECK_INVALID with no OAuth challenge', async () => {
    const { backendUrl } = await buildListeningBackend();
    const started = await startMcpServer(backendUrl, 'standard');
    mcpServer = started.server;

    const init = await postInitialize(started.port, 1, 'vitest', {
      [AGENT_DECK_DECK_ID_HEADER]: '00000000-0000-4000-8000-000000000000',
    });
    expect(init.status).toBe(404);
    expect(init.headers.get('www-authenticate')).toBeNull();
    const body = (await init.json()) as { error?: { message?: string } };
    expect(body.error?.message ?? '').toContain('LAUNCH_DECK_INVALID');
    expect(body.error?.message ?? '').toContain('Deck not found');
  });

  it('revoked launch deck returns the existing deck error with no deck data serialized', async () => {
    const { backendUrl, db, deckAlpha } = await buildListeningBackend();
    const started = await startMcpServer(backendUrl, 'standard');
    mcpServer = started.server;

    const deckHeaders = { [AGENT_DECK_DECK_ID_HEADER]: deckAlpha.id };
    const sessionId = await openSession(started.port, 1, deckHeaders);

    // Revoke the launch deck after the session authenticated.
    expect(await db.deleteDeck(deckAlpha.id)).toBe(true);

    const context = await callToolMcpResult(
      started.port,
      sessionId,
      'get_session_context',
      {},
      2,
      deckHeaders,
    );
    const binding = await callToolMcpResult(
      started.port,
      sessionId,
      'get_session_binding',
      {},
      3,
      deckHeaders,
    );
    const deck = await callToolMcpResult(
      started.port,
      sessionId,
      'get_bound_deck',
      {},
      4,
      deckHeaders,
    );
    const verboseRevoked = await callToolMcpResult(
      started.port,
      sessionId,
      'get_session_context',
      { verbose: true },
      5,
      deckHeaders,
    );

    // The one-call bootstrap surfaces the same existing error as both
    // legacy calls — the shared /api/scope/deck authorization path, in
    // both compact and verbose modes.
    expect(verboseRevoked.isError).toBe(true);
    expect(verboseRevoked.data).toEqual(context.data);
    expect(context.isError).toBe(true);
    expect(binding.isError).toBe(true);
    expect(deck.isError).toBe(true);
    expect(context.data).toEqual(binding.data);
    expect(context.data).toEqual(deck.data);
    // The error serializes before any deck data: no deck fields, no deck text.
    for (const field of ['effective_deck_id', 'effective_deck_name', 'services', 'credentials', 'playbooks', 'operatingInstructions'] as const) {
      expect(context.data, `leaked field ${field}`).not.toHaveProperty(field);
    }
    expect(JSON.stringify(context.data)).not.toContain(deckAlpha.id);
    expect(JSON.stringify(context.data)).not.toContain('alpha');
  });

  function useIsolatedHome(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-not600-home-'));
    tmpDirs.push(dir);
    process.env.AGENT_DECK_HOME = dir;
    return dir;
  }

  function makeWorkspace(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-not600-ws-'));
    tmpDirs.push(dir);
    return dir;
  }

  it('NOT-600: unassigned folder falls back to the user default deck', async () => {
    const { backendUrl, deckAlpha } = await buildListeningBackend();
    const started = await startMcpServer(backendUrl, 'standard');
    mcpServer = started.server;

    useIsolatedHome();
    writeDefaultDeck({ deckId: deckAlpha.id, deckName: deckAlpha.name });

    const headers = { [AGENT_DECK_WORKSPACE_HEADER]: makeWorkspace() };
    const sessionId = await openSession(started.port, 1, headers);

    const context = await callToolMcpResult(
      started.port,
      sessionId,
      'get_session_context',
      {},
      2,
      headers,
    );
    expect(context.isError).toBe(false);
    expect(context.data.effective_deck_id).toBe(deckAlpha.id);
    expect(context.data.effective_deck_name).toBe('alpha');
    expect(context.data.active_source).toBe('default-deck');
    // NOT-601: the receipt names the silent default-deck fallback.
    expect(String(context.data.display_summary).endsWith('default deck, no folder pin')).toBe(true);
    expect(String(context.data.display_summary).split('default deck, no folder pin')).toHaveLength(2);

    const binding = await callToolMcpResult(
      started.port,
      sessionId,
      'get_session_binding',
      {},
      3,
      headers,
    );
    expect(binding.isError).toBe(false);
    expect(binding.data.active_deck_id).toBe(deckAlpha.id);
    expect(binding.data.active_source).toBe('default-deck');
    expect(String(binding.data.display_summary).endsWith('default deck, no folder pin')).toBe(true);

    // Default-deck session: requested mode projects identically, and
    // verbose:true matches get_bound_deck inventories exactly.
    const boundDeck = await callToolMcpResult(
      started.port,
      sessionId,
      'get_bound_deck',
      {},
      4,
      headers,
    );
    const verbose = await callToolMcpResult(
      started.port,
      sessionId,
      'get_session_context',
      { verbose: true },
      5,
      headers,
    );
    expect(verbose.isError).toBe(false);
    expect(verbose.data.services).toEqual(boundDeck.data.services);
    expect(verbose.data.credentials).toEqual(boundDeck.data.credentials);
    expect(verbose.data.active_source).toBe('default-deck');
    expectCompactInventories(context.data, boundDeck.data);
  });

  it('NOT-600: no default set stays explain-only with GRANT_REQUIRED unchanged', async () => {
    const { backendUrl } = await buildListeningBackend();
    const started = await startMcpServer(backendUrl, 'standard');
    mcpServer = started.server;

    useIsolatedHome();
    expect(readDefaultDeck()).toBeNull();

    const headers = { [AGENT_DECK_WORKSPACE_HEADER]: makeWorkspace() };
    const init = await postInitialize(started.port, 1, 'vitest', headers);
    expect(init.status).toBe(200);
    const sessionId = init.headers.get('mcp-session-id');
    expect(sessionId).toBeTruthy();

    const context = await callToolMcpResult(
      started.port,
      sessionId!,
      'get_session_context',
      {},
      2,
      headers,
    );
    expect(context.isError).toBe(true);
    expect(context.data).toEqual(unassignedDeckBinding());
    expect(context.data.error_code).toBe('GRANT_REQUIRED');
  });

  it('NOT-600: a default deck that no longer exists stays explain-only', async () => {
    const { backendUrl, db, deckAlpha } = await buildListeningBackend();
    const started = await startMcpServer(backendUrl, 'standard');
    mcpServer = started.server;

    useIsolatedHome();
    writeDefaultDeck({ deckId: deckAlpha.id, deckName: deckAlpha.name });
    expect(await db.deleteDeck(deckAlpha.id)).toBe(true);

    const headers = { [AGENT_DECK_WORKSPACE_HEADER]: makeWorkspace() };
    const init = await postInitialize(started.port, 1, 'vitest', headers);
    expect(init.status).toBe(200);
    const sessionId = init.headers.get('mcp-session-id');
    expect(sessionId).toBeTruthy();

    const context = await callToolMcpResult(
      started.port,
      sessionId!,
      'get_session_context',
      {},
      2,
      headers,
    );
    expect(context.isError).toBe(true);
    // NOT-606: still explain-only with the file left in place, but the
    // reply now names the missing default instead of behaving as if no
    // default was ever set.
    expect(context.data).toEqual(
      unassignedDeckBinding(undefined, { kind: 'missing', deckName: deckAlpha.name }),
    );
    expect(context.data.error_code).toBe('GRANT_REQUIRED');
    // No delete-time cascade: the file stays and is revalidated per initialize.
    expect(readDefaultDeck()?.deckId).toBe(deckAlpha.id);
  });

  it('NOT-1114: a host-skipped service is absent from session lists and calls fail fast', async () => {
    const db = new DatabaseManager(':memory:');
    const deck = await db.createDeck({ name: 'kite-planner' });
    const docmost = await db.createService({
      name: 'DocMost',
      type: 'mcp',
      url: 'https://docmost.internal.gokite.ai/mcp',
    });
    const linear = await db.createService({
      name: 'Linear',
      type: 'mcp',
      url: 'https://mcp.linear.app/mcp',
    });
    await db.addServiceToDeck({ deckId: deck.id, serviceId: docmost.id, position: 0 });
    await db.addServiceToDeck({ deckId: deck.id, serviceId: linear.id, position: 1 });

    const discoverTools = vi.fn(async () => [
      { name: 'list_issues', description: 'List issues', inputSchema: { type: 'object' } },
    ]);
    const callTool = vi.fn(async () => ({ content: [{ type: 'text', text: 'ok' }] }));
    const serviceManager = new ServiceManager(
      db,
      { discoverTools, callTool, invalidateClient: vi.fn() } as never,
      {
        discoverOAuth: vi.fn(async () => ({ hasOAuth: false })),
        getOAuthAuthState: vi.fn(async () => ({ authState: 'ok' as const })),
      } as never,
      { set: vi.fn(), get: vi.fn() } as never,
      undefined,
      undefined,
      undefined,
      new Set([docmost.id]),
    );

    const store = new TrustedSessionStore(db.getSqliteDatabase());
    const playbookManager = new PlaybookManager(db);
    const fastify = Fastify();
    fastify.decorate('db', db);
    fastify.decorate('trustedSessionStore', store);
    fastify.decorate('liveDisplayRegistry', new LiveDisplayRegistry());
    fastify.decorate('serviceManager', serviceManager);
    fastify.decorate('credentialManager', {
      get: async () => null,
      listForDeck: async () => [],
      isCredentialOnDeck: async () => false,
      applySecretStatus: async (credentials: unknown[]) => credentials,
      list: async () => [],
    });
    fastify.decorate('playbookManager', playbookManager);
    fastify.decorate('patchManager', new PatchManager(db, playbookManager));
    fastify.decorate('broadcastServiceUpdate', () => {});
    fastify.decorate('broadcastDeckUpdate', () => {});
    fastify.decorate('storeWriter', { writeDeck: async () => {} });
    registerHttpPolicyHook(fastify);
    await fastify.register(registerServiceRoutes, { prefix: '/api/services' });
    await fastify.register(registerPlaybookRoutes, { prefix: '/api/playbooks' });
    await fastify.register(registerCredentialRoutes, { prefix: '/api/credentials' });
    await fastify.register(registerDeckRoutes, {
      prefix: '/api/decks',
      storeWriter: { writeDeck: async () => {} } as never,
    });
    await fastify.register(registerTrustedSessionRoutes, { prefix: '/api/trusted-session' });
    await fastify.register(registerScopeRoutes, { prefix: '/api/scope' });
    await fastify.listen({ port: 0, host: '127.0.0.1' });
    servers.push(fastify);
    const address = fastify.server.address();
    const backendPort =
      typeof address === 'object' && address && 'port' in address ? address.port : 0;

    const started = await startMcpServer(`http://127.0.0.1:${backendPort}`, 'standard');
    mcpServer = started.server;
    const deckHeaders = { [AGENT_DECK_DECK_ID_HEADER]: deck.id };
    const sessionId = await openSession(started.port, 1, deckHeaders);

    const context = await callToolMcpResult(
      started.port, sessionId, 'get_session_context', {}, 2, deckHeaders,
    );
    expect(context.isError).toBe(false);
    const contextServiceIds = (context.data.services as Array<{ id: string }>).map(
      (s) => s.id,
    );
    expect(contextServiceIds).toEqual([linear.id]);

    const boundDeck = await callToolMcpResult(
      started.port, sessionId, 'get_bound_deck', {}, 3, deckHeaders,
    );
    expect(
      (boundDeck.data.services as Array<{ id: string }>).map((s) => s.id),
    ).toEqual([linear.id]);

    const listed = await callToolMcpResult(
      started.port, sessionId, 'list_service_tools',
      { serviceId: docmost.id }, 4, deckHeaders,
    );
    const listedText = JSON.stringify(listed);
    expect(listedText).toContain('DocMost');
    expect(listedText).toContain('not loaded on this host');
    expect(listedText).toContain('host-services.json');
    expect(
      discoverTools.mock.calls.map(
        (call) => (call[0] as { id: string }).id,
      ),
    ).not.toContain(docmost.id);

    const called = await callToolMcpResult(
      started.port, sessionId, 'call_service_tool',
      { serviceId: docmost.id, toolName: 'search_pages', arguments: {} },
      5, deckHeaders,
    );
    const calledText = JSON.stringify(called);
    expect(calledText).toContain('DocMost');
    expect(calledText).toContain('not loaded on this host');
    expect(calledText).toContain('host-services.json');
    expect(callTool).not.toHaveBeenCalled();
  });
});
