import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { DatabaseManager } from '../models/database';
import {
  TrustedSessionStore,
  hashDashboardSessionToken,
  toDeckSwitchRequestSummary,
} from './store';

describe('TrustedSessionStore', () => {
  it('enforces hosted dashboard idle and absolute expiry with a fake clock', () => {
    const db = new Database(':memory:');
    let nowMs = Date.parse('2026-01-01T00:00:00.000Z');
    const store = new TrustedSessionStore(db, { now: () => new Date(nowMs) });
    const idleMs = 12 * 60 * 60 * 1000;
    const absoluteMs = 7 * 24 * 60 * 60 * 1000;

    const idleToken = store.createDashboardSession({ idleMs, absoluteMs });
    nowMs += idleMs + 1;
    expect(store.validateAndTouchDashboardSession(idleToken, idleMs)).toBe(false);

    nowMs = Date.parse('2026-01-01T00:00:00.000Z');
    const absoluteToken = store.createDashboardSession({ idleMs, absoluteMs });
    for (let touch = 1; touch <= 27; touch += 1) {
      nowMs += 6 * 60 * 60 * 1000;
      expect(store.validateAndTouchDashboardSession(absoluteToken, idleMs)).toBe(true);
    }
    nowMs = Date.parse('2026-01-08T00:00:00.001Z');
    expect(store.validateAndTouchDashboardSession(absoluteToken, idleMs)).toBe(false);
  });

  it('revokes one or all dashboard sessions immediately', () => {
    const db = new Database(':memory:');
    const store = new TrustedSessionStore(db);
    const first = store.createDashboardSession();
    const second = store.createDashboardSession();

    expect(store.revokeDashboardSession(first)).toBe(true);
    expect(store.validateAndTouchDashboardSession(first)).toBe(false);
    expect(store.validateAndTouchDashboardSession(second)).toBe(true);

    expect(store.revokeAllDashboardSessions()).toBe(1);
    expect(store.validateAndTouchDashboardSession(second)).toBe(false);
  });

  it('persists hashed dashboard sessions across store instances', () => {
    const db = new Database(':memory:');
    const store = new TrustedSessionStore(db);
    const token = store.createDashboardSession();

    const row = db
      .prepare('SELECT token_hash, last_seen_at, expires_at FROM dashboard_sessions')
      .get() as { token_hash: string; last_seen_at: string; expires_at: string };
    expect(row.token_hash).toBe(hashDashboardSessionToken(token));
    expect(row.token_hash).not.toBe(token);

    const restartedStore = new TrustedSessionStore(db);
    expect(restartedStore.validateAndTouchDashboardSession(token)).toBe(true);
  });

  it('rejects and removes expired dashboard sessions', () => {
    const db = new Database(':memory:');
    const store = new TrustedSessionStore(db);
    const token = store.createDashboardSession();
    const tokenHash = hashDashboardSessionToken(token);
    db.prepare('UPDATE dashboard_sessions SET expires_at = ? WHERE token_hash = ?')
      .run('2000-01-01T00:00:00.000Z', tokenHash);

    expect(store.validateAndTouchDashboardSession(token)).toBe(false);
    expect(
      db.prepare('SELECT token_hash FROM dashboard_sessions WHERE token_hash = ?').get(tokenHash),
    ).toBeUndefined();
  });

  it('renews an active dashboard session after the touch interval', () => {
    const db = new Database(':memory:');
    const store = new TrustedSessionStore(db);
    const token = store.createDashboardSession();
    const tokenHash = hashDashboardSessionToken(token);
    db.prepare(
      'UPDATE dashboard_sessions SET last_seen_at = ?, expires_at = ? WHERE token_hash = ?',
    ).run('2000-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z', tokenHash);

    expect(store.validateAndTouchDashboardSession(token)).toBe(true);
    const touched = db
      .prepare('SELECT last_seen_at, expires_at FROM dashboard_sessions WHERE token_hash = ?')
      .get(tokenHash) as { last_seen_at: string; expires_at: string };
    expect(Date.parse(touched.last_seen_at)).toBeGreaterThan(Date.parse('2000-01-01T00:00:00.000Z'));
    expect(Date.parse(touched.expires_at)).toBeLessThan(Date.parse('2099-01-01T00:00:00.000Z'));
  });

  it('creates runtime sessions for a deck', () => {
    const db = new Database(':memory:');
    const store = new TrustedSessionStore(db);
    const session = store.createRuntimeSession({ deckId: 'deck-1' });
    expect(session.mode).toBe('normal');
    expect(session.deckId).toBe('deck-1');
  });

  it('elevates and downgrades admin mode', () => {
    const db = new Database(':memory:');
    const store = new TrustedSessionStore(db);
    const session = store.createRuntimeSession({ deckId: 'deck-2' });

    const challenge = store.createAdminChallenge(session.sessionId);
    expect(store.consumeAdminChallenge(challenge.id, session.sessionId)).toBe(true);

    const elevated = store.elevateSessionToAdmin(session.sessionId);
    expect(elevated?.mode).toBe('agent-admin');

    const normal = store.downgradeSessionToNormal(session.sessionId);
    expect(normal?.mode).toBe('normal');
  });

  it('lists unconsumed admin challenges for menubar', () => {
    const db = new Database(':memory:');
    const store = new TrustedSessionStore(db);
    const session = store.createRuntimeSession({ deckId: 'deck-m' });
    const challenge = store.createAdminChallenge(session.sessionId);
    const listed = store.listPendingAdminChallenges();
    expect(listed).toHaveLength(1);
    expect(listed[0].challengeId).toBe(challenge.id);
  });

  it('reuses launch session for the same MCP transport id and deck', () => {
    const db = new Database(':memory:');
    const store = new TrustedSessionStore(db);

    const first = store.createRuntimeSession({
      deckId: 'deck-r',
      mcpSessionId: 'mcp-transport-1',
    });
    store.elevateSessionToAdmin(first.sessionId);

    const reused = store.findActiveLaunchSessionForMcp('mcp-transport-1', 'deck-r');
    expect(reused?.sessionId).toBe(first.sessionId);
    expect(reused?.mode).toBe('agent-admin');
  });

  it('keeps mcp-session ownership by deck after runtime revoke (NOT-53)', () => {
    const db = new Database(':memory:');
    const store = new TrustedSessionStore(db);

    const session = store.createRuntimeSession({
      deckId: 'deck-a',
      mcpSessionId: 'mcp-owned',
    });
    store.revokeRuntimeSession(session.sessionId);

    expect(store.findActiveRuntimeSessionByMcpSessionId('mcp-owned')).toBeNull();
    const historical = store.findLatestRuntimeSessionByMcpSessionId('mcp-owned');
    expect(historical?.deckId).toBe('deck-a');
    expect(historical?.deckId).not.toBe('deck-b');
  });

  it('setRuntimeSessionDeck switches deck for elevated sessions only', () => {
    const db = new Database(':memory:');
    const store = new TrustedSessionStore(db);
    const session = store.createRuntimeSession({ deckId: 'deck-a' });

    expect(store.setRuntimeSessionDeck(session.sessionId, 'deck-b')).toBeNull();

    store.elevateSessionToAdmin(session.sessionId);
    const updated = store.setRuntimeSessionDeck(session.sessionId, 'deck-b');
    expect(updated?.deckId).toBe('deck-b');
    expect(store.getRuntimeSessionRow(session.sessionId)?.deck_id).toBe('deck-b');
  });

  it('creates a launch session with mcpSessionId (NOT-105)', () => {
    const db = new Database(':memory:');
    const store = new TrustedSessionStore(db);
    const session = store.createRuntimeSession({
      deckId: 'deck-launch',
      mcpSessionId: 'mcp-launch-1',
    });
    expect(session.deckId).toBe('deck-launch');
    expect(session.mcpSessionId).toBe('mcp-launch-1');

    const found = store.findActiveLaunchSessionForMcp('mcp-launch-1', 'deck-launch');
    expect(found?.sessionId).toBe(session.sessionId);
  });

  it('migrates away grant columns and drops grant tables (NOT-108)', () => {
    const manager = new DatabaseManager(':memory:');
    const db = manager.getSqliteDatabase();

    db.exec(`
      CREATE TABLE IF NOT EXISTS workspace_keys (
        id TEXT PRIMARY KEY,
        path_digest TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workspace_grants (
        id TEXT PRIMARY KEY,
        workspace_key_id TEXT NOT NULL,
        deck_id TEXT NOT NULL,
        secret_hash TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'active', 'revoked')),
        created_at TEXT NOT NULL,
        activated_at TEXT,
        revoked_at TEXT,
        FOREIGN KEY (workspace_key_id) REFERENCES workspace_keys (id)
      );
      DROP TABLE IF EXISTS admin_challenges;
      DROP TABLE IF EXISTS runtime_sessions;
      CREATE TABLE runtime_sessions (
        id TEXT PRIMARY KEY,
        mcp_session_id TEXT,
        workspace_key_id TEXT NOT NULL,
        workspace_grant_id TEXT NOT NULL,
        deck_id TEXT NOT NULL,
        mode TEXT NOT NULL CHECK (mode IN ('normal', 'agent-admin')),
        last_seen_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        admin_expires_at TEXT,
        revoked_at TEXT,
        FOREIGN KEY (workspace_key_id) REFERENCES workspace_keys (id),
        FOREIGN KEY (workspace_grant_id) REFERENCES workspace_grants (id)
      );
      CREATE TABLE admin_challenges (
        id TEXT PRIMARY KEY,
        runtime_session_id TEXT NOT NULL,
        consumed_at TEXT,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (runtime_session_id) REFERENCES runtime_sessions (id)
      );
    `);

    db.prepare(
      `INSERT INTO workspace_keys (id, path_digest, created_at) VALUES (?, ?, ?)`,
    ).run('wsp_old', 'digest-old', '2020-01-01T00:00:00.000Z');
    db.prepare(
      `INSERT INTO workspace_grants
       (id, workspace_key_id, deck_id, secret_hash, status, created_at, activated_at)
       VALUES (?, ?, ?, ?, 'active', ?, ?)`,
    ).run(
      'wgr_old',
      'wsp_old',
      'deck-old',
      'a'.repeat(64),
      '2020-01-01T00:00:00.000Z',
      '2020-01-01T00:00:00.000Z',
    );
    db.prepare(
      `INSERT INTO runtime_sessions
       (id, mcp_session_id, workspace_key_id, workspace_grant_id, deck_id, mode,
        last_seen_at, expires_at, admin_expires_at)
       VALUES (?, ?, ?, ?, ?, 'normal', ?, ?, NULL)`,
    ).run(
      'ses_old',
      'mcp-old',
      'wsp_old',
      'wgr_old',
      'deck-old',
      '2020-01-01T00:00:00.000Z',
      '2099-01-01T00:00:00.000Z',
    );

    const before = db.pragma('table_info(runtime_sessions)') as Array<{
      name: string;
    }>;
    expect(before.some((c) => c.name === 'workspace_grant_id')).toBe(true);

    const store = new TrustedSessionStore(db);
    const after = db.pragma('table_info(runtime_sessions)') as Array<{
      name: string;
    }>;
    expect(after.some((c) => c.name === 'workspace_key_id')).toBe(false);
    expect(after.some((c) => c.name === 'workspace_grant_id')).toBe(false);
    expect(
      (db.pragma('table_info(workspace_grants)') as Array<{ name: string }>).length,
    ).toBe(0);
    expect(
      (db.pragma('table_info(workspace_keys)') as Array<{ name: string }>).length,
    ).toBe(0);

    const launch = store.createRuntimeSession({
      deckId: 'deck-new',
    });
    expect(launch.deckId).toBe('deck-new');
  });
});

