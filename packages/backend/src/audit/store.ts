import { randomUUID } from 'node:crypto';

import type Database from 'better-sqlite3';

import { OWNER_INSTALLATION_ID } from '../auth/client-grants';

export const AUDIT_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

export const AUDIT_EVENTS = [
  'grant.created',
  'grant.used',
  'grant.revoked',
  // NOT-1268: issuer renewal (secret rotated, never logged) and scoped
  // runner-grant tool denials (tool name only, never payloads or bearers).
  'grant.renewed',
  'grant.tool_denied',
  // NOT-1289: repository installation-token mint denied (fixed reason
  // code only — never the signing key or a provider token).
  'grant.repository_token_denied',
  'deck.selection_denied',
  'owner.sign_in_succeeded',
  'owner.sign_in_failed',
  'elevation.requested',
  'elevation.approved',
  'elevation.denied',
  // NOT-480: agent-run capability and run lifecycle (identifiers only).
  'grant.runs_enabled',
  'grant.runs_disabled',
  'agent_run.created',
  'agent_run.denied',
  'agent_run.finished',
  // NOT-481: cancellation and restart reconciliation (identifiers only).
  'agent_run.canceled',
  'agent_run.reconciled',
  // NOT-486: finalization capability, baseline capture, and finalization.
  'grant.finalization_enabled',
  'grant.finalization_disabled',
  'agent_run.finalization_prepared',
  'agent_run.changes_read',
  'agent_run.finalized',
  // NOT-632: a deck switch committed without a server-side approval surface
  // (reasonCode client_approved: the MCP client's permission prompt).
  'deck_switch.approved',
  // Owner-approved credential runs: request id as target, never secrets.
  'credential_run.requested',
  'credential_run.approved',
  'credential_run.denied',
  'credential_run.finished',
] as const;

export type AuditEvent = (typeof AUDIT_EVENTS)[number];
/** `failed` = an allowed action reached a non-success terminal state (NOT-480). */
export type AuditOutcome = 'succeeded' | 'denied' | 'failed';
export type AuditActor = 'owner' | 'local-launch' | `ag_${string}`;
export type AuditReasonCode =
  | 'invalid_credentials'
  | 'resource_out_of_scope'
  | 'deck_fixed'
  | 'admin_required'
  | 'owner_denied'
  // NOT-480: agent-run denial and terminal reasons.
  | 'run_capability_required'
  | 'invalid_request'
  | 'request_too_large'
  | 'idempotency_key_required'
  | 'idempotency_conflict'
  | 'deck_not_found'
  | 'workspace_invalid'
  | 'workspace_mismatch'
  | 'client_unavailable'
  | 'profile_unsupported'
  // NOT-767: worker model rejected before spawn.
  | 'model_unsupported'
  | 'model_resume_rejected'
  | 'resume_unverified'
  | 'run_error'
  // NOT-481: cancellation and reconciliation reasons.
  | 'already_terminal'
  | 'run_not_cancelable'
  | 'run_canceled'
  | 'run_died'
  // NOT-486: finalization denial and failure reasons.
  | 'finalization_capability_required'
  | 'finalization_invalid'
  | 'finalization_not_prepared'
  | 'run_not_terminal'
  | 'base_mismatch'
  | 'index_dirty'
  | 'baseline_mismatch'
  | 'path_invalid'
  | 'path_unexpected'
  | 'digest_mismatch'
  | 'git_lock_conflict'
  | 'ref_race'
  | 'finalization_canceled'
  | 'finalization_failed'
  | 'replayed'
  // NOT-632: the MCP client's own permission prompt was the human approval.
  | 'client_approved'
  // Credential runs: a worker-profile caller reached the execute route.
  | 'profile_denied'
  // NOT-1289: GitHub App installation-token mint denied for a grant.
  | 'repository_token_denied'
  // NOT-703: a standing-admin session tried the assignment-update switch path.
  | 'standing_admin'
  // NOT-750: an operator drain closed run admission before a planned restart.
  | 'runs_draining';

/**
 * NOT-486: typed, identifier-only finalization facts. Every field is an
 * opaque id, a hex digest or object id, or a count — never a path, a file
 * name, a message, or content. Values that do not match are dropped.
 */
export type AuditDetail = {
  /** Opaque repository identity (`repo_<hex>`), never the host path. */
  repositoryId?: string;
  baselineDigest?: string;
  manifestDigest?: string;
  fileCount?: number;
  commit?: string;
  tree?: string;
};

export type AuditEntry = {
  id: string;
  timestamp: string;
  installationId: string;
  actor: AuditActor;
  event: AuditEvent;
  targetId: string;
  outcome: AuditOutcome;
  reasonCode: AuditReasonCode | null;
  /** Present only on events that carry finalization facts (NOT-486). */
  detail?: AuditDetail;
};

