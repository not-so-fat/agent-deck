import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createServer } from '../server/index';
import { assertAllRoutesHavePolicies, registeredHttpRoutes } from '../trusted-session/policy-hook';
import { resolveRoutePolicy } from '../trusted-session/route-policy-registry';

describe('HTTP route policy registry', () => {
  let server: Awaited<ReturnType<typeof createServer>> | undefined;
  let home: string | undefined;
  let previousHome: string | undefined;

  beforeAll(() => {
    previousHome = process.env.AGENT_DECK_HOME;
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-policy-'));
    process.env.AGENT_DECK_HOME = home;
  });

  afterAll(async () => {
    await server?.close();
    if (previousHome === undefined) {
      delete process.env.AGENT_DECK_HOME;
    } else {
      process.env.AGENT_DECK_HOME = previousHome;
    }
    if (home) {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('every registered API route declares an authorization policy', async () => {
    registeredHttpRoutes.length = 0;
    server = await createServer();
    await server.ready();

    expect(() => assertAllRoutesHavePolicies()).not.toThrow();
    expect(registeredHttpRoutes.length).toBeGreaterThan(80);
  });

  it('resolves sensitive mutation routes to requireDashboard', () => {
    expect(resolveRoutePolicy('POST', '/api/playbooks')).toBe('requireDashboard');
    expect(resolveRoutePolicy('PUT', '/api/playbooks/pb_123')).toBe('requireDashboard');
    expect(resolveRoutePolicy('PUT', '/api/services/svc_123/tool-settings')).toBe('requireDashboard');
    expect(resolveRoutePolicy('POST', '/api/playbook-patches')).toBe('requireAgentGrantOrDashboard');
    expect(resolveRoutePolicy('GET', '/api/evaluation-scenarios')).toBe('requireDashboard');
    expect(resolveRoutePolicy('POST', '/api/evaluation-scenarios')).toBe('requireDashboard');
    expect(resolveRoutePolicy('GET', '/api/evaluation-scenarios/es_123')).toBe('requireDashboard');
    expect(resolveRoutePolicy('PUT', '/api/evaluation-scenarios/es_123')).toBe('requireDashboard');
    // NOT-1435: the grant capabilities route is gone — no policy row for it.
    expect(resolveRoutePolicy('PUT', '/api/agent-grants/ag_123/capabilities')).toBeNull();
  });

  it('resolves collection reads to requireDeckAdmin (NOT-703)', () => {
    expect(resolveRoutePolicy('GET', '/api/credentials/collection')).toBe('requireDeckAdmin');
    expect(resolveRoutePolicy('GET', '/api/playbooks/collection')).toBe('requireDeckAdmin');
    // Vaults and mutations stay dashboard-only.
    expect(resolveRoutePolicy('GET', '/api/credentials/vault')).toBe('requireDashboard');
    expect(resolveRoutePolicy('GET', '/api/playbooks/vault')).toBe('requireDashboard');
    expect(resolveRoutePolicy('POST', '/api/credentials')).toBe('requireDashboard');
    expect(resolveRoutePolicy('DELETE', '/api/playbooks/pb_123')).toBe('requireDashboard');
  });

  it('NOT-1439: connect-deck requires a trusted writer; launch discovery requires proof', () => {
    expect(resolveRoutePolicy('POST', '/api/trusted-session/mcp/connect-deck')).toBe(
      'requireTrustedWriter',
    );
    expect(resolveRoutePolicy('GET', '/api/launch/decks')).toBe('requireAgentGrantOrDashboard');
    expect(resolveRoutePolicy('GET', '/api/launch/decks/deck_123/playbooks')).toBe(
      'requireAgentGrantOrDashboard',
    );
  });

  it('NOT-1441: admin-elevation routes are gone (no policy rows, 404)', async () => {
    const gone: Array<[string, string]> = [
      ['POST', '/api/trusted-session/admin/request-elevation'],
      ['POST', '/api/trusted-session/admin/approve'],
      ['POST', '/api/trusted-session/admin/deny'],
      ['POST', '/api/trusted-session/admin/exit'],
      ['GET', '/api/trusted-session/admin/challenges'],
    ];
    for (const [method, url] of gone) {
      expect(resolveRoutePolicy(method, url)).toBeNull();
    }
    // Self-sufficient under -t filtering: the 404 half needs a live server.
    if (!server) {
      server = await createServer();
      await server.ready();
    }
    for (const [method, url] of gone) {
      const response = await server!.inject({ method, url });
      expect(response.statusCode).toBe(404);
    }
  });
});
