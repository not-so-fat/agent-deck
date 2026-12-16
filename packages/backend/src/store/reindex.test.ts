import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import Database from 'better-sqlite3';
import { OPERATING_INSTRUCTIONS_MAX_LENGTH } from '@agent-deck/shared';
import { DatabaseManager, STORE_CONTENT_HASH } from '../models/database';
import { hashStoreTree } from './content-hash';
import { parseDeckMarkdown, serializeDeck } from './deck-codec';
import { storeDeckFromDb } from './deck-file';
import { migrateSqliteToStore } from './migrate';
import { storePaths } from './paths';
import { readLastReindex, reindexStoreToSqlite } from './reindex';
import { FileStoreWriter } from './writer';
import { ensureStoreReady } from './startup';
import { loadHostServices } from '../services/host-services';
import { ServiceManager } from '../services/service-manager';
import { registerDeckRoutes } from '../routes/decks';
import { registerHttpPolicyHook } from '../trusted-session/policy-hook';
import { TrustedSessionStore } from '../trusted-session/store';
import { dashboardAuthHeaders } from '../test/auth-fixtures';
import { MemorySecretStore } from '../vault/secret-store';
import { OAuthClientSecretVault } from '../vault/oauth-client-secret-vault';
import { OAuthTokenVault } from '../vault/oauth-token-vault';
import { OAuthManager } from '../services/oauth-manager';
import {
  GOOGLE_OAUTH_AUTHORIZATION_URL,
  GOOGLE_OAUTH_TOKEN_URL,
  healGoogleOAuthConfigForService,
} from '../services/google-oauth-config';

// Hashing the store tree walks nested directories that the card readers skip, so
// it can reject on its own (an unreadable directory, a file removed mid-walk).
// The failure is injected because it is a race in the real filesystem.
const hashFailure = vi.hoisted(() => ({ error: null as Error | null }));
vi.mock('./content-hash', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./content-hash')>();
  return {
    ...actual,
    hashStoreTree: async (home?: string) => {
      if (hashFailure.error) {
        throw hashFailure.error;
      }
      return actual.hashStoreTree(home);
    },
  };
});

const homes: string[] = [];
const databases = new Set<DatabaseManager>();

async function createFixture() {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ad-reindex-'));
  homes.push(home);
  const dbPath = path.join(home, 'agent_deck.db');
  const database = new DatabaseManager(dbPath);
  databases.add(database);

  const service = await database.createService({
    name: 'Remote',
    type: 'mcp',
    url: 'https://example.com/mcp',
  });
  const credential = await database.createCredential({
    id: 'cred_remote',
    label: 'Remote key',
    scheme: 'bearer',
    envName: 'REMOTE_API_KEY',
    keychainAccount: 'remote-keychain-account',
    tags: ['remote'],
    hasSecret: true,
  });
  const linkedService = await database.updateService(service.id, {
    credentialId: credential.id,
  });
  if (!linkedService) {
    throw new Error('Failed to link service credential');
  }
  const playbook = await database.createPlaybook({
    id: 'pb_remote',
    title: 'Use remote',
    body: 'Call the remote service.\n',
    triggers: ['remote'],
    dependsOnCredentialIds: [credential.id],
    dependsOnServiceIds: [service.id],
  });
  const deck = await database.createDeck({ name: 'Development' });
  await database.addServiceToDeck({
    deckId: deck.id,
    serviceId: service.id,
    position: 0,
  });
  await database.addCredentialToDeck({
    deckId: deck.id,
    credentialId: credential.id,
    position: 0,
  });
  await database.addPlaybookToDeck({
    deckId: deck.id,
    playbookId: playbook.id,
    position: 0,
  });

  await migrateSqliteToStore(database, { home });
  return {
    home,
    dbPath,
    database,
    service: linkedService,
    credential,
    playbook,
    deck,
  };
}

function closeDatabase(database: DatabaseManager): void {
  database.close();
  databases.delete(database);
}

afterEach(async () => {
  hashFailure.error = null;
  for (const database of databases) {
    database.close();
  }
  databases.clear();
  await Promise.all(
    homes.splice(0).map((home) => fs.rm(home, { recursive: true, force: true })),
  );
});

