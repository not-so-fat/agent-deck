/**
 * NOT-1408: PUT /api/decks/:id/operating-instructions — the admin write path
 * behind the `set_operating_instructions` MCP tool. Reuses the existing deck
 * update validation (shared instructions schema), bound-deck scope, and
 * file-store persistence; repeating identical text is a no-op.
 */
import Fastify from 'fastify';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { AGENT_DECK_SESSION_HEADER, OPERATING_INSTRUCTIONS_MAX_LENGTH } from '@agent-deck/shared';

import { DatabaseManager } from '../models/database';
import { parseDeckMarkdown } from '../store/deck-codec';
import { FileStoreWriter } from '../store/writer';
import { dashboardAuthHeaders } from '../test/auth-fixtures';
import { registerHttpPolicyHook } from '../trusted-session/policy-hook';
import { TrustedSessionStore } from '../trusted-session/store';
import { registerDeckRoutes } from './decks';

const UNICODE_INSTRUCTIONS =
  '# Leader instructions ◆\n\n- Déjà vu — ünïcödé ✓\n- Blank lines above/below.\n\nTrailing line.\n';

describe('PUT /api/decks/:id/operating-instructions (NOT-1408)', () => {
  const servers: Array<Awaited<ReturnType<typeof Fastify>>> = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (servers.length) {
      await servers.pop()?.close();
    }
    while (tempDirs.length) {
      await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  async function buildApp() {
    const db = new DatabaseManager(':memory:');
    const boundDeck = await db.createDeck({
      name: 'leader',
      operatingInstructions: '# Initial\n',
    });
    const otherDeck = await db.createDeck({
      name: 'other',
      operatingInstructions: '# Other deck\n',
    });

    const storeHome = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-deck-opinstr-'));
    tempDirs.push(storeHome);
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

    const store = new TrustedSessionStore(db.getSqliteDatabase());
    const normalSession = store.createRuntimeSession({ deckId: boundDeck.id });
    const adminSession = store.createRuntimeSession({ deckId: boundDeck.id });
    store.markSessionStandingAdmin(adminSession.sessionId);

    const fastify = Fastify();
    fastify.decorate('db', db);
    fastify.decorate('trustedSessionStore', store);
    fastify.decorate('credentialManager', {
      applySecretStatus: async (credentials: unknown[]) => credentials,
    });
    fastify.decorate('serviceHeaderVault', undefined);
    fastify.decorate('playbookManager', { listSummariesForDeck: async () => [] });

    registerHttpPolicyHook(fastify);
    await fastify.register(registerDeckRoutes, {
      prefix: '/api/decks',
      storeWriter: countingWriter,
    });
    await fastify.ready();
    servers.push(fastify);

    return {
      fastify,
      db,
      store,
      boundDeck,
      otherDeck,
      storeHome,
      normalHeaders: { [AGENT_DECK_SESSION_HEADER]: normalSession.sessionId },
      adminHeaders: { [AGENT_DECK_SESSION_HEADER]: adminSession.sessionId },
      writeCount: () => writeCount,
    };
  }

  function putInstructions(
    fastify: Awaited<ReturnType<typeof buildApp>>['fastify'],
    deckId: string,
    headers: Record<string, string>,
    payload: unknown,
  ) {
    return fastify.inject({
      method: 'PUT',
      url: `/api/decks/${deckId}/operating-instructions`,
      headers,
      payload: payload as Record<string, unknown>,
    });
  }

  it('agent-admin applies exact text to the bound deck and it survives file reload', async () => {
    const { fastify, db, boundDeck, otherDeck, storeHome, adminHeaders } = await buildApp();

    const response = await putInstructions(fastify, boundDeck.id, adminHeaders, {
      operatingInstructions: UNICODE_INSTRUCTIONS,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().data).toMatchObject({
      id: boundDeck.id,
      operatingInstructions: UNICODE_INSTRUCTIONS,
      changed: true,
    });
    expect((await db.getDeck(boundDeck.id))?.operatingInstructions).toBe(UNICODE_INSTRUCTIONS);
    // Reload from the file store: the persisted Markdown body round-trips exactly.
    const raw = await fs.readFile(path.join(storeHome, 'decks', `${boundDeck.id}.md`), 'utf8');
    expect(parseDeckMarkdown(raw).operatingInstructions).toBe(UNICODE_INSTRUCTIONS);
    // Unrelated deck untouched.
    expect((await db.getDeck(otherDeck.id))?.operatingInstructions).toBe('# Other deck\n');
  });

  it('repeating identical input is a no-op with no duplicate write', async () => {
    const { fastify, boundDeck, adminHeaders, writeCount } = await buildApp();

    const first = await putInstructions(fastify, boundDeck.id, adminHeaders, {
      operatingInstructions: UNICODE_INSTRUCTIONS,
    });
    expect(first.json().data.changed).toBe(true);
    const writesAfterFirst = writeCount();

    const second = await putInstructions(fastify, boundDeck.id, adminHeaders, {
      operatingInstructions: UNICODE_INSTRUCTIONS,
    });
    expect(second.statusCode).toBe(200);
    expect(second.json().data).toMatchObject({
      operatingInstructions: UNICODE_INSTRUCTIONS,
      changed: false,
    });
    expect(writeCount()).toBe(writesAfterFirst);
  });

  it('changing the text persists the new text and leaves name/other decks unchanged', async () => {
    const { fastify, db, boundDeck, otherDeck, adminHeaders } = await buildApp();

    await putInstructions(fastify, boundDeck.id, adminHeaders, {
      operatingInstructions: UNICODE_INSTRUCTIONS,
    });
    const changed = await putInstructions(fastify, boundDeck.id, adminHeaders, {
      operatingInstructions: '# Revised ✓\n\nNew body.\n',
    });

    expect(changed.statusCode).toBe(200);
    expect(changed.json().data.changed).toBe(true);
    const deck = await db.getDeck(boundDeck.id);
    expect(deck?.operatingInstructions).toBe('# Revised ✓\n\nNew body.\n');
    expect(deck?.name).toBe('leader');
    expect((await db.getDeck(otherDeck.id))?.operatingInstructions).toBe('# Other deck\n');
    expect((await db.getDeck(otherDeck.id))?.name).toBe('other');
  });

  it('normal (unprivileged) agent is denied and stored instructions do not change', async () => {
    const { fastify, db, boundDeck, normalHeaders, writeCount } = await buildApp();
    const writesBefore = writeCount();

    const response = await putInstructions(fastify, boundDeck.id, normalHeaders, {
      operatingInstructions: UNICODE_INSTRUCTIONS,
    });

    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error_code: 'ADMIN_REQUIRED' });
    expect((await db.getDeck(boundDeck.id))?.operatingInstructions).toBe('# Initial\n');
    expect(writeCount()).toBe(writesBefore);
  });

  it('agent-admin cannot target a deck other than the bound deck', async () => {
    const { fastify, db, otherDeck, adminHeaders } = await buildApp();

    const response = await putInstructions(fastify, otherDeck.id, adminHeaders, {
      operatingInstructions: UNICODE_INSTRUCTIONS,
    });

    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error_code: 'RESOURCE_OUT_OF_SCOPE' });
    expect((await db.getDeck(otherDeck.id))?.operatingInstructions).toBe('# Other deck\n');
  });

  it('dashboard may apply instructions to any deck (existing dashboard path preserved)', async () => {
    const { fastify, db, otherDeck, store } = await buildApp();

    const response = await putInstructions(
      fastify,
      otherDeck.id,
      dashboardAuthHeaders(store),
      { operatingInstructions: UNICODE_INSTRUCTIONS },
    );

    expect(response.statusCode).toBe(200);
    expect((await db.getDeck(otherDeck.id))?.operatingInstructions).toBe(UNICODE_INSTRUCTIONS);
  });

  it('rejects invalid, missing, and empty input without changing stored instructions', async () => {
    const { fastify, db, boundDeck, adminHeaders, writeCount } = await buildApp();
    const writesBefore = writeCount();

    const invalidPayloads: unknown[] = [
      { operatingInstructions: 'x'.repeat(OPERATING_INSTRUCTIONS_MAX_LENGTH + 1) },
      { operatingInstructions: 42 },
      { operatingInstructions: null },
      {},
      { operatingInstructions: '' },
      { operatingInstructions: '\n\n  \n' },
    ];
    for (const payload of invalidPayloads) {
      const response = await putInstructions(fastify, boundDeck.id, adminHeaders, payload);
      expect(response.statusCode, JSON.stringify(payload)?.slice(0, 80)).toBe(400);
      expect(String(response.json().error ?? response.json().error_code ?? '')).toMatch(
        /operatingInstructions/,
      );
    }

    expect((await db.getDeck(boundDeck.id))?.operatingInstructions).toBe('# Initial\n');
    expect(writeCount()).toBe(writesBefore);
  });

  it('unknown deck id returns 404 for the dashboard', async () => {
    const { fastify, store } = await buildApp();

    const response = await putInstructions(
      fastify,
      '33333333-3333-4333-8333-333333333333',
      dashboardAuthHeaders(store),
      { operatingInstructions: UNICODE_INSTRUCTIONS },
    );

    expect(response.statusCode).toBe(404);
  });
});
