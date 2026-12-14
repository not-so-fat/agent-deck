import Database from 'better-sqlite3';
import Fastify from 'fastify';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import {
  AGENT_DECK_BRIDGE_LIVENESS_HEADER,
  AGENT_DECK_BRIDGE_LIVENESS_V1,
  AGENT_DECK_DECK_ID_HEADER,
  AGENT_DECK_PLAYBOOK_PIN_HEADER,
  AGENT_DECK_RUN_TOKEN_HEADER,
  AGENT_DECK_WORKSPACE_HEADER,
  generateId,
} from '@agent-deck/shared';
import type { ClientAdapter, NormalizedEvent } from './agent-run';
import { hashRunToken, mintRunToken, runPaths, writeRunTokenPointer } from './agent-run/records';
import { listRunWakes, runWakeHookFile } from './agent-run/wake';
import { createBackendAgentRunService } from './agent-run-api/host';
import { registerAgentRunRoutes } from './routes/agent-runs';
import {
  AgentDeckMCPServer,
  DEFAULT_LIVE_TOUCH_KEEPALIVE_MS,
  DEFAULT_TRANSPORT_IDLE_TTL_MS,
  DEFAULT_TRANSPORT_SWEEP_INTERVAL_MS,
  DEFAULT_UNPULSED_TRANSPORT_IDLE_TTL_MS,
  DEFAULT_UNREGISTER_CONCURRENCY,
  LIVE_TOUCH_KEEPALIVE_ENV_VAR,
  MCP_INITIALIZE_RATE_LIMIT,
  MCP_INITIALIZE_RATE_WINDOW_MS,
  MCP_REQUIRE_BEARER_ENV_VAR,
  UNPULSED_TRANSPORT_IDLE_TTL_ENV_VAR,
  resolveLiveTouchKeepAliveMs,
  resolveUnpulsedTransportIdleTtlMs,
} from './mcp-server';
import { dashboardAuthHeaders } from './test/auth-fixtures';
import type { McpSessionBindingStore } from './mcp-session-binding';
import {
  callToolMcpResult,
  installStrictConsoleCapture,
  openSession,
  startMcpServer,
} from './mcp-tools/test-harness';
import { AuditStore } from './audit/store';
import { ClientGrantStore } from './auth/client-grants';
import { DatabaseManager } from './models/database';
import { PatchManager } from './playbooks/patch-manager';
import { PlaybookManager } from './playbooks/playbook-manager';
import { registerPlaybookPatchRoutes } from './routes/playbook-patches';
import { registerDefaultDeckRoutes } from './routes/default-deck';
import { registerDeckRoutes } from './routes/decks';
import { LiveDisplayRegistry } from './scope/live-display-registry';
import { registerPlaybookRoutes } from './routes/playbooks';
import { registerScopeRoutes } from './routes/scope';
import { registerTrustedSessionRoutes } from './routes/trusted-session';
import { registerHttpPolicyHook } from './trusted-session/policy-hook';
import { TrustedSessionStore } from './trusted-session/store';

const MCP_ACCEPT = 'application/json, text/event-stream';

function initializePayload(id = 1) {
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

async function waitForMcpHealth(port: number): Promise<void> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      if (response.ok) {
        return;
      }
    } catch {
      // retry
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`MCP server on :${port} did not become healthy`);
}

async function postInitialize(port: number, id = 1) {
  return fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: MCP_ACCEPT,
    },
    body: JSON.stringify(initializePayload(id)),
  });
}

async function listTools(port: number, sessionId: string, id: number) {
  const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: MCP_ACCEPT,
      'mcp-session-id': sessionId,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'tools/list',
      params: {},
    }),
  });
  const body = await response.json();
  return body.result.tools as Array<{ name: string; inputSchema?: { required?: string[] } }>;
}

async function readStaleSessions(
  port: number,
): Promise<{ recoveredSessions: number; unresolvedSessions: number }> {
  const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
  return health.staleSessions;
}

describe('AgentDeckMCPServer streamable HTTP', () => {
  let port: number;
  let mcpServer: AgentDeckMCPServer;
  let consoleCapture: ReturnType<typeof installStrictConsoleCapture>;

  beforeAll(async () => {
    // Backend is intentionally unreachable (`:1`); allow expected unregister noise on stop.
    consoleCapture = installStrictConsoleCapture({
      allowPrefixes: ['Failed to call backend API'],
    });
    mcpServer = new AgentDeckMCPServer(0, 'http://127.0.0.1:1');
    await mcpServer.start();
    port = mcpServer.getPort();
    await waitForMcpHealth(port);
  });

  afterAll(async () => {
    await mcpServer.stop();
    consoleCapture.restore();
    consoleCapture.assertClean();
  });

  it('returns health metadata', async () => {
    const response = await fetch(`http://127.0.0.1:${port}/health`);
    const body = await response.json();
    expect(body.service).toBe('agent-deck-mcp-server');
  });

  it('allows multiple POST initialize sessions (regression: single global session)', async () => {
    const first = await postInitialize(port, 1);
    expect(first.status).toBe(200);
    const sessionOne = first.headers.get('mcp-session-id');
    expect(sessionOne).toBeTruthy();

    const second = await postInitialize(port, 2);
    expect(second.status).toBe(200);
    const sessionTwo = second.headers.get('mcp-session-id');
    expect(sessionTwo).toBeTruthy();
    expect(sessionTwo).not.toBe(sessionOne);
  });

  it('serves GET /mcp for an initialized session (Claude Code SSE stream)', async () => {
    const init = await postInitialize(port, 10);
    const sessionId = init.headers.get('mcp-session-id');
    expect(sessionId).toBeTruthy();

    const stream = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'GET',
      headers: {
        'mcp-session-id': sessionId!,
        Accept: 'text/event-stream',
      },
    });

    expect(stream.status).toBe(200);
    expect(stream.headers.get('content-type')).toContain('text/event-stream');
    await stream.body?.cancel();
  });

  it('limits hosted initialize floods, recovers, and never cuts an existing stream', async () => {
    const previousHostedMode = process.env.AGENT_DECK_HOSTED_MODE;
    process.env.AGENT_DECK_HOSTED_MODE = '1';
    let now = 25_000;
    // Reachable stub backend (same shape as the badge-flow stub below): the
    // rate limit under test never touches the backend, but every initialize
    // fire-and-forgets registerLiveDisplay and stop() drains unregister —
    // against an unreachable URL those are dozens of failing fetches whose
    // console noise and timing variance made this test fragile in CI.
    const stub = await startStubBackend();
    const server = new AgentDeckMCPServer(
      0,
      `http://127.0.0.1:${stub.port}`,
      undefined,
      '127.0.0.1',
      { now: () => now },
    );
    const capture = installStrictConsoleCapture({
      allowPrefixes: ['Failed to call backend API'],
    });
    await server.start();
    try {
      const limitedPort = server.getPort();
      const initialized: Response[] = [];
      for (let attempt = 0; attempt < MCP_INITIALIZE_RATE_LIMIT; attempt += 1) {
        initialized.push(await postInitialize(limitedPort, 1_000 + attempt));
      }
      expect(initialized.every((response) => response.status === 200)).toBe(true);
      await Promise.all(initialized.map((response) => response.arrayBuffer()));

      const limited = await postInitialize(limitedPort, 2_000);
      expect(limited.status).toBe(429);
      expect(limited.headers.get('retry-after')).toBe('60');
      await limited.arrayBuffer();

      const sessionId = initialized[0].headers.get('mcp-session-id')!;
      const stream = await fetch(`http://127.0.0.1:${limitedPort}/mcp`, {
        method: 'GET',
        headers: { 'mcp-session-id': sessionId, Accept: 'text/event-stream' },
      });
      expect(stream.status).toBe(200);

      now += MCP_INITIALIZE_RATE_WINDOW_MS;
      const recovered = await postInitialize(limitedPort, 2_001);
      expect(recovered.status).toBe(200);
      await recovered.arrayBuffer();
      await expect(listTools(limitedPort, sessionId, 2_002)).resolves.toEqual(expect.any(Array));
      expect(stream.body).not.toBeNull();
      await stream.body?.cancel();
      expect(stub.unhandled).toEqual([]);
    } finally {
      await server.stop();
      await stub.close();
      capture.restore();
      capture.assertClean();
      if (previousHostedMode === undefined) delete process.env.AGENT_DECK_HOSTED_MODE;
      else process.env.AGENT_DECK_HOSTED_MODE = previousHostedMode;
    }
  });

  it('rejects GET /mcp without a session id', async () => {
    const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'GET',
      headers: { Accept: 'text/event-stream' },
    });
    expect(response.status).toBe(400);
  });

  it('rejects non-initialize POST without a session id', async () => {
    const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: MCP_ACCEPT,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 99,
        method: 'tools/list',
        params: {},
      }),
    });
    expect(response.status).toBe(400);
  });

  it('does not expose removed repo-deck MCP tools', async () => {
    const init = await postInitialize(port, 50);
    const sessionId = init.headers.get('mcp-session-id');
    expect(sessionId).toBeTruthy();

    const tools = await listTools(port, sessionId!, 51);
    const names = tools.map((tool) => tool.name);
    expect(names).not.toContain('setup_repo_deck');
    expect(names).not.toContain('get_repo_deck_status');

    const bindWorkspace = tools.find((tool) => tool.name === 'bind_workspace');
    expect(bindWorkspace?.inputSchema?.required).toEqual(
      expect.arrayContaining(['workspaceRoot', 'deckId']),
    );

    expect(names).toContain('manage_deck_card');
    expect(names).toContain('list_collection');
    expect(names).toContain('get_bound_deck');
    expect(names).toContain('create_deck');
    expect(names).not.toContain('delete_service');
    expect(names).not.toContain('delete_playbook');
    expect(names).not.toContain('add_service_to_bound_deck');
    expect(names).not.toContain('list_playbooks');
  });

  // NOT-101: a restart wipes in-memory sessions. Clients must be able to tell
  // "your session is gone, re-initialize" apart from "your request was malformed".
  it('answers an unknown session id with 404 so the client re-initializes', async () => {
    const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: MCP_ACCEPT,
        'mcp-session-id': 'session-from-a-previous-process',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 60, method: 'tools/list', params: {} }),
    });

    expect(response.status).toBe(404);
    expect(response.headers.get('mcp-session-status')).toBe('expired');
    const body = await response.json();
    expect(body.error.code).toBe(-32001);
    expect(body.error.message).toContain('Session not found');
    expect(body.error.message).toContain('re-initialize');
  });

  it('answers GET /mcp for an unknown session with the same 404 signal', async () => {
    const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'GET',
      headers: { Accept: 'text/event-stream', 'mcp-session-id': 'gone-with-the-restart' },
    });

    expect(response.status).toBe(404);
    expect(response.headers.get('mcp-session-status')).toBe('expired');
    const body = await response.json();
    expect(body.error.code).toBe(-32001);
  });

  it('accepts an initialize that still carries a stale session id', async () => {
    const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: MCP_ACCEPT,
        'mcp-session-id': 'stale-but-re-initializing',
      },
      body: JSON.stringify(initializePayload(61)),
    });

    expect(response.status).toBe(200);
    const fresh = response.headers.get('mcp-session-id');
    expect(fresh).toBeTruthy();
    expect(fresh).not.toBe('stale-but-re-initializing');
  });

  it('reports instance identity and the stale-session tally on /health', async () => {
    await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: MCP_ACCEPT,
        'mcp-session-id': 'another-orphan',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 70, method: 'tools/list', params: {} }),
    });

    const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    expect(health.instanceId).toBeTruthy();
    expect(typeof health.startedAt).toBe('string');
    expect(typeof health.liveSessions).toBe('number');
    expect(health.staleSessions.count).toBeGreaterThan(0);
    expect(health.staleSessions.distinctSessions).toBeGreaterThan(0);
    expect(typeof health.staleSessions.lastAt).toBe('string');
  });

  // A handshake that names the session it lost only counts as recovery once the
  // replacement session exists — a rejected replay leaves the client stranded.
  it('keeps a stale session unresolved when its replayed handshake is rejected', async () => {
    const lost = 'session-whose-replay-gets-rejected';
    await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: MCP_ACCEPT,
        'mcp-session-id': lost,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 80, method: 'tools/list', params: {} }),
    });
    const stranded = await readStaleSessions(port);

    // The replay arrives with a launch deck the (unreachable) backend cannot
    // confirm, so it is rejected before any session is established.
    const rejected = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: MCP_ACCEPT,
        'x-agent-deck-deck-id': STUB_DECK_ID,
        'x-agent-deck-recovered-session': lost,
      },
      body: JSON.stringify(initializePayload(81)),
    });
    expect(rejected.status).toBe(401);

    const afterRejection = await readStaleSessions(port);
    expect(afterRejection.unresolvedSessions).toBe(stranded.unresolvedSessions);
    expect(afterRejection.recoveredSessions).toBe(stranded.recoveredSessions);

    // The same client succeeding on a later attempt does clear the warning.
    const accepted = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: MCP_ACCEPT,
        'x-agent-deck-recovered-session': lost,
      },
      body: JSON.stringify(initializePayload(82)),
    });
    expect(accepted.status).toBe(200);

    const afterRecovery = await readStaleSessions(port);
    expect(afterRecovery.unresolvedSessions).toBe(stranded.unresolvedSessions - 1);
    expect(afterRecovery.recoveredSessions).toBe(stranded.recoveredSessions + 1);
  });

  // A request that was already on the wire when the restart hit lands on the old
  // session id after its client has reconnected. The bridge answers it from the
  // replacement session and never handshakes again, so re-stranding the id here
  // would warn about a healthy client with nothing left to clear the warning.
  it('keeps a recovered client recovered when a straggler arrives on the old id', async () => {
    const lost = 'session-with-an-in-flight-request';
    const stale = async (id: number) =>
      fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: MCP_ACCEPT,
          'mcp-session-id': lost,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/list', params: {} }),
      });

    await stale(100);
    const stranded = await readStaleSessions(port);

    const recovered = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: MCP_ACCEPT,
        'x-agent-deck-recovered-session': lost,
      },
      body: JSON.stringify(initializePayload(101)),
    });
    expect(recovered.status).toBe(200);
    const afterRecovery = await readStaleSessions(port);
    expect(afterRecovery.unresolvedSessions).toBe(stranded.unresolvedSessions - 1);

    // The straggler: still a 404 so any client that did not recover re-initializes…
    expect((await stale(102)).status).toBe(404);

    // …but the tally still shows this client as one that came back. Only the
    // request counter moves, which is what it is: past activity.
    const afterStraggler = await readStaleSessions(port);
    expect(afterStraggler.unresolvedSessions).toBe(afterRecovery.unresolvedSessions);
    expect(afterStraggler.recoveredSessions).toBe(afterRecovery.recoveredSessions);
  });

  // A session this process ended is not a client left behind by a restart, so a
  // late request on it must not make `agent-deck status` warn about one.
  it('does not count a session it closed itself as a stranded client', async () => {
    const initialized = await postInitialize(port, 90);
    const sessionId = initialized.headers.get('mcp-session-id')!;
    expect(sessionId).toBeTruthy();
    const before = await readStaleSessions(port);

    const closed = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'DELETE',
      headers: { Accept: MCP_ACCEPT, 'mcp-session-id': sessionId },
    });
    expect(closed.status).toBeLessThan(400);

    // The straggler every client sends: an in-flight call, or the GET stream
    // reconnecting, after the session was terminated.
    const late = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: MCP_ACCEPT,
        'mcp-session-id': sessionId,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 91, method: 'tools/list', params: {} }),
    });

    // Still the spec answer, so the client re-initializes...
    expect(late.status).toBe(404);
    expect(late.headers.get('mcp-session-status')).toBe('expired');
    // ...but nothing is reported as stranded on a server that never restarted.
    const after = await readStaleSessions(port);
    expect(after).toEqual(before);
  });
});

import http from 'node:http';

const STUB_DECK_ID = '33333333-3333-4333-8333-333333333333';

type StubBackend = {
  port: number;
  liveDisplayBodies: any[];
  touches: string[];
  unregisters: string[];
  connects: any[];
  disconnects: any[];
  unhandled: string[];
  close: () => Promise<void>;
};

