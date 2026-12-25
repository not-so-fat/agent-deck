import Database from 'better-sqlite3';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { AGENT_DECK_STANDING_ADMIN_HEADER, generateId } from '@agent-deck/shared';

import { ClientGrantStore } from '../auth/client-grants';
import { DatabaseManager } from '../models/database';
import { PlaybookManager } from '../playbooks/playbook-manager';
import { registerLaunchRoutes } from '../routes/launch';
import { registerHttpPolicyHook } from '../trusted-session/policy-hook';
import { TrustedSessionStore } from '../trusted-session/store';

// NOT-1439: launch discovery requires proof — the admin secret (Bearer
// here) lists every deck; a key lists only its decks; neither is 401.
const ADMIN_SECRET = 'not1439-launch-test-admin-secret-0123456789abcde';
const adminHeaders = { authorization: `Bearer ${ADMIN_SECRET}` };

describe('launch routes (NOT-105)', () => {
  const servers: Array<Awaited<ReturnType<typeof Fastify>>> = [];
  const grantDbs: Database.Database[] = [];
  let savedAdminSecret: string | undefined;

  afterEach(async () => {
    while (servers.length) {
      await servers.pop()?.close();
    }
    while (grantDbs.length) {
      grantDbs.pop()?.close();
    }
    if (savedAdminSecret === undefined) {
      delete process.env.AGENT_DECK_ADMIN_SECRET;
    } else {
      process.env.AGENT_DECK_ADMIN_SECRET = savedAdminSecret;
    }
  });

  async function buildApp() {
    savedAdminSecret = process.env.AGENT_DECK_ADMIN_SECRET;
    process.env.AGENT_DECK_ADMIN_SECRET = ADMIN_SECRET;
    const db = new DatabaseManager(':memory:');
    const deck = await db.createDeck({ name: 'launch-deck' });
    const otherDeck = await db.createDeck({ name: 'other-deck' });
    const playbook = await db.createPlaybook({
      id: generateId(),
      title: 'pb-one',
      body: 'body',
      triggers: ['t'],
    });
    await db.addPlaybookToDeck({ deckId: deck.id, playbookId: playbook.id, position: 0 });

    const playbookManager = new PlaybookManager(db);
    const store = new TrustedSessionStore(db.getSqliteDatabase());
    const grantDb = new Database(':memory:');
    grantDbs.push(grantDb);
    const grantStore = new ClientGrantStore(grantDb);

    const fastify = Fastify();
    fastify.decorate('db', db);
    fastify.decorate('trustedSessionStore', store);
    fastify.decorate('playbookManager', playbookManager);
    fastify.decorate('grantStore', grantStore);
    registerHttpPolicyHook(fastify);
    await fastify.register(registerLaunchRoutes, { prefix: '/api/launch' });
    await fastify.ready();
    servers.push(fastify);

    return { fastify, deck, otherDeck, playbook, grantStore };
  }

  it('lists decks with the admin secret', async () => {
    const { fastify, deck, otherDeck } = await buildApp();
    const response = await fastify.inject({
      method: 'GET',
      url: '/api/launch/decks',
      headers: adminHeaders,
    });
    expect(response.statusCode).toBe(200);
    const decks = (response.json() as { data: { decks: Array<{ id: string; name: string }> } }).data.decks;
    expect(decks.map((deck) => deck.name).sort()).toEqual(['launch-deck', 'other-deck']);
    expect(decks.map((deck) => deck.id).sort()).toEqual([deck.id, otherDeck.id].sort());
  });

  it('lists playbooks for a deck', async () => {
    const { fastify, deck, playbook } = await buildApp();
    const response = await fastify.inject({
      method: 'GET',
      url: `/api/launch/decks/${deck.id}/playbooks`,
      headers: adminHeaders,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      success: true,
      data: [{ id: playbook.id, title: 'pb-one', triggers: ['t'] }],
    });
  });

  it('returns 404 for unknown deck playbooks', async () => {
    const { fastify } = await buildApp();
    const response = await fastify.inject({
      method: 'GET',
      url: '/api/launch/decks/00000000-0000-4000-8000-000000000099/playbooks',
      headers: adminHeaders,
    });
    expect(response.statusCode).toBe(404);
  });

  it('returns 400 for encoded-slash deckId', async () => {
    const { fastify } = await buildApp();
    const response = await fastify.inject({
      method: 'GET',
      url: '/api/launch/decks/x%2Fy/playbooks',
      headers: adminHeaders,
    });
    expect(response.statusCode).toBe(400);
  });

  it('NOT-1439: neither proof gets the uniform 401 on both routes', async () => {
    const { fastify, deck } = await buildApp();
    for (const url of ['/api/launch/decks', `/api/launch/decks/${deck.id}/playbooks`]) {
      const response = await fastify.inject({ method: 'GET', url });
      expect(response.statusCode).toBe(401);
      expect(response.json()).toMatchObject({ error_code: 'GRANT_REQUIRED' });
    }
  });

  it('NOT-1439: a key lists only its decks and its playbooks', async () => {
    const { fastify, deck, otherDeck, grantStore } = await buildApp();
    const issued = grantStore.issueGrant({
      label: 'launch-key',
      defaultDeck: otherDeck.id,
      allowedDecks: [otherDeck.id],
    });
    const headers = { authorization: `Bearer ${issued.token}` };

    const decks = await fastify.inject({ method: 'GET', url: '/api/launch/decks', headers });
    expect(decks.statusCode).toBe(200);
    expect(decks.json()).toMatchObject({
      success: true,
      data: { decks: [{ id: otherDeck.id, name: 'other-deck' }] },
    });

    const ownPlaybooks = await fastify.inject({
      method: 'GET',
      url: `/api/launch/decks/${otherDeck.id}/playbooks`,
      headers,
    });
    expect(ownPlaybooks.statusCode).toBe(200);

    const foreignPlaybooks = await fastify.inject({
      method: 'GET',
      url: `/api/launch/decks/${deck.id}/playbooks`,
      headers,
    });
    expect(foreignPlaybooks.statusCode).toBe(403);
    expect(foreignPlaybooks.json()).toMatchObject({ error_code: 'RESOURCE_OUT_OF_SCOPE' });
  });

  it('NOT-1439: a key plus the admin secret is still a key session on launch routes', async () => {
    const { fastify, deck, otherDeck, grantStore } = await buildApp();
    const issued = grantStore.issueGrant({
      label: 'launch-key-plus-secret',
      defaultDeck: otherDeck.id,
      allowedDecks: [otherDeck.id],
    });
    // Same rule as /mcp: with a key presented the secret is ignored, so
    // the caller sees only the key's decks — not every deck.
    const headers = {
      authorization: `Bearer ${issued.token}`,
      [AGENT_DECK_STANDING_ADMIN_HEADER]: ADMIN_SECRET,
    };

    const decks = await fastify.inject({ method: 'GET', url: '/api/launch/decks', headers });
    expect(decks.statusCode).toBe(200);
    expect(decks.json()).toMatchObject({
      success: true,
      data: { decks: [{ id: otherDeck.id, name: 'other-deck' }] },
    });

    const foreignPlaybooks = await fastify.inject({
      method: 'GET',
      url: `/api/launch/decks/${deck.id}/playbooks`,
      headers,
    });
    expect(foreignPlaybooks.statusCode).toBe(403);
    expect(foreignPlaybooks.json()).toMatchObject({ error_code: 'RESOURCE_OUT_OF_SCOPE' });
  });
});
