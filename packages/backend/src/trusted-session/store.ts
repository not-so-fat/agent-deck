import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  ADMIN_CHALLENGE_TTL_MS,
  ADMIN_MODE_LEASE_MS,
  DASHBOARD_SESSION_LEASE_MS,
  RUNTIME_SESSION_LEASE_MS,
  ensureGitExcluded,
  prefixTrustedId,
  writePerFolderMcpEntries,
  type AgentSessionMode,
  type DeckSwitchDecision,
  type RuntimeSession,
} from '@agent-deck/shared';
import type Database from 'better-sqlite3';

import { readAdminSecretSync } from './admin-secret';

export type RuntimeSessionRow = {
  id: string;
  mcp_session_id: string | null;
  deck_id: string;
  mode: AgentSessionMode;
  last_seen_at: string;
  expires_at: string;
  admin_expires_at: string | null;
  revoked_at: string | null;
  /** NOT-318: owning remote grant, if the session was opened by a bearer grant. */
  grant_id: string | null;
};

/** NOT-634: durable approved "This session only" deck for one MCP session lineage. */
export type SessionDeckOverride = {
  originMcpSessionId: string;
  deckId: string;
  grantId: string | null;
  approvedAt: string;
};

export type AdminChallengeRow = {
  id: string;
  runtime_session_id: string;
  consumed_at: string | null;
  expires_at: string;
  created_at: string;
};

export type DashboardSessionRow = {
  token_hash: string;
  created_at: string;
  last_seen_at: string;
  expires_at: string;
  absolute_expires_at: string | null;
};

/** Default validity of a deck-switch request (NOT-205). */
export const DECK_SWITCH_REQUEST_TTL_MS = 30 * 60 * 1000;

export type DeckSwitchRequestStatus = 'pending' | 'approved' | 'declined' | 'expired' | 'consumed';

export type DeckSwitchRequestRow = {
  id: string;
  runtime_session_id: string;
  mcp_session_id: string | null;
  current_deck_id: string;
  requested_deck_id: string;
  workspace_root: string | null;
  status: DeckSwitchRequestStatus;
  created_at: string;
  expires_at: string;
  resolved_at: string | null;
};

/**
 * Server-side deck-switch request (NOT-205).
 * The requested deck id and workspace root stay server-side; client-facing
 * readers get {@link DeckSwitchRequestSummary} instead.
 */
export type DeckSwitchRequest = {
  requestId: string;
  runtimeSessionId: string;
  mcpSessionId?: string;
  currentDeckId: string;
  requestedDeckId: string;
  workspaceRoot?: string;
  status: DeckSwitchRequestStatus;
  createdAt: string;
  expiresAt: string;
  resolvedAt: string | null;
};

/**
 * Display-safe client view of a deck-switch request: opaque request id plus
 * lifecycle fields only. Never carries the requested deck id or workspace
 * root, so a pending/declined request exposes nothing of the target deck.
 */
export type DeckSwitchRequestSummary = {
  requestId: string;
  status: DeckSwitchRequestStatus;
  createdAt: string;
  expiresAt: string;
};

const DECK_SWITCH_STATUS_TRANSITIONS: Record<DeckSwitchRequestStatus, DeckSwitchRequestStatus[]> = {
  pending: ['approved', 'declined', 'expired'],
  approved: ['consumed'],
  declined: [],
  expired: [],
  consumed: [],
};

/** Result of the atomic approval commit (NOT-207). */
export type DeckSwitchResolutionOutcome =
  | { outcome: 'not-found' }
  | { outcome: 'unauthorized' }
  | { outcome: 'expired'; request: DeckSwitchRequest }
  | { outcome: 'already-resolved'; request: DeckSwitchRequest }
  | { outcome: 'declined'; request: DeckSwitchRequest }
  | { outcome: 'resolved'; request: DeckSwitchRequest; workspaceRoot?: string }
  | { outcome: 'target-missing' }
  | { outcome: 'session-invalid' }
  | { outcome: 'workspace-required' }
  | { outcome: 'assignment-failed'; error: string }
  /** NOT-318: requested deck sits outside the session grant's allowlist. */
  | { outcome: 'out-of-scope'; request: DeckSwitchRequest };

/**
 * Sentinel that aborts the approval transaction when the requesting session
 * vanishes mid-commit, so the status transition and session rebind roll back
 * together (the already-written assignment file is compensated by restore).
 */
class DeckSwitchCommitFailed extends Error {
  constructor(public readonly outcome: 'session-invalid') {
    super(`deck-switch commit failed: ${outcome}`);
    this.name = 'DeckSwitchCommitFailed';
  }
}

/**
 * Workspace-default assignment writer seam (NOT-207).
 *
 * Preferred injection point is {@link TrustedSessionStoreOptions}; the
 * per-call `deps` override on {@link TrustedSessionStore.applyDeckSwitchResolution}
 * is kept for backwards compatibility. Custom writers own their side effects:
 * snapshot/restore compensation below only applies to the default file writer.
 */
export type WorkspaceAssignmentWriter = (
  workspaceRoot: string,
  deckId: string,
  nowIso: string,
) => void;

export type TrustedSessionStoreOptions = {
  workspaceAssignmentWriter?: WorkspaceAssignmentWriter;
  deckExists?: (deckId: string) => boolean;
  now?: () => Date;
};

/** Default validity of a deck-assignment request (NOT-597, same as switch). */
export const DECK_ASSIGNMENT_REQUEST_TTL_MS = 30 * 60 * 1000;

export type DeckAssignmentRequestStatus = 'pending' | 'approved' | 'declined' | 'expired' | 'consumed';

export type DeckAssignmentRequestRow = {
  id: string;
  mcp_session_id: string;
  workspace_root: string;
  reason: string | null;
  status: DeckAssignmentRequestStatus;
  created_at: string;
  expires_at: string;
  resolved_at: string | null;
  runtime_session_id: string | null;
  deck_id: string | null;
  decision: string | null;
};

/**
 * NOT-597: human-approved assignment for an unassigned (headerless) folder.
 * The agent supplies only the folder (`workspaceRoot`, displayed in full
 * to the approver) and an optional free-text reason. The deck is chosen
 * by the human at resolve time — creation never carries a deck.
 */
export type DeckAssignmentRequest = {
  requestId: string;
  mcpSessionId: string;
  workspaceRoot: string;
  reason?: string;
  status: DeckAssignmentRequestStatus;
  createdAt: string;
  expiresAt: string;
  resolvedAt: string | null;
  runtimeSessionId?: string;
  deckId?: string;
  decision?: string;
};

/** Result of the atomic assignment approval commit (NOT-597). */
export type DeckAssignmentResolutionOutcome =
  | { outcome: 'not-found' }
  | { outcome: 'expired'; request: DeckAssignmentRequest }
  | { outcome: 'already-resolved'; request: DeckAssignmentRequest }
  | { outcome: 'declined'; request: DeckAssignmentRequest }
  | {
      outcome: 'resolved';
      request: DeckAssignmentRequest;
      runtimeSessionId: string;
      deckId: string;
      workspaceRoot: string;
      decision: 'session' | 'workspace-default';
    }
  | { outcome: 'target-missing' }
  | { outcome: 'workspace-invalid'; error: string }
  | { outcome: 'assignment-failed'; error: string };

function useJsonPath(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.agent-deck', 'use.json');
}

/** Best-effort read of the raw `use.json` bytes (null when absent). */
function readRawUseJson(workspaceRoot: string): string | null {
  try {
    return fs.readFileSync(useJsonPath(workspaceRoot), 'utf8');
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return null;
    }
    throw error;
  }
}

/** Restore `use.json` to previously snapshotted bytes (null deletes it). */
function restoreRawUseJson(workspaceRoot: string, raw: string | null): void {
  const filePath = useJsonPath(workspaceRoot);
  if (raw === null) {
    try {
      fs.rmSync(filePath);
    } catch {
      // Already absent; nothing to restore.
    }
    return;
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, raw.endsWith('\n') ? raw : `${raw}\n`, 'utf8');
}

const DASHBOARD_SESSION_TOUCH_INTERVAL_MS = 60 * 1000;