function startStubBackend(): Promise<StubBackend> {
  const liveDisplayBodies: any[] = [];
  const touches: string[] = [];
  const unregisters: string[] = [];
  const connects: any[] = [];
  const disconnects: any[] = [];
  const unhandled: string[] = [];
  const deck = {
    id: STUB_DECK_ID,
    name: 'Stub Deck',
    services: [{ type: 'mcp' }],
    credentials: [],
    playbooks: [{}],
  };

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      const respond = (body: unknown, status = 200) => {
        res.statusCode = status;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(body));
      };
      const url = req.url ?? '';
      if (req.method === 'GET' && (url === '/api/scope/deck' || url === `/api/decks/${STUB_DECK_ID}`)) {
        respond({ success: true, data: deck });
        return;
      }
      if (req.method === 'GET' && url === '/api/playbooks/summaries') {
        respond({ success: true, data: [] });
        return;
      }
      if (req.method === 'POST' && url === '/api/scope/live-display') {
        liveDisplayBodies.push(JSON.parse(raw));
        respond({ success: true, data: { badge: 'fox' } });
        return;
      }
      if (req.method === 'POST' && /^\/api\/scope\/live-display\/.+\/touch$/.test(url)) {
        touches.push(url);
        respond({ success: true });
        return;
      }
      if (req.method === 'DELETE' && /^\/api\/scope\/live-display\/[^/]+$/.test(url)) {
        unregisters.push(url);
        respond({ success: true });
        return;
      }
      if (req.method === 'POST' && url === '/api/scope/deck-workspace') {
        respond({ success: true, data: { ok: true } });
        return;
      }
      // NOT-191: launch-deck trust handshake so cleanup tests can bind a
      // session with a runtime session id (existing tests never call these).
      if (req.method === 'POST' && url === '/api/trusted-session/mcp/connect-deck') {
        const parsed = JSON.parse(raw || '{}');
        connects.push(parsed);
        respond({
          success: true,
          data: { sessionId: `runtime-${parsed.mcpSessionId ?? 'x'}`, deckId: parsed.deckId, mode: 'normal' },
        });
        return;
      }
      if (req.method === 'POST' && url === '/api/trusted-session/mcp/disconnect-deck') {
        disconnects.push(JSON.parse(raw || '{}'));
        respond({ success: true, data: { revoked: true } });
        return;
      }
      if (req.method === 'GET' && url === '/api/trusted-session/runtime-session') {
        respond({ success: true, data: { mode: 'normal', deckId: STUB_DECK_ID } });
        return;
      }
      unhandled.push(`${req.method} ${url}`);
      respond({ success: false, error: `stub: unhandled ${req.method} ${url}` }, 500);
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({
        port,
        liveDisplayBodies,
        touches,
        unregisters,
        connects,
        disconnects,
        unhandled,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

async function callTool(port: number, sessionId: string, name: string, args: unknown, id: number) {
  const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: MCP_ACCEPT,
      'mcp-session-id': sessionId,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
  const body = await response.json();
  return JSON.parse(body.result.content[0].text);
}

describe('session badge flow (stub backend)', () => {
  let stub: StubBackend;
  let badgePort: number;
  let badgeServer: AgentDeckMCPServer;
  let consoleCapture: ReturnType<typeof installStrictConsoleCapture>;

  beforeAll(async () => {
    consoleCapture = installStrictConsoleCapture();
    stub = await startStubBackend();
    badgeServer = new AgentDeckMCPServer(0, `http://127.0.0.1:${stub.port}`);
    await badgeServer.start();
    badgePort = badgeServer.getPort();
    await waitForMcpHealth(badgePort);
  });

  afterAll(async () => {
    await badgeServer.stop();
    await stub.close();
    expect(stub.unhandled, `Unhandled stub routes: ${stub.unhandled.join(', ')}`).toEqual([]);
    consoleCapture.restore();
    consoleCapture.assertClean();
  });

  it('bind_workspace registers clientName and echoes display_summary with badge', async () => {
    const init = await postInitialize(badgePort, 100);
    const sessionId = init.headers.get('mcp-session-id')!;

    const bound = await callTool(badgePort, sessionId, 'bind_workspace', {
      workspaceRoot: '/tmp/badge-repo',
      deckId: STUB_DECK_ID,
    }, 101);

    expect(bound.badge).toBe('fox');
    expect(bound.display_summary).toContain('⌘fox');
    expect(bound.display_summary).toContain('Stub Deck');
    expect(stub.liveDisplayBodies[0].clientName).toBe('vitest');

    const binding = await callTool(badgePort, sessionId, 'get_session_binding', {}, 102);
    expect(binding.badge).toBe('fox');
    expect(binding.display_summary).toContain('⌘fox');
  });

  it('fires a debounced activity touch on subsequent requests', async () => {
    const init = await postInitialize(badgePort, 200);
    const sessionId = init.headers.get('mcp-session-id')!;
    await callTool(badgePort, sessionId, 'bind_workspace', {
      workspaceRoot: '/tmp/touch-repo',
      deckId: STUB_DECK_ID,
    }, 201);

    const before = stub.touches.length;
    await callTool(badgePort, sessionId, 'get_session_binding', {}, 202);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(stub.touches.length).toBeGreaterThan(before);
  });

  it('NOT-191: a clean DELETE removes the transport, binding, badge, and live-display row', async () => {
    const internals = badgeServer as unknown as {
      sessions: Map<string, unknown>;
      sessionBinding: McpSessionBindingStore;
      badgeBySession: Map<string, string>;
      lastTouchAtMs: Map<string, number>;
      lastClientActivityAtMs: Map<string, number>;
    };
    const deckHeaders = { [AGENT_DECK_DECK_ID_HEADER]: STUB_DECK_ID };
    const init = await fetch(`http://127.0.0.1:${badgePort}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: MCP_ACCEPT,
        ...deckHeaders,
      },
      body: JSON.stringify(initializePayload(400)),
    });
    expect(init.status).toBe(200);
    await init.arrayBuffer();
    const sessionId = init.headers.get('mcp-session-id')!;
    expect(internals.sessions.has(sessionId)).toBe(true);
    // The launch handshake bound a trusted runtime session.
    expect(internals.sessionBinding.getBinding(sessionId).runtimeSessionId).toBe(
      `runtime-${sessionId}`,
    );
    // The fire-and-forget live-display registration lands the badge.
    for (let attempt = 0; attempt < 50 && !internals.badgeBySession.has(sessionId); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(internals.badgeBySession.get(sessionId)).toBe('fox');

    const closed = await fetch(`http://127.0.0.1:${badgePort}/mcp`, {
      method: 'DELETE',
      headers: { Accept: MCP_ACCEPT, 'mcp-session-id': sessionId, ...deckHeaders },
    });
    expect(closed.status).toBe(200);
    await closed.arrayBuffer();

    // The transport map clears in cleanup's synchronous prefix, but the badge,
    // binding, and backend calls clear after the disconnect/unregister
    // round-trips — poll for the fully-cleaned terminal state, not the map.
    const cleanedUp = () =>
      !internals.sessions.has(sessionId) &&
      !internals.badgeBySession.has(sessionId) &&
      internals.sessionBinding.getBinding(sessionId).runtimeSessionId === undefined &&
      stub.unregisters.some((url) => url.includes(encodeURIComponent(sessionId))) &&
      stub.disconnects.some((body) => body.mcpSessionId === sessionId);
    for (let attempt = 0; attempt < 100 && !cleanedUp(); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(internals.sessions.has(sessionId)).toBe(false);
    expect(internals.badgeBySession.has(sessionId)).toBe(false);
    expect(internals.lastTouchAtMs.has(sessionId)).toBe(false);
    expect(internals.lastClientActivityAtMs.has(sessionId)).toBe(false);
    expect(internals.sessionBinding.getBinding(sessionId).runtimeSessionId).toBeUndefined();
    expect(internals.sessionBinding.hasSessionDeckOverride(sessionId)).toBe(false);
    expect(internals.sessionBinding.isLaunchSession(sessionId)).toBe(false);
    expect(
      stub.unregisters.some((url) => url.includes(encodeURIComponent(sessionId))),
    ).toBe(true);
    expect(stub.disconnects.some((body) => body.mcpSessionId === sessionId)).toBe(true);

    // And the closed session answers the spec expiry signal afterwards.
    const late = await fetch(`http://127.0.0.1:${badgePort}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: MCP_ACCEPT,
        'mcp-session-id': sessionId,
        ...deckHeaders,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 401, method: 'tools/list', params: {} }),
    });
    expect(late.status).toBe(404);
    await late.arrayBuffer();
  });
});

describe('live-display keep-alive (NOT-309)', () => {
  it('resolveLiveTouchKeepAliveMs defaults, clamps, and parses', () => {
    // Default 5 minutes under the default 30-minute stale bound.
    expect(resolveLiveTouchKeepAliveMs(undefined, 30 * 60_000)).toBe(
      DEFAULT_LIVE_TOUCH_KEEPALIVE_MS,
    );
    expect(resolveLiveTouchKeepAliveMs('', 30 * 60_000)).toBe(DEFAULT_LIVE_TOUCH_KEEPALIVE_MS);
    // Shortened stale bound clamps the default under a third of the bound.
    expect(resolveLiveTouchKeepAliveMs(undefined, 6_000)).toBe(2_000);
    // Disabled expiry keeps the plain default.
    expect(resolveLiveTouchKeepAliveMs(undefined, 0)).toBe(DEFAULT_LIVE_TOUCH_KEEPALIVE_MS);
    // Explicit values win, including 0 to disable.
    expect(resolveLiveTouchKeepAliveMs('1000', 30 * 60_000)).toBe(1_000);
    expect(resolveLiveTouchKeepAliveMs('0', 30 * 60_000)).toBe(0);
    // Invalid values fall back.
    expect(resolveLiveTouchKeepAliveMs('nope', 30 * 60_000)).toBe(
      DEFAULT_LIVE_TOUCH_KEEPALIVE_MS,
    );
    expect(resolveLiveTouchKeepAliveMs('-3', 30 * 60_000)).toBe(DEFAULT_LIVE_TOUCH_KEEPALIVE_MS);
    // NOT-309 repair round 2: a tiny stale bound clamps to a 1ms floor instead
    // of rounding the keep-alive interval down to 0 (disabled).
    expect(resolveLiveTouchKeepAliveMs(undefined, 2)).toBe(1);
    expect(resolveLiveTouchKeepAliveMs(undefined, 1)).toBe(1);
  });

  it('a touch-miss (found:false) re-registers the still-connected session', async () => {
    // A live session swept during a host sleep must return to the registry
    // without a reconnect; an explicit found:false is the trigger, while an
    // older backend answering {} stays a quiet no-op.
    const server = new AgentDeckMCPServer(0, 'http://127.0.0.1:1');
    const internals = server as unknown as {
      sessions: Map<string, unknown>;
      badgeBySession: Map<string, string>;
      touchLiveDisplay: (id: string, force?: boolean) => void;
    };
    // Fake session mirrors the real McpSession shape closely enough for the
    // re-register path (`server.server.getClientVersion()`); a bare
    // `server: {}` throws there and the re-register POST never fires.
    internals.sessions.set('s1', {
      transport: {},
      server: { server: { getClientVersion: () => undefined } },
    });
    internals.badgeBySession.set('s1', 'fox');
    const liveDisplayPosts: string[] = [];
    vi.stubGlobal('fetch', async (url: unknown, init?: { method?: string }) => {
      const target = String(url);
      const method = init?.method ?? 'GET';
      if (target.endsWith('/api/scope/deck')) {
        return {
          ok: true,
          json: async () => ({
            success: true,
            data: { id: STUB_DECK_ID, name: 'Stub Deck', services: [], credentials: [], playbooks: [] },
          }),
        };
      }
      if (target.endsWith('/touch')) {
        return { ok: true, json: async () => ({ success: true, data: { found: false } }) };
      }
      if (target.endsWith('/api/scope/live-display') && method === 'POST') {
        liveDisplayPosts.push(target);
        return { ok: true, json: async () => ({ success: true, data: { badge: 'fox' } }) };
      }
      return { ok: true, json: async () => ({ success: true, data: {} }) };
    });
    try {
      internals.touchLiveDisplay('s1', true);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(liveDisplayPosts.length).toBeGreaterThanOrEqual(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a touch-miss after the transport closed does not resurrect the session', async () => {
    // Close race: a keep-alive touch in flight when transport.onclose sends
    // DELETE can answer found:false after the entry is gone. The session is
    // no longer in the open-transport map, so no re-register may fire.
    const server = new AgentDeckMCPServer(0, 'http://127.0.0.1:1');
    const internals = server as unknown as {
      sessions: Map<string, unknown>;
      badgeBySession: Map<string, string>;
      touchLiveDisplay: (id: string, force?: boolean) => void;
    };
    // Badge lingers (clearSession runs in the unregister .finally) but the
    // transport is gone — exactly the in-flight-touch ordering on close.
    internals.badgeBySession.set('s1', 'fox');
    const liveDisplayPosts: string[] = [];
    vi.stubGlobal('fetch', async (url: unknown, init?: { method?: string }) => {
      const target = String(url);
      if (target.endsWith('/touch')) {
        return { ok: true, json: async () => ({ success: true, data: { found: false } }) };
      }
      if (target.endsWith('/api/scope/live-display') && (init?.method ?? 'GET') === 'POST') {
        liveDisplayPosts.push(target);
      }
      return { ok: true, json: async () => ({ success: true, data: {} }) };
    });
    try {
      internals.touchLiveDisplay('s1', true);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(liveDisplayPosts).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a touch answered without found (older backend) does not re-register', async () => {
    const server = new AgentDeckMCPServer(0, 'http://127.0.0.1:1');
    const internals = server as unknown as {
      sessions: Map<string, unknown>;
      badgeBySession: Map<string, string>;
      touchLiveDisplay: (id: string, force?: boolean) => void;
    };
    internals.sessions.set('s1', { transport: {}, server: {} });
    internals.badgeBySession.set('s1', 'fox');
    const liveDisplayPosts: string[] = [];
    vi.stubGlobal('fetch', async (url: unknown, init?: { method?: string }) => {
      const target = String(url);
      if (target.endsWith('/touch')) {
        return { ok: true, json: async () => ({ success: true }) };
      }
      if (target.endsWith('/api/scope/live-display') && (init?.method ?? 'GET') === 'POST') {
        liveDisplayPosts.push(target);
      }
      return { ok: true, json: async () => ({ success: true, data: {} }) };
    });
    try {
      internals.touchLiveDisplay('s1', true);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(liveDisplayPosts).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keep-alive timer touches open sessions and stops with the server (no sockets)', async () => {
    vi.useFakeTimers();
    const previous = process.env[LIVE_TOUCH_KEEPALIVE_ENV_VAR];
    process.env[LIVE_TOUCH_KEEPALIVE_ENV_VAR] = '1000';
    try {
      const server = new AgentDeckMCPServer(0, 'http://127.0.0.1:1');
      const internals = server as unknown as {
        sessions: Map<string, unknown>;
        badgeBySession: Map<string, string>;
        startLiveDisplayKeepAlive: () => void;
        stopLiveDisplayKeepAlive: () => void;
      };
      internals.sessions.set('s1', { transport: {}, server: {} });
      internals.badgeBySession.set('s1', 'fox');
      const touched: string[] = [];
      vi.stubGlobal('fetch', async (url: unknown) => {
        touched.push(String(url));
        return { ok: true, json: async () => ({ success: true, data: {} }) };
      });

      internals.startLiveDisplayKeepAlive();
      await vi.advanceTimersByTimeAsync(3500);
      expect(touched.filter((url) => url.endsWith('/touch')).length).toBeGreaterThanOrEqual(3);

      internals.stopLiveDisplayKeepAlive();
      const frozen = touched.length;
      await vi.advanceTimersByTimeAsync(5000);
      expect(touched.length).toBe(frozen);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
      if (previous === undefined) {
        delete process.env[LIVE_TOUCH_KEEPALIVE_ENV_VAR];
      } else {
        process.env[LIVE_TOUCH_KEEPALIVE_ENV_VAR] = previous;
      }
    }
  });

  it('skips heartbeat-capable sessions but keeps touching legacy ones', async () => {
    // NOT-191: the server-owned keep-alive is compatibility behavior for
    // legacy/unknown clients only. A capable bridge owns the pulse, so a
    // server touch for it would defeat the stale sweep after an abandon.
    const stub = await startStubBackend();
    const previous = process.env[LIVE_TOUCH_KEEPALIVE_ENV_VAR];
    process.env[LIVE_TOUCH_KEEPALIVE_ENV_VAR] = '50';
    const server = new AgentDeckMCPServer(0, `http://127.0.0.1:${stub.port}`);
    const consoleCapture = installStrictConsoleCapture();
    await server.start();
    try {
      const port = server.getPort();
      await waitForMcpHealth(port);

      const legacyInit = await postInitialize(port, 310);
      const legacyId = legacyInit.headers.get('mcp-session-id')!;
      await callTool(port, legacyId, 'bind_workspace', {
        workspaceRoot: '/tmp/keepalive-legacy',
        deckId: STUB_DECK_ID,
      }, 311);

      const capableInit = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: MCP_ACCEPT,
          [AGENT_DECK_BRIDGE_LIVENESS_HEADER]: AGENT_DECK_BRIDGE_LIVENESS_V1,
        },
        body: JSON.stringify(initializePayload(320)),
      });
      expect(capableInit.status).toBe(200);
      const capableId = capableInit.headers.get('mcp-session-id')!;
      await callTool(port, capableId, 'bind_workspace', {
        workspaceRoot: '/tmp/keepalive-capable',
        deckId: STUB_DECK_ID,
      }, 321);

      // Let the keep-alive fire several times with no further tool calls.
      await new Promise((resolve) => setTimeout(resolve, 400));
      const touches = [...stub.touches];
      expect(touches.some((url) => url.includes(encodeURIComponent(legacyId)))).toBe(true);
      expect(touches.some((url) => url.includes(encodeURIComponent(capableId)))).toBe(false);

      // ...while a client pulse on the capable session still refreshes it.
      const before = stub.touches.length;
      await callTool(port, capableId, 'get_session_binding', {}, 322);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(stub.touches.length).toBeGreaterThan(before);
      expect(stub.touches.some((url) => url.includes(encodeURIComponent(capableId)))).toBe(true);
    } finally {
      if (previous === undefined) {
        delete process.env[LIVE_TOUCH_KEEPALIVE_ENV_VAR];
      } else {
        process.env[LIVE_TOUCH_KEEPALIVE_ENV_VAR] = previous;
      }
      await server.stop();
      await stub.close();
      expect(stub.unhandled, `Unhandled stub routes: ${stub.unhandled.join(', ')}`).toEqual([]);
      consoleCapture.restore();
      consoleCapture.assertClean();
    }
  });

  it('an idle but connected session keeps touching with no tool calls', async () => {
    const stub = await startStubBackend();
    const previous = process.env[LIVE_TOUCH_KEEPALIVE_ENV_VAR];
    process.env[LIVE_TOUCH_KEEPALIVE_ENV_VAR] = '50';
    const server = new AgentDeckMCPServer(0, `http://127.0.0.1:${stub.port}`);
    const consoleCapture = installStrictConsoleCapture();
    await server.start();
    try {
      const port = server.getPort();
      await waitForMcpHealth(port);
      const init = await postInitialize(port, 300);
      const sessionId = init.headers.get('mcp-session-id')!;
      await callTool(port, sessionId, 'bind_workspace', {
        workspaceRoot: '/tmp/keepalive-repo',
        deckId: STUB_DECK_ID,
      }, 301);

      // No further tool calls: the keep-alive alone must prove life.
      const before = stub.touches.length;
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(stub.touches.length).toBeGreaterThan(before);
    } finally {
      if (previous === undefined) {
        delete process.env[LIVE_TOUCH_KEEPALIVE_ENV_VAR];
      } else {
        process.env[LIVE_TOUCH_KEEPALIVE_ENV_VAR] = previous;
      }
      await server.stop();
      await stub.close();
      expect(stub.unhandled, `Unhandled stub routes: ${stub.unhandled.join(', ')}`).toEqual([]);
      consoleCapture.restore();
      consoleCapture.assertClean();
    }
  });
});

type LifecycleInternals = {
  sessions: Map<string, { transport: { close: () => Promise<void>; handleRequest?: (...args: unknown[]) => Promise<void> } }>;
  sessionBinding: McpSessionBindingStore;
  badgeBySession: Map<string, string>;
  lastTouchAtMs: Map<string, number>;
  lastClientActivityAtMs: Map<string, number>;
  heartbeatCapableSessions: Set<string>;
  inFlightRequests: Map<string, number>;
  pendingSessionClose: Set<string>;
  cleanupTasks: Map<string, Promise<boolean>>;
  closedSessionIds: Set<string>;
  unregisterPeak: number;
  noteClientActivity: (id: string, req: { headers: Record<string, string> }) => void;
  touchAllLiveDisplays: () => void;
  sweepIdleTransports: () => Promise<void>;
  startCleanupSession: (id: string, opts: { closeTransport: boolean }) => Promise<boolean>;
  handleTransportPost: (id: string, req: unknown, res: unknown) => Promise<void>;
  handleMcpSessionRequest: (req: unknown, res: unknown) => Promise<void>;
  httpServer: { listening: boolean } | null;
};

type RecordedBackendCall = { url: string; method: string; body?: string };

function fakeTransport(extra?: {
  close?: () => Promise<void>;
  handleRequest?: (...args: unknown[]) => Promise<void>;
}) {
  return {
    close: extra?.close ?? (async () => {}),
    ...(extra?.handleRequest ? { handleRequest: extra.handleRequest } : {}),
  };
}

function lifecycleServer(clock: { now: number }, options?: { ttlMs?: number }) {
  const server = new AgentDeckMCPServer(0, 'http://127.0.0.1:1', undefined, '127.0.0.1', {
    now: () => clock.now,
    transportIdleTtlMs: options?.ttlMs ?? 1_000,
    transportSweepIntervalMs: 0,
    unregisterTimeoutMs: 50,
    liveTouchKeepAliveMs: 0,
  });
  return { server, internals: server as unknown as LifecycleInternals };
}

function okBackend(calls: RecordedBackendCall[]) {
  return async (url: unknown, init?: { method?: string; body?: unknown }) => {
    calls.push({ url: String(url), method: init?.method ?? 'GET', body: init?.body as string });
    return { ok: true, json: async () => ({ success: true, data: {} }) };
  };
}

