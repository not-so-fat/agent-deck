import Database from 'better-sqlite3';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { generateId } from '@agent-deck/shared';

import { ClientGrantStore } from '../auth/client-grants';
import { DatabaseManager } from '../models/database';
import { PlaybookManager } from '../playbooks/playbook-manager';
import { registerLaunchRoutes } from '../routes/launch';
import { registerHttpPolicyHook } from '../trusted-session/policy-hook';
import { TrustedSessionStore } from '../trusted-session/store';

describe('launch routes (NOT-105)', () => {
  const servers: Array<Awaited<ReturnType<typeof Fastify>>> = [];

  afterEach(async () => {
    while (servers.length) {
      await servers.pop()?.close();
    }
  });

  // NOT-1439: launch reads require proof — the test admin secret (Bearer
  // or standing header) lists every deck; a key lists only its decks.
  const ADMIN_SECRET = 'not1439-launch-test-secret-0123456789abcdef';
  const adminHeaders = () => ({ authorization: `Bearer ${ADMIN_SECRET}` });

  async function buildApp() {
    process.env.AGENT_DECK_ADMIN_SECRET = ADMIN_SECRET;
    const db = new DatabaseManager(':memory:');
    const deck = await db.createDeck({ name: 'launch-deck' });
    const playbook = await db.createPlaybook({
      id: generateId(),
      title: 'pb-one',
      body: 'body',
      triggers: ['t'],
    });
    await db.addPlaybookToDeck({ deckId: deck.id, playbookId: playbook.id, position: 0 });

    const playbookManager = new PlaybookManager(db);
    const store = new TrustedSessionStore(db.getSqliteDatabase());

    const fastify = Fastify();
    fastify.decorate('db', db);
    fastify.decorate('trustedSessionStore', store);
    fastify.decorate('playbookManager', playbookManager);
    const grantStore = new ClientGrantStore(new Database(':memory:'));
    fastify.decorate('grantStore', grantStore);
    registerHttpPolicyHook(fastify);
    await fastify.register(registerLaunchRoutes, { prefix: '/api/launch' });
    await fastify.ready();
    servers.push(fastify);

    return { fastify, deck, playbook, grantStore, db };
  }

  it('lists decks without credentials', async () => {
    const { fastify, deck } = await buildApp();
    const response = await fastify.inject({ method: 'GET', url: '/api/launch/decks', headers: adminHeaders() });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      success: true,
      data: { decks: [{ id: deck.id, name: 'launch-deck' }] },
    });
  });

  it('lists playbooks for a deck', async () => {
    const { fastify, deck, playbook } = await buildApp();
    const response = await fastify.inject({
      method: 'GET',
      url: `/api/launch/decks/${deck.id}/playbooks`,
      headers: adminHeaders(),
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
      headers: adminHeaders(),
    });
    expect(response.statusCode).toBe(404);
  });

  it('returns 400 for encoded-slash deckId', async () => {
    const { fastify } = await buildApp();
    const response = await fastify.inject({
      method: 'GET',
      url: '/api/launch/decks/x%2Fy/playbooks',
      headers: adminHeaders(),
    });
    expect(response.statusCode).toBe(400);
  });

  it('refuses launch reads with no proof (401, names the fix)', async () => {
    const { fastify } = await buildApp();
    for (const url of ['/api/launch/decks', '/api/launch/decks/some-id/playbooks']) {
      const response = await fastify.inject({ method: 'GET', url });
      expect(response.statusCode).toBe(401);
      expect(response.json()).toMatchObject({
        error_code: 'GRANT_REQUIRED',
        error: expect.stringContaining('agent-deck setup'),
      });
    }
  });

  it('a key lists only its decks and cannot read another deck’s playbooks', async () => {
    const { fastify, deck, grantStore, db } = await buildApp();
    const other = await db.createDeck({ name: 'other-deck' });
    const issued = grantStore.issueGrant({
      label: 'launch-key',
      defaultDeck: deck.id,
      allowedDecks: [deck.id],
    });
    const headers = { authorization: `Bearer ${issued.token}` };

    const listed = await fastify.inject({ method: 'GET', url: '/api/launch/decks', headers });
    expect(listed.statusCode).toBe(200);
    expect(listed.json()).toMatchObject({
      success: true,
      data: { decks: [{ id: deck.id, name: 'launch-deck' }] },
    });

    const own = await fastify.inject({
      method: 'GET',
      url: `/api/launch/decks/${deck.id}/playbooks`,
      headers,
    });
    expect(own.statusCode).toBe(200);

    const foreign = await fastify.inject({
      method: 'GET',
      url: `/api/launch/decks/${other.id}/playbooks`,
      headers,
    });
    expect(foreign.statusCode).toBe(403);
    expect(foreign.json()).toMatchObject({ error_code: 'RESOURCE_OUT_OF_SCOPE' });
  });

  it('the standing-admin header also lists every deck', async () => {
    const { fastify, deck } = await buildApp();
    const other = await fastify.db.createDeck({ name: 'second-deck' });
    const response = await fastify.inject({
      method: 'GET',
      url: '/api/launch/decks',
      headers: { 'x-agent-deck-standing-admin': ADMIN_SECRET },
    });
    expect(response.statusCode).toBe(200);
    const decks = response.json().data.decks as Array<{ id: string; name: string }>;
    expect(decks.map((entry) => entry.id).sort()).toEqual([deck.id, other.id].sort());
  });
});