export type WriteAuditEntry = Omit<AuditEntry, 'id' | 'timestamp' | 'installationId'> & {
  installationId?: string;
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Never persist an untrusted deck header/body value as audit content. */
export function auditDeckTarget(value: string): string {
  return UUID_PATTERN.test(value) ? value : 'invalid-deck-id';
}

type AuditRow = {
  id: string;
  timestamp: string;
  installation_id: string;
  actor: AuditActor;
  event: AuditEvent;
  target_id: string;
  outcome: AuditOutcome;
  reason_code: AuditReasonCode | null;
  detail: string | null;
};

const HEX_ID = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;
const DETAIL_PATTERNS: Record<Exclude<keyof AuditDetail, 'fileCount'>, RegExp> = {
  repositoryId: /^repo_[0-9a-f]{24}$/,
  baselineDigest: /^[0-9a-f]{64}$/,
  manifestDigest: /^[0-9a-f]{64}$/,
  commit: HEX_ID,
  tree: HEX_ID,
};

/** Keep only well-formed identifier fields; anything else never reaches the ledger. */
export function sanitizeAuditDetail(detail: AuditDetail | undefined): AuditDetail | null {
  if (!detail) {
    return null;
  }
  const clean: AuditDetail = {};
  for (const [key, pattern] of Object.entries(DETAIL_PATTERNS) as Array<[keyof typeof DETAIL_PATTERNS, RegExp]>) {
    const value = detail[key];
    if (typeof value === 'string' && pattern.test(value)) {
      clean[key] = value;
    }
  }
  if (typeof detail.fileCount === 'number' && Number.isInteger(detail.fileCount) && detail.fileCount >= 0) {
    clean.fileCount = detail.fileCount;
  }
  return Object.keys(clean).length > 0 ? clean : null;
}

/**
 * Append-only, identifier-only security audit ledger.
 *
 * The typed write shape deliberately has no free-form metadata field. Callers
 * cannot pass request headers, credentials, tokens, tool arguments or results,
 * and the API returns exactly the columns below.
 */
export class AuditStore {
  constructor(
    private readonly db: Database.Database,
    private readonly now: () => number = Date.now,
  ) {
    this.ensureTable();
    this.pruneExpired();
  }

  private ensureTable(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS audit_events (
        id TEXT PRIMARY KEY,
        timestamp TEXT NOT NULL,
        installation_id TEXT NOT NULL,
        actor TEXT NOT NULL,
        event TEXT NOT NULL,
        target_id TEXT NOT NULL,
        outcome TEXT NOT NULL,
        reason_code TEXT
      );
      CREATE INDEX IF NOT EXISTS audit_events_page_idx
        ON audit_events (timestamp DESC, id DESC);
    `);
    const columns = this.db.prepare(`PRAGMA table_info(audit_events)`).all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === 'detail')) {
      this.db.exec(`ALTER TABLE audit_events ADD COLUMN detail TEXT`);
    }
  }

  append(entry: WriteAuditEntry): AuditEntry {
    const latest = this.db
      .prepare(`SELECT timestamp FROM audit_events ORDER BY timestamp DESC LIMIT 1`)
      .get() as { timestamp: string } | undefined;
    const timestampMs = Math.max(
      this.now(),
      latest ? Date.parse(latest.timestamp) + 1 : Number.NEGATIVE_INFINITY,
    );
    const row: AuditEntry = {
      id: `aud_${randomUUID()}`,
      // SQLite connections in the backend and MCP process can append inside
      // the same millisecond. Keep the public timestamp monotonic so newest-
      // first order and id cursors remain deterministic across processes.
      timestamp: new Date(timestampMs).toISOString(),
      installationId: entry.installationId ?? OWNER_INSTALLATION_ID,
      actor: entry.actor,
      event: entry.event,
      targetId: entry.targetId,
      outcome: entry.outcome,
      reasonCode: entry.reasonCode,
    };
    const detail = sanitizeAuditDetail(entry.detail);
    if (detail) {
      row.detail = detail;
    }
    this.db
      .prepare(
        `INSERT INTO audit_events
         (id, timestamp, installation_id, actor, event, target_id, outcome, reason_code, detail)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.timestamp,
        row.installationId,
        row.actor,
        row.event,
        row.targetId,
        row.outcome,
        row.reasonCode,
        detail ? JSON.stringify(detail) : null,
      );
    return row;
  }

  list(options: { limit: number; before?: string }): AuditEntry[] {
    const cursor = options.before ? this.resolveCursor(options.before) : null;
    const rows = cursor
      ? this.db
          .prepare(
            `SELECT id, timestamp, installation_id, actor, event, target_id, outcome, reason_code, detail
             FROM audit_events
             WHERE timestamp < ? OR (timestamp = ? AND id < ?)
             ORDER BY timestamp DESC, id DESC
             LIMIT ?`,
          )
          .all(cursor.timestamp, cursor.timestamp, cursor.id, options.limit)
      : this.db
          .prepare(
            `SELECT id, timestamp, installation_id, actor, event, target_id, outcome, reason_code, detail
             FROM audit_events
             ORDER BY timestamp DESC, id DESC
             LIMIT ?`,
          )
          .all(options.limit);
    return (rows as AuditRow[]).map(toAuditEntry);
  }

  pruneExpired(): number {
    const cutoff = new Date(this.now() - AUDIT_RETENTION_MS).toISOString();
    return this.db.prepare(`DELETE FROM audit_events WHERE timestamp < ?`).run(cutoff).changes;
  }

  private resolveCursor(before: string): { timestamp: string; id: string } | null {
    const byId = this.db
      .prepare(`SELECT id, timestamp FROM audit_events WHERE id = ?`)
      .get(before) as { id: string; timestamp: string } | undefined;
    if (byId) return byId;

    const timestamp = Date.parse(before);
    return Number.isFinite(timestamp)
      ? { timestamp: new Date(timestamp).toISOString(), id: '' }
      : null;
  }
}

function toAuditEntry(row: AuditRow): AuditEntry {
  const entry: AuditEntry = {
    id: row.id,
    timestamp: row.timestamp,
    installationId: row.installation_id,
    actor: row.actor,
    event: row.event,
    targetId: row.target_id,
    outcome: row.outcome,
    reasonCode: row.reason_code,
  };
  if (row.detail) {
    try {
      const detail = sanitizeAuditDetail(JSON.parse(row.detail) as AuditDetail);
      if (detail) {
        entry.detail = detail;
      }
    } catch {
      // A malformed detail column is dropped, never surfaced.
    }
  }
  return entry;
}