async function waitForGone(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (check()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('timed out waiting for session cleanup');
}

describe('transport session lifecycle without sockets (NOT-191)', () => {
  it('pins the lifecycle defaults: 24h TTL, 60s sweep, 8 concurrent unregisters', () => {
    expect(DEFAULT_TRANSPORT_IDLE_TTL_MS).toBe(24 * 60 * 60_000);
    expect(DEFAULT_TRANSPORT_SWEEP_INTERVAL_MS).toBe(60_000);
    expect(DEFAULT_UNREGISTER_CONCURRENCY).toBe(8);
  });

  it('keeps a session at TTL - 1ms and removes it at the TTL', async () => {
    const clock = { now: 1_000_000 };
    const { internals } = lifecycleServer(clock, { ttlMs: DEFAULT_TRANSPORT_IDLE_TTL_MS });
    const calls: RecordedBackendCall[] = [];
    vi.stubGlobal('fetch', okBackend(calls));
    try {
      internals.sessions.set('s1', { transport: fakeTransport() });
      internals.lastClientActivityAtMs.set('s1', clock.now);

      clock.now += DEFAULT_TRANSPORT_IDLE_TTL_MS - 1;
      await internals.sweepIdleTransports();
      expect(internals.sessions.has('s1')).toBe(true);

      clock.now += 1;
      await internals.sweepIdleTransports();
      expect(internals.sessions.has('s1')).toBe(false);
      expect(internals.closedSessionIds.has('s1')).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('server-generated legacy touches never reset transport activity', async () => {
    const clock = { now: 2_000_000 };
    const { internals } = lifecycleServer(clock, { ttlMs: 1_000 });
    const calls: RecordedBackendCall[] = [];
    vi.stubGlobal('fetch', okBackend(calls));
    try {
      internals.sessions.set('legacy', { transport: fakeTransport() });
      internals.badgeBySession.set('legacy', 'fox');
      internals.lastClientActivityAtMs.set('legacy', clock.now);

      // Compatibility touches keep firing for the legacy session...
      clock.now += 500;
      internals.touchAllLiveDisplays();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(calls.some((call) => call.url.includes('/touch'))).toBe(true);
      // ...but transport activity still reads the last real client traffic.
      expect(internals.lastClientActivityAtMs.get('legacy')).toBe(2_000_000);

      // So the TTL reclaims it on schedule despite the touches.
      clock.now += 600;
      await internals.sweepIdleTransports();
      expect(internals.sessions.has('legacy')).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a capable-bridge pulse resets transport activity and skips server touches', async () => {
    const clock = { now: 3_000_000 };
    const { internals } = lifecycleServer(clock, { ttlMs: 1_000 });
    const calls: RecordedBackendCall[] = [];
    vi.stubGlobal('fetch', okBackend(calls));
    try {
      internals.sessions.set('capable', { transport: fakeTransport() });
      internals.sessions.set('legacy', { transport: fakeTransport() });
      internals.badgeBySession.set('capable', 'fox');
      internals.badgeBySession.set('legacy', 'owl');
      internals.lastClientActivityAtMs.set('capable', clock.now);
      internals.lastClientActivityAtMs.set('legacy', clock.now);

      // The capability marker on any client request adopts the session.
      internals.noteClientActivity('capable', {
        headers: { [AGENT_DECK_BRIDGE_LIVENESS_HEADER]: AGENT_DECK_BRIDGE_LIVENESS_V1 },
      });
      expect(internals.heartbeatCapableSessions.has('capable')).toBe(true);

      internals.touchAllLiveDisplays();
      await new Promise((resolve) => setTimeout(resolve, 20));
      const touched = calls.filter((call) => call.url.includes('/touch')).map((call) => call.url);
      expect(touched.some((url) => url.includes('legacy'))).toBe(true);
      expect(touched.some((url) => url.includes('capable'))).toBe(false);

      // A later pulse moves transport activity forward; the legacy session
      // expires on its original activity while the capable one survives.
      clock.now += 900;
      internals.noteClientActivity('capable', {
        headers: { [AGENT_DECK_BRIDGE_LIVENESS_HEADER]: AGENT_DECK_BRIDGE_LIVENESS_V1 },
      });
      clock.now += 200;
      await internals.sweepIdleTransports();
      expect(internals.sessions.has('capable')).toBe(true);
      expect(internals.sessions.has('legacy')).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('an in-flight host request blocks TTL expiry until it completes', async () => {
    const clock = { now: 4_000_000 };
    const { internals } = lifecycleServer(clock, { ttlMs: 1_000 });
    const calls: RecordedBackendCall[] = [];
    vi.stubGlobal('fetch', okBackend(calls));
    try {
      let releaseTool: () => void = () => {};
      const toolGate = new Promise<void>((resolve) => {
        releaseTool = resolve;
      });
      internals.sessions.set(
        's1',
        {
          transport: fakeTransport({
            handleRequest: async () => {
              await toolGate;
            },
          }),
        },
      );
      internals.lastClientActivityAtMs.set('s1', clock.now);

      const inFlight = internals.handleTransportPost('s1', {}, {});
      clock.now += 5_000;
      await internals.sweepIdleTransports();
      expect(internals.sessions.has('s1')).toBe(true);

      releaseTool();
      await inFlight;
      // NOT-959: completion is client activity — idle time restarts there.
      await internals.sweepIdleTransports();
      expect(internals.sessions.has('s1')).toBe(true);

      clock.now += 1_000;
      await internals.sweepIdleTransports();
      expect(internals.sessions.has('s1')).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a DELETE during an in-flight request defers until the request lands', async () => {
    const previousSkip = process.env.AGENT_DECK_MCP_SKIP_DECK_HEADER;
    process.env.AGENT_DECK_MCP_SKIP_DECK_HEADER = '1';
    const clock = { now: 5_000_000 };
    const { internals } = lifecycleServer(clock, { ttlMs: 60_000 });
    const calls: RecordedBackendCall[] = [];
    vi.stubGlobal('fetch', okBackend(calls));
    try {
      let releaseTool: () => void = () => {};
      const toolGate = new Promise<void>((resolve) => {
        releaseTool = resolve;
      });
      const closed: string[] = [];
      internals.sessions.set(
        's1',
        {
          transport: fakeTransport({
            handleRequest: async () => {
              await toolGate;
            },
            close: async () => {
              closed.push('s1');
            },
          }),
        },
      );
      internals.lastClientActivityAtMs.set('s1', clock.now);

      const inFlight = internals.handleTransportPost('s1', {}, {});
      let statusCode = 0;
      await internals.handleMcpSessionRequest(
        { method: 'DELETE', headers: { 'mcp-session-id': 's1' } },
        { status: (code: number) => ((statusCode = code), { end: () => {}, json: () => {}, send: () => {} }) },
      );
      expect(statusCode).toBe(200);
      expect(internals.pendingSessionClose.has('s1')).toBe(true);
      expect(internals.sessions.has('s1')).toBe(true);

      // The deferred close runs as soon as the last request lands — no sweep needed.
      releaseTool();
      await inFlight;
      await waitForGone(() => !internals.sessions.has('s1'));
      expect(closed).toEqual(['s1']);
    } finally {
      vi.unstubAllGlobals();
      if (previousSkip === undefined) {
        delete process.env.AGENT_DECK_MCP_SKIP_DECK_HEADER;
      } else {
        process.env.AGENT_DECK_MCP_SKIP_DECK_HEADER = previousSkip;
      }
    }
  });

  it('cleanup removes every session-owned registry entry exactly once', async () => {
    const clock = { now: 6_000_000 };
    const { internals } = lifecycleServer(clock);
    const calls: RecordedBackendCall[] = [];
    vi.stubGlobal('fetch', okBackend(calls));
    try {
      let closes = 0;
      internals.sessions.set('s1', { transport: fakeTransport({ close: async () => { closes += 1; } }) });
      internals.sessionBinding.setGrantSession('s1', {
        grantId: 'grant-1',
        label: 'label',
        defaultDeck: 'deck-1',
        allowedDecks: ['deck-1'],
        runtimeSessionId: 'runtime-1',
        deckId: 'deck-1',
        workspaceRoot: '/tmp/repo',
        mode: 'normal',
      });
      internals.badgeBySession.set('s1', 'fox');
      internals.lastTouchAtMs.set('s1', clock.now);
      internals.lastClientActivityAtMs.set('s1', clock.now);
      internals.heartbeatCapableSessions.add('s1');

      // A sweep racing `transport.onclose` joins the same run — one close,
      // one unregister, one runtime disconnect.
      const [first, second] = await Promise.all([
        internals.startCleanupSession('s1', { closeTransport: true }),
        internals.startCleanupSession('s1', { closeTransport: false }),
      ]);
      expect(first).toBe(true);
      expect(second).toBe(true);
      expect(closes).toBe(1);

      expect(internals.sessions.has('s1')).toBe(false);
      expect(internals.badgeBySession.has('s1')).toBe(false);
      expect(internals.lastTouchAtMs.has('s1')).toBe(false);
      expect(internals.lastClientActivityAtMs.has('s1')).toBe(false);
      expect(internals.heartbeatCapableSessions.has('s1')).toBe(false);
      expect(internals.sessionBinding.getBinding('s1').runtimeSessionId).toBeUndefined();
      expect(internals.sessionBinding.getGrantScope('s1')).toBeUndefined();
      expect(internals.sessionBinding.isGrantSession('s1')).toBe(false);

      const disconnects = calls.filter((call) =>
        call.url.endsWith('/api/trusted-session/mcp/disconnect-deck'),
      );
      expect(disconnects).toHaveLength(1);
      expect(disconnects[0].body).toContain('s1');
      const unregisters = calls.filter(
        (call) => call.method === 'DELETE' && call.url.includes('/api/scope/live-display/s1'),
      );
      expect(unregisters).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a 100-session sweep never exceeds eight concurrent unregisters', async () => {
    const clock = { now: 7_000_000 };
    const { internals } = lifecycleServer(clock, { ttlMs: 1_000 });
    let active = 0;
    let peak = 0;
    vi.stubGlobal('fetch', async (url: unknown, init?: { method?: string }) => {
      if (String(url).includes('/api/scope/live-display/') && (init?.method ?? 'GET') === 'DELETE') {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
      }
      return { ok: true, json: async () => ({ success: true, data: {} }) };
    });
    try {
      for (let index = 0; index < 100; index += 1) {
        const id = `sweep-${index}`;
        internals.sessions.set(id, { transport: fakeTransport() });
        internals.lastClientActivityAtMs.set(id, clock.now);
      }
      clock.now += 60_000;
      await internals.sweepIdleTransports();
      expect(internals.sessions.size).toBe(0);
      expect(peak).toBeLessThanOrEqual(8);
      expect(peak).toBeGreaterThan(1);
      expect(internals.unregisterPeak).toBeLessThanOrEqual(8);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('failing unregisters collapse into one attempted/succeeded/failed summary', async () => {
    const clock = { now: 8_000_000 };
    const { server, internals } = lifecycleServer(clock, { ttlMs: 1_000 });
    vi.stubGlobal('fetch', async (url: unknown, init?: { method?: string }) => {
      if (String(url).includes('/api/scope/live-display/') && (init?.method ?? 'GET') === 'DELETE') {
        return { ok: false, json: async () => ({}) as never, text: async () => 'nope' };
      }
      return { ok: true, json: async () => ({ success: true, data: {} }) };
    });
    const warnings: string[] = [];
    const errors: unknown[] = [];
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation((message?: unknown) => {
      warnings.push(String(message));
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args);
    });
    try {
      for (let index = 0; index < 5; index += 1) {
        const id = `fail-${index}`;
        internals.sessions.set(id, { transport: fakeTransport() });
        internals.lastClientActivityAtMs.set(id, clock.now);
      }
      clock.now += 60_000;
      await internals.sweepIdleTransports();
      expect(internals.sessions.size).toBe(0);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('transport-sweep');
      expect(warnings[0]).toContain('attempted=5');
      expect(warnings[0]).toContain('succeeded=0');
      expect(warnings[0]).toContain('failed=5');
      // Quiet teardown: no per-session stack traces through console.error.
      expect(errors).toHaveLength(0);
      expect(server).toBeTruthy();
    } finally {
      vi.unstubAllGlobals();
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it('stop() without a listener still cleans sessions and reports one summary', async () => {
    const clock = { now: 9_000_000 };
    const { server, internals } = lifecycleServer(clock, { ttlMs: 1_000 });
    vi.stubGlobal('fetch', async (url: unknown, init?: { method?: string }) => {
      if (String(url).includes('/api/scope/live-display/') && (init?.method ?? 'GET') === 'DELETE') {
        return { ok: false, json: async () => ({}) as never, text: async () => 'nope' };
      }
      return { ok: true, json: async () => ({ success: true, data: {} }) };
    });
    const warnings: string[] = [];
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation((message?: unknown) => {
      warnings.push(String(message));
    });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      for (let index = 0; index < 3; index += 1) {
        const id = `stop-${index}`;
        internals.sessions.set(id, { transport: fakeTransport() });
        internals.lastClientActivityAtMs.set(id, clock.now);
      }
      await server.stop();
      expect(internals.sessions.size).toBe(0);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('server-shutdown');
      expect(warnings[0]).toContain('attempted=3');
    } finally {
      vi.unstubAllGlobals();
      warnSpy.mockRestore();
      logSpy.mockRestore();
    }
  });

  it('stop() with a live listener bounds shutdown unregisters and releases the port', async () => {
    const clock = { now: 10_000_000 };
    const server = new AgentDeckMCPServer(0, 'http://127.0.0.1:1', undefined, '127.0.0.1', {
      now: () => clock.now,
      transportIdleTtlMs: 1_000,
      transportSweepIntervalMs: 0,
      unregisterTimeoutMs: 5_000,
      liveTouchKeepAliveMs: 0,
    });
    const internals = server as unknown as LifecycleInternals;
    let active = 0;
    let peak = 0;
    vi.stubGlobal('fetch', async (url: unknown, init?: { method?: string }) => {
      if (String(url).includes('/api/scope/live-display/') && (init?.method ?? 'GET') === 'DELETE') {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
      }
      return { ok: true, json: async () => ({ success: true, data: {} }) };
    });
    const warnings: string[] = [];
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation((message?: unknown) => {
      warnings.push(String(message));
    });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await server.start();
      const port = server.getPort();
      expect(port).toBeGreaterThan(0);
      const listener = internals.httpServer;
      expect(listener?.listening).toBe(true);

      // More sessions than the bound, so the shutdown path must serialize —
      // the same peak-concurrency evidence the sweep test records.
      for (let index = 0; index < 12; index += 1) {
        const id = `shutdown-${index}`;
        internals.sessions.set(id, { transport: fakeTransport() });
        internals.lastClientActivityAtMs.set(id, clock.now);
      }
      await server.stop();
      expect(internals.sessions.size).toBe(0);
      expect(peak).toBeLessThanOrEqual(8);
      expect(peak).toBeGreaterThan(1);
      expect(internals.unregisterPeak).toBeLessThanOrEqual(8);
      expect(warnings).toHaveLength(0);

      // The listener is closed and detached. Rebinding the same ephemeral port
      // is not asserted: a parallel test file may legitimately claim it first.
      expect(listener?.listening).toBe(false);
      expect(internals.httpServer).toBeNull();
    } finally {
      vi.unstubAllGlobals();
      warnSpy.mockRestore();
      logSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });
});

describe('pinned playbook version over MCP (NOT-537)', () => {
  const servers: Array<Awaited<ReturnType<typeof Fastify>>> = [];
  let mcpServer: AgentDeckMCPServer | undefined;
  let previousSkipDeckHeader: string | undefined;
  let previousSkipAdmin: string | undefined;
  let previousStubSync: string | undefined;

  beforeEach(() => {
    previousSkipDeckHeader = process.env.AGENT_DECK_MCP_SKIP_DECK_HEADER;
    previousSkipAdmin = process.env.AGENT_DECK_MCP_SKIP_ADMIN_CHECK;
    previousStubSync = process.env.AGENT_DECK_STUB_SYNC;
    process.env.AGENT_DECK_MCP_SKIP_DECK_HEADER = '0';
    process.env.AGENT_DECK_MCP_SKIP_ADMIN_CHECK = '0';
    delete process.env.AGENT_DECK_STUB_SYNC;
  });

  afterEach(async () => {
    if (mcpServer) {
      await mcpServer.stop();
      mcpServer = undefined;
    }
    while (servers.length) {
      await servers.pop()?.close();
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
    const deck = await db.createDeck({ name: 'eval' });

    const playbook = await db.createPlaybook({
      id: 'pb_baseline',
      title: 'current title',
      body: '## Gotchas\n- Current lesson.\n',
      triggers: ['current trigger'],
    });
    await db.addPlaybookToDeck({ deckId: deck.id, playbookId: playbook.id, position: 0 });
    const other = await db.createPlaybook({
      id: 'pb_other',
      title: 'other title',
      body: '## Gotchas\n- Other lesson.\n',
      triggers: ['other trigger'],
    });
    await db.addPlaybookToDeck({ deckId: deck.id, playbookId: other.id, position: 0 });

    const older = await db.createPlaybookVersion({
      id: generateId(),
      playbookId: playbook.id,
      title: 'older title',
      body: '## Gotchas\n- Older lesson.\n',
      triggers: ['older trigger'],
      patchId: null,
      actor: 'agent',
    });
    const newer = await db.createPlaybookVersion({
      id: generateId(),
      playbookId: playbook.id,
      title: 'current title',
      body: '## Gotchas\n- Current lesson.\n',
      triggers: ['current trigger'],
      patchId: null,
      actor: 'agent',
    });

    const store = new TrustedSessionStore(db.getSqliteDatabase());
    const playbookManager = new PlaybookManager(db);
    const patchManager = new PatchManager(db, playbookManager);
    // One open lesson on the live playbook: the pinned session must not see it.
    await patchManager.propose(
      {
        kind: 'update',
        playbook_id: playbook.id,
        ops: [{ op: 'add_item', section: 'Gotchas', text: '- Later lesson.' }],
        rationale: 'seeded open patch',
      },
      'ide',
      null,
      deck.id,
    );

    const fastify = Fastify();
    fastify.decorate('db', db);
    fastify.decorate('trustedSessionStore', store);
    fastify.decorate('credentialManager', {
      applySecretStatus: async (credentials: unknown[]) => credentials,
    });
    fastify.decorate('playbookManager', playbookManager);
    fastify.decorate('patchManager', patchManager);

    registerHttpPolicyHook(fastify);
    await fastify.register(registerPlaybookRoutes, { prefix: '/api/playbooks' });
    await fastify.register(registerPlaybookPatchRoutes, { prefix: '/api/playbook-patches' });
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
      deck,
      playbook,
      other,
      older,
      newer,
    };
  }

  function headersFor(deckId: string, pin?: string) {
    return {
      [AGENT_DECK_DECK_ID_HEADER]: deckId,
      ...(pin ? { [AGENT_DECK_PLAYBOOK_PIN_HEADER]: pin } : {}),
    };
  }

  it('returns the pinned version in a pinned session and the live body otherwise', async () => {
    const { backendUrl, deck, playbook, other, older } = await buildListeningBackend();
    const started = await startMcpServer(backendUrl, 'standard');
    mcpServer = started.server;

    const pin = `${playbook.id}=${older.id}`;
    const pinnedHeaders = headersFor(deck.id, pin);
    const pinnedSession = await openSession(started.port, 1, pinnedHeaders);

    const pinned = await callToolMcpResult(
      started.port,
      pinnedSession,
      'get_playbook',
      { playbook_id: playbook.id },
      2,
      pinnedHeaders,
    );
    expect(pinned.isError).toBe(false);
    expect(pinned.data).toMatchObject({
      id: playbook.id,
      title: 'older title',
      body: '## Gotchas\n- Older lesson.\n',
      triggers: ['older trigger'],
      openPatches: [],
      pinnedVersionId: older.id,
    });

    // Any other id in the same pinned session is unchanged.
    const untouched = await callToolMcpResult(
      started.port,
      pinnedSession,
      'get_playbook',
      { playbook_id: other.id },
      3,
      pinnedHeaders,
    );
    expect(untouched.isError).toBe(false);
    expect(untouched.data).toMatchObject({ id: other.id, title: 'other title' });
    expect(untouched.data).not.toHaveProperty('pinnedVersionId');

    // A run without the flag sees the live body and its real openPatches.
    const plainHeaders = headersFor(deck.id);
    const plainSession = await openSession(started.port, 10, plainHeaders);
    const current = await callToolMcpResult(
      started.port,
      plainSession,
      'get_playbook',
      { playbook_id: playbook.id },
      11,
      plainHeaders,
    );
    expect(current.isError).toBe(false);
    expect(current.data).toMatchObject({
      id: playbook.id,
      title: 'current title',
      body: '## Gotchas\n- Current lesson.\n',
    });
    expect(current.data).not.toHaveProperty('pinnedVersionId');
    expect((current.data.openPatches as unknown[]).length).toBe(1);
  });

  it('keeps the first adopted pin when later headers change', async () => {
    const { backendUrl, deck, playbook, older, newer } = await buildListeningBackend();
    const started = await startMcpServer(backendUrl, 'standard');
    mcpServer = started.server;

    const pinnedHeaders = headersFor(deck.id, `${playbook.id}=${older.id}`);
    const sessionId = await openSession(started.port, 1, pinnedHeaders);

    // A later request carrying a different pin must not move the session.
    const movedHeaders = headersFor(deck.id, `${playbook.id}=${newer.id}`);
    const still = await callToolMcpResult(
      started.port,
      sessionId,
      'get_playbook',
      { playbook_id: playbook.id },
      2,
      movedHeaders,
    );
    expect(still.isError).toBe(false);
    expect(still.data).toMatchObject({ body: '## Gotchas\n- Older lesson.\n', pinnedVersionId: older.id });
  });

  it('shows the pinned title and triggers in session summaries', async () => {
    const { backendUrl, deck, playbook, older } = await buildListeningBackend();
    const started = await startMcpServer(backendUrl, 'standard');
    mcpServer = started.server;

    const pinnedHeaders = headersFor(deck.id, `${playbook.id}=${older.id}`);
    const sessionId = await openSession(started.port, 1, pinnedHeaders);

    const context = await callToolMcpResult(started.port, sessionId, 'get_session_context', {}, 2, pinnedHeaders);
    expect(context.isError).toBe(false);
    const summaries = context.data.playbooks as Array<{ id: string; title: string; triggers: string[] }>;
    expect(summaries.find((entry) => entry.id === playbook.id)).toEqual({
      id: playbook.id,
      title: 'older title',
      triggers: ['older trigger'],
    });

    const bound = await callToolMcpResult(started.port, sessionId, 'get_bound_deck', {}, 3, pinnedHeaders);
    expect(bound.isError, JSON.stringify(bound)).toBe(false);
    const deckPlaybooks = bound.data.playbooks as Array<{ id: string; title: string; triggers: string[] }>;
    expect(deckPlaybooks.find((entry) => entry.id === playbook.id)).toMatchObject({
      id: playbook.id,
      title: 'older title',
      triggers: ['older trigger'],
    });
  });

  it('blocks proposals in a pinned session and files them unpinned', async () => {
    const { backendUrl, db, deck, playbook, older } = await buildListeningBackend();
    const started = await startMcpServer(backendUrl, 'standard');
    mcpServer = started.server;

    const pinnedHeaders = headersFor(deck.id, `${playbook.id}=${older.id}`);
    const pinnedSession = await openSession(started.port, 1, pinnedHeaders);

    const patchesBefore = await db.listPlaybookPatches();
    const signalsBefore = await db.listFeedbackSignals();
    const blocked = await callToolMcpResult(
      started.port,
      pinnedSession,
      'propose_playbook_patch',
      {
        kind: 'update',
        playbook_id: playbook.id,
        ops: [{ op: 'add_item', section: 'Gotchas', text: '- Pinned lesson.' }],
        rationale: 'an evaluation run must not file this',
      },
      2,
      pinnedHeaders,
    );
    expect(blocked.isError).toBe(true);
    expect(String(blocked.data.error)).toContain(`pinned to ${playbook.id}=${older.id}`);
    expect(await db.listPlaybookPatches()).toHaveLength(patchesBefore.length);
    expect(await db.listFeedbackSignals()).toHaveLength(signalsBefore.length);

    const plainHeaders = headersFor(deck.id);
    const plainSession = await openSession(started.port, 10, plainHeaders);
    const filed = await callToolMcpResult(
      started.port,
      plainSession,
      'propose_playbook_patch',
      {
        kind: 'update',
        playbook_id: playbook.id,
        ops: [{ op: 'add_item', section: 'Gotchas', text: '- Unpinned lesson.' }],
        rationale: 'a normal session files this',
      },
      11,
      plainHeaders,
    );
    expect(filed.isError).toBe(false);
    expect(await db.listPlaybookPatches()).toHaveLength(patchesBefore.length + 1);
    expect(await db.listFeedbackSignals()).toHaveLength(signalsBefore.length + 1);
  });

  it('never modifies the live playbook, and later sessions see the live body', async () => {
    const { backendUrl, db, deck, playbook, older } = await buildListeningBackend();
    const started = await startMcpServer(backendUrl, 'standard');
    mcpServer = started.server;

    const before = (await db.getPlaybook(playbook.id))?.body;
    const pinnedHeaders = headersFor(deck.id, `${playbook.id}=${older.id}`);
    const pinnedSession = await openSession(started.port, 1, pinnedHeaders);
    const pinned = await callToolMcpResult(
      started.port,
      pinnedSession,
      'get_playbook',
      { playbook_id: playbook.id },
      2,
      pinnedHeaders,
    );
    expect(pinned.isError).toBe(false);
    expect((await db.getPlaybook(playbook.id))?.body).toBe(before);

    const plainHeaders = headersFor(deck.id);
    const freshSession = await openSession(started.port, 10, plainHeaders);
    const current = await callToolMcpResult(
      started.port,
      freshSession,
      'get_playbook',
      { playbook_id: playbook.id },
      11,
      plainHeaders,
    );
    expect(current.isError).toBe(false);
    expect(current.data).toMatchObject({ body: before });
    expect(current.data).not.toHaveProperty('pinnedVersionId');
  });
});

describe('folder-assignment deck binding (NOT-562)', () => {
  const servers: Array<Awaited<ReturnType<typeof Fastify>>> = [];
  const workspaces: string[] = [];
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
    // NOT-604: an ambient user default must not steer these folder-only cases.
    process.env.AGENT_DECK_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'not562-nohome-'));
    workspaces.push(process.env.AGENT_DECK_HOME);
  });

  afterEach(async () => {
    if (mcpServer) {
      await mcpServer.stop();
      mcpServer = undefined;
    }
    while (servers.length) {
      await servers.pop()?.close();
    }
    while (workspaces.length) {
      fs.rmSync(workspaces.pop()!, { recursive: true, force: true });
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
    if (previousHome === undefined) {
      delete process.env.AGENT_DECK_HOME;
    } else {
      process.env.AGENT_DECK_HOME = previousHome;
    }
  });

  async function buildListeningBackend() {
    const db = new DatabaseManager(':memory:');
    const deckA = await db.createDeck({ name: 'alpha' });
    const deckB = await db.createDeck({ name: 'beta' });

    const store = new TrustedSessionStore(db.getSqliteDatabase());
    const playbookManager = new PlaybookManager(db);

    const fastify = Fastify();
    fastify.decorate('db', db);
    fastify.decorate('trustedSessionStore', store);
    fastify.decorate('credentialManager', {
      applySecretStatus: async (credentials: unknown[]) => credentials,
    });
    fastify.decorate('playbookManager', playbookManager);

    registerHttpPolicyHook(fastify);
    await fastify.register(registerPlaybookRoutes, { prefix: '/api/playbooks' });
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
      deckA,
      deckB,
    };
  }

  async function setup() {
    const backend = await buildListeningBackend();
    const started = await startMcpServer(backend.backendUrl, 'standard');
    mcpServer = started.server;
    return { ...backend, port: started.port };
  }

  function writeAssignment(dir: string, deckId: string, deckName: string): void {
    fs.mkdirSync(path.join(dir, '.agent-deck'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.agent-deck', 'use.json'),
      JSON.stringify({ version: 3, deckId, deckName }),
    );
  }

  function makeWorkspace(assignment?: { deckId: string; deckName: string } | 'corrupt'): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'not562-'));
    workspaces.push(dir);
    if (assignment === 'corrupt') {
      fs.mkdirSync(path.join(dir, '.agent-deck'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.agent-deck', 'use.json'), '{not json');
    } else if (assignment) {
      writeAssignment(dir, assignment.deckId, assignment.deckName);
    }
    return dir;
  }

  function workspaceHeaders(dir: string, deckId?: string): Record<string, string> {
    return {
      [AGENT_DECK_WORKSPACE_HEADER]: dir,
      ...(deckId ? { [AGENT_DECK_DECK_ID_HEADER]: deckId } : {}),
    };
  }

  async function postInitializeWithHeaders(
    port: number,
    headers: Record<string, string>,
    id: number,
  ): Promise<Response> {
    return fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: MCP_ACCEPT,
        ...headers,
      },
      body: JSON.stringify(initializePayload(id)),
    });
  }

  async function listToolNames(
    port: number,
    sessionId: string,
    headers: Record<string, string>,
    id: number,
  ): Promise<string[]> {
    const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: MCP_ACCEPT,
        'mcp-session-id': sessionId,
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/list', params: {} }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      result?: { tools?: Array<{ name: string }> };
    };
    return (body.result?.tools ?? []).map((tool) => tool.name);
  }

  function runtimeSessionCount(db: DatabaseManager): number {
    const row = db
      .getSqliteDatabase()
      .prepare('SELECT COUNT(*) AS n FROM runtime_sessions')
      .get() as { n: number };
    return row.n;
  }

  it('binds a workspace-header-only session to the use.json deck', async () => {
    const { deckA, port } = await setup();
    const dir = makeWorkspace({ deckId: deckA.id, deckName: deckA.name });
    const headers = workspaceHeaders(dir);

    const sessionId = await openSession(port, 1, headers);
    const context = await callToolMcpResult(port, sessionId, 'get_session_context', {}, 2, headers);
    expect(context.isError).toBe(false);
    expect(context.data.effective_deck_name).toBe('alpha');
    expect(String(context.data.display_summary)).toContain('alpha');

    const names = await listToolNames(port, sessionId, headers, 3);
    expect(names).toContain('get_bound_deck');
    expect(names.length).toBeGreaterThan(2);
  });

  it('stays unassigned when the folder has no use.json', async () => {
    const { port } = await setup();
    const headers = workspaceHeaders(makeWorkspace());

    const init = await postInitializeWithHeaders(port, headers, 1);
    expect(init.status).toBe(200);
    const sessionId = init.headers.get('mcp-session-id');
    expect(sessionId).toBeTruthy();
    await init.arrayBuffer();

    const names = await listToolNames(port, sessionId!, headers, 2);
    expect(names.sort()).toEqual([
      'get_session_binding',
      'get_session_context',
      'request_deck_assignment',
    ]);
    const context = await callToolMcpResult(port, sessionId!, 'get_session_context', {}, 3, headers);
    expect(context.isError).toBe(true);
    expect(context.data.error_code).toBe('GRANT_REQUIRED');
  });

  it('stays unassigned when use.json is corrupt', async () => {
    const { port } = await setup();
    const headers = workspaceHeaders(makeWorkspace('corrupt'));

    const init = await postInitializeWithHeaders(port, headers, 1);
    expect(init.status).toBe(200);
    const sessionId = init.headers.get('mcp-session-id');
    expect(sessionId).toBeTruthy();
    await init.arrayBuffer();

    const names = await listToolNames(port, sessionId!, headers, 2);
    expect(names.sort()).toEqual([
      'get_session_binding',
      'get_session_context',
      'request_deck_assignment',
    ]);
    const context = await callToolMcpResult(port, sessionId!, 'get_session_context', {}, 3, headers);
    expect(context.isError).toBe(true);
    expect(context.data.error_code).toBe('GRANT_REQUIRED');
  });

  it('stays unassigned when use.json names a deleted deck', async () => {
    const { db, port } = await setup();
    const headers = workspaceHeaders(
      makeWorkspace({ deckId: '99999999-9999-4999-8999-999999999999', deckName: 'gone' }),
    );

    const init = await postInitializeWithHeaders(port, headers, 1);
    expect(init.status).toBe(200);
    const sessionId = init.headers.get('mcp-session-id');
    expect(sessionId).toBeTruthy();
    await init.arrayBuffer();

    const names = await listToolNames(port, sessionId!, headers, 2);
    expect(names.sort()).toEqual([
      'get_session_binding',
      'get_session_context',
      'request_deck_assignment',
    ]);
    const context = await callToolMcpResult(port, sessionId!, 'get_session_context', {}, 3, headers);
    expect(context.isError).toBe(true);
    expect(context.data.error_code).toBe('GRANT_REQUIRED');
    // NOT-604: with no default deck to fall through to, the reply names the missing deck.
    expect(String(context.data.message ?? '')).toContain('gone');
    // The failed bind leaves no partial runtime session behind.
    expect(runtimeSessionCount(db)).toBe(0);
  });

  it('prefers an explicit deck header over use.json', async () => {
    const { deckA, deckB, port } = await setup();
    const dir = makeWorkspace({ deckId: deckA.id, deckName: deckA.name });
    const headers = workspaceHeaders(dir, deckB.id);

    const sessionId = await openSession(port, 1, headers);
    const context = await callToolMcpResult(port, sessionId, 'get_session_context', {}, 2, headers);
    expect(context.isError).toBe(false);
    expect(context.data.effective_deck_name).toBe('beta');
  });

  it('answers a session-less server/discover without breaking the following initialize', async () => {
    const { deckA, port } = await setup();
    const dir = makeWorkspace({ deckId: deckA.id, deckName: deckA.name });
    const headers = workspaceHeaders(dir);

    const probe = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: MCP_ACCEPT,
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'server/discover', params: {} }),
    });
    // Non-fatal: the existing no-session JSON-RPC answer, no session issued.
    expect(probe.status).toBe(400);
    expect(probe.headers.get('mcp-session-id')).toBeNull();
    const probeBody = (await probe.json()) as { jsonrpc?: string; error?: unknown };
    expect(probeBody.jsonrpc).toBe('2.0');
    expect(probeBody.error).toBeTruthy();

    const sessionId = await openSession(port, 2, headers);
    const context = await callToolMcpResult(port, sessionId, 'get_session_context', {}, 3, headers);
    expect(context.isError).toBe(false);
    expect(context.data.effective_deck_name).toBe('alpha');
  });

  it('serves two parallel initializes as independent bound sessions', async () => {
    const { deckA, port } = await setup();
    const dir = makeWorkspace({ deckId: deckA.id, deckName: deckA.name });
    const headers = workspaceHeaders(dir);

    const [first, second] = await Promise.all([
      postInitializeWithHeaders(port, headers, 1),
      postInitializeWithHeaders(port, headers, 2),
    ]);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const sessionOne = first.headers.get('mcp-session-id');
    const sessionTwo = second.headers.get('mcp-session-id');
    expect(sessionOne).toBeTruthy();
    expect(sessionTwo).toBeTruthy();
    expect(sessionTwo).not.toBe(sessionOne);
    await Promise.all([first.arrayBuffer(), second.arrayBuffer()]);

    for (const [sessionId, id] of [[sessionOne!, 3], [sessionTwo!, 4]] as const) {
      const context = await callToolMcpResult(
        port,
        sessionId,
        'get_session_context',
        {},
        id,
        headers,
      );
      expect(context.isError).toBe(false);
      expect(context.data.effective_deck_name).toBe('alpha');
    }
  });

  it('picks up a use.json edit on the next session, not the current one', async () => {
    const { deckA, deckB, port } = await setup();
    const dir = makeWorkspace({ deckId: deckA.id, deckName: deckA.name });
    const headers = workspaceHeaders(dir);

    const sessionId = await openSession(port, 1, headers);
    const before = await callToolMcpResult(port, sessionId, 'get_session_context', {}, 2, headers);
    expect(before.isError).toBe(false);
    expect(before.data.effective_deck_name).toBe('alpha');

    writeAssignment(dir, deckB.id, deckB.name);

    // Sticky for the session lifetime (NOT-108 mirror): the live session
    // keeps serving its bound deck after the edit.
    const sticky = await callToolMcpResult(port, sessionId, 'get_session_context', {}, 3, headers);
    expect(sticky.isError).toBe(false);
    expect(sticky.data.effective_deck_name).toBe('alpha');

    // The edit takes effect when the client re-initializes.
    const fresh = await openSession(port, 10, headers);
    const after = await callToolMcpResult(port, fresh, 'get_session_context', {}, 11, headers);
    expect(after.isError).toBe(false);
    expect(after.data.effective_deck_name).toBe('beta');
  });
});

describe('stale session recovery (NOT-569)', () => {
  const servers: Array<Awaited<ReturnType<typeof Fastify>>> = [];
  const workspaces: string[] = [];
  const dbs: Database.Database[] = [];
  let mcpServer: AgentDeckMCPServer | undefined;
  let previousSkipDeckHeader: string | undefined;
  let previousSkipAdmin: string | undefined;
  let previousStubSync: string | undefined;
  let previousBearerFlag: string | undefined;
  let previousHostedFlag: string | undefined;
  let previousHome: string | undefined;

  beforeEach(() => {
    previousSkipDeckHeader = process.env.AGENT_DECK_MCP_SKIP_DECK_HEADER;
    previousSkipAdmin = process.env.AGENT_DECK_MCP_SKIP_ADMIN_CHECK;
    previousStubSync = process.env.AGENT_DECK_STUB_SYNC;
    previousBearerFlag = process.env[MCP_REQUIRE_BEARER_ENV_VAR];
    previousHostedFlag = process.env.AGENT_DECK_HOSTED_MODE;
    previousHome = process.env.AGENT_DECK_HOME;
    process.env.AGENT_DECK_MCP_SKIP_DECK_HEADER = '0';
    process.env.AGENT_DECK_MCP_SKIP_ADMIN_CHECK = '0';
    process.env.AGENT_DECK_STUB_SYNC = 'off';
    delete process.env[MCP_REQUIRE_BEARER_ENV_VAR];
    delete process.env.AGENT_DECK_HOSTED_MODE;
    // NOT-604: an ambient user default must not steer recovery 404 cases.
    process.env.AGENT_DECK_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'not569-nohome-'));
    workspaces.push(process.env.AGENT_DECK_HOME);
  });

  afterEach(async () => {
    if (mcpServer) {
      await mcpServer.stop();
      mcpServer = undefined;
    }
    while (servers.length) {
      await servers.pop()?.close();
    }
    while (workspaces.length) {
      fs.rmSync(workspaces.pop()!, { recursive: true, force: true });
    }
    while (dbs.length) {
      dbs.pop()?.close();
    }
    vi.restoreAllMocks();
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
    if (previousBearerFlag === undefined) {
      delete process.env[MCP_REQUIRE_BEARER_ENV_VAR];
    } else {
      process.env[MCP_REQUIRE_BEARER_ENV_VAR] = previousBearerFlag;
    }
    if (previousHostedFlag === undefined) {
      delete process.env.AGENT_DECK_HOSTED_MODE;
    } else {
      process.env.AGENT_DECK_HOSTED_MODE = previousHostedFlag;
    }
    if (previousHome === undefined) {
      delete process.env.AGENT_DECK_HOME;
    } else {
      process.env.AGENT_DECK_HOME = previousHome;
    }
  });

  async function buildListeningBackend() {
    const db = new DatabaseManager(':memory:');
    const deckA = await db.createDeck({ name: 'alpha' });
    const deckB = await db.createDeck({ name: 'beta' });

    const store = new TrustedSessionStore(db.getSqliteDatabase());
    const playbookManager = new PlaybookManager(db);

    const fastify = Fastify();
    fastify.decorate('db', db);
    fastify.decorate('trustedSessionStore', store);
    fastify.decorate('credentialManager', {
      applySecretStatus: async (credentials: unknown[]) => credentials,
    });
    fastify.decorate('playbookManager', playbookManager);

    registerHttpPolicyHook(fastify);
    await fastify.register(registerPlaybookRoutes, { prefix: '/api/playbooks' });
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
      deckA,
      deckB,
    };
  }

  async function setup() {
    const backend = await buildListeningBackend();
    const started = await startMcpServer(backend.backendUrl, 'standard');
    mcpServer = started.server;
    return { ...backend, port: started.port, server: started.server };
  }

  function writeAssignment(dir: string, deckId: string, deckName: string): void {
    fs.mkdirSync(path.join(dir, '.agent-deck'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.agent-deck', 'use.json'),
      JSON.stringify({ version: 3, deckId, deckName }),
    );
  }

  function makeWorkspace(assignment?: { deckId: string; deckName: string } | 'corrupt'): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'not569-'));
    workspaces.push(dir);
    if (assignment === 'corrupt') {
      fs.mkdirSync(path.join(dir, '.agent-deck'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.agent-deck', 'use.json'), '{not json');
    } else if (assignment) {
      writeAssignment(dir, assignment.deckId, assignment.deckName);
    }
    return dir;
  }

  function workspaceHeaders(dir: string, deckId?: string): Record<string, string> {
    return {
      [AGENT_DECK_WORKSPACE_HEADER]: dir,
      ...(deckId ? { [AGENT_DECK_DECK_ID_HEADER]: deckId } : {}),
    };
  }

  type RawMcpResponse = {
    status: number;
    sessionHeader: string | null;
    sessionStatus: string | null;
    body: any;
  };

  async function postMcpRaw(
    port: number,
    payload: unknown,
    headers: Record<string, string>,
  ): Promise<RawMcpResponse> {
    const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: MCP_ACCEPT,
        ...headers,
      },
      body: JSON.stringify(payload),
    });
    const body = (await response.json().catch(() => null)) as any;
    return {
      status: response.status,
      sessionHeader: response.headers.get('mcp-session-id'),
      sessionStatus: response.headers.get('mcp-session-status'),
      body,
    };
  }

  function toolsCall(name: string, args: unknown, id: number) {
    return {
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args },
    };
  }

  function toolText(body: any): { isError: boolean; data: Record<string, unknown> } {
    const text = body?.result?.content?.[0]?.text;
    if (typeof text !== 'string') {
      throw new Error(`Unexpected tools/call result: ${JSON.stringify(body)}`);
    }
    return {
      isError: Boolean(body.result?.isError),
      data: JSON.parse(text) as Record<string, unknown>,
    };
  }

  async function readTally(port: number) {
    const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    return health.staleSessions as {
      count: number;
      distinctSessions: number;
      recoveredSessions: number;
      unresolvedSessions: number;
    };
  }

  type RecoveryInternals = {
    sessions: Map<string, unknown>;
    recoveredSessionAlias: Map<string, string>;
    staleSessionsById: Map<string, { recovered: boolean; lastAt: string }>;
    closedSessionIds: Set<string>;
  };

  function internalsOf(server: AgentDeckMCPServer): RecoveryInternals {
    return server as unknown as RecoveryInternals;
  }

  function recoveryWarnings(warnSpy: { mock: { calls: unknown[][] } }): unknown[][] {
    return warnSpy.mock.calls.filter((call) =>
      String(call[0] ?? '').includes('recovered from headers as'),
    );
  }

  async function waitFor(check: () => boolean): Promise<void> {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (check()) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('timed out waiting for expected server state');
  }

  it('recovers a tools/call with an unknown session id from the workspace header', async () => {
    const { deckA, port } = await setup();
    const headers = workspaceHeaders(
      makeWorkspace({ deckId: deckA.id, deckName: deckA.name }),
    );
    const staleId = 'stale-cursor-session-1';

    // No initialize is ever sent: the first post-restart tools/call heals.
    const first = await postMcpRaw(
      port,
      toolsCall('get_session_context', {}, 1),
      { 'mcp-session-id': staleId, ...headers },
    );
    expect(first.status).toBe(200);
    // The response carries the id the client sent, so the client needs no change.
    expect(first.sessionHeader).toBe(staleId);
    const firstResult = toolText(first.body);
    expect(firstResult.isError).toBe(false);
    expect(firstResult.data.effective_deck_name).toBe('alpha');

    // A second request with the same stale id serves from the alias.
    const second = await postMcpRaw(
      port,
      toolsCall('get_session_context', {}, 2),
      { 'mcp-session-id': staleId, ...headers },
    );
    expect(second.status).toBe(200);
    expect(second.sessionHeader).toBe(staleId);
    const secondResult = toolText(second.body);
    expect(secondResult.isError).toBe(false);
    expect(secondResult.data.effective_deck_name).toBe('alpha');
  });

  it('recovers from an explicit deck header', async () => {
    const { deckB, port } = await setup();
    const headers = { [AGENT_DECK_DECK_ID_HEADER]: deckB.id };
    const staleId = 'stale-deck-header-session';

    const recovered = await postMcpRaw(
      port,
      toolsCall('get_session_context', {}, 1),
      { 'mcp-session-id': staleId, ...headers },
    );
    expect(recovered.status).toBe(200);
    expect(recovered.sessionHeader).toBe(staleId);
    const result = toolText(recovered.body);
    expect(result.isError).toBe(false);
    expect(result.data.effective_deck_name).toBe('beta');
  });

  it('prefers an explicit deck header over use.json on recovery', async () => {
    const { deckA, deckB, port } = await setup();
    const dir = makeWorkspace({ deckId: deckA.id, deckName: deckA.name });
    const headers = workspaceHeaders(dir, deckB.id);

    const recovered = await postMcpRaw(
      port,
      toolsCall('get_session_context', {}, 1),
      { 'mcp-session-id': 'stale-header-wins', ...headers },
    );
    expect(recovered.status).toBe(200);
    expect(toolText(recovered.body).data.effective_deck_name).toBe('beta');
  });

  it('keeps the NOT-101 404 for requests that cannot rebind a deck', async () => {
    const { db, port } = await setup();
    const ghostDeck = '99999999-9999-4999-8999-999999999999';
    const cases: Array<{ name: string; staleId: string; headers: Record<string, string> }> = [
      {
        name: 'no deck-resolving header',
        staleId: 'not569-no-headers',
        headers: {},
      },
      {
        name: 'workspace with no use.json',
        staleId: 'not569-no-manifest',
        headers: workspaceHeaders(makeWorkspace()),
      },
      {
        name: 'workspace with a corrupt use.json',
        staleId: 'not569-corrupt-manifest',
        headers: workspaceHeaders(makeWorkspace('corrupt')),
      },
      {
        name: 'use.json naming a deleted deck',
        staleId: 'not569-deleted-manifest-deck',
        headers: workspaceHeaders(makeWorkspace({ deckId: ghostDeck, deckName: 'gone' })),
      },
      {
        name: 'deck header naming a deleted deck',
        staleId: 'not569-deleted-header-deck',
        headers: { [AGENT_DECK_DECK_ID_HEADER]: ghostDeck },
      },
      {
        name: 'unrelated headers only',
        staleId: 'not569-unrelated-headers',
        headers: { 'x-agent-deck-correlation-id': '00000000-0000-4000-8000-000000000000' },
      },
    ];
    for (const { name, staleId, headers } of cases) {
      const answered = await postMcpRaw(
        port,
        { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
        { 'mcp-session-id': staleId, ...headers },
      );
      expect(answered.status, name).toBe(404);
      expect(answered.sessionStatus, name).toBe('expired');
      expect(answered.body?.error?.code, name).toBe(-32001);
      expect(String(answered.body?.error?.message ?? ''), name).toContain('Session not found');
      expect(String(answered.body?.error?.message ?? ''), name).toContain('re-initialize');
    }
    // Failed binds leave no partial runtime session behind.
    const row = db
      .getSqliteDatabase()
      .prepare('SELECT COUNT(*) AS n FROM runtime_sessions')
      .get() as { n: number };
    expect(row.n).toBe(0);
  });

  it('never resurrects a session id the server closed itself', async () => {
    const { deckA, port, server } = await setup();
    const headers = workspaceHeaders(
      makeWorkspace({ deckId: deckA.id, deckName: deckA.name }),
    );
    const sessionId = await openSession(port, 1, headers);
    const before = await readTally(port);

    const closed = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'DELETE',
      headers: { Accept: MCP_ACCEPT, 'mcp-session-id': sessionId, ...headers },
    });
    expect(closed.status).toBe(200);
    await closed.arrayBuffer();
    await waitFor(() => internalsOf(server).closedSessionIds.has(sessionId));

    // Even with headers that could rebind the deck, a closed id stays 404.
    const late = await postMcpRaw(
      port,
      toolsCall('get_session_context', {}, 2),
      { 'mcp-session-id': sessionId, ...headers },
    );
    expect(late.status).toBe(404);
    expect(late.sessionStatus).toBe('expired');
    expect(late.body?.error?.code).toBe(-32001);

    // ...and nothing is reported as stranded.
    expect(await readTally(port)).toEqual(before);
  });

  it('never recovers a request carrying a bearer token in local mode', async () => {
    const { deckA, port } = await setup();
    const headers = {
      ...workspaceHeaders(makeWorkspace({ deckId: deckA.id, deckName: deckA.name })),
      authorization: 'Bearer not-a-real-grant-token',
    };

    const answered = await postMcpRaw(
      port,
      toolsCall('get_session_context', {}, 1),
      { 'mcp-session-id': 'not569-bearer-stale', ...headers },
    );
    expect(answered.status).toBe(404);
    expect(answered.sessionStatus).toBe('expired');
    expect(answered.body?.error?.code).toBe(-32001);
  });

  it('keeps hosted mode unchanged: 401 without a bearer, 404 for unknown ids with one', async () => {
    process.env[MCP_REQUIRE_BEARER_ENV_VAR] = '1';
    process.env.AGENT_DECK_HOSTED_MODE = '1';
    try {
      const backend = await buildListeningBackend();
      const db = new Database(':memory:');
      dbs.push(db);
      const grantStore = new ClientGrantStore(db);
      const auditStore = new AuditStore(db);
      const hosted = new AgentDeckMCPServer(0, backend.backendUrl, 'standard', '127.0.0.1', {
        grantStore,
        auditStore,
      });
      mcpServer = hosted;
      await hosted.start();
      const port = hosted.getPort();
      const issued = grantStore.issueGrant({ label: 'hosted', defaultDeck: backend.deckA.id });
      const headers = workspaceHeaders(
        makeWorkspace({ deckId: backend.deckA.id, deckName: backend.deckA.name }),
      );

      const unauthenticated = await postMcpRaw(
        port,
        toolsCall('get_session_context', {}, 1),
        { 'mcp-session-id': 'not569-hosted-no-bearer', ...headers },
      );
      expect(unauthenticated.status).toBe(401);
      expect(unauthenticated.body?.error?.message).toBe('GRANT_REQUIRED');

      const authenticated = await postMcpRaw(
        port,
        toolsCall('get_session_context', {}, 2),
        {
          'mcp-session-id': 'not569-hosted-unknown-id',
          ...headers,
          authorization: `Bearer ${issued.token}`,
        },
      );
      expect(authenticated.status).toBe(404);
      expect(authenticated.sessionStatus).toBe('expired');
      expect(authenticated.body?.error?.code).toBe(-32001);
      expect(String(authenticated.body?.error?.message ?? '')).toContain('Session not found');
    } finally {
      delete process.env[MCP_REQUIRE_BEARER_ENV_VAR];
      delete process.env.AGENT_DECK_HOSTED_MODE;
    }
  });

  it('counts a recovered stale id as recovered and logs one line per id', async () => {
    const { deckA, port } = await setup();
    const headers = workspaceHeaders(
      makeWorkspace({ deckId: deckA.id, deckName: deckA.name }),
    );
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const baseline = await readTally(port);

    // A first attempt without headers strands the id...
    const stranded = await postMcpRaw(
      port,
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
      { 'mcp-session-id': 'not569-flip' },
    );
    expect(stranded.status).toBe(404);
    const afterStranded = await readTally(port);
    expect(afterStranded.unresolvedSessions).toBe(baseline.unresolvedSessions + 1);
    expect(afterStranded.recoveredSessions).toBe(baseline.recoveredSessions);

    // ...and the same id with headers flips it to recovered.
    const recovered = await postMcpRaw(
      port,
      toolsCall('get_session_context', {}, 2),
      { 'mcp-session-id': 'not569-flip', ...headers },
    );
    expect(recovered.status).toBe(200);
    const afterRecovery = await readTally(port);
    expect(afterRecovery.unresolvedSessions).toBe(baseline.unresolvedSessions);
    expect(afterRecovery.recoveredSessions).toBe(baseline.recoveredSessions + 1);

    const lines = recoveryWarnings(warnSpy).filter((call) =>
      String(call[0]).includes('not569-flip'),
    );
    expect(lines).toHaveLength(1);

    // Later requests on the same stale id serve quietly from the alias.
    const again = await postMcpRaw(
      port,
      toolsCall('get_session_context', {}, 3),
      { 'mcp-session-id': 'not569-flip', ...headers },
    );
    expect(again.status).toBe(200);
    expect(
      recoveryWarnings(warnSpy).filter((call) => String(call[0]).includes('not569-flip')),
    ).toHaveLength(1);
    const afterAgain = await readTally(port);
    expect(afterAgain.recoveredSessions).toBe(baseline.recoveredSessions + 1);
    expect(afterAgain.unresolvedSessions).toBe(baseline.unresolvedSessions);
  });

  it('keeps the alias map and the recovered tally bounded under a flood of stale ids', async () => {
    const { deckA, port, server } = await setup();
    const headers = workspaceHeaders(
      makeWorkspace({ deckId: deckA.id, deckName: deckA.name }),
    );
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const FLOOD = 210;
    const staleIds = Array.from({ length: FLOOD }, (_, index) => `not569-flood-${index}`);

    for (let offset = 0; offset < staleIds.length; offset += 70) {
      const chunk = staleIds.slice(offset, offset + 70);
      const answers = await Promise.all(
        chunk.map((staleId, index) =>
          postMcpRaw(port, toolsCall('get_session_context', {}, offset + index), {
            'mcp-session-id': staleId,
            ...headers,
          }).then((answer) => ({ staleId, answer })),
        ),
      );
      for (const { staleId, answer } of answers) {
        expect(answer.status, staleId).toBe(200);
        expect(answer.sessionHeader, staleId).toBe(staleId);
        expect(toolText(answer.body).data.effective_deck_name, staleId).toBe('alpha');
      }
    }

    const internals = internalsOf(server);
    expect(internals.recoveredSessionAlias.size).toBe(200);
    expect(internals.staleSessionsById.size).toBe(200);

    const tally = await readTally(port);
    expect(tally.recoveredSessions).toBe(200);
    expect(tally.unresolvedSessions).toBe(0);
    // Served requests are not stale-request 404s, so the counter never moved.
    expect(tally.count).toBe(0);

    expect(recoveryWarnings(warnSpy)).toHaveLength(FLOOD);
  }, 60000);

  it('recovers once when parallel requests share one stale id', async () => {
    const { deckA, port, server } = await setup();
    const headers = workspaceHeaders(
      makeWorkspace({ deckId: deckA.id, deckName: deckA.name }),
    );
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const staleId = 'not569-race';

    const [first, second] = await Promise.all([
      postMcpRaw(port, toolsCall('get_session_context', {}, 1), {
        'mcp-session-id': staleId,
        ...headers,
      }),
      postMcpRaw(port, toolsCall('get_session_context', {}, 2), {
        'mcp-session-id': staleId,
        ...headers,
      }),
    ]);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(first.sessionHeader).toBe(staleId);
    expect(second.sessionHeader).toBe(staleId);

    const internals = internalsOf(server);
    expect(internals.sessions.size).toBe(1);
    expect(internals.recoveredSessionAlias.size).toBe(1);
    expect(
      recoveryWarnings(warnSpy).filter((call) => String(call[0]).includes(staleId)),
    ).toHaveLength(1);
  });

  it('serves GET through an installed alias but never mints one from GET alone', async () => {
    const { deckA, port } = await setup();
    const headers = workspaceHeaders(
      makeWorkspace({ deckId: deckA.id, deckName: deckA.name }),
    );
    const staleId = 'not569-get';

    const recovered = await postMcpRaw(
      port,
      toolsCall('get_session_context', {}, 1),
      { 'mcp-session-id': staleId, ...headers },
    );
    expect(recovered.status).toBe(200);

    const stream = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'GET',
      headers: {
        Accept: 'text/event-stream',
        'mcp-session-id': staleId,
        ...headers,
      },
    });
    expect(stream.status).toBe(200);
    expect(stream.headers.get('content-type')).toContain('text/event-stream');
    expect(stream.headers.get('mcp-session-id')).toBe(staleId);
    await stream.body?.cancel();

    // GET alone — without a prior POST recovery — keeps the NOT-101 404.
    const cold = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'GET',
      headers: {
        Accept: 'text/event-stream',
        'mcp-session-id': 'not569-get-cold',
        ...headers,
      },
    });
    expect(cold.status).toBe(404);
    expect(cold.headers.get('mcp-session-status')).toBe('expired');
    await cold.arrayBuffer();
  });

  it('closes a recovered session through DELETE and re-recovers on the next call', async () => {
    const { deckA, port, server } = await setup();
    const headers = workspaceHeaders(
      makeWorkspace({ deckId: deckA.id, deckName: deckA.name }),
    );
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const staleId = 'not569-delete';

    const recovered = await postMcpRaw(
      port,
      toolsCall('get_session_context', {}, 1),
      { 'mcp-session-id': staleId, ...headers },
    );
    expect(recovered.status).toBe(200);
    const internals = internalsOf(server);
    expect(internals.recoveredSessionAlias.has(staleId)).toBe(true);

    const closed = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'DELETE',
      headers: { Accept: MCP_ACCEPT, 'mcp-session-id': staleId, ...headers },
    });
    expect(closed.status).toBe(200);
    await closed.arrayBuffer();
    await waitFor(() => !internals.recoveredSessionAlias.has(staleId));

    // The stale id was never issued here, so the next call recovers again.
    const rerecovered = await postMcpRaw(
      port,
      toolsCall('get_session_context', {}, 2),
      { 'mcp-session-id': staleId, ...headers },
    );
    expect(rerecovered.status).toBe(200);
    expect(rerecovered.sessionHeader).toBe(staleId);
    expect(toolText(rerecovered.body).data.effective_deck_name).toBe('alpha');
    expect(
      recoveryWarnings(warnSpy).filter((call) => String(call[0]).includes(staleId)),
    ).toHaveLength(2);
  });
});

