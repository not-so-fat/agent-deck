import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { DatabaseManager } from './database';

describe('collection_oauth_probe_cache legacy migration (NOT-763)', () => {
  const tempPaths: string[] = [];

  afterEach(() => {
    for (const file of tempPaths.splice(0)) {
      fs.rmSync(file, { force: true });
    }
  });

  function legacyDbPath(): string {
    const file = path.join(
      os.tmpdir(),
      `agent-deck-oauth-probe-migrate-${Date.now()}-${Math.random().toString(36).slice(2)}.db`,
    );
    tempPaths.push(file);

    const raw = new Database(file);
    raw.exec(`
      CREATE TABLE collection_oauth_probe_cache (
        service_id TEXT PRIMARY KEY,
        discovery_identity TEXT NOT NULL,
        oauth_required INTEGER,
        probed_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        next_retry_at TEXT,
        failure_count INTEGER NOT NULL DEFAULT 0
      )
    `);

    const probedAt = '2026-01-01T12:00:00.000Z';
    const expiresAt = '2026-01-01T12:05:00.000Z';
    const insert = raw.prepare(`
      INSERT INTO collection_oauth_probe_cache (
        service_id, discovery_identity, oauth_required, probed_at, expires_at, next_retry_at, failure_count
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    insert.run('svc-b', 'identity-shared', 1, probedAt, expiresAt, null, 0);
    insert.run('svc-a', 'identity-shared', 0, probedAt, expiresAt, null, 2);
    raw.close();

    return file;
  }

  it('migrates duplicate latest rows with a deterministic service_id tie-breaker', () => {
    const file = legacyDbPath();
    const db = new DatabaseManager(file);

    const row = db.getCollectionOAuthProbeCache('identity-shared');
    expect(row).not.toBeNull();
    expect(row?.oauthRequired).toBe(false);
    expect(row?.failureCount).toBe(2);

    const sqlite = new Database(file);
    const count = sqlite
      .prepare('SELECT COUNT(*) AS count FROM collection_oauth_probe_cache')
      .get() as { count: number };
    sqlite.close();
    expect(count.count).toBe(1);
  });
});