describe('TrustedSessionStore deck-switch requests (NOT-205)', () => {
  it('creates a pending request without changing the session binding', () => {
    const db = new Database(':memory:');
    const store = new TrustedSessionStore(db);
    const session = store.createRuntimeSession({ deckId: 'deck-a' });

    const request = store.createDeckSwitchRequest({
      runtimeSessionId: session.sessionId,
      currentDeckId: 'deck-a',
      requestedDeckId: 'deck-b',
      workspaceRoot: '/work/ws',
    });

    expect(request.status).toBe('pending');
    expect(request.requestId).toMatch(/^req_/);
    expect(request.currentDeckId).toBe('deck-a');
    expect(request.requestedDeckId).toBe('deck-b');
    expect(request.workspaceRoot).toBe('/work/ws');
    expect(request.resolvedAt).toBeNull();
    expect(store.getRuntimeSessionRow(session.sessionId)?.deck_id).toBe('deck-a');
  });

  it('returns the existing pending request on duplicate submit', () => {
    const db = new Database(':memory:');
    const store = new TrustedSessionStore(db);
    const session = store.createRuntimeSession({ deckId: 'deck-a' });

    const first = store.createDeckSwitchRequest({
      runtimeSessionId: session.sessionId,
      currentDeckId: 'deck-a',
      requestedDeckId: 'deck-b',
    });
    const second = store.createDeckSwitchRequest({
      runtimeSessionId: session.sessionId,
      currentDeckId: 'deck-a',
      requestedDeckId: 'deck-b',
    });

    expect(second.requestId).toBe(first.requestId);
    const count = (
      db.prepare('SELECT COUNT(*) AS n FROM deck_switch_requests').get() as { n: number }
    ).n;
    expect(count).toBe(1);
  });

  it('tracks a different target as a separate request', () => {
    const db = new Database(':memory:');
    const store = new TrustedSessionStore(db);
    const session = store.createRuntimeSession({ deckId: 'deck-a' });

    const forB = store.createDeckSwitchRequest({
      runtimeSessionId: session.sessionId,
      currentDeckId: 'deck-a',
      requestedDeckId: 'deck-b',
    });
    const forC = store.createDeckSwitchRequest({
      runtimeSessionId: session.sessionId,
      currentDeckId: 'deck-a',
      requestedDeckId: 'deck-c',
    });

    expect(forC.requestId).not.toBe(forB.requestId);
    expect(store.listPendingDeckSwitchRequests(session.sessionId)).toHaveLength(2);
  });

  it('lets exactly one consumer resolve a request via compare-and-set', () => {
    const db = new Database(':memory:');
    const store = new TrustedSessionStore(db);
    const session = store.createRuntimeSession({ deckId: 'deck-a' });
    const request = store.createDeckSwitchRequest({
      runtimeSessionId: session.sessionId,
      currentDeckId: 'deck-a',
      requestedDeckId: 'deck-b',
    });

    const winner = store.transitionDeckSwitchRequestStatus(
      request.requestId,
      'pending',
      'approved',
    );
    const loser = store.transitionDeckSwitchRequestStatus(
      request.requestId,
      'pending',
      'declined',
    );

    expect(winner?.status).toBe('approved');
    expect(winner?.resolvedAt).not.toBeNull();
    expect(loser).toBeNull();
    expect(store.getDeckSwitchRequest(request.requestId)?.status).toBe('approved');
  });

  it('consumes an approved request exactly once', () => {
    const db = new Database(':memory:');
    const store = new TrustedSessionStore(db);
    const session = store.createRuntimeSession({ deckId: 'deck-a' });
    const request = store.createDeckSwitchRequest({
      runtimeSessionId: session.sessionId,
      currentDeckId: 'deck-a',
      requestedDeckId: 'deck-b',
    });

    expect(
      store.transitionDeckSwitchRequestStatus(request.requestId, 'pending', 'approved')
        ?.status,
    ).toBe('approved');
    expect(
      store.transitionDeckSwitchRequestStatus(request.requestId, 'approved', 'consumed')
        ?.status,
    ).toBe('consumed');
    expect(
      store.transitionDeckSwitchRequestStatus(request.requestId, 'approved', 'consumed'),
    ).toBeNull();
  });

  it('rejects illegal and repeated transitions', () => {
    const db = new Database(':memory:');
    const store = new TrustedSessionStore(db);
    const session = store.createRuntimeSession({ deckId: 'deck-a' });
    const request = store.createDeckSwitchRequest({
      runtimeSessionId: session.sessionId,
      currentDeckId: 'deck-a',
      requestedDeckId: 'deck-b',
    });

    expect(
      store.transitionDeckSwitchRequestStatus(request.requestId, 'pending', 'consumed'),
    ).toBeNull();
    expect(
      store.transitionDeckSwitchRequestStatus(request.requestId, 'approved', 'approved'),
    ).toBeNull();
    expect(store.transitionDeckSwitchRequestStatus('req_missing', 'pending', 'approved')).toBeNull();

    expect(
      store.transitionDeckSwitchRequestStatus(request.requestId, 'pending', 'declined')
        ?.status,
    ).toBe('declined');
    expect(
      store.transitionDeckSwitchRequestStatus(request.requestId, 'declined', 'approved'),
    ).toBeNull();
    expect(
      store.transitionDeckSwitchRequestStatus(request.requestId, 'pending', 'approved'),
    ).toBeNull();
    expect(store.getDeckSwitchRequest(request.requestId)?.status).toBe('declined');
  });

  it('expires requests and refuses to approve them afterwards', () => {
    const db = new Database(':memory:');
    const store = new TrustedSessionStore(db);
    const session = store.createRuntimeSession({ deckId: 'deck-a' });
    const request = store.createDeckSwitchRequest({
      runtimeSessionId: session.sessionId,
      currentDeckId: 'deck-a',
      requestedDeckId: 'deck-b',
      ttlMs: 1,
    });
    db.prepare('UPDATE deck_switch_requests SET expires_at = ? WHERE id = ?').run(
      '2000-01-01T00:00:00.000Z',
      request.requestId,
    );

    const read = store.getDeckSwitchRequest(request.requestId);
    expect(read?.status).toBe('expired');
    expect(
      store.transitionDeckSwitchRequestStatus(request.requestId, 'pending', 'approved'),
    ).toBeNull();
    expect(
      store.transitionDeckSwitchRequestStatus(request.requestId, 'expired', 'approved'),
    ).toBeNull();
    expect(store.listPendingDeckSwitchRequests()).toHaveLength(0);
  });

  it('sweeps expired pendings via expireDeckSwitchRequests', () => {
    const db = new Database(':memory:');
    const store = new TrustedSessionStore(db);
    const session = store.createRuntimeSession({ deckId: 'deck-a' });
    const request = store.createDeckSwitchRequest({
      runtimeSessionId: session.sessionId,
      currentDeckId: 'deck-a',
      requestedDeckId: 'deck-b',
    });
    db.prepare('UPDATE deck_switch_requests SET expires_at = ? WHERE id = ?').run(
      '2000-01-01T00:00:00.000Z',
      request.requestId,
    );

    expect(store.expireDeckSwitchRequests()).toBe(1);
    expect(store.expireDeckSwitchRequests()).toBe(0);
    expect(store.getDeckSwitchRequest(request.requestId)?.status).toBe('expired');
  });

  it('lists pending requests, optionally scoped to a session', () => {
    const db = new Database(':memory:');
    const store = new TrustedSessionStore(db);
    const first = store.createRuntimeSession({ deckId: 'deck-a' });
    const second = store.createRuntimeSession({ deckId: 'deck-a' });

    const pending = store.createDeckSwitchRequest({
      runtimeSessionId: first.sessionId,
      currentDeckId: 'deck-a',
      requestedDeckId: 'deck-b',
    });
    const declined = store.createDeckSwitchRequest({
      runtimeSessionId: second.sessionId,
      currentDeckId: 'deck-a',
      requestedDeckId: 'deck-b',
    });
    store.transitionDeckSwitchRequestStatus(declined.requestId, 'pending', 'declined');

    expect(store.listPendingDeckSwitchRequests().map((r) => r.requestId)).toEqual([
      pending.requestId,
    ]);
    expect(store.listPendingDeckSwitchRequests(first.sessionId)).toHaveLength(1);
    expect(store.listPendingDeckSwitchRequests(second.sessionId)).toHaveLength(0);
  });

  it('exposes only opaque id plus lifecycle fields in the client summary', () => {
    const db = new Database(':memory:');
    const store = new TrustedSessionStore(db);
    const session = store.createRuntimeSession({ deckId: 'deck-a' });
    const request = store.createDeckSwitchRequest({
      runtimeSessionId: session.sessionId,
      currentDeckId: 'deck-a',
      requestedDeckId: 'deck-b',
      workspaceRoot: '/work/ws',
    });

    const summary = toDeckSwitchRequestSummary(request);
    expect(summary).toEqual({
      requestId: request.requestId,
      status: 'pending',
      createdAt: request.createdAt,
      expiresAt: request.expiresAt,
    });
    expect('requestedDeckId' in summary).toBe(false);
    expect('workspaceRoot' in summary).toBe(false);
    expect(store.getDeckSwitchRequestSummary(request.requestId)).toEqual(summary);
    expect(store.getDeckSwitchRequestSummary('req_missing')).toBeNull();
  });
});