const HOUR_MS = 60 * 60_000;

type UnpulsedInternals = LifecycleInternals & {
  rememberIdleExpired: (id: string, binding: { deckId: string; workspaceRoot: string | undefined }) => void;
  rememberRecoveryAlias: (req: { headers: object }, stale: string, live: string) => void;
  rememberClosedSession: (id: string) => void;
  blockGenericRecovery: (...ids: string[]) => boolean;
  shortTtlProtectedSessions: Set<string>;
  idleExpiredRebinds: Map<string, { deckId: string; workspaceRoot: string | undefined }>;
  recoveredSessionAlias: Map<string, Map<string, string>>;
  invokeToolWithWorkerEnforcement: (
    id: string,
    name: string,
    handler: (...args: unknown[]) => Promise<unknown>,
    args: unknown[],
  ) => Promise<unknown>;
};

/**
 * NOT-959: a server on production TTL defaults (24h retention; the short
 * unpulsed TTL from the env var or its 2h default) with a fake clock and
 * no timers. `unpulsedTtlMs` pins the short TTL explicitly when given.
 */
function unpulsedServer(clock: { now: number }, options?: { unpulsedTtlMs?: number }) {
  const server = new AgentDeckMCPServer(0, 'http://127.0.0.1:1', undefined, '127.0.0.1', {
    now: () => clock.now,
    transportSweepIntervalMs: 0,
    unregisterTimeoutMs: 50,
    liveTouchKeepAliveMs: 0,
    ...(options?.unpulsedTtlMs !== undefined ? { unpulsedTransportIdleTtlMs: options.unpulsedTtlMs } : {}),
  });
  return { server, internals: server as unknown as UnpulsedInternals };
}