describe('reindexStoreToSqlite', () => {
  it('restores migrated cards and ordered deck layouts into a new database', async () => {
    const fixture = await createFixture();
    closeDatabase(fixture.database);
    await fs.unlink(fixture.dbPath);

    const restored = new DatabaseManager(fixture.dbPath);
    databases.add(restored);
    const result = await reindexStoreToSqlite(restored, { home: fixture.home });

    expect(result).toEqual({
      ok: true,
      counts: { playbooks: 1, services: 1, credentials: 1, decks: 1 },
      warnings: [],
      contentHash: await hashStoreTree(fixture.home),
    });
    expect((await restored.getAllServices()).map(({ id }) => id)).toEqual([
      fixture.service.id,
    ]);
    expect((await restored.getAllServices())[0].credentialId).toBe(
      fixture.credential.id,
    );
    expect((await restored.getAllCredentials()).map(({ id }) => id)).toEqual([
      fixture.credential.id,
    ]);
    expect((await restored.getAllCredentials())[0].keychainAccount).toBe(
      fixture.credential.id,
    );
    expect((await restored.getAllPlaybooks()).map(({ id }) => id)).toEqual([
      fixture.playbook.id,
    ]);

    const [deck] = await restored.getAllDecks();
    expect(deck.id).toBe(fixture.deck.id);
    expect(deck.services.map(({ id }) => id)).toEqual([fixture.service.id]);
    expect(deck.credentials.map(({ id }) => id)).toEqual([fixture.credential.id]);
    expect(deck.playbooks.map(({ id }) => id)).toEqual([fixture.playbook.id]);
    expect(restored.getStoreMeta(STORE_CONTENT_HASH)).toBe(result.contentHash);
  });

  it('replaces file-backed rows while preserving learning-loop tables', async () => {
    const fixture = await createFixture();
    await fixture.database.createService({
      name: 'Database only',
      type: 'mcp',
      url: 'https://db-only.example.com/mcp',
    });
    await fixture.database.createPlaybookPatch({
      id: 'pp_keep',
      kind: 'update',
      playbookId: fixture.playbook.id,
      opsJson: '[]',
      rationale: 'Keep this patch',
      source: 'ide',
      sourceRef: null,
      evidenceJson: null,
    });
    await fixture.database.createPlaybookVersion({
      id: 'pv_keep',
      playbookId: fixture.playbook.id,
      title: fixture.playbook.title,
      body: fixture.playbook.body,
      triggers: fixture.playbook.triggers,
      patchId: 'pp_keep',
      actor: 'agent',
    });
    await fixture.database.createFeedbackSignal({
      id: 'fs_keep',
      source: 'ide',
      sourceRef: null,
      failureSummary: 'Keep this signal',
      userFeedbackExcerpt: 'Do not wipe learning rows',
      correctedOutputHint: null,
      candidatePlaybookId: fixture.playbook.id,
      candidateDeckId: fixture.deck.id,
      linkedPatchId: 'pp_keep',
      status: 'open',
    });
    await fixture.database.createExecRun({
      deckId: fixture.deck.id,
      command: 'echo test',
      credentialIds: [fixture.credential.id],
      startedAt: new Date().toISOString(),
    });
    await fixture.database.upsertDeckWorkspace('/tmp/project', fixture.deck.id);

    const result = await reindexStoreToSqlite(fixture.database, {
      home: fixture.home,
      force: true,
    });

    expect(result.ok).toBe(true);
    expect((await fixture.database.getAllServices()).map(({ name }) => name)).toEqual([
      'Remote',
    ]);
    expect((await fixture.database.getAllCredentials())[0].keychainAccount).toBe(
      'remote-keychain-account',
    );
    const raw = new Database(fixture.dbPath, { readonly: true });
    for (const table of [
      'playbook_patches',
      'playbook_versions',
      'feedback_signals',
      'exec_runs',
      'deck_workspaces',
    ]) {
      expect(
        (raw.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as {
          count: number;
        }).count,
        table,
      ).toBe(1);
    }
    raw.close();
  });

  it('imports duplicate display titles with a warning naming both files', async () => {
    const fixture = await createFixture();
    await new FileStoreWriter(fixture.home).writePlaybook({
      ...fixture.playbook,
      id: 'pb_duplicate',
    });

    const result = await reindexStoreToSqlite(fixture.database, {
      home: fixture.home,
      force: true,
    });

    expect(result).toMatchObject({ ok: true, counts: { playbooks: 2 } });
    const { warnings } = result as Extract<typeof result, { ok: true }>;
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(fixture.playbook.title);
    expect(warnings[0]).toContain(
      path.join(storePaths(fixture.home).playbooksDir, 'pb_remote.md'),
    );
    expect(warnings[0]).toContain(
      path.join(storePaths(fixture.home).playbooksDir, 'pb_duplicate.md'),
    );
    expect((await fixture.database.getAllPlaybooks()).map(({ id }) => id).sort()).toEqual([
      'pb_duplicate',
      'pb_remote',
    ]);
  });

  it('imports two decks sharing a name and warns about both files', async () => {
    const fixture = await createFixture();
    const twinId = '11111111-2222-4333-8444-555555555555';
    await new FileStoreWriter(fixture.home).writeDeck({
      id: twinId,
      name: fixture.deck.name,
      serviceIds: [fixture.service.id],
      credentialIds: [fixture.credential.id],
      playbookIds: [fixture.playbook.id],
      operatingInstructions: '',
      createdAt: fixture.deck.createdAt,
      updatedAt: fixture.deck.updatedAt,
    });

    const result = await reindexStoreToSqlite(fixture.database, {
      home: fixture.home,
      force: true,
    });

    expect(result).toMatchObject({
      ok: true,
      counts: { playbooks: 1, services: 1, credentials: 1, decks: 2 },
    });
    const { warnings } = result as Extract<typeof result, { ok: true }>;
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(fixture.deck.name);
    expect(warnings[0]).toContain(
      path.join(storePaths(fixture.home).decksDir, `${fixture.deck.id}.md`),
    );
    expect(warnings[0]).toContain(
      path.join(storePaths(fixture.home).decksDir, `${twinId}.md`),
    );

    const decks = await fixture.database.getAllDecks();
    expect(decks.map(({ id }) => id).sort()).toEqual([fixture.deck.id, twinId].sort());
    for (const deck of decks) {
      expect(deck.services.map(({ id }) => id)).toEqual([fixture.service.id]);
      expect(deck.playbooks.map(({ id }) => id)).toEqual([fixture.playbook.id]);
      expect(deck.credentials.map(({ id }) => id)).toEqual([fixture.credential.id]);
    }
    expect(fixture.database.getStoreMeta(STORE_CONTENT_HASH)).toBe(
      await hashStoreTree(fixture.home),
    );
  });

  it('aborts duplicate ids without changing SQLite', async () => {
    const fixture = await createFixture();
    const before = {
      services: await fixture.database.getAllServices(),
      credentials: await fixture.database.getAllCredentials(),
      playbooks: await fixture.database.getAllPlaybooks(),
      decks: await fixture.database.getAllDecks(),
      hash: fixture.database.getStoreMeta(STORE_CONTENT_HASH),
    };
    const playbooksDir = storePaths(fixture.home).playbooksDir;
    // Same id, different file name — exactly what a store merge conflict leaves behind.
    await fs.copyFile(
      path.join(playbooksDir, 'pb_remote.md'),
      path.join(playbooksDir, 'pb_remote.conflicted.md'),
    );

    const result = await reindexStoreToSqlite(fixture.database, {
      home: fixture.home,
      force: true,
    });

    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining('Duplicate ids'),
      conflicts: [
        {
          kind: 'playbook',
          value: 'pb_remote',
          paths: expect.arrayContaining([
            path.join(playbooksDir, 'pb_remote.md'),
            path.join(playbooksDir, 'pb_remote.conflicted.md'),
          ]),
        },
      ],
    });
    expect(await fixture.database.getAllServices()).toEqual(before.services);
    expect(await fixture.database.getAllCredentials()).toEqual(before.credentials);
    expect(await fixture.database.getAllPlaybooks()).toEqual(before.playbooks);
    expect(await fixture.database.getAllDecks()).toEqual(before.decks);
    expect(fixture.database.getStoreMeta(STORE_CONTENT_HASH)).toBe(before.hash);
  });

  it('records the last reindex outcome in store meta', async () => {
    const fixture = await createFixture();

    const success = await reindexStoreToSqlite(fixture.database, {
      home: fixture.home,
      force: true,
    });
    expect(success.ok).toBe(true);
    expect(readLastReindex(fixture.database)).toMatchObject({ ok: true, warnings: [] });

    await fs.writeFile(
      storePaths(fixture.home).manifest,
      '{"format":"agent-deck-store","version":3}\n',
    );
    const failure = await reindexStoreToSqlite(fixture.database, {
      home: fixture.home,
      force: true,
    });
    expect(failure.ok).toBe(false);

    const record = readLastReindex(fixture.database);
    expect(record?.ok).toBe(false);
    expect(record?.error).toContain('manifest');
    expect(Date.parse(record?.at ?? '')).not.toBeNaN();
  });

  it('records an outcome when the reindex throws instead of returning a result', async () => {
    const fixture = await createFixture();
    const success = await reindexStoreToSqlite(fixture.database, {
      home: fixture.home,
      force: true,
    });
    expect(success.ok).toBe(true);

    hashFailure.error = Object.assign(
      new Error(`EACCES: permission denied, scandir '${fixture.home}'`),
      { code: 'EACCES' },
    );
    const failure = await reindexStoreToSqlite(fixture.database, {
      home: fixture.home,
      force: true,
    });

    // A throw is still a failed reindex: it must not escape as an exception that
    // leaves status/doctor reporting the previous, stale success.
    expect(failure).toMatchObject({
      ok: false,
      error: expect.stringContaining('EACCES'),
    });
    const record = readLastReindex(fixture.database);
    expect(record?.ok).toBe(false);
    expect(record?.error).toContain('EACCES');
    expect(Date.parse(record?.at ?? '')).not.toBeNaN();
  });

  it('rejects a deck referencing a missing playbook without changing SQLite', async () => {
    const fixture = await createFixture();
    const before = {
      services: await fixture.database.getAllServices(),
      credentials: await fixture.database.getAllCredentials(),
      playbooks: await fixture.database.getAllPlaybooks(),
      decks: await fixture.database.getAllDecks(),
      hash: fixture.database.getStoreMeta(STORE_CONTENT_HASH),
    };
    const deckPath = path.join(
      storePaths(fixture.home).decksDir,
      `${fixture.deck.id}.md`,
    );
    const deck = parseDeckMarkdown(await fs.readFile(deckPath, 'utf8'));
    deck.playbookIds = ['pb_missing'];
    await fs.writeFile(deckPath, serializeDeck(deck));

    const result = await reindexStoreToSqlite(fixture.database, {
      home: fixture.home,
      force: true,
    });

    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining('pb_missing'),
    });
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining(deckPath),
    });
    expect(await fixture.database.getAllServices()).toEqual(before.services);
    expect(await fixture.database.getAllCredentials()).toEqual(before.credentials);
    expect(await fixture.database.getAllPlaybooks()).toEqual(before.playbooks);
    expect(await fixture.database.getAllDecks()).toEqual(before.decks);
    expect(fixture.database.getStoreMeta(STORE_CONTENT_HASH)).toBe(before.hash);
  });

  it('rejects an unknown manifest version before changing SQLite', async () => {
    const fixture = await createFixture();
    const before = await fixture.database.getAllDecks();
    await fs.writeFile(
      storePaths(fixture.home).manifest,
      '{"format":"agent-deck-store","version":3}\n',
    );

    const result = await reindexStoreToSqlite(fixture.database, {
      home: fixture.home,
      force: true,
    });

    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining('manifest'),
    });
    expect(await fixture.database.getAllDecks()).toEqual(before);
  });

  it('restores deck operating instructions into a fresh database', async () => {
    const fixture = await createFixture();
    await fixture.database.updateDeck(fixture.deck.id, {
      operatingInstructions: '# Runbook\n\nStep one.\n',
    });
    const updated = await fixture.database.getDeck(fixture.deck.id);
    if (!updated) {
      throw new Error('Deck missing after update');
    }
    await new FileStoreWriter(fixture.home).writeDeck(storeDeckFromDb(updated));
    closeDatabase(fixture.database);
    await fs.unlink(fixture.dbPath);

    const restored = new DatabaseManager(fixture.dbPath);
    databases.add(restored);
    const result = await reindexStoreToSqlite(restored, { home: fixture.home });

    expect(result.ok).toBe(true);
    const [deck] = await restored.getAllDecks();
    expect(deck.operatingInstructions).toBe('# Runbook\n\nStep one.\n');
    expect(deck.services.map(({ id }) => id)).toEqual([fixture.service.id]);
    expect(deck.credentials.map(({ id }) => id)).toEqual([fixture.credential.id]);
    expect(deck.playbooks.map(({ id }) => id)).toEqual([fixture.playbook.id]);
  });

  it('reindex returns the same normalized instructions the API stored', async () => {
    const fixture = await createFixture();
    // API input without a trailing newline is stored canonicalized.
    await fixture.database.updateDeck(fixture.deck.id, {
      operatingInstructions: 'Prefer small PRs.',
    });
    expect(
      (await fixture.database.getDeck(fixture.deck.id))?.operatingInstructions,
    ).toBe('Prefer small PRs.\n');
    const updated = await fixture.database.getDeck(fixture.deck.id);
    if (!updated) {
      throw new Error('Deck missing after update');
    }
    await new FileStoreWriter(fixture.home).writeDeck(storeDeckFromDb(updated));
    closeDatabase(fixture.database);
    await fs.unlink(fixture.dbPath);

    const restored = new DatabaseManager(fixture.dbPath);
    databases.add(restored);
    const result = await reindexStoreToSqlite(restored, { home: fixture.home });

    expect(result.ok).toBe(true);
    const [deck] = await restored.getAllDecks();
    expect(deck.operatingInstructions).toBe('Prefer small PRs.\n');
  });

  it('applies a body-only git pull: hash changes, cache follows, others untouched', async () => {
    const fixture = await createFixture();
    const other = await fixture.database.createDeck({
      name: 'Other',
      operatingInstructions: 'Other runbook\n',
    });
    await fixture.database.addServiceToDeck({
      deckId: other.id,
      serviceId: fixture.service.id,
      position: 0,
    });
    const otherFull = await fixture.database.getDeck(other.id);
    if (!otherFull) {
      throw new Error('Second deck missing after create');
    }
    const writer = new FileStoreWriter(fixture.home);
    await writer.writeDeck(storeDeckFromDb(otherFull));
    const hashBefore = await hashStoreTree(fixture.home);

    // A git pull that touches only the deck Markdown body.
    const deckPath = path.join(
      storePaths(fixture.home).decksDir,
      `${fixture.deck.id}.md`,
    );
    const parsed = parseDeckMarkdown(await fs.readFile(deckPath, 'utf8'));
    parsed.operatingInstructions = '# Pulled runbook\n';
    await fs.writeFile(deckPath, serializeDeck(parsed));

    expect(await hashStoreTree(fixture.home)).not.toBe(hashBefore);

    const result = await reindexStoreToSqlite(fixture.database, {
      home: fixture.home,
      force: true,
    });
    expect(result.ok).toBe(true);

    const deck = await fixture.database.getDeck(fixture.deck.id);
    expect(deck?.operatingInstructions).toBe('# Pulled runbook\n');
    expect(deck?.services.map(({ id }) => id)).toEqual([fixture.service.id]);
    expect(deck?.credentials.map(({ id }) => id)).toEqual([fixture.credential.id]);
    expect(deck?.playbooks.map(({ id }) => id)).toEqual([fixture.playbook.id]);

    const untouched = await fixture.database.getDeck(other.id);
    expect(untouched?.operatingInstructions).toBe('Other runbook\n');
    expect(untouched?.services.map(({ id }) => id)).toEqual([fixture.service.id]);
    expect((await fixture.database.getAllServices()).map(({ id }) => id)).toEqual([
      fixture.service.id,
    ]);
    expect((await fixture.database.getAllPlaybooks()).map(({ id }) => id)).toEqual([
      fixture.playbook.id,
    ]);
  });

  it('fails closed on malformed deck Markdown without changing SQLite', async () => {
    const fixture = await createFixture();
    const before = await fixture.database.getAllDecks();
    const broken = path.join(storePaths(fixture.home).decksDir, 'zz-broken.md');
    await fs.writeFile(broken, '---\n: nope: [\n---\nbody\n', 'utf8');

    const result = await reindexStoreToSqlite(fixture.database, {
      home: fixture.home,
      force: true,
    });

    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining(broken),
    });
    expect(await fixture.database.getAllDecks()).toEqual(before);
  });

  it('fails closed on duplicate deck ids across Markdown files', async () => {
    const fixture = await createFixture();
    const decksDir = storePaths(fixture.home).decksDir;
    const original = path.join(decksDir, `${fixture.deck.id}.md`);
    const copy = path.join(decksDir, 'zz-copy.md');
    await fs.copyFile(original, copy);

    const result = await reindexStoreToSqlite(fixture.database, {
      home: fixture.home,
      force: true,
    });

    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining('Duplicate ids'),
      conflicts: [
        {
          kind: 'deck',
          value: fixture.deck.id,
          paths: expect.arrayContaining([original, copy]),
        },
      ],
    });
  });

  it('fails closed on an over-limit deck body without changing SQLite', async () => {
    const fixture = await createFixture();
    const before = await fixture.database.getDeck(fixture.deck.id);
    const deckPath = path.join(
      storePaths(fixture.home).decksDir,
      `${fixture.deck.id}.md`,
    );
    const raw = await fs.readFile(deckPath, 'utf8');
    await fs.writeFile(
      deckPath,
      `${raw}${'x'.repeat(OPERATING_INSTRUCTIONS_MAX_LENGTH + 1)}`,
      'utf8',
    );

    const result = await reindexStoreToSqlite(fixture.database, {
      home: fixture.home,
      force: true,
    });

    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining(deckPath),
    });
    expect(await fixture.database.getDeck(fixture.deck.id)).toEqual(before);
  });

  it('migrates a v1 store automatically before reindexing', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ad-reindex-v1-'));
    homes.push(home);
    const paths = storePaths(home);
    await fs.mkdir(paths.decksDir, { recursive: true });
    await fs.writeFile(
      paths.manifest,
      `${JSON.stringify({ format: 'agent-deck-store', version: 1 }, null, 2)}\n`,
      'utf8',
    );
    const deckId = '33333333-3333-4333-8333-333333333333';
    await fs.writeFile(
      path.join(paths.decksDir, `${deckId}.json`),
      `${JSON.stringify(
        {
          id: deckId,
          name: 'Legacy',
          serviceIds: [],
          credentialIds: [],
          playbookIds: [],
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-02T00:00:00.000Z',
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
    const dbPath = path.join(home, 'agent_deck.db');
    const database = new DatabaseManager(dbPath);
    databases.add(database);

    const result = await reindexStoreToSqlite(database, { home });

    expect(result).toMatchObject({
      ok: true,
      counts: { playbooks: 0, services: 0, credentials: 0, decks: 1 },
    });
    expect(JSON.parse(await fs.readFile(paths.manifest, 'utf8')).version).toBe(2);
    await expect(
      fs.access(path.join(paths.decksDir, `${deckId}.json`)),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    const [deck] = await database.getAllDecks();
    expect(deck).toMatchObject({
      id: deckId,
      name: 'Legacy',
      operatingInstructions: '',
    });
  });

  it('NOT-1114: host-services selection leaves the skipped card and deck files byte-identical', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ad-reindex-'));
    homes.push(home);
    const database = new DatabaseManager(path.join(home, 'agent_deck.db'));
    databases.add(database);

    const skipped = await database.createService({
      name: 'DocMost',
      type: 'mcp',
      url: 'https://docmost.internal.example.com/mcp',
    });
    const other = await database.createService({
      name: 'Linear',
      type: 'mcp',
      url: 'https://mcp.linear.app/mcp',
    });
    // NOT-1114 repair: a stripped Google card (no OAuth URLs/client ID, as
    // synced from a host where an earlier restart wiped them) is the card
    // the startup Google heal would rewrite. The skipped one below must
    // stay byte-identical; its equally stripped sibling must heal, proving
    // the healer actually ran on this startup path.
    const skippedGoogle = await database.createService({
      name: 'Google (personal) (Docs MCP)',
      type: 'mcp',
      url: 'https://docsmcp.googleapis.com/mcp/v1',
    });
    const donor = await database.createService({
      name: 'Gmail (personal)',
      type: 'mcp',
      url: 'https://gmailmcp.googleapis.com/mcp/v1',
      oauthClientId: 'donor-client-id',
      oauthAuthorizationUrl: GOOGLE_OAUTH_AUTHORIZATION_URL,
      oauthTokenUrl: GOOGLE_OAUTH_TOKEN_URL,
    });
    const sibling = await database.createService({
      name: 'Google Calendar (personal)',
      type: 'mcp',
      url: 'https://calendarmcp.googleapis.com/mcp/v1',
    });
    const deck = await database.createDeck({ name: 'Development' });
    await database.addServiceToDeck({
      deckId: deck.id,
      serviceId: skipped.id,
      position: 0,
    });
    await migrateSqliteToStore(database, { home });

    const paths = storePaths(home);
    const skippedFile = path.join(paths.servicesDir, `${skipped.id}.json`);
    const skippedGoogleFile = path.join(paths.servicesDir, `${skippedGoogle.id}.json`);
    const siblingFile = path.join(paths.servicesDir, `${sibling.id}.json`);
    const deckFile = path.join(paths.decksDir, `${deck.id}.md`);
    const sha = async (file: string) =>
      createHash('sha256').update(await fs.readFile(file)).digest('hex');
    const skippedHashBefore = await sha(skippedFile);
    const skippedGoogleHashBefore = await sha(skippedGoogleFile);
    const siblingHashBefore = await sha(siblingFile);
    const deckHashBefore = await sha(deckFile);

    // Host-local selection beside agent_deck.db, outside the synced store.
    await fs.writeFile(
      path.join(home, 'host-services.json'),
      `${JSON.stringify({ skipServices: [skipped.id, skippedGoogle.id] })}\n`,
      'utf8',
    );
    const selection = await loadHostServices(home);
    expect([...selection.skipIds]).toEqual([skipped.id, skippedGoogle.id]);

    // Startup + reindex on this host must not rewrite either shared file.
    await ensureStoreReady(database, { home });
    const reindexed = await reindexStoreToSqlite(database, { home, force: true });
    expect(reindexed.ok).toBe(true);
    await expect(sha(skippedFile)).resolves.toBe(skippedHashBefore);
    await expect(sha(deckFile)).resolves.toBe(deckHashBefore);

    // NOT-1114 repair: the startup Google OAuth heal (server/index.ts) must
    // not rewrite the skipped stripped Google card either, while healing
    // its equally stripped non-skipped sibling through the same call.
    const secretStore = new MemorySecretStore();
    const clientSecrets = new OAuthClientSecretVault(secretStore, database);
    const tokens = new OAuthTokenVault(secretStore, database);
    await clientSecrets.set(donor.id, 'shared-google-secret');
    await clientSecrets.set(sibling.id, 'shared-google-secret');
    await clientSecrets.set(skippedGoogle.id, 'skipped-own-secret');
    const isHostSkipped = (id: string) => selection.skipIds.has(id);
    const oauthManager = new OAuthManager(
      database,
      clientSecrets,
      tokens,
      new FileStoreWriter(home),
      isHostSkipped,
    );
    const healed = await oauthManager.healMissingGoogleOAuthConfigs({
      isHostSkipped,
    });
    expect(healed).toEqual({ healed: 1, ids: [sibling.id] });
    await expect(sha(skippedGoogleFile)).resolves.toBe(skippedGoogleHashBefore);
    await expect(database.getService(skippedGoogle.id)).resolves.toMatchObject({
      oauthClientId: null,
      oauthAuthorizationUrl: null,
      oauthTokenUrl: null,
    });
    await expect(clientSecrets.get(skippedGoogle.id)).resolves.toBe(
      'skipped-own-secret',
    );
    // The sibling healed through the same startup pass: its file changed.
    await expect(sha(siblingFile)).resolves.not.toBe(siblingHashBefore);
    await expect(database.getService(sibling.id)).resolves.toMatchObject({
      oauthClientId: 'donor-client-id',
      oauthAuthorizationUrl: GOOGLE_OAUTH_AUTHORIZATION_URL,
      oauthTokenUrl: GOOGLE_OAUTH_TOKEN_URL,
    });

    // The per-service heal is guarded too, directly and via the manager's
    // constructor predicate with no call-site options (the startup path in
    // server/index.ts goes through the manager).
    const direct = await healGoogleOAuthConfigForService(
      database,
      clientSecrets,
      skippedGoogle.id,
      { storeWriter: new FileStoreWriter(home), isHostSkipped },
    );
    expect(direct.healed).toBe(false);
    await expect(oauthManager.healMissingGoogleOAuthConfigs()).resolves.toEqual({
      healed: 0,
      ids: [],
    });
    await expect(sha(skippedGoogleFile)).resolves.toBe(skippedGoogleHashBefore);
    await expect(clientSecrets.get(skippedGoogle.id)).resolves.toBe(
      'skipped-own-secret',
    );

    // Add/remove a *different* card through the API: the skipped card stays
    // in the deck file and its own JSON is untouched.
    const writer = new FileStoreWriter(home);
    const serviceManager = new ServiceManager(
      database,
      { discoverTools: vi.fn(), callTool: vi.fn(), invalidateClient: vi.fn() } as never,
      { discoverOAuth: vi.fn() } as never,
      { set: vi.fn(), get: vi.fn() } as never,
      undefined,
      writer,
      undefined,
      selection.skipIds,
    );
    const trustedStore = new TrustedSessionStore(database.getSqliteDatabase());
    const fastify = Fastify();
    fastify.decorate('db', database);
    fastify.decorate('serviceManager', serviceManager);
    fastify.decorate('trustedSessionStore', trustedStore);
    fastify.decorate('credentialManager', {
      applySecretStatus: async (credentials: unknown[]) => credentials,
    });
    fastify.decorate('serviceHeaderVault', undefined);
    fastify.decorate('broadcastDeckUpdate', () => {});
    registerHttpPolicyHook(fastify);
    await fastify.register(registerDeckRoutes, {
      prefix: '/api/decks',
      storeWriter: writer,
    });
    try {
      const headers = dashboardAuthHeaders(trustedStore);
      const added = await fastify.inject({
        method: 'POST',
        url: `/api/decks/${deck.id}/services`,
        headers,
        payload: { serviceId: other.id },
      });
      expect(added.statusCode).toBe(200);
      const removed = await fastify.inject({
        method: 'DELETE',
        url: `/api/decks/${deck.id}/services`,
        headers,
        payload: { serviceId: other.id },
      });
      expect(removed.statusCode).toBe(200);
    } finally {
      await fastify.close();
    }

    const deckAfter = parseDeckMarkdown(await fs.readFile(deckFile, 'utf8'));
    expect(deckAfter.serviceIds).toEqual([skipped.id]);
    await expect(sha(skippedFile)).resolves.toBe(skippedHashBefore);
    // Adding then removing a different card leaves the deck file byte-identical:
    // no metadata or serialization churn from this host's skip selection.
    await expect(sha(deckFile)).resolves.toBe(deckHashBefore);
  });
});