describe('TrustedSessionStore session deck overrides (NOT-634)', () => {
  const deckExists = () => true;

  function approve(
    store: TrustedSessionStore,
    session: { sessionId: string; deckId: string },
    requestedDeckId: string,
    decision: 'session' | 'workspace-default' | 'decline',
    /** `null`: the request carried no workspace. */
    workspaceRoot: string | null = '/work/ws',
  ) {
    const request = store.createDeckSwitchRequest({
      runtimeSessionId: session.sessionId,
      mcpSessionId: store.getRuntimeSessionRow(session.sessionId)?.mcp_session_id ?? undefined,
      currentDeckId: session.deckId,
      requestedDeckId,
      ...(workspaceRoot ? { workspaceRoot } : {}),
    });
    return store.applyDeckSwitchResolution(request.requestId, session.sessionId, decision, {
      deckExists,
      writeWorkspaceAssignment: () => {},
    });
  }

  it('records a session approval durably, independent of runtime-session lifetime', () => {
    const db = new Database(':memory:');
    const store = new TrustedSessionStore(db);
    const session = store.createRuntimeSession({ deckId: 'deck-a', mcpSessionId: 'mcp-1' });
    expect(approve(store, session, 'deck-b', 'session').outcome).toBe('resolved');

    expect(store.findSessionDeckOverride('mcp-1')).toMatchObject({
      originMcpSessionId: 'mcp-1',
      deckId: 'deck-b',
      grantId: null,
    });
    expect(store.isRuntimeSessionOnSessionDeckOverride(session.sessionId)).toBe(true);

    store.revokeRuntimeSession(session.sessionId);
    store.expireStaleSessions();
    // A fresh store instance on the same database (daemon restart).
    expect(new TrustedSessionStore(db).findSessionDeckOverride('mcp-1')?.deckId).toBe('deck-b');
  });

  it('keeps flat aliases so any recovered id resolves to the original lineage', () => {
    const store = new TrustedSessionStore(new Database(':memory:'));
    const first = store.createRuntimeSession({ deckId: 'deck-a', mcpSessionId: 'mcp-1' });
    approve(store, first, 'deck-b', 'session');

    store.recordSessionDeckOverrideAlias('mcp-2', 'mcp-1');
    store.recordSessionDeckOverrideAlias('mcp-3', 'mcp-2');
    expect(store.resolveSessionDeckOverrideOrigin('mcp-3')).toBe('mcp-1');
    expect(store.findSessionDeckOverride('mcp-3')?.deckId).toBe('deck-b');

    // A switch approved on a recovered id updates the original lineage.
    const recovered = store.createRuntimeSession({ deckId: 'deck-b', mcpSessionId: 'mcp-3' });
    approve(store, recovered, 'deck-c', 'session');
    expect(store.findSessionDeckOverride('mcp-1')?.deckId).toBe('deck-c');
    expect(store.findSessionDeckOverride('mcp-2')?.deckId).toBe('deck-c');
  });

  it('decline leaves the override; workspace-default clears it', () => {
    const store = new TrustedSessionStore(new Database(':memory:'));
    const session = store.createRuntimeSession({ deckId: 'deck-a', mcpSessionId: 'mcp-1' });
    approve(store, session, 'deck-b', 'session');
    expect(approve(store, { ...session, deckId: 'deck-b' }, 'deck-c', 'decline').outcome).toBe('declined');
    expect(store.findSessionDeckOverride('mcp-1')?.deckId).toBe('deck-b');

    expect(approve(store, { ...session, deckId: 'deck-b' }, 'deck-c', 'workspace-default').outcome).toBe(
      'resolved',
    );
    expect(store.findSessionDeckOverride('mcp-1')).toBeNull();
    expect(store.isRuntimeSessionOnSessionDeckOverride(session.sessionId)).toBe(false);
  });

  it('keeps sessions isolated and records the owning grant', () => {
    const store = new TrustedSessionStore(new Database(':memory:'));
    const local = store.createRuntimeSession({ deckId: 'deck-a', mcpSessionId: 'mcp-local' });
    const granted = store.createRuntimeSession({
      deckId: 'deck-a',
      mcpSessionId: 'mcp-grant',
      grantId: 'grant-1',
    });
    approve(store, local, 'deck-b', 'session');
    approve(store, granted, 'deck-c', 'session');
    expect(store.findSessionDeckOverride('mcp-local')).toMatchObject({ deckId: 'deck-b', grantId: null });
    expect(store.findSessionDeckOverride('mcp-grant')).toMatchObject({
      deckId: 'deck-c',
      grantId: 'grant-1',
    });
    expect(store.findSessionDeckOverride('mcp-unknown')).toBeNull();
  });

  /** Simulate a database written by a version without durable overrides. */
  function downgradeToPreOverrideSchema(db: Database.Database): void {
    db.exec(`DROP TABLE session_deck_overrides; DROP TABLE session_deck_override_aliases;`);
  }

  it('migrates a session switch approved before durable overrides existed (no workspace: provably session scope)', () => {
    const db = new Database(':memory:');
    const store = new TrustedSessionStore(db);
    const session = store.createRuntimeSession({ deckId: 'deck-a', mcpSessionId: 'mcp-old' });
    approve(store, session, 'deck-b', 'session', null);
    const granted = store.createRuntimeSession({
      deckId: 'deck-a',
      mcpSessionId: 'mcp-old-grant',
      grantId: 'grant-1',
    });
    approve(store, granted, 'deck-c', 'session', null);
    // A session whose latest approval moved it off and back is not on the
    // approved deck any more: not migrated.
    const movedOn = store.createRuntimeSession({ deckId: 'deck-a', mcpSessionId: 'mcp-moved' });
    approve(store, movedOn, 'deck-b', 'session', null);
    store.revokeRuntimeSession(session.sessionId);
    store.revokeRuntimeSession(movedOn.sessionId);
    store.createRuntimeSession({ deckId: 'deck-a', mcpSessionId: 'mcp-moved' });
    downgradeToPreOverrideSchema(db);

    // Upgrade + restart: a fresh store on the same database.
    const upgraded = new TrustedSessionStore(db);
    expect(upgraded.findSessionDeckOverride('mcp-old')).toMatchObject({ deckId: 'deck-b', grantId: null });
    expect(upgraded.findSessionDeckOverride('mcp-old-grant')).toMatchObject({
      deckId: 'deck-c',
      grantId: 'grant-1',
    });
    expect(upgraded.findSessionDeckOverride('mcp-moved')).toBeNull();

    // The migration runs once: a later workspace-default approval clears
    // the override and a further restart does not resurrect it.
    const live = upgraded.createRuntimeSession({ deckId: 'deck-b', mcpSessionId: 'mcp-old' });
    approve(upgraded, live, 'deck-d', 'workspace-default');
    expect(new TrustedSessionStore(db).findSessionDeckOverride('mcp-old')).toBeNull();
  });

  describe('legacy approvals that carried a workspace (scope not recorded)', () => {
    /**
     * Pre-upgrade history: one session approved "This session only", one
     * approved "workspace default", both from a request carrying a
     * workspace. The folder pin is then set to `pinAfter` (or removed)
     * before the upgrade. The migration must not infer the past scope from
     * today's pin: neither row becomes a durable override, whatever the pin.
     */
    function legacyHistory(pinAfter: string | null): Database.Database {
      const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'not634-backfill-'));
      try {
        const db = new Database(':memory:');
        const store = new TrustedSessionStore(db);
        const sessionOnly = store.createRuntimeSession({ deckId: 'deck-a', mcpSessionId: 'mcp-session-only' });
        approve(store, sessionOnly, 'deck-b', 'session', workspace);
        const wsDefault = store.createRuntimeSession({ deckId: 'deck-a', mcpSessionId: 'mcp-ws-default' });
        approve(store, wsDefault, 'deck-b', 'workspace-default', workspace);
        if (pinAfter) {
          fs.mkdirSync(path.join(workspace, '.agent-deck'), { recursive: true });
          fs.writeFileSync(
            path.join(workspace, '.agent-deck', 'use.json'),
            JSON.stringify({ version: 3, deckId: pinAfter, deckName: pinAfter }),
          );
        }
        downgradeToPreOverrideSchema(db);
        // Upgrade + restart while the pin is in its later state.
        new TrustedSessionStore(db);
        return db;
      } finally {
        fs.rmSync(workspace, { recursive: true, force: true });
      }
    }

    it.each([
      ['later pinned to the approved deck', 'deck-b'],
      ['later pinned to another deck', 'deck-z'],
      ['pin later removed', null],
    ])('%s: neither the session-only nor the workspace-default approval is migrated', (_label, pinAfter) => {
      const store = new TrustedSessionStore(legacyHistory(pinAfter));
      expect(store.findSessionDeckOverride('mcp-session-only')).toBeNull();
      expect(store.findSessionDeckOverride('mcp-ws-default')).toBeNull();
    });
  });

  describe('standing deck-admin (NOT-703)', () => {
    it('survives lease expiry across touch and the expiry sweeper', () => {
      const db = new Database(':memory:');
      const store = new TrustedSessionStore(db);
      const session = store.createRuntimeSession({ deckId: 'deck-1' });
      expect(store.isSessionStandingAdmin(session.sessionId)).toBe(false);

      const standing = store.markSessionStandingAdmin(session.sessionId);
      expect(standing?.mode).toBe('agent-admin');
      expect(store.isSessionStandingAdmin(session.sessionId)).toBe(true);
      expect(store.markSessionStandingAdmin('ses_missing')).toBeNull();

      // Lapse the admin lease: a touch must not demote a standing session.
      db.prepare('UPDATE runtime_sessions SET admin_expires_at = ? WHERE id = ?').run(
        '2000-01-01T00:00:00.000Z',
        session.sessionId,
      );
      const touched = store.touchRuntimeSession(session.sessionId);
      expect(touched?.mode).toBe('agent-admin');
      expect(store.isSessionStandingAdmin(session.sessionId)).toBe(true);

      // Lapse again: the expiry sweeper must not demote it either.
      db.prepare('UPDATE runtime_sessions SET admin_expires_at = ? WHERE id = ?').run(
        '2000-01-01T00:00:00.000Z',
        session.sessionId,
      );
      store.expireStaleSessions();
      expect(store.getRuntimeSessionRow(session.sessionId)?.mode).toBe('agent-admin');
      expect(store.isSessionStandingAdmin(session.sessionId)).toBe(true);

      // Control: an ordinary elevation still lapses under the sweeper.
      const plain = store.createRuntimeSession({ deckId: 'deck-1' });
      store.elevateSessionToAdmin(plain.sessionId);
      db.prepare('UPDATE runtime_sessions SET admin_expires_at = ? WHERE id = ?').run(
        '2000-01-01T00:00:00.000Z',
        plain.sessionId,
      );
      store.expireStaleSessions();
      expect(store.getRuntimeSessionRow(plain.sessionId)?.mode).toBe('normal');
    });

    it('downgrade (exit_admin_mode) clears standing admin for the rest of the session', () => {
      const db = new Database(':memory:');
      const store = new TrustedSessionStore(db);
      const session = store.createRuntimeSession({ deckId: 'deck-1' });
      store.markSessionStandingAdmin(session.sessionId);
      expect(store.isSessionStandingAdmin(session.sessionId)).toBe(true);

      const downgraded = store.downgradeSessionToNormal(session.sessionId);
      expect(downgraded?.mode).toBe('normal');
      expect(store.isSessionStandingAdmin(session.sessionId)).toBe(false);

      const touched = store.touchRuntimeSession(session.sessionId);
      expect(touched?.mode).toBe('normal');
      expect(store.isSessionStandingAdmin(session.sessionId)).toBe(false);

      const row = db
        .prepare('SELECT standing_admin FROM runtime_sessions WHERE id = ?')
        .get(session.sessionId) as { standing_admin: number };
      expect(row.standing_admin).toBe(0);
    });

    it('migrates the standing_admin column onto a pre-existing database without it', () => {
      const db = new Database(':memory:');
      db.exec(`
        CREATE TABLE runtime_sessions (
          id TEXT PRIMARY KEY,
          mcp_session_id TEXT,
          deck_id TEXT NOT NULL,
          mode TEXT NOT NULL CHECK (mode IN ('normal', 'agent-admin')),
          last_seen_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          admin_expires_at TEXT,
          revoked_at TEXT,
          grant_id TEXT,
          execution_workspace TEXT
        );
      `);
      db.prepare(
        `INSERT INTO runtime_sessions
         (id, mcp_session_id, deck_id, mode, last_seen_at, expires_at, admin_expires_at, revoked_at, grant_id, execution_workspace)
         VALUES ('ses_legacy', 'mcp-legacy', 'deck-1', 'normal', ?, ?, NULL, NULL, NULL, NULL)`,
      ).run(new Date().toISOString(), new Date(Date.now() + 3600_000).toISOString());

      const store = new TrustedSessionStore(db);

      const cols = db.pragma('table_info(runtime_sessions)') as Array<{
        name: string;
        dflt_value: string | null;
      }>;
      expect(cols.some((col) => col.name === 'standing_admin')).toBe(true);
      // Pre-existing rows default to non-standing and stay readable.
      expect(store.isSessionStandingAdmin('ses_legacy')).toBe(false);
      expect(store.getRuntimeSessionRow('ses_legacy')?.deck_id).toBe('deck-1');
      expect(store.touchRuntimeSession('ses_legacy')?.mode).toBe('normal');
      // Idempotent: a second open does not fail or duplicate the column.
      new TrustedSessionStore(db);
      const reopened = db.pragma('table_info(runtime_sessions)') as Array<{ name: string }>;
      expect(reopened.filter((col) => col.name === 'standing_admin')).toHaveLength(1);
    });
  });

  it('reports the principal owning an id lineage (override, runtime row, or unknown)', () => {
    const store = new TrustedSessionStore(new Database(':memory:'));
    store.createRuntimeSession({ deckId: 'deck-a', mcpSessionId: 'mcp-local' });
    const granted = store.createRuntimeSession({
      deckId: 'deck-a',
      mcpSessionId: 'mcp-grant',
      grantId: 'grant-1',
    });
    approve(store, granted, 'deck-b', 'session');
    expect(store.findSessionDeckLineagePrincipal('mcp-local')).toEqual({ grantId: null });
    expect(store.findSessionDeckLineagePrincipal('mcp-grant')).toEqual({ grantId: 'grant-1' });
    expect(store.findSessionDeckLineagePrincipal('mcp-unknown')).toBeUndefined();
  });
});