/** A session bound from an explicit launch deck header (the eligible shape). */
function addHeaderLaunchSession(
  internals: UnpulsedInternals,
  id: string,
  at: number,
  binding: { deckId?: string; workspaceRoot?: string } = {},
): void {
  internals.sessions.set(id, { transport: fakeTransport() });
  internals.sessionBinding.setLaunchSession(id, {
    runtimeSessionId: `runtime-${id}`,
    deckId: binding.deckId ?? 'deck-launch',
    workspaceRoot: binding.workspaceRoot ?? '/tmp/not959-workspace',
  });
  internals.sessionBinding.captureHeaderRebind(id);
  internals.lastClientActivityAtMs.set(id, at);
}

function withUnpulsedTtlEnv<T>(value: string | undefined, fn: () => T): T {
  const previous = process.env[UNPULSED_TRANSPORT_IDLE_TTL_ENV_VAR];
  if (value === undefined) {
    delete process.env[UNPULSED_TRANSPORT_IDLE_TTL_ENV_VAR];
  } else {
    process.env[UNPULSED_TRANSPORT_IDLE_TTL_ENV_VAR] = value;
  }
  try {
    return fn();
  } finally {
    if (previous === undefined) {
      delete process.env[UNPULSED_TRANSPORT_IDLE_TTL_ENV_VAR];
    } else {
      process.env[UNPULSED_TRANSPORT_IDLE_TTL_ENV_VAR] = previous;
    }
  }
}

