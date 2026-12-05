import { describe, it, expect } from 'vitest';
import Fastify from 'fastify';
import {
  applyDeckCredentialScope,
  isDashboardClient,
  requireDashboardClient,
  ClientScopeError,
  clientScopeFailureResponse,
  sanitizeServiceForAgent,
} from './client-scope';
import { Deck, Service } from '@agent-deck/shared';
import { DatabaseManager } from '../models/database';
import { TrustedSessionStore } from '../trusted-session/store';
import { dashboardAuthHeaders, dashboardBearerHeaders } from '../test/auth-fixtures';

const baseDeck = (overrides: Partial<Deck>): Deck => ({
  id: 'deck-1',
  name: 'Test',
  isActive: false,
  operatingInstructions: '',
  services: [],
  credentials: [{ id: 'cred_a' } as Deck['credentials'][number]],
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  ...overrides,
});

describe('requestPrincipal-backed dashboard detection (NOT-773)', () => {
  const ADMIN_SECRET = 'not773-client-scope-test-secret-0123456789abcdef';

  it('treats policy-hook dashboard principal like a dashboard cookie', async () => {
    const db = new DatabaseManager(':memory:');
    const store = new TrustedSessionStore(db.getSqliteDatabase());
    const app = Fastify();
    app.decorate('trustedSessionStore', store);
    const request = {
      server: app,
      headers: dashboardBearerHeaders(ADMIN_SECRET),
      requestPrincipal: { kind: 'dashboard' as const },
    } as Parameters<typeof isDashboardClient>[0];

    expect(isDashboardClient(request)).toBe(true);
    expect(() => requireDashboardClient(request)).not.toThrow();
    await app.close();
    db.close();
  });

  it('denies agent principal with DASHBOARD_REQUIRED at route scope check', () => {
    const request = {
      headers: {},
      requestPrincipal: {
        kind: 'agent' as const,
        mode: 'normal' as const,
        deckId: 'deck-1',
        session: { sessionId: 'ses_x', deckId: 'deck-1', mode: 'normal' as const },
      },
    } as Parameters<typeof requireDashboardClient>[0];

    let caught: ClientScopeError | undefined;
    try {
      requireDashboardClient(request);
    } catch (error) {
      caught = error as ClientScopeError;
    }
    expect(caught?.code).toBe('DASHBOARD_REQUIRED');
  });

  it('maps unexpected scope handler errors to 5xx', () => {
    const { status } = clientScopeFailureResponse(new Error('simulated datastore failure'));
    expect(status).toBe(500);
  });

  it('falls back to dashboard cookie when the policy hook did not run', async () => {
    const db = new DatabaseManager(':memory:');
    const store = new TrustedSessionStore(db.getSqliteDatabase());
    const app = Fastify();
    app.decorate('trustedSessionStore', store);
    const request = {
      server: app,
      headers: dashboardAuthHeaders(store),
    } as Parameters<typeof isDashboardClient>[0];

    expect(isDashboardClient(request)).toBe(true);
    await app.close();
    db.close();
  });
});

describe('applyDeckCredentialScope', () => {
  it('keeps credentials for dashboard clients', () => {
    const deck = baseDeck({ isActive: false });
    expect(applyDeckCredentialScope(deck, 'dashboard').credentials).toHaveLength(1);
  });

  it('keeps credentials only for the bound deck id for agent clients', () => {
    const bound = baseDeck({ id: 'deck-bound', isActive: false });
    const other = baseDeck({ id: 'deck-other', isActive: true });

    expect(applyDeckCredentialScope(bound, 'agent', 'deck-bound').credentials).toHaveLength(1);
    expect(applyDeckCredentialScope(other, 'agent', 'deck-bound').credentials).toHaveLength(0);
  });
});

describe('sanitizeServiceForAgent', () => {
  it('strips OAuth tokens, secrets, and Authorization headers', () => {
    const service: Service = {
      id: 'svc-1',
      name: 'Slack',
      type: 'mcp',
      url: 'https://example.com/mcp',
      health: 'healthy',
      cardColor: '#000',
      isConnected: true,
      registeredAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      oauthClientSecret: 'secret',
      oauthAccessToken: 'gho_token',
      oauthRefreshToken: 'refresh',
      oauthState: 'state',
      headers: { Authorization: 'Bearer token', 'X-Custom': 'ok' },
      localEnv: { API_KEY: 'abc' },
    };

    const sanitized = sanitizeServiceForAgent(service);
    expect(sanitized.oauthClientSecret).toBeUndefined();
    expect(sanitized.oauthAccessToken).toBeUndefined();
    expect(sanitized.oauthRefreshToken).toBeUndefined();
    expect(sanitized.oauthState).toBeUndefined();
    expect(sanitized.localEnv).toBeUndefined();
    expect(sanitized.headers).toEqual({ 'X-Custom': 'ok' });
  });

  it('strips common API-key style headers', () => {
    const service: Service = {
      id: 'svc-2',
      name: 'API',
      type: 'mcp',
      url: 'https://example.com/mcp',
      health: 'healthy',
      cardColor: '#000',
      isConnected: true,
      registeredAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      headers: { 'X-Api-Key': 'secret', 'X-Trace': 'ok' },
    };

    const sanitized = sanitizeServiceForAgent(service);
    expect(sanitized.headers).toEqual({ 'X-Trace': 'ok' });
  });

  it('strips every header the vault treats as secret (same classifier)', () => {
    // These are secret to splitSecretHeaders/the git store; the agent strip must
    // classify them identically or the read-merge would leak them to agents.
    const service: Service = {
      id: 'svc-3',
      name: 'API',
      type: 'mcp',
      url: 'https://example.com/mcp',
      health: 'healthy',
      cardColor: '#000',
      isConnected: true,
      registeredAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      headers: {
        Cookie: 'session=xyz',
        'Proxy-Authorization': 'Basic abc',
        'X-Secret-Key': 'k',
        'My-Access-Token': 'heuristic-match',
        'X-Tenant': 'acme',
      },
    };

    expect(sanitizeServiceForAgent(service).headers).toEqual({ 'X-Tenant': 'acme' });
  });
});