function hashSecret(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

export function hashDashboardSessionToken(token: string): string {
  return hashSecret(token);
}

/**
 * NOT-205: project a request to its display-safe client view.
 * Only the opaque request id plus lifecycle fields are exposed; the
 * requested deck id, session identity, and workspace root stay server-side.
 */
export function toDeckSwitchRequestSummary(request: DeckSwitchRequest): DeckSwitchRequestSummary {
  return {
    requestId: request.requestId,
    status: request.status,
    createdAt: request.createdAt,
    expiresAt: request.expiresAt,
  };
}

/** Default validity of a credential-run approval (single-use, 10 minutes). */
export const CREDENTIAL_RUN_REQUEST_TTL_MS = 10 * 60 * 1000;

export type CredentialRunRequestStatus = 'pending' | 'approved' | 'declined' | 'expired' | 'consumed';

/**
 * Exact approval binding: the argv spawned, the credential ids resolved, the
 * env alias map (null when the default envName mapping applies), and the
 * resolved cwd (null for the session workspace default).
 */
export type CredentialRunBinding = {
  argv: string[];
  credentials: string[];
  env: Record<string, string> | null;
  cwd: string | null;
};

export type CredentialRunRequestRow = {
  id: string;
  runtime_session_id: string;
  mcp_session_id: string | null;
  deck_id: string;
  binding_json: string;
  timeout_sec: number;
  status: CredentialRunRequestStatus;
  created_at: string;
  expires_at: string;
  resolved_at: string | null;
  /** Persisted execution outcome (null until the run finishes). */
  exit_code: number | null;
  /** 1 when the child was killed at the timeout, 0 when it exited, null until finished. */
  timed_out: number | null;
  finished_at: string | null;
};

/**
 * Server-side credential-run approval request. The binding stays server-side
 * until approval; agent-facing readers get status only, the dashboard owner
 * sees the full binding to decide. The execution outcome (exit code, timeout,
 * finish time) is persisted on completion — never secret values.
 */
export type CredentialRunRequest = {
  requestId: string;
  runtimeSessionId: string;
  mcpSessionId?: string;
  deckId: string;
  binding: CredentialRunBinding;
  timeoutSec: number;
  status: CredentialRunRequestStatus;
  createdAt: string;
  expiresAt: string;
  resolvedAt: string | null;
  exitCode: number | null;
  timedOut: boolean | null;
  finishedAt: string | null;
};

export type CredentialRunResolutionOutcome =
  | { outcome: 'not-found' }
  | { outcome: 'unauthorized' }
  | { outcome: 'expired'; request: CredentialRunRequest }
  | { outcome: 'already-resolved'; request: CredentialRunRequest }
  | { outcome: 'declined'; request: CredentialRunRequest }
  | { outcome: 'approved'; request: CredentialRunRequest };

/**
 * Canonical binding form: env alias keys sorted so two calls
 * approve/execute against each other regardless of key order, while any
 * value change (argv, ids, alias, cwd) is a different binding. Credential
 * ids stay in listed order: default env assignment follows that order, so
 * sorting them would let a reordered retry execute under the same approval
 * with a different secret behind a colliding envName.
 */
export function canonicalCredentialRunBinding(input: {
  argv: string[];
  credentials: string[];
  env?: Record<string, string>;
  cwd?: string;
}): CredentialRunBinding {
  const env = input.env
    ? Object.fromEntries(Object.entries(input.env).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
    : null;
  return {
    argv: [...input.argv],
    credentials: [...input.credentials],
    env,
    cwd: input.cwd ?? null,
  };
}

function nowIso(): string {
  return new Date().toISOString();
}

function addMs(iso: string, ms: number): string {
  return new Date(Date.parse(iso) + ms).toISOString();
}

export class TrustedSessionStore {
  constructor(
    private readonly db: Database.Database,
    private readonly options?: TrustedSessionStoreOptions,
  ) {
    this.ensureTables();
  }

  /**
   * Default workspace-default assignment write (NOT-207): the v3 `use.json`
   * at the request's workspaceRoot. Preserves the existing `mcpUrl`, if any.
   * Never touches `deck_workspaces` — that registry only records which
   * folders receive stub syncs for a deck; the assignment file is the source
   * of truth launchers and the CLI read for the folder's default deck.
   */
  private writeWorkspaceAssignmentFile(workspaceRoot: string, deckId: string): void {
    const deck = this.db.prepare(`SELECT id, name FROM decks WHERE id = ?`).get(deckId) as
      | { id: string; name: string }
      | undefined;
    if (!deck) {
      throw new Error(`deck not found: ${deckId}`);
    }
    let mcpUrl: string | undefined;
    try {
      const raw = readRawUseJson(workspaceRoot);
      if (raw) {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (typeof parsed.mcpUrl === 'string' && parsed.mcpUrl.length > 0) {
          mcpUrl = parsed.mcpUrl;
        }
      }
    } catch {
      // Unreadable or corrupt manifest; overwrite it below.
    }
    const next: Record<string, unknown> = {
      version: 3,
      deckId: deck.id,
      deckName: deck.name,
      ...(mcpUrl ? { mcpUrl } : {}),
    };
    const dir = path.join(workspaceRoot, '.agent-deck');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(useJsonPath(workspaceRoot), `${JSON.stringify(next, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o644,
    });
    ensureGitExcluded(workspaceRoot);
  }

  /**
   * Approval-path session rebind: move the requesting session to the new deck
   * and renew its lease. Unlike {@link setRuntimeSessionDeck} (agent-initiated,
   * agent-admin-gated), approval acts as the human, so no mode check applies;
   * the session must still be live. Returns false when the row is gone,
   * revoked, or expired.
   */
  private rebindRuntimeSessionDeck(
    sessionId: string,
    deckId: string,
    now: string,
  ): boolean {
    const changed = this.db
      .prepare(
        `UPDATE runtime_sessions
         SET deck_id = ?, last_seen_at = ?, expires_at = ?
         WHERE id = ? AND revoked_at IS NULL AND expires_at > ?`,
      )
      .run(deckId, now, addMs(now, RUNTIME_SESSION_LEASE_MS), sessionId, now);
    return changed.changes > 0;
  }

  private ensureTables(): void {
    this.maybeShedGrantSchema();
    // NOT-634: a database opened by an earlier version has no durable
    // session-deck override table yet; its approved switches are migrated
    // from historical session data once, right after the table is created.
    const needsSessionDeckOverrideBackfill = !this.db
      .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_deck_overrides'`)
      .get();
    // NOT-107: shed legacy issuer tables (created by the deleted SQLite store).
    this.db.exec(`
      DROP TABLE IF EXISTS ea_audit_events;
      DROP TABLE IF EXISTS ea_authorities;
      DROP TABLE IF EXISTS ea_enrollments;
    `);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS runtime_sessions (
        id TEXT PRIMARY KEY,
        mcp_session_id TEXT,
        deck_id TEXT NOT NULL,
        mode TEXT NOT NULL CHECK (mode IN ('normal', 'agent-admin')),
        last_seen_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        admin_expires_at TEXT,
        revoked_at TEXT,
        standing_admin INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS admin_challenges (
        id TEXT PRIMARY KEY,
        runtime_session_id TEXT NOT NULL,
        consumed_at TEXT,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (runtime_session_id) REFERENCES runtime_sessions (id)
      );

      CREATE TABLE IF NOT EXISTS dashboard_nonces (
        nonce TEXT PRIMARY KEY,
        expires_at TEXT NOT NULL,
        consumed_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS dashboard_sessions (
        token_hash TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        absolute_expires_at TEXT
      );

      CREATE INDEX IF NOT EXISTS dashboard_sessions_expiry_idx
        ON dashboard_sessions (expires_at);

      CREATE TABLE IF NOT EXISTS deck_switch_requests (
        id TEXT PRIMARY KEY,
        runtime_session_id TEXT NOT NULL,
        mcp_session_id TEXT,
        current_deck_id TEXT NOT NULL,
        requested_deck_id TEXT NOT NULL,
        workspace_root TEXT,
        status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'declined', 'expired', 'consumed')),
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        resolved_at TEXT
      );

      CREATE INDEX IF NOT EXISTS deck_switch_requests_pending_idx
        ON deck_switch_requests (runtime_session_id, requested_deck_id, status, expires_at);

      CREATE TABLE IF NOT EXISTS deck_assignment_requests (
        id TEXT PRIMARY KEY,
        mcp_session_id TEXT NOT NULL,
        workspace_root TEXT NOT NULL,
        reason TEXT,
        status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'declined', 'expired', 'consumed')),
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        resolved_at TEXT,
        runtime_session_id TEXT,
        deck_id TEXT,
        decision TEXT
      );

      CREATE INDEX IF NOT EXISTS deck_assignment_requests_pending_idx
        ON deck_assignment_requests (mcp_session_id, status, expires_at);

      CREATE TABLE IF NOT EXISTS credential_run_requests (
        id TEXT PRIMARY KEY,
        runtime_session_id TEXT NOT NULL,
        mcp_session_id TEXT,
        deck_id TEXT NOT NULL,
        binding_json TEXT NOT NULL,
        timeout_sec INTEGER NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'declined', 'expired', 'consumed')),
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        resolved_at TEXT,
        exit_code INTEGER,
        timed_out INTEGER,
        finished_at TEXT
      );

      CREATE INDEX IF NOT EXISTS credential_run_requests_session_idx
        ON credential_run_requests (runtime_session_id, status, expires_at);

      CREATE TABLE IF NOT EXISTS session_deck_overrides (
        origin_mcp_session_id TEXT PRIMARY KEY,
        deck_id TEXT NOT NULL,
        grant_id TEXT,
        approved_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS session_deck_override_aliases (
        mcp_session_id TEXT PRIMARY KEY,
        origin_mcp_session_id TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
    this.ensureGrantColumn();
    this.ensureStandingAdminColumn();
    this.ensureExecutionWorkspaceColumn();
    this.ensureDashboardAbsoluteExpiryColumn();
    this.ensureCredentialRunOutcomeColumns();
    if (needsSessionDeckOverrideBackfill) {
      this.backfillSessionDeckOverrides();
    }
  }

  /**
   * NOT-634: migrate "This session only" switches approved before durable
   * overrides existed. Earlier versions kept such a switch only on the
   * runtime-session row (`deck_id`, rebound at approval) and the consumed
   * `deck_switch_requests` row. For each MCP session id, the latest consumed
   * request is treated as an approved session deck when the id's latest
   * runtime row (expired or revoked alike — the lease is not the override)
   * still sits on that deck.
   *
   * Earlier versions did not record the approval's scope ("This session
   * only" vs "workspace default"), and the current folder pin says nothing
   * about which scope was approved in the past — a pin can be changed,
   * removed, or set to the same deck later. The only historical provenance
   * is the request itself: a workspace-default approval requires a
   * `workspace_root` on the request, so a consumed request without one is
   * provably session-scoped. Decision (NOT-634): migrate only those. A
   * request that carried a workspace is ambiguous and is never migrated —
   * whatever the folder pin says today — so it keeps resolving from header
   * → folder pin → default deck exactly as before the upgrade, and no
   * workspace-default approval is ever turned into a durable session
   * override. Runs once (when the table is first created), so later
   * workspace-default approvals that clear an override are never
   * resurrected from history. Reads and writes no workspace files.
   */
  private backfillSessionDeckOverrides(): void {
    const candidates = this.db
      .prepare(
        `SELECT r.mcp_session_id AS mcp_session_id, r.requested_deck_id AS deck_id,
                r.workspace_root AS workspace_root,
                COALESCE(r.resolved_at, r.created_at) AS approved_at
         FROM deck_switch_requests r
         WHERE r.status = 'consumed' AND r.mcp_session_id IS NOT NULL
           AND r.id = (
             SELECT r2.id FROM deck_switch_requests r2
             WHERE r2.mcp_session_id = r.mcp_session_id AND r2.status = 'consumed'
             ORDER BY COALESCE(r2.resolved_at, r2.created_at) DESC, r2.created_at DESC
             LIMIT 1
           )`,
      )
      .all() as Array<{
      mcp_session_id: string;
      deck_id: string;
      workspace_root: string | null;
      approved_at: string;
    }>;
    const insert = this.db.prepare(
      `INSERT OR IGNORE INTO session_deck_overrides
       (origin_mcp_session_id, deck_id, grant_id, approved_at) VALUES (?, ?, ?, ?)`,
    );
    for (const candidate of candidates) {
      const latest = this.db
        .prepare(
          `SELECT deck_id, grant_id FROM runtime_sessions
           WHERE mcp_session_id = ? ORDER BY last_seen_at DESC, rowid DESC LIMIT 1`,
        )
        .get(candidate.mcp_session_id) as { deck_id: string; grant_id: string | null } | undefined;
      if (!latest || latest.deck_id !== candidate.deck_id) {
        continue;
      }
      if (candidate.workspace_root?.trim()) {
        // Ambiguous scope (could have been a workspace-default approval).
        continue;
      }
      insert.run(candidate.mcp_session_id, candidate.deck_id, latest.grant_id, candidate.approved_at);
    }
  }

  /**
   * NOT-539: nullable launch-bound execution workspace on runtime sessions.
   * Written once at creation from the launcher metadata.
   */
  private ensureExecutionWorkspaceColumn(): void {
    const cols = this.db.pragma('table_info(runtime_sessions)') as Array<{ name: string }>;
    if (!cols.some((col) => col.name === 'execution_workspace')) {
      this.db.exec(`ALTER TABLE runtime_sessions ADD COLUMN execution_workspace TEXT`);
    }
  }

  private ensureDashboardAbsoluteExpiryColumn(): void {
    const cols = this.db.pragma('table_info(dashboard_sessions)') as Array<{ name: string }>;
    if (!cols.some((col) => col.name === 'absolute_expires_at')) {
      this.db.exec(`ALTER TABLE dashboard_sessions ADD COLUMN absolute_expires_at TEXT`);
    }
  }

  /**
   * Persisted execution outcome on credential-run requests. Added after
   * table creation so pre-existing databases migrate with plain ALTERs.
   */
  private ensureCredentialRunOutcomeColumns(): void {
    const cols = this.db.pragma('table_info(credential_run_requests)') as Array<{ name: string }>;
    const names = new Set(cols.map((col) => col.name));
    if (!names.has('exit_code')) {
      this.db.exec(`ALTER TABLE credential_run_requests ADD COLUMN exit_code INTEGER`);
    }
    if (!names.has('timed_out')) {
      this.db.exec(`ALTER TABLE credential_run_requests ADD COLUMN timed_out INTEGER`);
    }
    if (!names.has('finished_at')) {
      this.db.exec(`ALTER TABLE credential_run_requests ADD COLUMN finished_at TEXT`);
    }
  }

  /**
   * NOT-703: standing deck-admin flag on runtime sessions. Added after
   * table creation so pre-existing databases migrate with a plain ALTER;
   * existing rows default to 0 (no standing admin).
   */
  private ensureStandingAdminColumn(): void {
    const cols = this.db.pragma('table_info(runtime_sessions)') as Array<{
      name: string;
    }>;
    if (cols.some((col) => col.name === 'standing_admin')) {
      return;
    }
    this.db.exec(`ALTER TABLE runtime_sessions ADD COLUMN standing_admin INTEGER NOT NULL DEFAULT 0`);
  }

  /**
   * NOT-318: nullable owning-grant link on runtime sessions. Added after
   * table creation so pre-existing databases migrate with a plain ALTER.
   */
  private ensureGrantColumn(): void {
    const cols = this.db.pragma('table_info(runtime_sessions)') as Array<{
      name: string;
    }>;
    if (cols.some((col) => col.name === 'grant_id')) {
      return;
    }
    this.db.exec(`ALTER TABLE runtime_sessions ADD COLUMN grant_id TEXT`);
  }

  /**
   * NOT-108 PR2: drop grant ledger and rebuild runtime_sessions without
   * workspace_key_id / workspace_grant_id (same drop-and-recreate pattern as NOT-105).
   * Literals below are intentional — this is the only place that may still name the
   * legacy tables so upgrades can DROP them.
   */
  private maybeShedGrantSchema(): void {
    const cols = this.db.pragma('table_info(runtime_sessions)') as Array<{
      name: string;
    }>;
    const hasGrantColumn =
      cols.length > 0 && cols.some((col) => col.name === 'workspace_grant_id' || col.name === 'workspace_key_id');
    const grantsExist = (
      this.db.pragma('table_info(workspace_grants)') as Array<{ name: string }>
    ).length > 0;
    const keysExist = (
      this.db.pragma('table_info(workspace_keys)') as Array<{ name: string }>
    ).length > 0;

    if (!hasGrantColumn && !grantsExist && !keysExist) {
      return;
    }

    const foreignKeysEnabled =
      Number(this.db.pragma('foreign_keys', { simple: true })) === 1;
    if (foreignKeysEnabled) {
      this.db.pragma('foreign_keys = OFF');
    }
    try {
      this.db.exec(`
        DROP TABLE IF EXISTS admin_challenges;
        DROP TABLE IF EXISTS deck_switch_requests;
        DROP TABLE IF EXISTS runtime_sessions;
        DROP TABLE IF EXISTS workspace_grants;
        DROP TABLE IF EXISTS workspace_keys;
      `);
    } finally {
      if (foreignKeysEnabled) {
        this.db.pragma('foreign_keys = ON');
      }
    }
  }

  createRuntimeSession(input: {
    deckId: string;
    mcpSessionId?: string;
    /** NOT-318: owning remote grant, when opened by a bearer grant. */
    grantId?: string;
    /** NOT-539: launch-bound host workspace; immutable for the session lifetime. */
    executionWorkspace?: string;
  }): RuntimeSession {
    const id = prefixTrustedId('ses', randomUUID());
    const lastSeenAt = nowIso();
    const expiresAt = addMs(lastSeenAt, RUNTIME_SESSION_LEASE_MS);

    this.db
      .prepare(
        `INSERT INTO runtime_sessions
         (id, mcp_session_id, deck_id, mode, last_seen_at, expires_at, admin_expires_at, grant_id,
          execution_workspace)
         VALUES (?, ?, ?, 'normal', ?, ?, NULL, ?, ?)`,
      )
      .run(
        id,
        input.mcpSessionId ?? null,
        input.deckId,
        lastSeenAt,
        expiresAt,
        input.grantId ?? null,
        input.grantId ? null : (input.executionWorkspace ?? null),
      );

    return this.toRuntimeSession(this.getRuntimeSessionRow(id)!);
  }

  /**
   * Latest runtime row for an MCP transport id, including expired/revoked.
   * Used to keep transport→deck ownership immutable after the active lease ends.
   */
  findLatestRuntimeSessionByMcpSessionId(mcpSessionId: string): RuntimeSession | null {
    const row = this.db
      .prepare(
        `SELECT id, mcp_session_id, deck_id, mode,
                last_seen_at, expires_at, admin_expires_at, revoked_at, grant_id
         FROM runtime_sessions
         WHERE mcp_session_id = ?
         ORDER BY last_seen_at DESC
         LIMIT 1`,
      )
      .get(mcpSessionId) as RuntimeSessionRow | undefined;

    return row ? this.toRuntimeSession(row) : null;
  }

  findActiveRuntimeSessionByMcpSessionId(mcpSessionId: string): RuntimeSession | null {
    const now = nowIso();
    const row = this.db
      .prepare(
        `SELECT id, mcp_session_id, deck_id, mode,
                last_seen_at, expires_at, admin_expires_at, revoked_at, grant_id
         FROM runtime_sessions
         WHERE mcp_session_id = ?
           AND revoked_at IS NULL AND expires_at > ?
         ORDER BY last_seen_at DESC
         LIMIT 1`,
      )
      .get(mcpSessionId, now) as RuntimeSessionRow | undefined;

    return row ? this.toRuntimeSession(row) : null;
  }

  findActiveLaunchSessionForMcp(mcpSessionId: string, deckId: string): RuntimeSession | null {
    const now = nowIso();
    const row = this.db
      .prepare(
        `SELECT id, mcp_session_id, deck_id, mode,
                last_seen_at, expires_at, admin_expires_at, revoked_at, grant_id
         FROM runtime_sessions
         WHERE mcp_session_id = ? AND deck_id = ?
           AND revoked_at IS NULL AND expires_at > ?`,
      )
      .get(mcpSessionId, deckId, now) as RuntimeSessionRow | undefined;

    if (!row) {
      return null;
    }

    return this.touchRuntimeSession(row.id);
  }

  getRuntimeSessionModeByMcpSessionId(mcpSessionId: string): AgentSessionMode | null {
    return this.getRuntimeSessionModesByMcpSessionIds([mcpSessionId]).get(mcpSessionId) ?? null;
  }

  getRuntimeSessionModesByMcpSessionIds(mcpSessionIds: string[]): Map<string, AgentSessionMode> {
    const uniqueIds = [...new Set(mcpSessionIds.filter(Boolean))];
    if (uniqueIds.length === 0) {
      return new Map();
    }

    const now = nowIso();
    const placeholders = uniqueIds.map(() => '?').join(', ');
    const rows = this.db
      .prepare(
        `SELECT mcp_session_id, mode FROM runtime_sessions
         WHERE mcp_session_id IN (${placeholders}) AND revoked_at IS NULL AND expires_at > ?`,
      )
      .all(...uniqueIds, now) as Array<{ mcp_session_id: string; mode: AgentSessionMode }>;

    return new Map(rows.map((row) => [row.mcp_session_id, row.mode]));
  }

  /**
   * NOT-634: the original MCP session id a (possibly recovered) id descends
   * from. Recovery records `fresh id → origin` aliases, so a client that
   * presents either its first id or any id minted for it after a restart
   * resolves to the same approved session deck. Aliases are flat: every
   * alias points straight at the origin, never at another alias.
   */
  resolveSessionDeckOverrideOrigin(mcpSessionId: string): string {
    const row = this.db
      .prepare(
        `SELECT origin_mcp_session_id FROM session_deck_override_aliases WHERE mcp_session_id = ?`,
      )
      .get(mcpSessionId) as { origin_mcp_session_id: string } | undefined;
    return row?.origin_mcp_session_id ?? mcpSessionId;
  }

  /**
   * NOT-634: the approved "This session only" deck for an MCP session id
   * (direct or via a recovery alias). Independent of runtime-session rows,
   * so lease expiry, admin-mode exit, and transport teardown never erase it.
   * Carries the owning grant (if any) so recovery never hands a grant
   * session's deck to a bearer-free caller.
   */
  findSessionDeckOverride(mcpSessionId: string): SessionDeckOverride | null {
    const origin = this.resolveSessionDeckOverrideOrigin(mcpSessionId);
    const row = this.db
      .prepare(
        `SELECT origin_mcp_session_id, deck_id, grant_id, approved_at
         FROM session_deck_overrides WHERE origin_mcp_session_id = ?`,
      )
      .get(origin) as
      | { origin_mcp_session_id: string; deck_id: string; grant_id: string | null; approved_at: string }
      | undefined;
    return row
      ? {
          originMcpSessionId: row.origin_mcp_session_id,
          deckId: row.deck_id,
          grantId: row.grant_id,
          approvedAt: row.approved_at,
        }
      : null;
  }

  /**
   * NOT-634: record that `freshMcpSessionId` was minted to recover
   * `presentedMcpSessionId` after a restart. The alias points at the
   * presented id's origin so continuity survives repeated restarts.
   * Idempotent; an id that is its own origin is never aliased.
   */
  recordSessionDeckOverrideAlias(freshMcpSessionId: string, presentedMcpSessionId: string): void {
    const origin = this.resolveSessionDeckOverrideOrigin(presentedMcpSessionId);
    if (origin === freshMcpSessionId) {
      return;
    }
    this.db
      .prepare(
        `INSERT INTO session_deck_override_aliases (mcp_session_id, origin_mcp_session_id, created_at)
         VALUES (?, ?, ?)
         ON CONFLICT (mcp_session_id) DO UPDATE SET origin_mcp_session_id = excluded.origin_mcp_session_id`,
      )
      .run(freshMcpSessionId, origin, nowIso());
  }

  /**
   * NOT-634: the principal that owns an MCP session id's override lineage —
   * the grant that approved its override, else the grant on the latest
   * runtime row for the presented id (or its origin). `null` grant means a
   * bearer-free (local launch) principal. Returns undefined when nothing
   * about the id is known, so callers never adopt an unowned lineage.
   */
  findSessionDeckLineagePrincipal(mcpSessionId: string): { grantId: string | null } | undefined {
    const override = this.findSessionDeckOverride(mcpSessionId);
    if (override) {
      return { grantId: override.grantId };
    }
    const origin = this.resolveSessionDeckOverrideOrigin(mcpSessionId);
    for (const id of origin === mcpSessionId ? [mcpSessionId] : [mcpSessionId, origin]) {
      const row = this.db
        .prepare(
          `SELECT grant_id FROM runtime_sessions
           WHERE mcp_session_id = ? ORDER BY last_seen_at DESC, rowid DESC LIMIT 1`,
        )
        .get(id) as { grant_id: string | null } | undefined;
      if (row) {
        return { grantId: row.grant_id };
      }
    }
    return undefined;
  }

  private upsertSessionDeckOverride(
    mcpSessionId: string,
    deckId: string,
    grantId: string | null,
    now: string,
  ): void {
    const origin = this.resolveSessionDeckOverrideOrigin(mcpSessionId);
    this.db
      .prepare(
        `INSERT INTO session_deck_overrides (origin_mcp_session_id, deck_id, grant_id, approved_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (origin_mcp_session_id) DO UPDATE
           SET deck_id = excluded.deck_id, grant_id = excluded.grant_id,
               approved_at = excluded.approved_at`,
      )
      .run(origin, deckId, grantId, now);
  }

  private clearSessionDeckOverride(mcpSessionId: string): void {
    const origin = this.resolveSessionDeckOverrideOrigin(mcpSessionId);
    this.db
      .prepare(`DELETE FROM session_deck_overrides WHERE origin_mcp_session_id = ?`)
      .run(origin);
  }

  /**
   * NOT-634: whether a runtime session currently sits on its approved
   * session deck — the `active_source: "session"` signal. False when the
   * session has no MCP id, no override, or has since moved elsewhere.
   */
  isRuntimeSessionOnSessionDeckOverride(sessionId: string): boolean {
    const row = this.getRuntimeSessionRow(sessionId);
    if (!row?.mcp_session_id) {
      return false;
    }
    const override = this.findSessionDeckOverride(row.mcp_session_id);
    return override !== null && override.deckId === row.deck_id;
  }

  createDashboardNonce(nonce: string, expiresAtIso: string): void {
    this.db
      .prepare(
        `INSERT INTO dashboard_nonces (nonce, expires_at, created_at) VALUES (?, ?, ?)`,
      )
      .run(nonce, expiresAtIso, nowIso());
  }

  consumeDashboardNonce(nonce: string): boolean {
    const row = this.db
      .prepare(
        `SELECT nonce, expires_at, consumed_at FROM dashboard_nonces WHERE nonce = ?`,
      )
      .get(nonce) as { nonce: string; expires_at: string; consumed_at: string | null } | undefined;

    if (!row || row.consumed_at || Date.parse(row.expires_at) <= Date.now()) {
      return false;
    }

    this.db
      .prepare(`UPDATE dashboard_nonces SET consumed_at = ? WHERE nonce = ?`)
      .run(nowIso(), nonce);
    return true;
  }

  expireDashboardNonces(): number {
    const now = nowIso();
    const result = this.db
      .prepare(`DELETE FROM dashboard_nonces WHERE expires_at <= ? OR consumed_at IS NOT NULL`)
      .run(now);
    return result.changes;
  }

  createDashboardSession(options?: { idleMs?: number; absoluteMs?: number }): string {
    const token = randomBytes(32).toString('base64url');
    const now = (this.options?.now?.() ?? new Date()).toISOString();
    const idleMs = options?.idleMs ?? DASHBOARD_SESSION_LEASE_MS;
    const absoluteExpiresAt = options?.absoluteMs
      ? addMs(now, options.absoluteMs)
      : null;
    this.db
      .prepare(
        `INSERT INTO dashboard_sessions
         (token_hash, created_at, last_seen_at, expires_at, absolute_expires_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(hashDashboardSessionToken(token), now, now, addMs(now, idleMs), absoluteExpiresAt);
    return token;
  }

  validateAndTouchDashboardSession(token: string, idleMs = DASHBOARD_SESSION_LEASE_MS): boolean {
    const tokenHash = hashDashboardSessionToken(token);
    const row = this.db
      .prepare(
        `SELECT token_hash, created_at, last_seen_at, expires_at, absolute_expires_at
         FROM dashboard_sessions WHERE token_hash = ?`,
      )
      .get(tokenHash) as DashboardSessionRow | undefined;

    const nowMs = (this.options?.now?.() ?? new Date()).getTime();
    if (
      !row ||
      Date.parse(row.expires_at) <= nowMs ||
      (row.absolute_expires_at !== null && Date.parse(row.absolute_expires_at) <= nowMs)
    ) {
      if (row) {
        this.db.prepare(`DELETE FROM dashboard_sessions WHERE token_hash = ?`).run(tokenHash);
      }
      return false;
    }

    if (Date.parse(row.last_seen_at) <= nowMs - DASHBOARD_SESSION_TOUCH_INTERVAL_MS) {
      const now = new Date(nowMs).toISOString();
      this.db
        .prepare(
          `UPDATE dashboard_sessions SET last_seen_at = ?, expires_at = ? WHERE token_hash = ?`,
        )
        .run(
          now,
          row.absolute_expires_at
            ? new Date(Math.min(Date.parse(row.absolute_expires_at), nowMs + idleMs)).toISOString()
            : addMs(now, idleMs),
          tokenHash,
        );
    }
    return true;
  }

  revokeDashboardSession(token: string): boolean {
    const result = this.db
      .prepare(`DELETE FROM dashboard_sessions WHERE token_hash = ?`)
      .run(hashDashboardSessionToken(token));
    return result.changes > 0;
  }

  revokeAllDashboardSessions(): number {
    return this.db.prepare(`DELETE FROM dashboard_sessions`).run().changes;
  }

  expireDashboardSessions(): number {
    const now = (this.options?.now?.() ?? new Date()).toISOString();
    const result = this.db
      .prepare(
        `DELETE FROM dashboard_sessions
         WHERE expires_at <= ? OR (absolute_expires_at IS NOT NULL AND absolute_expires_at <= ?)`,
      )
      .run(now, now);
    return result.changes;
  }

  getRuntimeSessionRow(sessionId: string): RuntimeSessionRow | null {
    return (
      (this.db
        .prepare(
          `SELECT id, mcp_session_id, deck_id, mode,
                  last_seen_at, expires_at, admin_expires_at, revoked_at, grant_id
           FROM runtime_sessions WHERE id = ?`,
        )
        .get(sessionId) as RuntimeSessionRow | undefined) ?? null
    );
  }

  /**
   * NOT-703: whether the session holds standing deck-admin (granted at
   * launch to a presenter of the box's admin secret). Standing sessions
   * never lapse out of `agent-admin` and never bypass deck-switch approval.
   */
  isSessionStandingAdmin(sessionId: string): boolean {
    const row = this.db
      .prepare(`SELECT standing_admin FROM runtime_sessions WHERE id = ?`)
      .get(sessionId) as { standing_admin: number | null } | undefined;
    return Number(row?.standing_admin ?? 0) === 1;
  }

  /** NOT-539: the launch-bound execution workspace captured at creation, if any. */
  getRuntimeSessionExecutionWorkspace(sessionId: string): string | null {
    const row = this.db
      .prepare(`SELECT execution_workspace FROM runtime_sessions WHERE id = ?`)
      .get(sessionId) as { execution_workspace: string | null } | undefined;
    return row?.execution_workspace ?? null;
  }

  touchRuntimeSession(sessionId: string): RuntimeSession | null {
    const row = this.getRuntimeSessionRow(sessionId);
    if (!row || row.revoked_at) {
      return null;
    }

    const now = nowIso();
    if (Date.parse(row.expires_at) <= Date.now()) {
      return null;
    }

    let mode = row.mode;
    let adminExpiresAt = row.admin_expires_at;

    // NOT-703: standing admin never lapses — the lease timestamp is
    // irrelevant for these rows and is renewed below like any live admin.
    const standing = this.isSessionStandingAdmin(sessionId);
    if (!standing && mode === 'agent-admin' && adminExpiresAt && Date.parse(adminExpiresAt) <= Date.now()) {
      mode = 'normal';
      adminExpiresAt = null;
    }

    const expiresAt = addMs(now, RUNTIME_SESSION_LEASE_MS);
    const nextAdminExpiresAt =
      mode === 'agent-admin' ? addMs(now, ADMIN_MODE_LEASE_MS) : null;

    this.db
      .prepare(
        `UPDATE runtime_sessions
         SET last_seen_at = ?, expires_at = ?, mode = ?, admin_expires_at = ?
         WHERE id = ?`,
      )
      .run(now, expiresAt, mode, nextAdminExpiresAt, sessionId);

    return this.toRuntimeSession(this.getRuntimeSessionRow(sessionId)!);
  }

  elevateSessionToAdmin(sessionId: string): RuntimeSession | null {
    const row = this.getRuntimeSessionRow(sessionId);
    if (!row || row.revoked_at || Date.parse(row.expires_at) <= Date.now()) {
      return null;
    }

    const now = nowIso();
    this.db
      .prepare(
        `UPDATE runtime_sessions
         SET mode = 'agent-admin', admin_expires_at = ?, last_seen_at = ?, expires_at = ?
         WHERE id = ?`,
      )
      .run(addMs(now, ADMIN_MODE_LEASE_MS), now, addMs(now, RUNTIME_SESSION_LEASE_MS), sessionId);

    return this.toRuntimeSession(this.getRuntimeSessionRow(sessionId)!);
  }

  /**
   * NOT-703: grant standing deck-admin to a live launch session. Like
   * {@link elevateSessionToAdmin} plus the `standing_admin` flag, so the
   * mode survives lease expiry for the rest of the session lifetime (until
   * {@link downgradeSessionToNormal}). Returns null when the row is gone,
   * revoked, or expired.
   */
  markSessionStandingAdmin(sessionId: string): RuntimeSession | null {
    const row = this.getRuntimeSessionRow(sessionId);
    if (!row || row.revoked_at || Date.parse(row.expires_at) <= Date.now()) {
      return null;
    }

    const now = nowIso();
    this.db
      .prepare(
        `UPDATE runtime_sessions
         SET standing_admin = 1, mode = 'agent-admin',
             admin_expires_at = ?, last_seen_at = ?, expires_at = ?
         WHERE id = ?`,
      )
      .run(addMs(now, ADMIN_MODE_LEASE_MS), now, addMs(now, RUNTIME_SESSION_LEASE_MS), sessionId);

    return this.toRuntimeSession(this.getRuntimeSessionRow(sessionId)!);
  }

  /** Launch-session deck switch after elevated assignment update (NOT-108). */
  setRuntimeSessionDeck(sessionId: string, deckId: string): RuntimeSession | null {
    const row = this.getRuntimeSessionRow(sessionId);
    if (!row || row.revoked_at || Date.parse(row.expires_at) <= Date.now()) {
      return null;
    }
    if (row.mode !== 'agent-admin') {
      return null;
    }

    const now = nowIso();
    this.db
      .prepare(
        `UPDATE runtime_sessions
         SET deck_id = ?, last_seen_at = ?, expires_at = ?
         WHERE id = ?`,
      )
      .run(deckId, now, addMs(now, RUNTIME_SESSION_LEASE_MS), sessionId);

    return this.toRuntimeSession(this.getRuntimeSessionRow(sessionId)!);
  }

  downgradeSessionToNormal(sessionId: string): RuntimeSession | null {
    const row = this.getRuntimeSessionRow(sessionId);
    if (!row || row.revoked_at) {
      return null;
    }

    const now = nowIso();
    this.db
      .prepare(
        `UPDATE runtime_sessions
         SET mode = 'normal', admin_expires_at = NULL, standing_admin = 0,
             last_seen_at = ?, expires_at = ?
         WHERE id = ?`,
      )
      .run(now, addMs(now, RUNTIME_SESSION_LEASE_MS), sessionId);

    return this.toRuntimeSession(this.getRuntimeSessionRow(sessionId)!);
  }

  revokeRuntimeSession(sessionId: string): void {
    this.db
      .prepare(`UPDATE runtime_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`)
      .run(nowIso(), sessionId);
  }

  /**
   * NOT-318: revoke every live runtime session opened by one remote grant.
   * Called when the grant is revoked so established sessions fail closed
   * immediately (belt-and-braces next to the MCP per-request revalidation).
   * Returns the number of sessions newly revoked.
   */
  revokeRuntimeSessionsByGrant(grantId: string): number {
    const result = this.db
      .prepare(`UPDATE runtime_sessions SET revoked_at = ? WHERE grant_id = ? AND revoked_at IS NULL`)
      .run(nowIso(), grantId);
    return result.changes;
  }

  createAdminChallenge(runtimeSessionId: string): AdminChallengeRow {
    const id = prefixTrustedId('adm', randomUUID());
    const createdAt = nowIso();
    const expiresAt = addMs(createdAt, ADMIN_CHALLENGE_TTL_MS);

    this.db
      .prepare(
        `INSERT INTO admin_challenges (id, runtime_session_id, expires_at, created_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(id, runtimeSessionId, expiresAt, createdAt);

    return {
      id,
      runtime_session_id: runtimeSessionId,
      consumed_at: null,
      expires_at: expiresAt,
      created_at: createdAt,
    };
  }

  consumeAdminChallenge(challengeId: string, runtimeSessionId: string): boolean {
    const row = this.db
      .prepare(
        `SELECT id, runtime_session_id, consumed_at, expires_at, created_at
         FROM admin_challenges WHERE id = ?`,
      )
      .get(challengeId) as AdminChallengeRow | undefined;

    if (!row || row.runtime_session_id !== runtimeSessionId) {
      return false;
    }
    if (row.consumed_at || Date.parse(row.expires_at) <= Date.now()) {
      return false;
    }

    this.db
      .prepare(`UPDATE admin_challenges SET consumed_at = ? WHERE id = ?`)
      .run(nowIso(), challengeId);
    return true;
  }

  listPendingAdminChallenges(): Array<{
    challengeId: string;
    runtimeSessionId: string;
    deckId: string;
    expiresAt: string;
    createdAt: string;
  }> {
    const now = nowIso();
    const rows = this.db
      .prepare(
        `SELECT ac.id, ac.runtime_session_id, ac.expires_at, ac.created_at, rs.deck_id
         FROM admin_challenges ac
         INNER JOIN runtime_sessions rs ON rs.id = ac.runtime_session_id
         WHERE ac.consumed_at IS NULL
           AND ac.expires_at > ?
           AND rs.revoked_at IS NULL`,
      )
      .all(now) as Array<{
      id: string;
      runtime_session_id: string;
      expires_at: string;
      created_at: string;
      deck_id: string;
    }>;

    return rows.map((row) => ({
      challengeId: row.id,
      runtimeSessionId: row.runtime_session_id,
      deckId: row.deck_id,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
    }));
  }

  /**
   * NOT-205: record a human-decision deck-switch request.
   * Never mutates the runtime session binding — the session keeps serving
   * its current deck while the request is pending (or declined).
   * Duplicate pending requests for the same session and requested target are
   * idempotent: the existing pending request is returned as-is.
   */
  createDeckSwitchRequest(input: {
    runtimeSessionId: string;
    mcpSessionId?: string;
    currentDeckId: string;
    requestedDeckId: string;
    workspaceRoot?: string;
    ttlMs?: number;
  }): DeckSwitchRequest {
    const ttlMs = input.ttlMs ?? DECK_SWITCH_REQUEST_TTL_MS;
    let result: DeckSwitchRequest | null = null;
    const tx = this.db.transaction(() => {
      this.expireDeckSwitchRequests();
      const existing = this.db
        .prepare(
          `SELECT id, runtime_session_id, mcp_session_id, current_deck_id,
                  requested_deck_id, workspace_root, status,
                  created_at, expires_at, resolved_at
           FROM deck_switch_requests
           WHERE runtime_session_id = ? AND requested_deck_id = ?
             AND status = 'pending' AND expires_at > ?
           ORDER BY created_at ASC
           LIMIT 1`,
        )
        .get(input.runtimeSessionId, input.requestedDeckId, nowIso()) as
        | DeckSwitchRequestRow
        | undefined;
      if (existing) {
        result = this.toDeckSwitchRequest(existing);
        return;
      }

      const id = prefixTrustedId('req', randomUUID());
      const createdAt = nowIso();
      const expiresAt = addMs(createdAt, ttlMs);
      this.db
        .prepare(
          `INSERT INTO deck_switch_requests
           (id, runtime_session_id, mcp_session_id, current_deck_id,
            requested_deck_id, workspace_root, status, created_at, expires_at, resolved_at)
           VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, NULL)`,
        )
        .run(
          id,
          input.runtimeSessionId,
          input.mcpSessionId ?? null,
          input.currentDeckId,
          input.requestedDeckId,
          input.workspaceRoot ?? null,
          createdAt,
          expiresAt,
        );
      result = this.toDeckSwitchRequest(this.getDeckSwitchRequestRow(id)!);
    });
    tx();
    return result!;
  }

  private getDeckSwitchRequestRow(requestId: string): DeckSwitchRequestRow | null {
    return (
      (this.db
        .prepare(
          `SELECT id, runtime_session_id, mcp_session_id, current_deck_id,
                  requested_deck_id, workspace_root, status,
                  created_at, expires_at, resolved_at
           FROM deck_switch_requests WHERE id = ?`,
        )
        .get(requestId) as DeckSwitchRequestRow | undefined) ?? null
    );
  }

  /**
   * Read a request, lazily marking it expired when its TTL has passed.
   * An expired request is returned with status `expired` and can never be
   * approved afterwards.
   */
  getDeckSwitchRequest(requestId: string): DeckSwitchRequest | null {
    const row = this.getDeckSwitchRequestRow(requestId);
    if (!row) {
      return null;
    }
    if (row.status === 'pending' && Date.parse(row.expires_at) <= Date.now()) {
      this.markDeckSwitchRequestExpired(requestId);
      return this.toDeckSwitchRequest(this.getDeckSwitchRequestRow(requestId)!);
    }
    return this.toDeckSwitchRequest(row);
  }

  /** Client-safe view: opaque id plus lifecycle fields, no target deck data. */
  getDeckSwitchRequestSummary(requestId: string): DeckSwitchRequestSummary | null {
    const request = this.getDeckSwitchRequest(requestId);
    return request ? toDeckSwitchRequestSummary(request) : null;
  }

  listPendingDeckSwitchRequests(runtimeSessionId?: string): DeckSwitchRequest[] {
    this.expireDeckSwitchRequests();
    const now = nowIso();
    const rows =
      runtimeSessionId === undefined
        ? (this.db
            .prepare(
              `SELECT id, runtime_session_id, mcp_session_id, current_deck_id,
                      requested_deck_id, workspace_root, status,
                      created_at, expires_at, resolved_at
               FROM deck_switch_requests
               WHERE status = 'pending' AND expires_at > ?
               ORDER BY created_at ASC`,
            )
            .all(now) as DeckSwitchRequestRow[])
        : (this.db
            .prepare(
              `SELECT id, runtime_session_id, mcp_session_id, current_deck_id,
                      requested_deck_id, workspace_root, status,
                      created_at, expires_at, resolved_at
               FROM deck_switch_requests
               WHERE runtime_session_id = ? AND status = 'pending' AND expires_at > ?
               ORDER BY created_at ASC`,
            )
            .all(runtimeSessionId, now) as DeckSwitchRequestRow[]);
    return rows.map((row) => this.toDeckSwitchRequest(row));
  }

  /**
   * Compare-and-set status transition. Returns the updated request on success,
   * or null when the request is missing, the current status differs from
   * `expectedStatus`, the transition is illegal, or an expired pending request
   * is resolved to anything but `expired`. Exactly one concurrent resolver
   * wins because the UPDATE is conditional on the expected status.
   */
  transitionDeckSwitchRequestStatus(
    requestId: string,
    expectedStatus: DeckSwitchRequestStatus,
    nextStatus: DeckSwitchRequestStatus,
  ): DeckSwitchRequest | null {
    if (!DECK_SWITCH_STATUS_TRANSITIONS[expectedStatus]?.includes(nextStatus)) {
      return null;
    }
    const row = this.getDeckSwitchRequestRow(requestId);
    if (!row) {
      return null;
    }
    if (row.status === 'pending' && Date.parse(row.expires_at) <= Date.now()) {
      this.markDeckSwitchRequestExpired(requestId);
      return null;
    }
    if (row.status !== expectedStatus) {
      return null;
    }

    const now = nowIso();
    const resolvedAt = expectedStatus === 'pending' ? now : row.resolved_at;
    const result = this.db
      .prepare(
        `UPDATE deck_switch_requests
         SET status = ?, resolved_at = ?
         WHERE id = ? AND status = ?`,
      )
      .run(nextStatus, resolvedAt, requestId, expectedStatus);
    if (result.changes === 0) {
      return null;
    }
    return this.toDeckSwitchRequest(this.getDeckSwitchRequestRow(requestId)!);
  }

  /**
   * NOT-207: approval commit for a deck-switch request.
   *
   * The only commit point for changing a deck binding from a request.
   *
   * Ordering is rollback-safe because a file write cannot join the SQLite
   * transaction: for `workspace-default` the v3 `use.json` at the request's
   * workspaceRoot is written *before* the database transaction runs. A failed
   * write returns `assignment-failed` with zero database mutation, so the
   * session stays on the prior deck. The transaction then atomically covers
   * pending→approved, the requesting session's rebind, and approved→consumed;
   * if it fails after the file was written (only possible when the session
   * row vanishes concurrently), the file is restored from its snapshot and
   * `session-invalid` is returned. Either way the prior binding stays
   * effective and no partial commit is visible.
   *
   * - `session`: rebind requesting session only; workspace default untouched.
   * - `workspace-default`: as `session`, plus replace the workspace-root
   *   assignment file (never `deck_workspaces`).
   * - `decline`: pending→declined; bindings untouched.
   */
  applyDeckSwitchResolution(
    requestId: string,
    runtimeSessionId: string,
    decision: DeckSwitchDecision,
    deps?: {
      deckExists?: (deckId: string) => boolean;
      writeWorkspaceAssignment?: (workspaceRoot: string, deckId: string, nowIso: string) => void;
      /**
       * NOT-318: grant-allowlist gate. When provided and it rejects the
       * requested deck, approval resolves to `out-of-scope` with the
       * session left on its current deck — approval never widens a grant.
       */
      isDeckAllowed?: (deckId: string) => boolean;
    },
  ): DeckSwitchResolutionOutcome {
    const row = this.getDeckSwitchRequestRow(requestId);
    if (!row) {
      return { outcome: 'not-found' };
    }
    if (row.runtime_session_id !== runtimeSessionId) {
      return { outcome: 'unauthorized' };
    }
    if (row.status !== 'pending') {
      // Stable repeat mapping: an already-expired request keeps reporting
      // `expired`, every other resolved request reports `already-resolved`.
      if (row.status === 'expired') {
        return { outcome: 'expired', request: this.toDeckSwitchRequest(row) };
      }
      return { outcome: 'already-resolved', request: this.toDeckSwitchRequest(row) };
    }
    if (Date.parse(row.expires_at) <= Date.now()) {
      this.markDeckSwitchRequestExpired(requestId);
      return {
        outcome: 'expired',
        request: this.toDeckSwitchRequest(this.getDeckSwitchRequestRow(requestId)!),
      };
    }

    const now = nowIso();
    if (deps?.isDeckAllowed && !deps.isDeckAllowed(row.requested_deck_id)) {
      return { outcome: 'out-of-scope', request: this.toDeckSwitchRequest(row) };
    }
    if (decision === 'decline') {
      this.db
        .prepare(
          `UPDATE deck_switch_requests
           SET status = 'declined', resolved_at = ?
           WHERE id = ? AND status = 'pending'`,
        )
        .run(now, requestId);
      return {
        outcome: 'declined',
        request: this.toDeckSwitchRequest(this.getDeckSwitchRequestRow(requestId)!),
      };
    }

    const deckExists =
      deps?.deckExists ??
      this.options?.deckExists ??
      ((deckId: string) => {
        const found = this.db.prepare(`SELECT 1 AS ok FROM decks WHERE id = ?`).get(deckId) as
          | { ok: number }
          | undefined;
        return found !== undefined;
      });
    if (!deckExists(row.requested_deck_id)) {
      return { outcome: 'target-missing' };
    }

    const workspaceRoot = row.workspace_root?.trim() ? row.workspace_root.trim() : null;
    if (decision === 'workspace-default' && !workspaceRoot) {
      return { outcome: 'workspace-required' };
    }

    const sessionRow = this.getRuntimeSessionRow(row.runtime_session_id);
    if (!sessionRow || sessionRow.revoked_at || Date.parse(sessionRow.expires_at) <= Date.now()) {
      return { outcome: 'session-invalid' };
    }

    // File-first ordering (see doc comment): write the assignment before the
    // database transaction so a failed write leaves the session on the prior
    // deck with no database mutation to unwind.
    let assignmentRollback: { workspaceRoot: string; priorRaw: string | null } | null = null;
    if (decision === 'workspace-default' && workspaceRoot) {
      const customWriter = deps?.writeWorkspaceAssignment ?? this.options?.workspaceAssignmentWriter;
      const writeAssignment: WorkspaceAssignmentWriter = customWriter
        ? (root, deckId, at) => customWriter(root, deckId, at)
        : (root, deckId) => this.writeWorkspaceAssignmentFile(root, deckId);
      if (!customWriter) {
        try {
          assignmentRollback = { workspaceRoot, priorRaw: readRawUseJson(workspaceRoot) };
        } catch (error) {
          return {
            outcome: 'assignment-failed',
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }
      try {
        writeAssignment(workspaceRoot, row.requested_deck_id, now);
      } catch (error) {
        return {
          outcome: 'assignment-failed',
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }

    let outcome: DeckSwitchResolutionOutcome = { outcome: 'not-found' };
    const tx = this.db.transaction(() => {
      const approved = this.db
        .prepare(
          `UPDATE deck_switch_requests
           SET status = 'approved', resolved_at = ?
           WHERE id = ? AND status = 'pending'`,
        )
        .run(now, requestId);
      if (approved.changes === 0) {
        outcome = {
          outcome: 'already-resolved',
          request: this.toDeckSwitchRequest(this.getDeckSwitchRequestRow(requestId)!),
        };
        return;
      }

      if (!this.rebindRuntimeSessionDeck(row.runtime_session_id, row.requested_deck_id, now)) {
        throw new DeckSwitchCommitFailed('session-invalid');
      }

      // NOT-634: a "This session only" approval is also recorded durably
      // against the session's MCP id lineage, so it survives lease expiry,
      // transport teardown, and a daemon restart. A workspace-default
      // approval hands the session back to normal workspace resolution, so
      // any earlier session override is dropped. Neither touches use.json.
      const mcpSessionId = row.mcp_session_id ?? sessionRow.mcp_session_id;
      if (mcpSessionId) {
        if (decision === 'session') {
          this.upsertSessionDeckOverride(
            mcpSessionId,
            row.requested_deck_id,
            sessionRow.grant_id ?? null,
            now,
          );
        } else {
          this.clearSessionDeckOverride(mcpSessionId);
        }
      }

      this.db
        .prepare(
          `UPDATE deck_switch_requests
           SET status = 'consumed'
           WHERE id = ? AND status = 'approved'`,
        )
        .run(requestId);
      outcome = {
        outcome: 'resolved',
        request: this.toDeckSwitchRequest(this.getDeckSwitchRequestRow(requestId)!),
        ...(workspaceRoot && decision === 'workspace-default' ? { workspaceRoot } : {}),
      };
    });

    try {
      tx();
    } catch (error) {
      // The transaction rolled back; compensate the already-written file so
      // no partial commit (file on B, session on A) is visible.
      if (assignmentRollback) {
        try {
          restoreRawUseJson(assignmentRollback.workspaceRoot, assignmentRollback.priorRaw);
        } catch {
          // Best effort: the database is already rolled back; surface the
          // session outcome rather than masking it with a restore error.
        }
      }
      if (error instanceof DeckSwitchCommitFailed) {
        return { outcome: 'session-invalid' };
      }
      throw error;
    }
    return outcome;
  }

  /**
   * Sweep pending requests past their TTL to `expired`. Returns the number
   * of requests newly expired.
   */
  expireDeckSwitchRequests(): number {
    const now = nowIso();
    const result = this.db
      .prepare(
        `UPDATE deck_switch_requests
         SET status = 'expired', resolved_at = ?
         WHERE status = 'pending' AND expires_at <= ?`,
      )
      .run(now, now);
    return result.changes;
  }

  private markDeckSwitchRequestExpired(requestId: string): void {
    const now = nowIso();
    this.db
      .prepare(
        `UPDATE deck_switch_requests
         SET status = 'expired', resolved_at = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .run(now, requestId);
  }

  private toDeckSwitchRequest(row: DeckSwitchRequestRow): DeckSwitchRequest {
    return {
      requestId: row.id,
      runtimeSessionId: row.runtime_session_id,
      mcpSessionId: row.mcp_session_id ?? undefined,
      currentDeckId: row.current_deck_id,
      requestedDeckId: row.requested_deck_id,
      workspaceRoot: row.workspace_root ?? undefined,
      status: row.status,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      resolvedAt: row.resolved_at,
    };
  }

  /**
   * Request-only creation for one credential run. Idempotent per session and
   * exact binding: a retry returns the existing pending request as-is, so the
   * owner approves one request per distinct command. Never resolves secrets.
   */
  createCredentialRunRequest(input: {
    runtimeSessionId: string;
    mcpSessionId?: string;
    deckId: string;
    binding: CredentialRunBinding;
    timeoutSec: number;
    ttlMs?: number;
  }): CredentialRunRequest {
    const bindingJson = JSON.stringify(input.binding);
    const ttlMs = input.ttlMs ?? CREDENTIAL_RUN_REQUEST_TTL_MS;
    let result: CredentialRunRequest | null = null;
    const tx = this.db.transaction(() => {
      this.expireCredentialRunRequests();
      const existing = this.db
        .prepare(
          `SELECT id, runtime_session_id, mcp_session_id, deck_id,
                  binding_json, timeout_sec, status,
                  created_at, expires_at, resolved_at,
                  exit_code, timed_out, finished_at
           FROM credential_run_requests
           WHERE runtime_session_id = ? AND deck_id = ? AND binding_json = ?
             AND status = 'pending' AND expires_at > ?
           ORDER BY created_at ASC
           LIMIT 1`,
        )
        .get(input.runtimeSessionId, input.deckId, bindingJson, nowIso()) as
        | CredentialRunRequestRow
        | undefined;
      if (existing) {
        result = this.toCredentialRunRequest(existing);
        return;
      }

      const id = prefixTrustedId('crn', randomUUID());
      const createdAt = nowIso();
      const expiresAt = addMs(createdAt, ttlMs);
      this.db
        .prepare(
          `INSERT INTO credential_run_requests
           (id, runtime_session_id, mcp_session_id, deck_id,
            binding_json, timeout_sec, status, created_at, expires_at, resolved_at)
           VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, NULL)`,
        )
        .run(
          id,
          input.runtimeSessionId,
          input.mcpSessionId ?? null,
          input.deckId,
          bindingJson,
          input.timeoutSec,
          createdAt,
          expiresAt,
        );
      result = this.toCredentialRunRequest(this.getCredentialRunRequestRow(id)!);
    });
    tx();
    return result!;
  }

  private getCredentialRunRequestRow(requestId: string): CredentialRunRequestRow | null {
    return (
      (this.db
        .prepare(
          `SELECT id, runtime_session_id, mcp_session_id, deck_id,
                  binding_json, timeout_sec, status,
                  created_at, expires_at, resolved_at,
                  exit_code, timed_out, finished_at
           FROM credential_run_requests WHERE id = ?`,
        )
        .get(requestId) as CredentialRunRequestRow | undefined) ?? null
    );
  }

  /**
   * Read a request, lazily marking it expired past TTL. Unlike deck-switch,
   * an approval can sit between resolve and the agent's execute retry, so
   * both `pending` and `approved` expire on read — never executable after.
   */
  getCredentialRunRequest(requestId: string): CredentialRunRequest | null {
    const row = this.getCredentialRunRequestRow(requestId);
    if (!row) {
      return null;
    }
    if (
      (row.status === 'pending' || row.status === 'approved') &&
      Date.parse(row.expires_at) <= Date.now()
    ) {
      this.markCredentialRunRequestExpired(requestId);
      return this.toCredentialRunRequest(this.getCredentialRunRequestRow(requestId)!);
    }
    return this.toCredentialRunRequest(row);
  }

  /**
   * The live approval for this exact session + deck + binding, if any: one
   * unexpired `approved` request. Any binding change (argv, ids, alias, cwd)
   * or a deck/session move matches nothing, so execution needs fresh approval.
   */
  findApprovedCredentialRunRequest(input: {
    runtimeSessionId: string;
    deckId: string;
    binding: CredentialRunBinding;
  }): CredentialRunRequest | null {
    this.expireCredentialRunRequests();
    const row = this.db
      .prepare(
        `SELECT id, runtime_session_id, mcp_session_id, deck_id,
                binding_json, timeout_sec, status,
                created_at, expires_at, resolved_at,
                exit_code, timed_out, finished_at
         FROM credential_run_requests
         WHERE runtime_session_id = ? AND deck_id = ? AND binding_json = ?
           AND status = 'approved' AND expires_at > ?
         ORDER BY created_at ASC
         LIMIT 1`,
      )
      .get(
        input.runtimeSessionId,
        input.deckId,
        JSON.stringify(input.binding),
        nowIso(),
      ) as CredentialRunRequestRow | undefined;
    return row ? this.toCredentialRunRequest(row) : null;
  }

  /**
   * Single-use consume: `approved` → `consumed`, conditional on the expected
   * status so exactly one concurrent executor wins. Returns null when the
   * request is missing, expired, or already used.
   */
  consumeCredentialRunRequest(requestId: string): CredentialRunRequest | null {
    const row = this.getCredentialRunRequestRow(requestId);
    if (!row || row.status !== 'approved') {
      return null;
    }
    if (Date.parse(row.expires_at) <= Date.now()) {
      this.markCredentialRunRequestExpired(requestId);
      return null;
    }
    const changed = this.db
      .prepare(
        `UPDATE credential_run_requests
         SET status = 'consumed'
         WHERE id = ? AND status = 'approved'`,
      )
      .run(requestId);
    if (changed.changes === 0) {
      return null;
    }
    return this.toCredentialRunRequest(this.getCredentialRunRequestRow(requestId)!);
  }

  /** Dashboard-only decision: `pending` → `approved` or `declined`. */
  resolveCredentialRunRequest(
    requestId: string,
    runtimeSessionId: string,
    decision: 'approve' | 'decline',
  ): CredentialRunResolutionOutcome {
    const row = this.getCredentialRunRequestRow(requestId);
    if (!row) {
      return { outcome: 'not-found' };
    }
    if (row.runtime_session_id !== runtimeSessionId) {
      return { outcome: 'unauthorized' };
    }
    if (row.status !== 'pending') {
      if (row.status === 'expired') {
        return { outcome: 'expired', request: this.toCredentialRunRequest(row) };
      }
      return { outcome: 'already-resolved', request: this.toCredentialRunRequest(row) };
    }
    if (Date.parse(row.expires_at) <= Date.now()) {
      this.markCredentialRunRequestExpired(requestId);
      return {
        outcome: 'expired',
        request: this.toCredentialRunRequest(this.getCredentialRunRequestRow(requestId)!),
      };
    }
    const now = nowIso();
    const changed = this.db
      .prepare(
        `UPDATE credential_run_requests
         SET status = ?, resolved_at = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .run(decision === 'approve' ? 'approved' : 'declined', now, requestId);
    if (changed.changes === 0) {
      return {
        outcome: 'already-resolved',
        request: this.toCredentialRunRequest(this.getCredentialRunRequestRow(requestId)!),
      };
    }
    const request = this.toCredentialRunRequest(this.getCredentialRunRequestRow(requestId)!);
    return decision === 'approve'
      ? { outcome: 'approved', request }
      : { outcome: 'declined', request };
  }

  listPendingCredentialRunRequests(): CredentialRunRequest[] {
    this.expireCredentialRunRequests();
    const rows = this.db
      .prepare(
        `SELECT id, runtime_session_id, mcp_session_id, deck_id,
                binding_json, timeout_sec, status,
                created_at, expires_at, resolved_at,
                exit_code, timed_out, finished_at
         FROM credential_run_requests
         WHERE status = 'pending' AND expires_at > ?
         ORDER BY created_at ASC`,
      )
      .all(nowIso()) as CredentialRunRequestRow[];
    return rows.map((row) => this.toCredentialRunRequest(row));
  }

  expireCredentialRunRequests(): number {
    const now = nowIso();
    const result = this.db
      .prepare(
        `UPDATE credential_run_requests
         SET status = 'expired', resolved_at = ?
         WHERE status IN ('pending', 'approved') AND expires_at <= ?`,
      )
      .run(now, now);
    return result.changes;
  }

  private markCredentialRunRequestExpired(requestId: string): void {
    const now = nowIso();
    this.db
      .prepare(
        `UPDATE credential_run_requests
         SET status = 'expired', resolved_at = ?
         WHERE id = ? AND status IN ('pending', 'approved')`,
      )
      .run(now, requestId);
  }

  /**
   * Persist the execution outcome on a consumed request: exit code (null when
   * the child never exited — timeout or spawn failure), whether the timeout
   * killed it, and when it finished. Metadata only; secret values are never
   * stored here. Returns false when the request id is unknown.
   */
  recordCredentialRunOutcome(
    requestId: string,
    outcome: { exitCode: number | null; timedOut: boolean },
  ): boolean {
    const changed = this.db
      .prepare(
        `UPDATE credential_run_requests
         SET exit_code = ?, timed_out = ?, finished_at = ?
         WHERE id = ?`,
      )
      .run(outcome.exitCode, outcome.timedOut ? 1 : 0, nowIso(), requestId);
    return changed.changes > 0;
  }

  private toCredentialRunRequest(row: CredentialRunRequestRow): CredentialRunRequest {
    return {
      requestId: row.id,
      runtimeSessionId: row.runtime_session_id,
      mcpSessionId: row.mcp_session_id ?? undefined,
      deckId: row.deck_id,
      binding: JSON.parse(row.binding_json) as CredentialRunBinding,
      timeoutSec: row.timeout_sec,
      status: row.status,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      resolvedAt: row.resolved_at,
      exitCode: row.exit_code ?? null,
      timedOut: row.timed_out === null || row.timed_out === undefined ? null : row.timed_out === 1,
      finishedAt: row.finished_at ?? null,
    };
  }

  /**
   * NOT-597: record a human-decision deck-assignment request for an
   * unassigned (headerless) session. Never creates a runtime session —
   * the session stays unassigned until a human approves with a deck.
   * Idempotent per MCP session: one pending request per session, so a
   * retry returns the existing pending request as-is.
   */
  createDeckAssignmentRequest(input: {
    mcpSessionId: string;
    workspaceRoot: string;
    reason?: string;
    ttlMs?: number;
  }): DeckAssignmentRequest {
    const ttlMs = input.ttlMs ?? DECK_ASSIGNMENT_REQUEST_TTL_MS;
    let result: DeckAssignmentRequest | null = null;
    const tx = this.db.transaction(() => {
      this.expireDeckAssignmentRequests();
      const existing = this.db
        .prepare(
          `SELECT id, mcp_session_id, workspace_root, reason, status,
                  created_at, expires_at, resolved_at,
                  runtime_session_id, deck_id, decision
           FROM deck_assignment_requests
           WHERE mcp_session_id = ? AND status = 'pending' AND expires_at > ?
           ORDER BY created_at ASC
           LIMIT 1`,
        )
        .get(input.mcpSessionId, nowIso()) as DeckAssignmentRequestRow | undefined;
      if (existing) {
        result = this.toDeckAssignmentRequest(existing);
        return;
      }

      const id = prefixTrustedId('asg', randomUUID());
      const createdAt = nowIso();
      const expiresAt = addMs(createdAt, ttlMs);
      this.db
        .prepare(
          `INSERT INTO deck_assignment_requests
           (id, mcp_session_id, workspace_root, reason, status,
            created_at, expires_at, resolved_at,
            runtime_session_id, deck_id, decision)
           VALUES (?, ?, ?, ?, 'pending', ?, ?, NULL, NULL, NULL, NULL)`,
        )
        .run(
          id,
          input.mcpSessionId,
          input.workspaceRoot,
          input.reason ?? null,
          createdAt,
          expiresAt,
        );
      result = this.toDeckAssignmentRequest(this.getDeckAssignmentRequestRow(id)!);
    });
    tx();
    return result!;
  }

  private getDeckAssignmentRequestRow(requestId: string): DeckAssignmentRequestRow | null {
    return (
      (this.db
        .prepare(
          `SELECT id, mcp_session_id, workspace_root, reason, status,
                  created_at, expires_at, resolved_at,
                  runtime_session_id, deck_id, decision
           FROM deck_assignment_requests WHERE id = ?`,
        )
        .get(requestId) as DeckAssignmentRequestRow | undefined) ?? null
    );
  }

  /**
   * Read an assignment request, lazily marking it expired past TTL.
   * An expired request is returned with status `expired` and can never
   * be approved afterwards.
   */
  getDeckAssignmentRequest(requestId: string): DeckAssignmentRequest | null {
    const row = this.getDeckAssignmentRequestRow(requestId);
    if (!row) {
      return null;
    }
    if (row.status === 'pending' && Date.parse(row.expires_at) <= Date.now()) {
      this.markDeckAssignmentRequestExpired(requestId);
      return this.toDeckAssignmentRequest(this.getDeckAssignmentRequestRow(requestId)!);
    }
    return this.toDeckAssignmentRequest(row);
  }

  listPendingDeckAssignmentRequests(): DeckAssignmentRequest[] {
    this.expireDeckAssignmentRequests();
    const rows = this.db
      .prepare(
        `SELECT id, mcp_session_id, workspace_root, reason, status,
                created_at, expires_at, resolved_at,
                runtime_session_id, deck_id, decision
         FROM deck_assignment_requests
         WHERE status = 'pending' AND expires_at > ?
         ORDER BY created_at ASC`,
      )
      .all(nowIso()) as DeckAssignmentRequestRow[];
    return rows.map((row) => this.toDeckAssignmentRequest(row));
  }

  /**
   * Latest consumed assignment for one MCP session, if any. The MCP
   * server polls this after a dashboard approval to bind the same
   * session without a reload.
   */
  getConsumedDeckAssignmentByMcp(mcpSessionId: string): DeckAssignmentRequest | null {
    const row = this.db
      .prepare(
        `SELECT id, mcp_session_id, workspace_root, reason, status,
                created_at, expires_at, resolved_at,
                runtime_session_id, deck_id, decision
         FROM deck_assignment_requests
         WHERE mcp_session_id = ? AND status = 'consumed'
         ORDER BY resolved_at DESC
         LIMIT 1`,
      )
      .get(mcpSessionId) as DeckAssignmentRequestRow | undefined;
    return row ? this.toDeckAssignmentRequest(row) : null;
  }

  /**
   * NOT-597: approval commit for a deck-assignment request.
   *
   * The only commit point that binds an unassigned session. The human
   * picks the deck (`deckId`) and the scope; the agent never does.
   *
   * Ordering mirrors the switch commit (file-first): for
   * `workspace-default` the v3 `use.json` plus the per-folder host
   * entries are written *before* the database transaction, so a failed
   * write leaves no session and no database mutation. The transaction
   * then creates the runtime session and marks the request consumed
   * atomically. `session` writes nothing to disk. `decline` marks
   * declined with no session and no writes.
   */
  applyDeckAssignmentResolution(
    requestId: string,
    input: { deckId?: string; decision: 'session' | 'workspace-default' | 'decline' },
    deps?: {
      deckExists?: (deckId: string) => boolean;
      validateWorkspace?: (workspaceRoot: string) => { ok: true } | { ok: false; error: string };
      writeWorkspaceAssignment?: (workspaceRoot: string, deckId: string, nowIso: string) => void;
    },
  ): DeckAssignmentResolutionOutcome {
    const row = this.getDeckAssignmentRequestRow(requestId);
    if (!row) {
      return { outcome: 'not-found' };
    }
    if (row.status !== 'pending') {
      if (row.status === 'expired') {
        return { outcome: 'expired', request: this.toDeckAssignmentRequest(row) };
      }
      return { outcome: 'already-resolved', request: this.toDeckAssignmentRequest(row) };
    }
    if (Date.parse(row.expires_at) <= Date.now()) {
      this.markDeckAssignmentRequestExpired(requestId);
      return {
        outcome: 'expired',
        request: this.toDeckAssignmentRequest(this.getDeckAssignmentRequestRow(requestId)!),
      };
    }

    const now = nowIso();
    if (input.decision === 'decline') {
      this.db
        .prepare(
          `UPDATE deck_assignment_requests
           SET status = 'declined', resolved_at = ?, decision = 'decline'
           WHERE id = ? AND status = 'pending'`,
        )
        .run(now, requestId);
      return {
        outcome: 'declined',
        request: this.toDeckAssignmentRequest(this.getDeckAssignmentRequestRow(requestId)!),
      };
    }

    const deckId = input.deckId?.trim();
    if (!deckId) {
      return { outcome: 'target-missing' };
    }
    const deckExists =
      deps?.deckExists ??
      this.options?.deckExists ??
      ((id: string) => {
        const found = this.db.prepare(`SELECT 1 AS ok FROM decks WHERE id = ?`).get(id) as
          | { ok: number }
          | undefined;
        return found !== undefined;
      });
    if (!deckExists(deckId)) {
      return { outcome: 'target-missing' };
    }

    const workspaceRoot = row.workspace_root?.trim() ? row.workspace_root.trim() : '';
    if (!workspaceRoot) {
      return { outcome: 'workspace-invalid', error: 'assignment request has no workspace' };
    }
    if (deps?.validateWorkspace) {
      const validated = deps.validateWorkspace(workspaceRoot);
      if (!validated.ok) {
        return { outcome: 'workspace-invalid', error: validated.error };
      }
    }

    // File-first (see doc comment): workspace-default writes before the
    // transaction; session writes nothing.
    let assignmentRollback: { workspaceRoot: string; priorRaw: string | null } | null = null;
    if (input.decision === 'workspace-default') {
      const customWriter = deps?.writeWorkspaceAssignment ?? this.options?.workspaceAssignmentWriter;
      const writeAssignment: WorkspaceAssignmentWriter = customWriter
        ? (root, id, at) => customWriter(root, id, at)
        : (root, id) => this.writeWorkspaceAssignmentFile(root, id);
      if (!customWriter) {
        try {
          assignmentRollback = { workspaceRoot, priorRaw: readRawUseJson(workspaceRoot) };
        } catch (error) {
          return {
            outcome: 'assignment-failed',
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }
      try {
        writeAssignment(workspaceRoot, deckId, now);
      } catch (error) {
        return {
          outcome: 'assignment-failed',
          error: error instanceof Error ? error.message : String(error),
        };
      }
      // Per-folder host entries so later sessions start assigned (same
      // writer `agent-deck use` uses, via the shared module). Best-effort
      // after use.json: a failure here still leaves a usable assignment
      // (the folder resolves via use.json once the host sends the
      // workspace header), but report it so the approval surfaces it.
      try {
        this.writeAssignmentHostEntries(workspaceRoot);
      } catch (error) {
        if (assignmentRollback) {
          try {
            restoreRawUseJson(assignmentRollback.workspaceRoot, assignmentRollback.priorRaw);
          } catch {
            // Best effort; surface the host-entry error below.
          }
        }
        return {
          outcome: 'assignment-failed',
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }

    // Create the runtime session and consume the request atomically.
    // The session id is minted inside the transaction so a concurrent
    // resolver cannot double-create: only the pending→approved winner
    // proceeds to session creation.
    let outcome: DeckAssignmentResolutionOutcome = { outcome: 'not-found' };
    let lostRace = false;
    const tx = this.db.transaction(() => {
      const approved = this.db
        .prepare(
          `UPDATE deck_assignment_requests
           SET status = 'approved', resolved_at = ?, decision = ?
           WHERE id = ? AND status = 'pending'`,
        )
        .run(now, input.decision, requestId);
      if (approved.changes === 0) {
        lostRace = true;
        outcome = {
          outcome: 'already-resolved',
          request: this.toDeckAssignmentRequest(this.getDeckAssignmentRequestRow(requestId)!),
        };
        return;
      }

      const sessionId = prefixTrustedId('ses', randomUUID());
      const expiresAt = addMs(now, RUNTIME_SESSION_LEASE_MS);
      this.db
        .prepare(
          `INSERT INTO runtime_sessions
           (id, mcp_session_id, deck_id, mode, last_seen_at, expires_at, admin_expires_at, grant_id,
            execution_workspace)
           VALUES (?, ?, ?, 'normal', ?, ?, NULL, NULL, NULL)`,
        )
        .run(sessionId, row.mcp_session_id, deckId, now, expiresAt);

      this.db
        .prepare(
          `UPDATE deck_assignment_requests
           SET status = 'consumed', runtime_session_id = ?, deck_id = ?
           WHERE id = ? AND status = 'approved'`,
        )
        .run(sessionId, deckId, requestId);
      outcome = {
        outcome: 'resolved',
        request: this.toDeckAssignmentRequest(this.getDeckAssignmentRequestRow(requestId)!),
        runtimeSessionId: sessionId,
        deckId,
        workspaceRoot,
        decision: input.decision as 'session' | 'workspace-default',
      };
    });

    try {
      tx();
    } catch (error) {
      if (assignmentRollback) {
        try {
          restoreRawUseJson(assignmentRollback.workspaceRoot, assignmentRollback.priorRaw);
        } catch {
          // Best effort; the database already rolled back.
        }
      }
      throw error;
    }
    // A lost race after a workspace-default file write must not leave a
    // partial commit (file on the new deck, no session). Restore.
    if (lostRace && assignmentRollback) {
      try {
        restoreRawUseJson(assignmentRollback.workspaceRoot, assignmentRollback.priorRaw);
      } catch {
        // Best effort.
      }
    }
    return outcome;
  }

  /**
   * Sweep pending assignment requests past TTL to `expired`.
   */
  expireDeckAssignmentRequests(): number {
    const now = nowIso();
    const result = this.db
      .prepare(
        `UPDATE deck_assignment_requests
         SET status = 'expired', resolved_at = ?
         WHERE status = 'pending' AND expires_at <= ?`,
      )
      .run(now, now);
    return result.changes;
  }

  private markDeckAssignmentRequestExpired(requestId: string): void {
    const now = nowIso();
    this.db
      .prepare(
        `UPDATE deck_assignment_requests
         SET status = 'expired', resolved_at = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .run(now, requestId);
  }

  private toDeckAssignmentRequest(row: DeckAssignmentRequestRow): DeckAssignmentRequest {
    return {
      requestId: row.id,
      mcpSessionId: row.mcp_session_id,
      workspaceRoot: row.workspace_root,
      ...(row.reason ? { reason: row.reason } : {}),
      status: row.status,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      resolvedAt: row.resolved_at,
      ...(row.runtime_session_id ? { runtimeSessionId: row.runtime_session_id } : {}),
      ...(row.deck_id ? { deckId: row.deck_id } : {}),
      ...(row.decision ? { decision: row.decision } : {}),
    };
  }

  /**
   * NOT-597: per-folder host entries for an approved workspace-default
   * assignment, through the same shared writer `agent-deck use` uses.
   * Writes cursor+claude+codex entries inside the folder so later
   * sessions start assigned regardless of host. Never writes outside
   * the folder and never touches the global fallback.
   */
  private writeAssignmentHostEntries(workspaceRoot: string): void {
    const host = process.env.AGENT_DECK_HOST?.trim() || '127.0.0.1';
    const parsed = Number.parseInt(process.env.AGENT_DECK_MCP_PORT ?? '', 10);
    const mcpPort = Number.isFinite(parsed) ? parsed : 1110;
    // NOT-1427: per-folder entries present the admin secret (literal,
    // mode-600 files) exactly as `agent-deck use` writes them, so an
    // approved assignment never strips the standing-admin header. No
    // usable secret on this box → keep the headerless shape.
    const secret = readAdminSecretSync();
    const standingAdmin = secret
      ? {
          cursor: { kind: 'literal' as const, secret },
          claude: { kind: 'literal' as const, secret },
          codex: { kind: 'literal' as const, secret },
        }
      : undefined;
    writePerFolderMcpEntries(workspaceRoot, { host, mcpPort }, ['cursor', 'claude', 'codex'], {
      standingAdmin,
    });
  }

  expireStaleSessions(): number {
    const now = nowIso();
    const downgrade = this.db.prepare(
      `UPDATE runtime_sessions
       SET mode = 'normal', admin_expires_at = NULL
       WHERE mode = 'agent-admin' AND admin_expires_at IS NOT NULL AND admin_expires_at <= ?
         AND COALESCE(standing_admin, 0) = 0`,
    );
    const expire = this.db.prepare(
      `UPDATE runtime_sessions SET revoked_at = ?
       WHERE revoked_at IS NULL AND expires_at <= ?`,
    );

    let expiredCount = 0;
    const tx = this.db.transaction(() => {
      downgrade.run(now);
      const result = expire.run(now, now);
      expiredCount = result.changes;
    });
    tx();

    return expiredCount;
  }

  private toRuntimeSession(row: RuntimeSessionRow): RuntimeSession {
    return {
      sessionId: row.id,
      mcpSessionId: row.mcp_session_id ?? undefined,
      deckId: row.deck_id,
      mode: row.mode,
      lastSeenAt: row.last_seen_at,
      expiresAt: row.expires_at,
      adminExpiresAt: row.admin_expires_at,
    };
  }
}