describe('short idle TTL for unpulsed sessions (NOT-959)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('pins the 2h default and resolves the env override (0 disables, junk keeps the default)', () => {
    expect(DEFAULT_UNPULSED_TRANSPORT_IDLE_TTL_MS).toBe(2 * HOUR_MS);
    expect(UNPULSED_TRANSPORT_IDLE_TTL_ENV_VAR).toBe('AGENT_DECK_MCP_TRANSPORT_IDLE_TTL_MS');
    expect(resolveUnpulsedTransportIdleTtlMs(undefined)).toBe(2 * HOUR_MS);
    expect(resolveUnpulsedTransportIdleTtlMs('  ')).toBe(2 * HOUR_MS);
    expect(resolveUnpulsedTransportIdleTtlMs('600000')).toBe(600_000);
    expect(resolveUnpulsedTransportIdleTtlMs('0')).toBe(0);
    expect(resolveUnpulsedTransportIdleTtlMs('-5')).toBe(2 * HOUR_MS);
    expect(resolveUnpulsedTransportIdleTtlMs('soon')).toBe(2 * HOUR_MS);
  });

  it('eligible unpulsed sessions expire at 2h; heartbeat and headerless sessions keep 24h', async () => {
    const clock = { now: 50_000_000 };
    const { internals } = withUnpulsedTtlEnv(undefined, () => unpulsedServer(clock));
    const calls: RecordedBackendCall[] = [];
    vi.stubGlobal('fetch', okBackend(calls));
    const start = clock.now;

    addHeaderLaunchSession(internals, 'eligible', start);
    // Same header binding, but the bridge owns a heartbeat: existing policy.
    addHeaderLaunchSession(internals, 'bridge', start);
    internals.noteClientActivity('bridge', {
      headers: { [AGENT_DECK_BRIDGE_LIVENESS_HEADER]: AGENT_DECK_BRIDGE_LIVENESS_V1 },
    });
    internals.lastClientActivityAtMs.set('bridge', start);
    // Headerless leader chat: bound by bind_workspace, no launch header.
    internals.sessions.set('headerless', { transport: fakeTransport() });
    internals.sessionBinding.setWorkspace('headerless', '/tmp/not959-leader');
    internals.sessionBinding.setDeckId('headerless', 'deck-leader');
    internals.lastClientActivityAtMs.set('headerless', start);

    clock.now = start + 2 * HOUR_MS - 1;
    await internals.sweepIdleTransports();
    expect([...internals.sessions.keys()].sort()).toEqual(['bridge', 'eligible', 'headerless']);

    clock.now = start + 2 * HOUR_MS;
    await internals.sweepIdleTransports();
    expect(internals.sessions.has('eligible')).toBe(false);
    expect(internals.idleExpiredRebinds.get('eligible')).toEqual({
      deckId: 'deck-launch',
      workspaceRoot: path.resolve('/tmp/not959-workspace'),
    });
    expect(internals.sessions.has('bridge')).toBe(true);
    expect(internals.sessions.has('headerless')).toBe(true);

    clock.now = start + DEFAULT_TRANSPORT_IDLE_TTL_MS - 1;
    await internals.sweepIdleTransports();
    expect([...internals.sessions.keys()].sort()).toEqual(['bridge', 'headerless']);

    clock.now = start + DEFAULT_TRANSPORT_IDLE_TTL_MS;
    await internals.sweepIdleTransports();
    expect(internals.sessions.size).toBe(0);
    // Headerless sessions have no header binding to rebuild — never remembered.
    expect(internals.idleExpiredRebinds.has('headerless')).toBe(false);
  });

  it('AGENT_DECK_MCP_TRANSPORT_IDLE_TTL_MS overrides the short TTL (and 0 disables it)', async () => {
    vi.stubGlobal('fetch', okBackend([]));
    const clock = { now: 60_000_000 };
    const tenMinutes = withUnpulsedTtlEnv('600000', () => unpulsedServer(clock));
    const start = clock.now;
    addHeaderLaunchSession(tenMinutes.internals, 'eligible', start);
    addHeaderLaunchSession(tenMinutes.internals, 'bridge', start);
    tenMinutes.internals.heartbeatCapableSessions.add('bridge');

    clock.now = start + 600_000 - 1;
    await tenMinutes.internals.sweepIdleTransports();
    expect(tenMinutes.internals.sessions.has('eligible')).toBe(true);
    clock.now = start + 600_000;
    await tenMinutes.internals.sweepIdleTransports();
    expect(tenMinutes.internals.sessions.has('eligible')).toBe(false);
    expect(tenMinutes.internals.sessions.has('bridge')).toBe(true);

    const disabled = withUnpulsedTtlEnv('0', () => unpulsedServer(clock));
    const disabledStart = clock.now;
    addHeaderLaunchSession(disabled.internals, 'eligible', disabledStart);
    clock.now = disabledStart + 3 * HOUR_MS;
    await disabled.internals.sweepIdleTransports();
    expect(disabled.internals.sessions.has('eligible')).toBe(true);
    clock.now = disabledStart + DEFAULT_TRANSPORT_IDLE_TTL_MS;
    await disabled.internals.sweepIdleTransports();
    expect(disabled.internals.sessions.has('eligible')).toBe(false);
  });

  it('protects every binding headers cannot rebuild, without touching the backend (no lease extension)', async () => {
    const clock = { now: 70_000_000 };
    const { internals } = unpulsedServer(clock, { unpulsedTtlMs: 2 * HOUR_MS });
    const calls: RecordedBackendCall[] = [];
    vi.stubGlobal('fetch', okBackend(calls));
    const start = clock.now;
    const binding = internals.sessionBinding;
    const runsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'not959-runs-'));
    try {
      // Session-only switch already applied by a runtime refresh.
      addHeaderLaunchSession(internals, 'switched', start);
      binding.setTrustedSession('switched', { runtimeSessionId: 'runtime-switched', deckId: 'deck-other' });
      binding.setApprovedSessionOverride('switched', true);
      // switch_deck called, approval not yet observed by this process.
      addHeaderLaunchSession(internals, 'switch-pending', start);
      // Admin lease (standing or requested): mode agent-admin.
      addHeaderLaunchSession(internals, 'admin', start);
      binding.setSessionMode('admin', 'agent-admin');
      // Elevation requested; approval may land after the call returned.
      addHeaderLaunchSession(internals, 'elevation-requested', start);
      // A leader following its runs.
      addHeaderLaunchSession(internals, 'run-leader', start);
      // bind_workspace moved the session to another folder.
      addHeaderLaunchSession(internals, 'rebound-folder', start);
      binding.setWorkspace('rebound-folder', '/tmp/not959-elsewhere');
      // Folder pin and user-default sessions would rebind from a mutable file.
      addHeaderLaunchSession(internals, 'pinned', start);
      binding.markUseManifestSession('pinned');
      addHeaderLaunchSession(internals, 'default', start);
      binding.markDefaultDeckSession('default');
      // Worker whose run is still running vs. one whose run ended.
      const runningMeta = path.join(runsDir, 'running.json');
      const endedMeta = path.join(runsDir, 'ended.json');
      const meta = { runId: 'run-x', deck: 'deck-launch', client: 'claude', startedAt: new Date(start).toISOString() };
      fs.writeFileSync(runningMeta, JSON.stringify({ ...meta, state: 'running' }));
      fs.writeFileSync(endedMeta, JSON.stringify({ ...meta, state: 'ended' }));
      addHeaderLaunchSession(internals, 'worker-running', start);
      binding.setWorkerSession('worker-running', { runId: 'run-a', profile: 'readonly', client: 'claude', metaPath: runningMeta });
      addHeaderLaunchSession(internals, 'worker-ended', start);
      binding.setWorkerSession('worker-ended', { runId: 'run-b', profile: 'readonly', client: 'claude', metaPath: endedMeta });

      const noop = async () => ({});
      await internals.invokeToolWithWorkerEnforcement('switch-pending', 'switch_deck', noop, [{}]);
      await internals.invokeToolWithWorkerEnforcement('elevation-requested', 'request_admin_elevation', noop, [{}]);
      await internals.invokeToolWithWorkerEnforcement('run-leader', 'start_run', noop, [{}]);
      expect([...internals.shortTtlProtectedSessions].sort()).toEqual([
        'elevation-requested',
        'run-leader',
        'switch-pending',
      ]);

      // Repeated sweeps well past the short TTL.
      for (const offset of [2 * HOUR_MS, 6 * HOUR_MS, 12 * HOUR_MS]) {
        clock.now = start + offset;
        await internals.sweepIdleTransports();
      }
      expect([...internals.sessions.keys()].sort()).toEqual([
        'admin',
        'default',
        'elevation-requested',
        'pinned',
        'rebound-folder',
        'run-leader',
        'switch-pending',
        'switched',
        'worker-running',
      ]);
      // The ended worker's token is dead; it was safe to reclaim.
      expect(internals.sessions.has('worker-ended')).toBe(false);
      // Protected bindings are untouched: deck, override, and admin mode stay.
      expect(binding.getBinding('switched').deckId).toBe('deck-other');
      expect(binding.hasApprovedSessionOverride('switched')).toBe(true);
      expect(binding.getMode('admin')).toBe('agent-admin');
      // The sweep never refreshed a runtime session, so no lease was extended.
      const leaseTouching = calls.filter(
        (call) => call.url.includes('/runtime-session') || call.url.includes('/touch'),
      );
      expect(leaseTouching).toEqual([]);
      // The only backend calls belong to the one expired worker's cleanup.
      expect(calls.every((call) => call.url.includes('worker-ended') || call.body?.includes('worker-ended'))).toBe(true);

      // They still keep the 24h retention.
      clock.now = start + DEFAULT_TRANSPORT_IDLE_TTL_MS;
      await internals.sweepIdleTransports();
      expect(internals.sessions.size).toBe(0);
      expect(internals.shortTtlProtectedSessions.size).toBe(0);
    } finally {
      fs.rmSync(runsDir, { recursive: true, force: true });
    }
  });

  it('never sweeps in-flight calls; cleanup waits for idle expiry after the last one lands', async () => {
    const clock = { now: 80_000_000 };
    const { internals } = unpulsedServer(clock, { unpulsedTtlMs: 2 * HOUR_MS });
    vi.stubGlobal('fetch', okBackend([]));
    const start = clock.now;
    let releaseFirst: () => void = () => {};
    let releaseLast: () => void = () => {};
    const gates = [
      new Promise<void>((resolve) => {
        releaseFirst = resolve;
      }),
      new Promise<void>((resolve) => {
        releaseLast = resolve;
      }),
    ];
    const served: string[] = [];
    addHeaderLaunchSession(internals, 's1', start);
    internals.sessions.set('s1', {
      transport: fakeTransport({
        handleRequest: async (req: unknown) => {
          const which = (req as { which: number }).which;
          await gates[which];
          served.push(which === 0 ? 'first' : 'last');
        },
      }),
    });

    const first = internals.handleTransportPost('s1', { which: 0 }, {});
    const last = internals.handleTransportPost('s1', { which: 1 }, {});
    for (const offset of [2 * HOUR_MS, DEFAULT_TRANSPORT_IDLE_TTL_MS, 2 * DEFAULT_TRANSPORT_IDLE_TTL_MS]) {
      clock.now = start + offset;
      await internals.sweepIdleTransports();
      expect(internals.sessions.has('s1')).toBe(true);
    }

    releaseFirst();
    await first;
    clock.now += 3 * HOUR_MS;
    await internals.sweepIdleTransports();
    // One call is still open: the session stays regardless of idle time.
    expect(internals.sessions.has('s1')).toBe(true);

    releaseLast();
    await last;
    expect(served).toEqual(['first', 'last']);
    const landedAt = clock.now;
    await internals.sweepIdleTransports();
    expect(internals.sessions.has('s1')).toBe(true);

    clock.now = landedAt + 2 * HOUR_MS - 1;
    await internals.sweepIdleTransports();
    expect(internals.sessions.has('s1')).toBe(true);
    clock.now = landedAt + 2 * HOUR_MS;
    await internals.sweepIdleTransports();
    expect(internals.sessions.has('s1')).toBe(false);
  });
});

describe('idle-expiry continuity over HTTP (NOT-959)', () => {
  const servers: Array<Awaited<ReturnType<typeof Fastify>>> = [];
  const dirs: string[] = [];
  let mcpServer: AgentDeckMCPServer | undefined;
  const savedEnv: Record<string, string | undefined> = {};
  const ENV_KEYS = [
    'AGENT_DECK_MCP_SKIP_DECK_HEADER',
    'AGENT_DECK_MCP_SKIP_ADMIN_CHECK',
    'AGENT_DECK_STUB_SYNC',
    MCP_REQUIRE_BEARER_ENV_VAR,
    'AGENT_DECK_HOSTED_MODE',
    'AGENT_DECK_HOME',
    UNPULSED_TRANSPORT_IDLE_TTL_ENV_VAR,
  ];

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
    }
    process.env.AGENT_DECK_MCP_SKIP_DECK_HEADER = '0';
    process.env.AGENT_DECK_MCP_SKIP_ADMIN_CHECK = '0';
    process.env.AGENT_DECK_STUB_SYNC = 'off';
    delete process.env[MCP_REQUIRE_BEARER_ENV_VAR];
    delete process.env.AGENT_DECK_HOSTED_MODE;
    delete process.env[UNPULSED_TRANSPORT_IDLE_TTL_ENV_VAR];
    process.env.AGENT_DECK_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'not959-home-'));
    dirs.push(process.env.AGENT_DECK_HOME);
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(async () => {
    if (mcpServer) {
      await mcpServer.stop();
      mcpServer = undefined;
    }
    while (servers.length) {
      await servers.pop()?.close();
    }
    while (dirs.length) {
      fs.rmSync(dirs.pop()!, { recursive: true, force: true });
    }
    vi.restoreAllMocks();
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
  });

  /**
   * Holds backend follow-up authentication (the runtime-session refresh a
   * launch follow-up awaits) open while `hold` is set, so a test can run
   * sweeps while a routed request is mid-authentication.
   */
  type AuthGate = { hold: boolean; held: Array<() => void> };

  async function setup() {
    const db = new DatabaseManager(':memory:');
    const deckA = await db.createDeck({ name: 'alpha' });
    const deckB = await db.createDeck({ name: 'beta' });
    const store = new TrustedSessionStore(db.getSqliteDatabase());
    const fastify = Fastify();
    const authGate: AuthGate = { hold: false, held: [] };
    fastify.addHook('onRequest', async (request) => {
      if (authGate.hold && request.url.startsWith('/api/trusted-session/runtime-session')) {
        await new Promise<void>((resolve) => authGate.held.push(resolve));
      }
    });
    fastify.decorate('db', db);
    fastify.decorate('trustedSessionStore', store);
    fastify.decorate('liveDisplayRegistry', new LiveDisplayRegistry());
    fastify.decorate('credentialManager', {
      applySecretStatus: async (credentials: unknown[]) => credentials,
    });
    fastify.decorate('playbookManager', new PlaybookManager(db));
    registerHttpPolicyHook(fastify);
    await fastify.register(registerPlaybookRoutes, { prefix: '/api/playbooks' });
    await fastify.register(registerTrustedSessionRoutes, { prefix: '/api/trusted-session' });
    await fastify.register(registerScopeRoutes, { prefix: '/api/scope' });
    await fastify.register(registerDefaultDeckRoutes, { prefix: '/api' });
    // bind_workspace resolves its deck through GET /api/decks/:id.
    await fastify.register(registerDeckRoutes, { prefix: '/api/decks', storeWriter: { writeDeck: async () => {} } });
    await fastify.listen({ port: 0, host: '127.0.0.1' });
    servers.push(fastify);
    const address = fastify.server.address();
    const backendPort = typeof address === 'object' && address && 'port' in address ? address.port : 0;
    const backendUrl = `http://127.0.0.1:${backendPort}`;

    const clock = { now: Date.now() };
    const homeDir = process.env.AGENT_DECK_HOME!;
    const started = await startMcpServer(backendUrl, 'standard', {
      now: () => clock.now,
      transportSweepIntervalMs: 0,
      liveTouchKeepAliveMs: 0,
      homeDir,
    });
    mcpServer = started.server;
    const internals = started.server as unknown as UnpulsedInternals;
    return { backendUrl, db, deckA, deckB, store, clock, port: started.port, internals, authGate, homeDir };
  }

  /** A worker run record whose token the MCP server verifies (NOT-669). */
  function writeWorkerRun(homeDir: string, runId: string, deckId: string, cwd: string) {
    const token = mintRunToken();
    const { dir, metaPath } = runPaths(homeDir, runId);
    fs.mkdirSync(dir, { recursive: true });
    const write = (state: 'running' | 'ended') =>
      fs.writeFileSync(
        metaPath,
        `${JSON.stringify({
          runId,
          deck: deckId,
          client: 'claude',
          tools: 'readonly',
          cwd,
          pid: process.pid,
          startedAt: new Date().toISOString(),
          state,
          runTokenHash: hashRunToken(token),
        })}\n`,
        'utf8',
      );
    write('running');
    writeRunTokenPointer(homeDir, hashRunToken(token), runId, metaPath);
    return { token, end: () => write('ended') };
  }

  async function waitUntil(condition: () => boolean, label: string): Promise<void> {
    const deadline = Date.now() + 5_000;
    while (!condition()) {
      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for ${label}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  async function setDefaultDeck(backendUrl: string, store: TrustedSessionStore, deckId: string) {
    const response = await fetch(`${backendUrl}/api/default-deck`, {
      method: 'PUT',
      headers: { ...dashboardAuthHeaders(store), 'Content-Type': 'application/json' },
      body: JSON.stringify({ deckId }),
    });
    expect(response.status).toBe(200);
  }

  function makeWorkspace(pin?: { deckId: string; deckName: string }): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'not959-ws-'));
    dirs.push(dir);
    if (pin) {
      fs.mkdirSync(path.join(dir, '.agent-deck'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.agent-deck', 'use.json'), JSON.stringify({ version: 3, ...pin }));
    }
    return dir;
  }

  async function postMcp(port: number, payload: unknown, headers: Record<string, string>) {
    const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: MCP_ACCEPT, ...headers },
      body: JSON.stringify(payload),
    });
    const body = (await response.json().catch(() => null)) as any;
    return { status: response.status, sessionHeader: response.headers.get('mcp-session-id'), body };
  }

  function binding(body: any): Record<string, unknown> {
    const text = body?.result?.content?.[0]?.text;
    if (typeof text !== 'string') {
      throw new Error(`Unexpected tools/call result: ${JSON.stringify(body)}`);
    }
    return JSON.parse(text) as Record<string, unknown>;
  }

  function getBindingCall(id: number) {
    return { jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'get_session_binding', arguments: {} } };
  }

  async function expireAfter(ctx: { clock: { now: number }; internals: UnpulsedInternals }, ms: number) {
    ctx.clock.now += ms;
    await ctx.internals.sweepIdleTransports();
  }

  it('the first call after a 2h expiry resumes the original non-default deck and workspace without re-initializing', async () => {
    const ctx = await setup();
    const { deckA, deckB, port, internals, store } = ctx;
    // The folder pins alpha; this session was launched on beta by header.
    const workspace = makeWorkspace({ deckId: deckA.id, deckName: deckA.name });
    const headers = { [AGENT_DECK_WORKSPACE_HEADER]: workspace, [AGENT_DECK_DECK_ID_HEADER]: deckB.id };
    const sessionId = await openSession(port, 1, headers);
    const before = binding((await postMcp(port, getBindingCall(2), { 'mcp-session-id': sessionId, ...headers })).body);
    expect(before.effective_deck_id).toBe(deckB.id);
    const originalRuntime = store.findActiveRuntimeSessionByMcpSessionId(sessionId)?.sessionId;
    expect(originalRuntime).toBeTruthy();

    await expireAfter(ctx, 2 * HOUR_MS);
    expect(internals.sessions.has(sessionId)).toBe(false);
    expect(store.findActiveRuntimeSessionByMcpSessionId(sessionId)).toBeFalsy();

    // Very next call, same id, no initialize: served on the original binding.
    const resumed = await postMcp(port, getBindingCall(3), { 'mcp-session-id': sessionId, ...headers });
    expect(resumed.status).toBe(200);
    expect(resumed.sessionHeader).toBe(sessionId);
    const after = binding(resumed.body);
    expect(after.effective_deck_id).toBe(deckB.id);
    expect(after.effective_deck_name).toBe('beta');
    expect(after.workspaceRoot).toBe(before.workspaceRoot);
    // Run ownership is deck + workspace, so it carries over; the replacement
    // runtime session is fresh and starts in normal mode (nothing revived).
    const liveId = [...(internals.recoveredSessionAlias.get(sessionId)?.values() ?? [])][0];
    expect(liveId).toBeTruthy();
    expect(internals.sessionBinding.getMode(liveId!)).toBe('normal');
    expect(internals.sessionBinding.getRuntimeSessionId(liveId!)).not.toBe(originalRuntime);

    // Later calls keep the same binding through the alias.
    const again = await postMcp(port, getBindingCall(4), { 'mcp-session-id': sessionId, ...headers });
    expect(again.status).toBe(200);
    expect(binding(again.body).effective_deck_id).toBe(deckB.id);
  });

  it('an idle-expired id never falls back to a pin, default, other headers, or a second client', async () => {
    const ctx = await setup();
    const { deckA, deckB, port } = ctx;
    const workspace = makeWorkspace({ deckId: deckA.id, deckName: deckA.name });
    const headers = { [AGENT_DECK_WORKSPACE_HEADER]: workspace, [AGENT_DECK_DECK_ID_HEADER]: deckB.id };
    const sessionId = await openSession(port, 1, headers);
    // A user default deck exists too — it must never be used for this id.
    await setDefaultDeck(ctx.backendUrl, ctx.store, deckA.id);
    const headerlessProbe = await openSession(port, 30);
    expect(ctx.internals.sessionBinding.isDefaultDeckSession(headerlessProbe)).toBe(true);

    await expireAfter(ctx, 2 * HOUR_MS);

    const refusals: Array<[string, Record<string, string>]> = [
      ['no headers (user default)', {}],
      ['workspace pin only', { [AGENT_DECK_WORKSPACE_HEADER]: workspace }],
      ['another deck header', { [AGENT_DECK_WORKSPACE_HEADER]: workspace, [AGENT_DECK_DECK_ID_HEADER]: deckA.id }],
      ['same deck, another workspace (second client)', {
        [AGENT_DECK_WORKSPACE_HEADER]: makeWorkspace(),
        [AGENT_DECK_DECK_ID_HEADER]: deckB.id,
      }],
    ];
    for (const [label, refusedHeaders] of refusals) {
      const refused = await postMcp(port, getBindingCall(10), { 'mcp-session-id': sessionId, ...refusedHeaders });
      expect(refused.status, label).toBe(404);
    }
    // Refusals do not consume the rebind: the original client still resumes.
    const resumed = await postMcp(port, getBindingCall(11), { 'mcp-session-id': sessionId, ...headers });
    expect(resumed.status).toBe(200);
    expect(binding(resumed.body).effective_deck_id).toBe(deckB.id);

    // A session the client itself closed with DELETE stays closed.
    const closedId = await openSession(port, 20, headers);
    const deleted = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'DELETE',
      headers: { Accept: MCP_ACCEPT, 'mcp-session-id': closedId, ...headers },
    });
    expect(deleted.status).toBe(200);
    await deleted.arrayBuffer();
    await waitForGone(() => !ctx.internals.sessions.has(closedId));
    const afterDelete = await postMcp(port, getBindingCall(21), { 'mcp-session-id': closedId, ...headers });
    expect(afterDelete.status).toBe(404);
  });

  it('after recovery, the alias refuses a second client (other deck/workspace/pin/default) and never moves the binding', async () => {
    const ctx = await setup();
    const { backendUrl, deckA, deckB, port, internals, store } = ctx;
    const workspace = makeWorkspace({ deckId: deckA.id, deckName: deckA.name });
    const headers = { [AGENT_DECK_WORKSPACE_HEADER]: workspace, [AGENT_DECK_DECK_ID_HEADER]: deckB.id };
    const sessionId = await openSession(port, 1, headers);
    await setDefaultDeck(backendUrl, store, deckA.id);

    await expireAfter(ctx, 2 * HOUR_MS);
    const resumed = await postMcp(port, getBindingCall(2), { 'mcp-session-id': sessionId, ...headers });
    expect(resumed.status).toBe(200);
    const original = binding(resumed.body);
    expect(original.effective_deck_id).toBe(deckB.id);
    const liveId = [...(internals.recoveredSessionAlias.get(sessionId)?.values() ?? [])][0];
    expect(liveId).toBeTruthy();

    // The alias is now installed. Every mismatched request on the stale id
    // is refused — including a second local client with the same deck
    // header and another workspace — and none of them touch the binding.
    const otherWorkspace = makeWorkspace();
    const refusals: Array<[string, Record<string, string>]> = [
      ['no headers (user default)', {}],
      ['workspace pin only', { [AGENT_DECK_WORKSPACE_HEADER]: workspace }],
      ['another deck header', { [AGENT_DECK_WORKSPACE_HEADER]: workspace, [AGENT_DECK_DECK_ID_HEADER]: deckA.id }],
      ['same deck, another workspace (second client)', {
        [AGENT_DECK_WORKSPACE_HEADER]: otherWorkspace,
        [AGENT_DECK_DECK_ID_HEADER]: deckB.id,
      }],
      ['same deck, no workspace', { [AGENT_DECK_DECK_ID_HEADER]: deckB.id }],
    ];
    for (const [label, refusedHeaders] of refusals) {
      const refused = await postMcp(port, getBindingCall(10), { 'mcp-session-id': sessionId, ...refusedHeaders });
      expect(refused.status, label).toBe(404);
      const stream = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'DELETE',
        headers: { Accept: MCP_ACCEPT, 'mcp-session-id': sessionId, ...refusedHeaders },
      });
      await stream.arrayBuffer();
      expect(stream.status, `${label} (DELETE)`).toBe(404);
      expect(internals.sessions.has(liveId!), label).toBe(true);
      expect(internals.sessionBinding.getBinding(liveId!).workspaceRoot, label).toBe(original.workspaceRoot);
      expect(internals.sessionBinding.getBinding(liveId!).deckId, label).toBe(deckB.id);
    }
    // Exactly one live session serves the stale id; no second one was minted.
    expect([...(internals.recoveredSessionAlias.get(sessionId)?.values() ?? [])]).toEqual([liveId]);

    // The original client keeps its binding through the alias.
    const again = await postMcp(port, getBindingCall(11), { 'mcp-session-id': sessionId, ...headers });
    expect(again.status).toBe(200);
    expect(binding(again.body).effective_deck_id).toBe(deckB.id);
    expect(binding(again.body).workspaceRoot).toBe(original.workspaceRoot);
  });

  it('fails closed after both the idle binding and recent close records roll over', async () => {
    const ctx = await setup();
    const { port, deckA, deckB, internals } = ctx;
    const id = await openSession(port, 1, { [AGENT_DECK_DECK_ID_HEADER]: deckA.id });
    await expireAfter(ctx, 2 * HOUR_MS);
    for (let i = 0; i < 10_001; i++) {
      internals.rememberIdleExpired(`idle-${i}`, { deckId: deckA.id, workspaceRoot: undefined });
      internals.rememberClosedSession(`idle-${i}`);
    }
    expect(internals.closedSessionIds.has(id)).toBe(false);
    expect(internals.idleExpiredRebinds.has(id)).toBe(false);
    for (const deck of [deckB, deckA]) {
      const result = await postMcp(port, getBindingCall(2), {
        'mcp-session-id': id, [AGENT_DECK_DECK_ID_HEADER]: deck.id,
      });
      expect(result.status).toBe(404);
    }
  });

  it('a session-only switch on the recovered session survives through the alias', async () => {
    const ctx = await setup();
    const { backendUrl, deckA, deckB, port, internals, store } = ctx;
    const headers = { [AGENT_DECK_DECK_ID_HEADER]: deckA.id };
    const sessionId = await openSession(port, 1, headers);
    await expireAfter(ctx, 2 * HOUR_MS);
    const resumed = await postMcp(port, getBindingCall(2), { 'mcp-session-id': sessionId, ...headers });
    expect(resumed.status).toBe(200);
    const liveId = [...(internals.recoveredSessionAlias.get(sessionId)?.values() ?? [])][0]!;

    // The client keeps presenting its stale id + original headers.
    const requested = await postMcp(
      port,
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'switch_deck', arguments: { target: 'beta' } } },
      { 'mcp-session-id': sessionId, ...headers },
    );
    expect(requested.status).toBe(200);
    const pending = binding(requested.body);
    expect(pending.status).toBe('pending');
    const runtimeSessionId = store.findActiveRuntimeSessionByMcpSessionId(liveId)?.sessionId;
    const resolve = await fetch(`${backendUrl}/api/trusted-session/deck-switch/${pending.requestId}/resolve`, {
      method: 'POST',
      headers: { ...dashboardAuthHeaders(store), 'Content-Type': 'application/json' },
      body: JSON.stringify({ runtimeSessionId, decision: 'session' }),
    });
    expect(resolve.status).toBe(200);
    const switched = await postMcp(port, getBindingCall(4), { 'mcp-session-id': sessionId, ...headers });
    expect(switched.status).toBe(200);
    expect(binding(switched.body).effective_deck_id).toBe(deckB.id);

    for (let i = 0; i < 10_001; i++) {
      internals.rememberIdleExpired(`idle-${i}`, { deckId: deckB.id, workspaceRoot: undefined });
      if (i < 201) internals.rememberRecoveryAlias({ headers: {} }, `restart-${i}`, `live-${i}`);
    }
    expect(internals.idleExpiredRebinds.has(sessionId)).toBe(true);
    expect(internals.recoveredSessionAlias.has(sessionId)).toBe(true);

    // The switched session is no longer header-rebuildable: it keeps the
    // 24h window, stays live past the short TTL, and stays on beta.
    await expireAfter(ctx, 6 * HOUR_MS);
    expect(internals.sessions.has(liveId)).toBe(true);
    const later = await postMcp(port, getBindingCall(5), { 'mcp-session-id': sessionId, ...headers });
    expect(later.status).toBe(200);
    expect(binding(later.body).effective_deck_id).toBe(deckB.id);

    await expireAfter(ctx, 24 * HOUR_MS);
    expect(internals.sessions.has(liveId)).toBe(false);
    expect(internals.idleExpiredRebinds.has(sessionId)).toBe(false);
    const terminal = await postMcp(port, getBindingCall(6), { 'mcp-session-id': sessionId, ...headers });
    expect(terminal.status).toBe(404);
  });

  it('DELETE through an idle-recovery alias closes the stale id for good', async () => {
    const ctx = await setup();
    const { deckB, port, internals } = ctx;
    const workspace = makeWorkspace();
    const headers = { [AGENT_DECK_WORKSPACE_HEADER]: workspace, [AGENT_DECK_DECK_ID_HEADER]: deckB.id };
    const sessionId = await openSession(port, 1, headers);
    await expireAfter(ctx, 2 * HOUR_MS);
    const resumed = await postMcp(port, getBindingCall(2), { 'mcp-session-id': sessionId, ...headers });
    expect(resumed.status).toBe(200);
    const liveId = [...(internals.recoveredSessionAlias.get(sessionId)?.values() ?? [])][0]!;

    const deleted = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'DELETE',
      headers: { Accept: MCP_ACCEPT, 'mcp-session-id': sessionId, ...headers },
    });
    await deleted.arrayBuffer();
    expect(deleted.status).toBe(200);
    await waitForGone(() => !internals.sessions.has(liveId));
    expect(internals.idleExpiredRebinds.has(sessionId)).toBe(false);
    expect(internals.recoveredSessionAlias.has(sessionId)).toBe(false);

    // The same client, same headers: 404, and no new session is minted.
    const sessionsBefore = internals.sessions.size;
    const afterDelete = await postMcp(port, getBindingCall(3), { 'mcp-session-id': sessionId, ...headers });
    expect(afterDelete.status).toBe(404);
    expect(internals.sessions.size).toBe(sessionsBefore);
  });

  it('a "this session only" switch keeps the session out of the short sweep and on the switched deck', async () => {
    const ctx = await setup();
    const { backendUrl, deckA, deckB, port, internals, store } = ctx;
    const headers = { [AGENT_DECK_DECK_ID_HEADER]: deckA.id };
    const sessionId = await openSession(port, 1, headers);

    const requested = await callToolMcpResult(port, sessionId, 'switch_deck', { target: 'beta' }, 2, headers);
    expect(requested.isError).toBe(false);
    expect(requested.data.status).toBe('pending');
    const runtimeSessionId = store.findActiveRuntimeSessionByMcpSessionId(sessionId)?.sessionId;
    const resolve = await fetch(
      `${backendUrl}/api/trusted-session/deck-switch/${requested.data.requestId}/resolve`,
      {
        method: 'POST',
        headers: { ...dashboardAuthHeaders(store), 'Content-Type': 'application/json' },
        body: JSON.stringify({ runtimeSessionId, decision: 'session' }),
      },
    );
    expect(resolve.status).toBe(200);
    const switched = await callToolMcpResult(port, sessionId, 'get_session_binding', {}, 3, headers);
    expect(switched.data.effective_deck_id).toBe(deckB.id);

    for (const offset of [2 * HOUR_MS, 4 * HOUR_MS, 4 * HOUR_MS]) {
      await expireAfter(ctx, offset);
    }
    // 10h idle: retained, same transport, same runtime session, switched deck.
    expect(internals.sessions.has(sessionId)).toBe(true);
    const resumed = await callToolMcpResult(port, sessionId, 'get_session_binding', {}, 4, headers);
    expect(resumed.data.effective_deck_id).toBe(deckB.id);
    expect(store.findActiveRuntimeSessionByMcpSessionId(sessionId)?.sessionId).toBe(runtimeSessionId);

    // Past 24h the session is reclaimed; its id is never silently rebound
    // to the launch header's deck.
    await expireAfter(ctx, DEFAULT_TRANSPORT_IDLE_TTL_MS);
    expect(internals.sessions.has(sessionId)).toBe(false);
    const late = await postMcp(port, getBindingCall(5), { 'mcp-session-id': sessionId, ...headers });
    expect(late.status).not.toBe(200);
  });

  it('protects interactive clients with explicit launch headers until real-client recovery is proven', async () => {
    const ctx = await setup();
    const { port, deckB, internals } = ctx;
    const headers = { [AGENT_DECK_DECK_ID_HEADER]: deckB.id };
    const ids: string[] = [];
    for (const name of ['claude-code', 'codex', 'Cursor', 'Muse']) {
      const init = initializePayload();
      init.params.clientInfo.name = name;
      const response = await postMcp(port, init, headers);
      expect(response.status).toBe(200);
      ids.push(response.sessionHeader!);
    }
    await expireAfter(ctx, 6 * HOUR_MS);
    for (const id of ids) {
      expect(internals.sessions.has(id)).toBe(true);
      const result = await postMcp(port, getBindingCall(2), { 'mcp-session-id': id, ...headers });
      expect(binding(result.body).effective_deck_id).toBe(deckB.id);
    }
  });

  it('a headerless leader chat (global entry, no deck header) keeps its session past the short TTL', async () => {
    const ctx = await setup();
    const { deckB, port, internals, store } = ctx;
    // The global headerless entry sends no deck or workspace header; the
    // session binds from the user default deck. A re-initialize could not
    // rebuild it from headers, so it never takes the short TTL.
    await setDefaultDeck(ctx.backendUrl, store, deckB.id);
    const sessionId = await openSession(port, 1);
    expect(internals.sessionBinding.isDefaultDeckSession(sessionId)).toBe(true);
    const runtimeSessionId = store.findActiveRuntimeSessionByMcpSessionId(sessionId)?.sessionId;
    expect(runtimeSessionId).toBeTruthy();

    await expireAfter(ctx, 6 * HOUR_MS);
    expect(internals.sessions.has(sessionId)).toBe(true);
    // The 6h-idle leader's very next call succeeds on its own session.
    const next = await callToolMcpResult(port, sessionId, 'get_session_binding', {}, 3);
    expect(next.isError).toBe(false);
    expect(next.data.effective_deck_id).toBe(deckB.id);
    expect(store.findActiveRuntimeSessionByMcpSessionId(sessionId)?.sessionId).toBe(runtimeSessionId);

    await expireAfter(ctx, DEFAULT_TRANSPORT_IDLE_TTL_MS);
    expect(internals.sessions.has(sessionId)).toBe(false);
  });

  it('a header launch that re-binds its own folder stays eligible; binding a header-less folder does not', async () => {
    const ctx = await setup();
    const { deckB, port, internals } = ctx;
    // Dealer/worker-style launch: deck + workspace headers, then the
    // bootstrap bind_workspace onto the same deck and folder. The binding
    // still equals what the headers rebuild, so it takes the short TTL.
    const workspace = makeWorkspace();
    const headers = { [AGENT_DECK_WORKSPACE_HEADER]: workspace, [AGENT_DECK_DECK_ID_HEADER]: deckB.id };
    const sameFolder = await openSession(port, 1, headers);
    const bound = await callToolMcpResult(
      port, sameFolder, 'bind_workspace', { workspaceRoot: `${workspace}/`, deckId: deckB.id }, 2, headers,
    );
    expect(bound.isError, JSON.stringify(bound)).toBe(false);

    // Deck header only: bind_workspace supplies a folder the next request's
    // headers cannot carry, so the session must keep the 24h window.
    const deckOnlyHeaders = { [AGENT_DECK_DECK_ID_HEADER]: deckB.id };
    const folderFromTool = await openSession(port, 3, deckOnlyHeaders);
    const boundFolder = await callToolMcpResult(
      port, folderFromTool, 'bind_workspace', { workspaceRoot: makeWorkspace(), deckId: deckB.id }, 4, deckOnlyHeaders,
    );
    expect(boundFolder.isError).toBe(false);

    await expireAfter(ctx, 2 * HOUR_MS);
    expect(internals.sessions.has(sameFolder)).toBe(false);
    expect(internals.sessions.has(folderFromTool)).toBe(true);

    const resumed = await postMcp(port, getBindingCall(5), { 'mcp-session-id': sameFolder, ...headers });
    expect(resumed.status).toBe(200);
    expect(binding(resumed.body).effective_deck_id).toBe(deckB.id);
    expect(binding(resumed.body).workspaceRoot).toBe(path.resolve(workspace));
  });

  it('never sweeps a routed follow-up held in backend authentication; cleanup waits for idle expiry after the last lands', async () => {
    const ctx = await setup();
    const { deckB, port, internals, authGate } = ctx;
    const headers = { [AGENT_DECK_WORKSPACE_HEADER]: makeWorkspace(), [AGENT_DECK_DECK_ID_HEADER]: deckB.id };
    const sessionId = await openSession(port, 1, headers);
    const start = ctx.clock.now;

    // Two concurrent tool calls, both parked inside follow-up authentication.
    authGate.hold = true;
    const first = postMcp(port, getBindingCall(2), { 'mcp-session-id': sessionId, ...headers });
    await waitUntil(() => authGate.held.length === 1, 'first auth to park');
    const last = postMcp(port, getBindingCall(3), { 'mcp-session-id': sessionId, ...headers });
    await waitUntil(() => authGate.held.length === 2, 'second auth to park');

    // Repeated sweeps past both TTLs: neither request is swept.
    for (const offset of [2 * HOUR_MS, DEFAULT_TRANSPORT_IDLE_TTL_MS, 2 * DEFAULT_TRANSPORT_IDLE_TTL_MS]) {
      ctx.clock.now = start + offset;
      await internals.sweepIdleTransports();
      expect(internals.sessions.has(sessionId), `after +${offset}ms`).toBe(true);
    }
    expect(internals.idleExpiredRebinds.has(sessionId)).toBe(false);

    // Complete one: it succeeds on the original session and binding.
    authGate.hold = false;
    authGate.held.shift()!();
    const firstResult = await first;
    expect(firstResult.status).toBe(200);
    expect(firstResult.sessionHeader).toBe(sessionId);
    expect(binding(firstResult.body).effective_deck_id).toBe(deckB.id);

    // The other is still authenticating: more idle time never sweeps it.
    ctx.clock.now += 3 * HOUR_MS;
    await internals.sweepIdleTransports();
    expect(internals.sessions.has(sessionId)).toBe(true);

    // Then the last.
    authGate.held.shift()!();
    const lastResult = await last;
    expect(lastResult.status).toBe(200);
    expect(binding(lastResult.body).effective_deck_id).toBe(deckB.id);
    expect(internals.inFlightRequests.has(sessionId)).toBe(false);

    // Cleanup waits for a fresh idle window from the last completion.
    const landedAt = ctx.clock.now;
    await internals.sweepIdleTransports();
    expect(internals.sessions.has(sessionId)).toBe(true);
    ctx.clock.now = landedAt + 2 * HOUR_MS - 1;
    await internals.sweepIdleTransports();
    expect(internals.sessions.has(sessionId)).toBe(true);
    ctx.clock.now = landedAt + 2 * HOUR_MS;
    await internals.sweepIdleTransports();
    expect(internals.sessions.has(sessionId)).toBe(false);
  });

  it('an idle-expired worker id never recovers — not with the token omitted, nor with its expired token', async () => {
    const ctx = await setup();
    const { deckB, port, internals, homeDir } = ctx;
    const workspace = makeWorkspace();
    const launch = { [AGENT_DECK_WORKSPACE_HEADER]: workspace, [AGENT_DECK_DECK_ID_HEADER]: deckB.id };
    const run = writeWorkerRun(homeDir, 'run-not959-worker', deckB.id, workspace);
    const workerHeaders = { ...launch, [AGENT_DECK_RUN_TOKEN_HEADER]: run.token };
    const workerId = await openSession(port, 1, workerHeaders);
    expect(internals.sessionBinding.getWorkerSession(workerId)).toBeTruthy();
    const served = await postMcp(port, getBindingCall(2), { 'mcp-session-id': workerId, ...workerHeaders });
    expect(served.status).toBe(200);

    // The run ends; the worker session takes the short TTL, but closed.
    run.end();
    await expireAfter(ctx, 2 * HOUR_MS);
    expect(internals.sessions.has(workerId)).toBe(false);
    expect(internals.idleExpiredRebinds.has(workerId)).toBe(false);

    const sessionsBefore = internals.sessions.size;
    const retired = Array.from({ length: 10_001 }, (_, i) => `worker-${i}`);
    expect(internals.blockGenericRecovery(...retired)).toBe(true);
    for (const id of retired) internals.rememberClosedSession(id);
    expect(internals.closedSessionIds.has(workerId)).toBe(false);
    const omitted = await postMcp(port, getBindingCall(3), { 'mcp-session-id': workerId, ...launch });
    expect(omitted.status).toBe(404);
    const expiredToken = await postMcp(port, getBindingCall(4), { 'mcp-session-id': workerId, ...workerHeaders });
    expect(expiredToken.status).not.toBe(200);
    expect([401, 404]).toContain(expiredToken.status);
    // Nothing was minted for the stale worker id.
    expect(internals.sessions.size).toBe(sessionsBefore);
    expect(internals.recoveredSessionAlias.has(workerId)).toBe(false);
  });

  it('a recovered id that adopted a worker identity never recovers again as a leader', async () => {
    const ctx = await setup();
    const { deckB, port, internals, homeDir } = ctx;
    const workspace = makeWorkspace();
    const launch = { [AGENT_DECK_WORKSPACE_HEADER]: workspace, [AGENT_DECK_DECK_ID_HEADER]: deckB.id };
    // A leader session idle-expires with a recovery record...
    const staleId = await openSession(port, 1, launch);
    await expireAfter(ctx, 2 * HOUR_MS);
    expect(internals.idleExpiredRebinds.has(staleId)).toBe(true);

    // ...then returns carrying a worker token: the recovered session adopts it.
    const run = writeWorkerRun(homeDir, 'run-not959-lineage', deckB.id, workspace);
    const workerHeaders = { ...launch, [AGENT_DECK_RUN_TOKEN_HEADER]: run.token };
    const resumed = await postMcp(port, getBindingCall(2), { 'mcp-session-id': staleId, ...workerHeaders });
    expect(resumed.status).toBe(200);
    const liveId = [...(internals.recoveredSessionAlias.get(staleId)?.values() ?? [])][0]!;
    expect(internals.sessionBinding.getWorkerSession(liveId)).toBeTruthy();
    // While live, omitting the token keeps the worker identity (adopt-once).
    const stillWorker = await postMcp(port, getBindingCall(3), { 'mcp-session-id': staleId, ...launch });
    expect(stillWorker.status).toBe(200);
    expect(internals.sessionBinding.getWorkerSession(liveId)).toBeTruthy();

    // The run ends and the recovered worker session idle-expires.
    run.end();
    await expireAfter(ctx, 2 * HOUR_MS);
    expect(internals.sessions.has(liveId)).toBe(false);
    expect(internals.idleExpiredRebinds.has(staleId)).toBe(false);

    const sessionsBefore = internals.sessions.size;
    for (const [label, headers] of [
      ['token omitted', launch],
      ['expired token', workerHeaders],
    ] as const) {
      const retry = await postMcp(port, getBindingCall(4), { 'mcp-session-id': staleId, ...headers });
      expect(retry.status, label).not.toBe(200);
      expect([401, 404], label).toContain(retry.status);
      expect(internals.sessions.size, label).toBe(sessionsBefore);
    }
    for (const id of [staleId, liveId]) {
      const retry = await postMcp(port, getBindingCall(5), { 'mcp-session-id': id, ...launch });
      expect(retry.status).toBe(404);
    }
  });
});

/**
 * NOT-959 follow-up: wake delivery, run ownership, and admin lease
 * timestamps through repeated MCP idle sweeps. One fake clock drives
 * the MCP sweep (`now`) and the backend store (`Date` only — real
 * `setTimeout`/`setInterval` keep HTTP and the wake dispatcher running).
 * The worker is the in-process fixture adapter (no model, no child
 * process) and the wake sink is a local `/bin/sh` hook that appends to a
 * log under the test home (the agent-run/wake.test.ts harness shape).
 */
describe('wake delivery and run ownership through idle sweeps (NOT-959)', () => {
  const servers: Array<Awaited<ReturnType<typeof Fastify>>> = [];
  const dirs: string[] = [];
  let mcpServer: AgentDeckMCPServer | undefined;
  const savedEnv: Record<string, string | undefined> = {};
  const ENV_KEYS = [
    'AGENT_DECK_MCP_SKIP_DECK_HEADER',
    'AGENT_DECK_MCP_SKIP_ADMIN_CHECK',
    'AGENT_DECK_STUB_SYNC',
    MCP_REQUIRE_BEARER_ENV_VAR,
    'AGENT_DECK_HOSTED_MODE',
    'AGENT_DECK_HOME',
    'AGENT_DECK_ADMIN_SECRET',
    UNPULSED_TRANSPORT_IDLE_TTL_ENV_VAR,
  ];
  const WAKE_TARGET = 'feed959'.padEnd(64, '0');
  const WAKE_HOOK = `#!/bin/sh
printf '%s %s %s\\n' "$#" "$1" "$2" >> "$AGENT_DECK_HOME/wake-sink.log"
exit 0
`;

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
    }
    process.env.AGENT_DECK_MCP_SKIP_DECK_HEADER = '0';
    process.env.AGENT_DECK_MCP_SKIP_ADMIN_CHECK = '0';
    process.env.AGENT_DECK_STUB_SYNC = 'off';
    delete process.env[MCP_REQUIRE_BEARER_ENV_VAR];
    delete process.env.AGENT_DECK_HOSTED_MODE;
    delete process.env.AGENT_DECK_ADMIN_SECRET;
    delete process.env[UNPULSED_TRANSPORT_IDLE_TTL_ENV_VAR];
    process.env.AGENT_DECK_HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'not959-wake-home-')));
    dirs.push(process.env.AGENT_DECK_HOME);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    // Only Date is faked; it keeps advancing with real time between jumps.
    vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
  });

  afterEach(async () => {
    vi.useRealTimers();
    if (mcpServer) {
      await mcpServer.stop();
      mcpServer = undefined;
    }
    while (servers.length) {
      await servers.pop()?.close();
    }
    while (dirs.length) {
      fs.rmSync(dirs.pop()!, { recursive: true, force: true });
    }
    vi.restoreAllMocks();
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
  });

  function makeDir(prefix: string): string {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    dirs.push(dir);
    return dir;
  }

  async function setup() {
    const db = new DatabaseManager(':memory:');
    const deckA = await db.createDeck({ name: 'alpha' });
    const deckB = await db.createDeck({ name: 'beta' });
    const store = new TrustedSessionStore(db.getSqliteDatabase());
    const home = process.env.AGENT_DECK_HOME!;

    // The fake wake sink: a hook that only appends its argv to a local log.
    const hookPath = path.join(makeDir('not959-wake-hook-'), 'wake hook');
    fs.writeFileSync(hookPath, WAKE_HOOK, { mode: 0o755 });
    fs.mkdirSync(path.dirname(runWakeHookFile(home)), { recursive: true });
    fs.writeFileSync(runWakeHookFile(home), `${hookPath}\n`);

    // Fixture worker: one event, then held until the test completes it.
    let releaseRun: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      releaseRun = resolve;
    });
    const adapter: ClientAdapter = {
      id: 'claude',
      async preflight() {
        return { ok: true };
      },
      planStart() {
        return { ok: true, trustOverride: false };
      },
      profileEnforcement() {
        return { ok: true };
      },
      async *start() {
        yield { kind: 'text', text: 'working', sessionId: 'ses_not959' } as NormalizedEvent;
        await held;
        yield { kind: 'result', subtype: 'success', result: 'done', sessionId: 'ses_not959' } as NormalizedEvent;
      },
    };
    const service = createBackendAgentRunService(db, home, {
      createAdapter: () => adapter,
      claudeProbe: async () => ({ ok: true }),
    });

    const fastify = Fastify();
    fastify.decorate('db', db);
    fastify.decorate('trustedSessionStore', store);
    fastify.decorate('auditStore', new AuditStore(db.getSqliteDatabase()));
    fastify.decorate('liveDisplayRegistry', new LiveDisplayRegistry());
    fastify.decorate('credentialManager', {
      applySecretStatus: async (credentials: unknown[]) => credentials,
    });
    fastify.decorate('playbookManager', new PlaybookManager(db));
    registerHttpPolicyHook(fastify);
    await fastify.register(registerPlaybookRoutes, { prefix: '/api/playbooks' });
    await fastify.register(registerTrustedSessionRoutes, { prefix: '/api/trusted-session' });
    await fastify.register(registerScopeRoutes, { prefix: '/api/scope' });
    await fastify.register(registerDefaultDeckRoutes, { prefix: '/api' });
    await fastify.register(registerDeckRoutes, { prefix: '/api/decks', storeWriter: { writeDeck: async () => {} } });
    await fastify.register(registerAgentRunRoutes, {
      prefix: '/api',
      service,
      wake: { intervalMs: 20, log: () => {} },
    });
    await fastify.listen({ port: 0, host: '127.0.0.1' });
    servers.push(fastify);
    const address = fastify.server.address();
    const backendPort = typeof address === 'object' && address && 'port' in address ? address.port : 0;
    const backendUrl = `http://127.0.0.1:${backendPort}`;

    const started = await startMcpServer(backendUrl, 'standard', {
      now: () => Date.now(),
      transportSweepIntervalMs: 0,
      liveTouchKeepAliveMs: 0,
      homeDir: home,
    });
    mcpServer = started.server;
    const internals = started.server as unknown as UnpulsedInternals;
    return { backendUrl, db, deckA, deckB, store, home, port: started.port, internals, releaseRun };
  }

  type Ctx = Awaited<ReturnType<typeof setup>>;
  type Session = { id: string; headers: Record<string, string> };

  let rpcId = 9_000;
  async function open(ctx: Ctx, deckId: string, workspace: string): Promise<Session> {
    rpcId += 1;
    const headers = { [AGENT_DECK_DECK_ID_HEADER]: deckId, [AGENT_DECK_WORKSPACE_HEADER]: workspace };
    return { id: await openSession(ctx.port, rpcId, headers), headers };
  }

  async function call(ctx: Ctx, session: Session, name: string, args: unknown = {}) {
    rpcId += 1;
    return callToolMcpResult(ctx.port, session.id, name, args, rpcId, session.headers);
  }

  function runtimeRow(ctx: Ctx, session: Session) {
    const runtimeSessionId = ctx.store.findActiveRuntimeSessionByMcpSessionId(session.id)?.sessionId;
    expect(runtimeSessionId).toBeTruthy();
    return ctx.store.getRuntimeSessionRow(runtimeSessionId!)!;
  }

  async function approveSessionSwitch(ctx: Ctx, session: Session, target: string) {
    const requested = await call(ctx, session, 'switch_deck', { target });
    expect(requested.data.status).toBe('pending');
    const resolve = await fetch(
      `${ctx.backendUrl}/api/trusted-session/deck-switch/${requested.data.requestId}/resolve`,
      {
        method: 'POST',
        headers: { ...dashboardAuthHeaders(ctx.store), 'Content-Type': 'application/json' },
        body: JSON.stringify({ runtimeSessionId: runtimeRow(ctx, session).id, decision: 'session' }),
      },
    );
    expect(resolve.status).toBe(200);
  }

  /** request_admin_elevation from the session, approved by the owner dashboard. */
  async function elevate(ctx: Ctx, session: Session) {
    const requested = await call(ctx, session, 'request_admin_elevation');
    expect(requested.isError, JSON.stringify(requested.data)).toBe(false);
    const approve = await fetch(`${ctx.backendUrl}/api/trusted-session/admin/approve`, {
      method: 'POST',
      headers: { ...dashboardAuthHeaders(ctx.store), 'Content-Type': 'application/json' },
      body: JSON.stringify({ challengeId: requested.data.challengeId, runtimeSessionId: runtimeRow(ctx, session).id }),
    });
    expect(approve.status).toBe(200);
  }

  function wakeSink(home: string): string[] {
    try {
      return fs.readFileSync(path.join(home, 'wake-sink.log'), 'utf8').trim().split('\n').filter(Boolean);
    } catch {
      return [];
    }
  }

  /** Bounded by attempts, not Date.now(), because Date is faked here. */
  async function eventually(done: () => boolean | Promise<boolean>, label: string): Promise<void> {
    for (let attempt = 0; attempt < 500; attempt += 1) {
      if (await done()) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`Timed out waiting for ${label}`);
  }

  async function sweepTo(ctx: Ctx, at: number) {
    vi.setSystemTime(at);
    await ctx.internals.sweepIdleTransports();
  }

  it('a session-only switched leader reads its run after 6h of sweeps; mismatched scope is refused; one wake; admin leases are neither extended nor revived', async () => {
    const ctx = await setup();
    const { deckA, deckB, internals } = ctx;
    const workspace = makeDir('not959-leader-ws-');

    // Leader: launched on alpha by header, then switched to beta for this session only.
    const leader = await open(ctx, deckA.id, workspace);
    await approveSessionSwitch(ctx, leader, 'beta');
    const switched = await call(ctx, leader, 'get_session_binding');
    expect(switched.data.effective_deck_id).toBe(deckB.id);
    const leaderRuntime = runtimeRow(ctx, leader).id;

    // Controlled run with a test wake target; it stays running until released.
    const started = await call(ctx, leader, 'start_run', { client: 'claude', prompt: 'not959', wakeTarget: WAKE_TARGET });
    expect(started.isError, JSON.stringify(started.data)).toBe(false);
    const runId = started.data.runId as string;
    await eventually(async () => (await call(ctx, leader, 'get_run', { runId })).data.state === 'running', 'run to start');
    const meta = JSON.parse(fs.readFileSync(path.join(ctx.home, 'runs', runId, 'meta.json'), 'utf8'));
    expect(meta).toMatchObject({ runId, deck: deckB.id, cwd: workspace, state: 'running', wakeTarget: WAKE_TARGET });
    expect(meta).not.toHaveProperty('launcherDeckId');
    expect(listRunWakes(ctx.home)).toEqual([runId]);

    // Admin sessions on their own folders: one lease granted now (expires
    // inside the idle window), one granted shortly before the 6h boundary.
    const adminEarly = await open(ctx, deckA.id, makeDir('not959-admin-early-'));
    await elevate(ctx, adminEarly);
    // The late session asks at once (that request is never approved), so it
    // takes the protected 24h window like any session awaiting elevation.
    const adminLate = await open(ctx, deckA.id, makeDir('not959-admin-late-'));
    const staleChallenge = await call(ctx, adminLate, 'request_admin_elevation');
    expect(staleChallenge.isError, JSON.stringify(staleChallenge.data)).toBe(false);
    const t0 = Date.now();
    const earlyRow = runtimeRow(ctx, adminEarly);
    expect(earlyRow.mode).toBe('agent-admin');
    expect(Date.parse(earlyRow.admin_expires_at!)).toBeGreaterThan(t0);
    expect(Date.parse(earlyRow.admin_expires_at!)).toBeLessThanOrEqual(t0 + 30 * 60_000);

    // Repeated sweeps to 5h45m idle.
    for (const offset of [30 * 60_000, 2 * HOUR_MS, 2 * HOUR_MS + 1, 4 * HOUR_MS, 5 * HOUR_MS + 45 * 60_000]) {
      await sweepTo(ctx, t0 + offset);
    }
    // The idle-window challenge expired: approving it now cannot elevate.
    const staleApprove = await fetch(`${ctx.backendUrl}/api/trusted-session/admin/approve`, {
      method: 'POST',
      headers: { ...dashboardAuthHeaders(ctx.store), 'Content-Type': 'application/json' },
      body: JSON.stringify({ challengeId: staleChallenge.data.challengeId, runtimeSessionId: runtimeRow(ctx, adminLate).id }),
    });
    expect(staleApprove.status).not.toBe(200);
    expect(runtimeRow(ctx, adminLate)).toMatchObject({ mode: 'normal', admin_expires_at: null });
    await elevate(ctx, adminLate);
    const lateRow = runtimeRow(ctx, adminLate);
    expect(lateRow.mode).toBe('agent-admin');
    const sixHours = t0 + 6 * HOUR_MS;
    expect(Date.parse(lateRow.admin_expires_at!)).toBeGreaterThan(sixHours);

    // Repeated sweeps through six idle hours for the leader.
    const leaderRowBefore = runtimeRow(ctx, leader);
    for (const offset of [5 * HOUR_MS + 50 * 60_000, 6 * HOUR_MS - 1, 6 * HOUR_MS]) {
      await sweepTo(ctx, t0 + offset);
    }
    for (const session of [leader, adminEarly, adminLate]) {
      expect(internals.sessions.has(session.id)).toBe(true);
      expect(internals.idleExpiredRebinds.has(session.id)).toBe(false);
    }
    // Sweeps neither extended nor revived any lease: rows are byte-identical.
    expect(runtimeRow(ctx, leader)).toEqual(leaderRowBefore);
    expect(runtimeRow(ctx, adminEarly)).toEqual(earlyRow);
    expect(runtimeRow(ctx, adminLate)).toEqual(lateRow);
    // At the boundary: the late lease is still valid; the early one expired.
    expect(Date.parse(runtimeRow(ctx, adminLate).admin_expires_at!)).toBeGreaterThan(Date.now());
    expect(Date.parse(runtimeRow(ctx, adminEarly).admin_expires_at!)).toBeLessThanOrEqual(Date.now());
    // The run is still live and its wake still queued, undelivered.
    expect(wakeSink(ctx.home)).toEqual([]);
    expect(listRunWakes(ctx.home)).toEqual([runId]);

    // The leader's first call after six idle hours is get_run, and it succeeds.
    const first = await call(ctx, leader, 'get_run', { runId });
    expect(first.isError, JSON.stringify(first.data)).toBe(false);
    expect(first.data).toMatchObject({ runId, deckId: deckB.id, state: 'running' });
    const after = await call(ctx, leader, 'get_session_binding');
    expect(after.data.effective_deck_id).toBe(deckB.id);
    expect(after.data.workspaceRoot).toBe(workspace);
    expect(runtimeRow(ctx, leader).id).toBe(leaderRuntime);

    // Admin leases at the boundary: still-valid stays admin; expired is not revived.
    await call(ctx, adminLate, 'get_session_binding');
    expect(internals.sessionBinding.getMode(adminLate.id)).toBe('agent-admin');
    expect(runtimeRow(ctx, adminLate).mode).toBe('agent-admin');
    await call(ctx, adminEarly, 'get_session_binding');
    expect(internals.sessionBinding.getMode(adminEarly.id)).toBe('normal');
    expect(runtimeRow(ctx, adminEarly)).toMatchObject({ mode: 'normal', admin_expires_at: null });

    // Mismatched deck (alpha, same folder) or workspace (beta, other folder):
    // neither can read nor cancel the run.
    const otherDeck = await open(ctx, deckA.id, workspace);
    const otherWorkspace = await open(ctx, deckB.id, makeDir('not959-other-ws-'));
    for (const [label, session] of [['other deck', otherDeck], ['other workspace', otherWorkspace]] as const) {
      for (const tool of ['get_run', 'cancel_run']) {
        const denied = await call(ctx, session, tool, { runId });
        expect(denied.isError, `${label} ${tool}`).toBe(true);
        expect(denied.data.error_code, `${label} ${tool}`).toBe('RESOURCE_OUT_OF_SCOPE');
      }
    }
    expect((await call(ctx, leader, 'get_run', { runId })).data.state).toBe('running');

    // Complete the run: exactly one delivery to the original wake sink.
    ctx.releaseRun();
    let terminal: Record<string, unknown> = {};
    await eventually(async () => {
      terminal = (await call(ctx, leader, 'get_run', { runId, limit: 1000 })).data;
      return terminal.state === 'ended';
    }, 'run to end');
    expect(terminal).toMatchObject({ runId, deckId: deckB.id, state: 'ended' });
    await eventually(() => wakeSink(ctx.home).length >= 1 && listRunWakes(ctx.home).length === 0, 'wake delivery');
    // More dispatcher ticks and sweeps never deliver it again.
    await new Promise((resolve) => setTimeout(resolve, 200));
    await sweepTo(ctx, Date.now() + HOUR_MS);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(wakeSink(ctx.home)).toEqual([`2 ${WAKE_TARGET} ${runId}`]);
    expect(listRunWakes(ctx.home)).toEqual([]);
  });
});
