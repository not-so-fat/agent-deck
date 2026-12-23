import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

import type Database from 'better-sqlite3';

import {
  AGENT_GRANT_KIND,
  JOB_GRANT_PROFILES,
  RUNNER_GRANT_KIND,
  RUNNER_GRANT_TTL_MS,
  isValidJobGrantIdentity,
  normalizeJobGrantRepositoryScope,
  parseJobGrantRepositoryScope,
  runnerGrantAllowedDecks,
  type JobGrantRepositoryRequest,
  type JobGrantRepositoryScope,
  type RunnerGrantProfile,
} from './job-grant-contract';

export {
  AGENT_GRANT_KIND,
  DEFAULT_DISPATCHER_ID,
  JOB_GRANT_CONTRACT_VERSION,
  JOB_GRANT_DISPATCHER_HEADER,
  JOB_GRANT_OWNER_ISSUER,
  JOB_GRANT_PROFILES,
  JOB_GRANT_REPOSITORY_EXTENSION_VERSION,
  JOB_GRANT_REPOSITORY_OPERATIONS,
  RUNNER_GRANT_CREDENTIAL_TOOLS,
  RUNNER_GRANT_KIND,
  RUNNER_GRANT_TTL_MS,
  RUNNER_GRANT_WORKSPACE_TOOLS,
  isValidJobGrantIdentity,
  normalizeJobGrantRepositoryScope,
  parseJobGrantRepositoryScope,
  repositoryContentsPermission,
  runnerGrantAllowedDecks,
  type JobGrantRepositoryOperation,
  type JobGrantRepositoryRequest,
  type JobGrantRepositoryScope,
  type RunnerGrantProfile,
} from './job-grant-contract';

/**
 * NOT-318: per-agent remote grants for the single-owner hosted appliance.
 *
 * Two boundaries live here:
 *
 * - `ClientPrincipal` — the unified authorization principal every MCP
 *   session resolves to. Loopback launcher sessions resolve to `local`
 *   (unconstrained, exactly as today); remote bearer sessions resolve to
 *   `grant` (constrained by the grant allowlist). Both flow through the
 *   same deck-scope check (`principalAllowsDeck`), so the deck header can
 *   never authorize beyond the principal.
 * - `ClientGrantStore` — SQLite-backed grant metadata. V1 is one
 *   installation and one owner (`installationId` defaults to `'owner'`);
 *   the field exists so a future tenancy migration has something to
 *   partition on.
 *
 * Token format: `adg_<grantId>_<secret>` where `<secret>` carries 256
 * bits of CSPRNG entropy (32 bytes, base64url). The id prefix is
 * routing-only — it confers nothing by itself. The secret is shown once
 * at issuance; only a versioned SHA-256 verifier is persisted (suitable
 * for high-entropy tokens), compared in constant time.
 */

export const GRANT_TOKEN_PREFIX = 'adg';
/** Current verifier version. Bump when the hash construction changes. */
export const GRANT_VERIFIER_VERSION = 'v1';
/** Single-installation owner principal for V1. */
export const OWNER_INSTALLATION_ID = 'owner';

/**
 * NOT-1267/NOT-1268: runner-grant constants and the profile type live in
 * `job-grant-contract.ts` (the v1 producer contract) and are re-exported
 * above for existing consumers. `RUNNER_GRANT_PROFILES` keeps its name as
 * an alias of the contract list.
 */
export const RUNNER_GRANT_PROFILES: readonly RunnerGrantProfile[] = JOB_GRANT_PROFILES;

/** Unified authorization principal for one MCP session. */
export type ClientPrincipal =
  | { kind: 'local' }
  | {
      kind: 'grant';
      grantId: string;
      label: string;
      /** NOT-1268/1284: 'runner' for scoped run grants, 'agent' for legacy grants. */
      grantKind: string;
      defaultDeck: string;
      allowedDecks: string[];
      /** NOT-1268 runner binding; absent/null on legacy agent grants. */
      runId?: string | null;
      workspaceRoot?: string | null;
      profile?: RunnerGrantProfile | null;
      submitter?: string | null;
      issuer?: string | null;
      /** Explicit tool allowlist; null = the bound profile decides. */
      allowedTools?: string[] | null;
      /**
       * NOT-1289 optional repository extension: the one repository this
       * grant may mint a GitHub App installation token for. Null on
       * legacy grants and on runner grants issued without a repository
       * request (the compatibility case) — never a partial scope.
       */
      repositoryScope?: JobGrantRepositoryScope | null;
    };

/**
 * An authenticated bearer grant. `runsEnabled` is the explicit agent-run
 * capability (NOT-480): model spend and host filesystem authority are never
 * implied by MCP access, so it defaults off and only the owner turns it on.
 */
export type GrantPrincipal = Extract<ClientPrincipal, { kind: 'grant' }> & {
  runsEnabled: boolean;
  /** Run-finalization capability (NOT-486): separate from, and in addition to, `runsEnabled`. */
  finalizationEnabled: boolean;
};

/** Persisted grant row (never carries the bearer secret). */
export type ClientGrant = {
  id: string;
  label: string;
  verifierVersion: string;
  defaultDeck: string;
  allowedDecks: string[];
  /** Agent-run capability (NOT-480); false = MCP-only. */
  runsEnabled: boolean;
  /** Run-finalization capability (NOT-486); false = cannot finalize runs. */
  finalizationEnabled: boolean;
  installationId: string;
  createdAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
  /** NOT-1268: 'runner' for scoped run grants, 'agent' for legacy grants. */
  grantKind: string;
  /** NOT-1268 runner binding (null on legacy agent grants). */
  runId: string | null;
  workspaceRoot: string | null;
  profile: RunnerGrantProfile | null;
  submitter: string | null;
  issuer: string | null;
  allowedTools: string[] | null;
  /** NOT-1289 optional repository extension; null = no repository authorized. */
  repositoryScope: JobGrantRepositoryScope | null;
};

/** Owner-visible grant view: metadata only, never the persisted verifier. */
export type ClientGrantPublic = Omit<ClientGrant, 'verifierVersion'>;

/** Result of issuing a grant — the only moment the secret exists. */
export type IssuedGrant = {
  grant: ClientGrantPublic;
  /** Full bearer value `adg_<id>_<secret>`. Display once, then drop. */
  token: string;
};

type GrantRow = {
  id: string;
  label: string;
  verifier_version: string;
  secret_hash: string;
  default_deck: string;
  allowed_decks: string;
  runs_enabled: number;
  finalization_enabled: number;
  installation_id: string;
  created_at: string;
  expires_at: string | null;
  revoked_at: string | null;
  last_used_at: string | null;
  grant_kind: string | null;
  run_id: string | null;
  workspace_root: string | null;
  profile: string | null;
  submitter: string | null;
  issuer: string | null;
  allowed_tools: string | null;
  repository_scope: string | null;
};

const GRANT_COLUMNS = `id, label, verifier_version, secret_hash, default_deck, allowed_decks, runs_enabled,
  finalization_enabled, installation_id, created_at, expires_at, revoked_at, last_used_at,
  grant_kind, run_id, workspace_root, profile, submitter, issuer, allowed_tools, repository_scope`;

function hashSecret(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

/**
 * Parse `adg_<grantId>_<secret>`. Returns null for anything else —
 * malformed input is indistinguishable from an unknown grant upstream.
 *
 * The split is anchored on the grant-id shape (`ag_<uuid>`), not on a
 * bare `_`: issued secrets are base64url and may themselves contain `_`,
 * so first- or last-underscore splitting misroutes roughly half of all
 * tokens. `issueGrant` is the only id minter, so the shape is closed.
 */
const GRANT_TOKEN_PATTERN = /^adg_(ag_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})_(\S+)$/;

export function parseGrantToken(token: string): { grantId: string; secret: string } | null {
  if (typeof token !== 'string') {
    return null;
  }
  const match = GRANT_TOKEN_PATTERN.exec(token.trim());
  if (!match) {
    return null;
  }
  return { grantId: match[1], secret: match[2] };
}

/** True when the principal may serve `deckId`. Local sessions are unconstrained. */
export function principalAllowsDeck(principal: ClientPrincipal, deckId: string): boolean {
  if (principal.kind === 'local') {
    return true;
  }
  return principal.allowedDecks.includes(deckId);
}

/**
 * Resolve the effective deck for an authenticated grant: no requested deck
 * applies the grant default; a requested deck must sit inside the allowlist
 * (null = denied, never fall back — a forged header must not silently
 * land on the default).
 */
export function resolveGrantDeck(
  principal: Extract<ClientPrincipal, { kind: 'grant' }>,
  requestedDeckId?: string,
): string | null {
  const requested = requestedDeckId?.trim();
  if (!requested) {
    return principal.defaultDeck;
  }
  return principal.allowedDecks.includes(requested) ? requested : null;
}

export type IssueGrantInput = {
  label: string;
  defaultDeck: string;
  allowedDecks?: string[];
  /** Explicit agent-run capability (NOT-480). Omitted = MCP-only. */
  runsEnabled?: boolean;
  /** Explicit run-finalization capability (NOT-486). Omitted = cannot finalize. */
  finalizationEnabled?: boolean;
  expiresAt?: string | null;
  installationId?: string;
  /** NOT-1268: who issued this grant (renewal must present the same issuer). */
  issuer?: string;
};

/**
 * NOT-1268: input for a scoped runner grant. Every field is required and
 * checked at issuance: the run and workspace the bearer binds, the
 * owner-approved worker profile it may exercise, who submitted the run,
 * and which locally-authenticated dispatcher issued it. Issuance fails
 * closed — a missing binding throws instead of minting an unscoped grant.
 */
export type IssueRunnerGrantInput = {
  label: string;
  defaultDeck: string;
  /**
   * v1 single-deck binding: when supplied it must contain only
   * `defaultDeck`; any extra deck is rejected at issuance (never widened,
   * never silently dropped). Omitted = exactly `[defaultDeck]`.
   */
  allowedDecks?: string[];
  runId: string;
  workspaceRoot: string;
  profile: RunnerGrantProfile;
  submitter: string;
  issuer: string;
  /** Explicit per-grant tool allowlist; omitted = the profile decides. */
  allowedTools?: string[];
  installationId?: string;
  /**
   * NOT-1289: optional repository request — one owner/repo, one
   * installation, one operation (`read` by default; `push` requires the
   * `edit` profile). Omitted = no repository authorized (v1 shape).
   * Invalid or unsupported requests fail closed at issuance.
   */
  repository?: JobGrantRepositoryRequest;
};

/** NOT-1268: outcome of an issuer renewal attempt. `not_runner` = legacy grant. */
export type RenewGrantResult =
  | { ok: true; grant: ClientGrantPublic; token: string }
  | { ok: false; reason: 'unknown' | 'not_runner' | 'wrong_issuer' | 'revoked' | 'expired' };

export class ClientGrantStore {
  constructor(
    private readonly db: Database.Database,
    private readonly installationId: string = OWNER_INSTALLATION_ID,
    /** Injectable clock (ms epoch) so expiry/renewal replay under fake time. */
    private readonly now: () => number = Date.now,
  ) {
    this.ensureTables();
  }

  private nowIso(): string {
    return new Date(this.now()).toISOString();
  }

  private ensureTables(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS agent_grants (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        verifier_version TEXT NOT NULL,
        secret_hash TEXT NOT NULL,
        default_deck TEXT NOT NULL,
        allowed_decks TEXT NOT NULL,
        installation_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT,
        revoked_at TEXT,
        last_used_at TEXT
      );
      CREATE INDEX IF NOT EXISTS agent_grants_installation_idx
        ON agent_grants (installation_id);
    `);
    // NOT-480: grants issued before the run capability existed stay MCP-only.
    const columns = this.db.prepare(`PRAGMA table_info(agent_grants)`).all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === 'runs_enabled')) {
      this.db.exec(`ALTER TABLE agent_grants ADD COLUMN runs_enabled INTEGER NOT NULL DEFAULT 0`);
    }
    // NOT-486: no existing grant gains finalization authority.
    if (!columns.some((column) => column.name === 'finalization_enabled')) {
      this.db.exec(`ALTER TABLE agent_grants ADD COLUMN finalization_enabled INTEGER NOT NULL DEFAULT 0`);
    }
    // NOT-1268: existing grants stay unscoped agent grants (null runner
    // binding); only newly issued runner grants carry a run/workspace/
    // profile/submitter/issuer binding.
    const runnerColumns: Array<[string, string]> = [
      ['grant_kind', `ALTER TABLE agent_grants ADD COLUMN grant_kind TEXT NOT NULL DEFAULT 'agent'`],
      ['run_id', `ALTER TABLE agent_grants ADD COLUMN run_id TEXT`],
      ['workspace_root', `ALTER TABLE agent_grants ADD COLUMN workspace_root TEXT`],
      ['profile', `ALTER TABLE agent_grants ADD COLUMN profile TEXT`],
      ['submitter', `ALTER TABLE agent_grants ADD COLUMN submitter TEXT`],
      ['issuer', `ALTER TABLE agent_grants ADD COLUMN issuer TEXT`],
      ['allowed_tools', `ALTER TABLE agent_grants ADD COLUMN allowed_tools TEXT`],
      // NOT-1289: optional versioned repository extension (JSON scope);
      // existing grants keep NULL = no repository authorized.
      ['repository_scope', `ALTER TABLE agent_grants ADD COLUMN repository_scope TEXT`],
    ];
    for (const [name, ddl] of runnerColumns) {
      if (!columns.some((column) => column.name === name)) {
        this.db.exec(ddl);
      }
    }
  }

  /**
   * Issue a grant and its bearer secret. The returned token is the only
   * copy of the secret — persist nothing but the versioned verifier.
   */
  issueGrant(input: IssueGrantInput): IssuedGrant {
    const label = requireTrimmed(input.label, 'label required');
    const defaultDeck = requireTrimmed(input.defaultDeck, 'defaultDeck required');
    const allowed = resolveAllowedDecks(defaultDeck, input.allowedDecks);
    if (input.expiresAt !== undefined && input.expiresAt !== null) {
      const ms = Date.parse(input.expiresAt);
      if (!Number.isFinite(ms)) {
        throw new Error('expiresAt must be an ISO timestamp');
      }
    }

    return this.insertGrant({
      label,
      defaultDeck,
      allowedDecks: allowed,
      runsEnabled: input.runsEnabled ? 1 : 0,
      finalizationEnabled: input.finalizationEnabled ? 1 : 0,
      installationId: input.installationId ?? this.installationId,
      expiresAt: input.expiresAt ?? null,
      grantKind: AGENT_GRANT_KIND,
      runId: null,
      workspaceRoot: null,
      profile: null,
      submitter: null,
      issuer: input.issuer?.trim() || OWNER_INSTALLATION_ID,
      allowedTools: null,
      repositoryScope: null,
    });
  }

  /**
   * NOT-1268: issue a scoped runner grant bound to one run, workspace, and
   * owner-approved profile for five minutes. The dispatcher authenticates
   * locally by presenting its issuer identity, which renewal re-checks;
   * the run submitter is recorded on the grant. Runner grants never gain
   * execution or finalization authority here — the bound profile denies
   * them at the MCP layer.
   */
  issueRunnerGrant(input: IssueRunnerGrantInput): IssuedGrant {
    const label = requireTrimmed(input.label, 'label required');
    const defaultDeck = requireTrimmed(input.defaultDeck, 'defaultDeck required');
    // NOT-1267 v1 single-deck binding: JobGrantScope carries one deckId, so
    // a runner grant persists exactly [defaultDeck]. Extra decks fail
    // closed here (defense in depth behind the route's 400) — persisting a
    // caller-supplied list would let the bearer switch decks at MCP auth.
    const allowed = runnerGrantAllowedDecks(defaultDeck, input.allowedDecks);
    if (!allowed) {
      throw new Error('runner grants are bound to a single deck: allowedDecks must contain only the default deck');
    }
    const runId = requireTrimmed(input.runId, 'runId required');
    const workspaceRoot = requireTrimmed(input.workspaceRoot, 'workspaceRoot required');
    const submitter = requireTrimmed(input.submitter, 'submitter required');
    const issuer = requireTrimmed(input.issuer, 'issuer required');
    // NOT-1267 v1: identities are slugs asserted by the authenticated
    // dispatcher (route layer derives issuer from its credential); the
    // store fails closed on anything else instead of recording free text.
    if (!isValidJobGrantIdentity(submitter)) {
      throw new Error('submitter must be a dispatcher identity slug');
    }
    if (!isValidJobGrantIdentity(issuer)) {
      throw new Error('issuer must be a dispatcher identity slug');
    }
    if (!RUNNER_GRANT_PROFILES.includes(input.profile)) {
      throw new Error('profile must be an owner-approved worker profile');
    }
    // NOT-1289: the optional repository extension is normalized against
    // the bound profile here so a persisted scope can never authorize
    // contents write on a readonly grant, and an unknown extension
    // version or malformed owner/repo/installation fails issuance
    // closed instead of minting a partially scoped grant.
    let repositoryScope: JobGrantRepositoryScope | null = null;
    if (input.repository !== undefined && input.repository !== null) {
      const normalized = normalizeJobGrantRepositoryScope(input.repository, input.profile);
      if (!normalized.ok) {
        throw new Error(
          normalized.reason === 'push_requires_edit'
            ? 'repository push requires the edit profile'
            : normalized.reason === 'unsupported_extension_version'
              ? 'unsupported repository extension version'
              : 'repository owner, repo, operation and installationId are invalid',
        );
      }
      repositoryScope = normalized.scope;
    }
    const allowedTools =
      input.allowedTools === undefined
        ? null
        : [...new Set(input.allowedTools.map((tool) => tool.trim()).filter(Boolean))];

    return this.insertGrant({
      label,
      defaultDeck,
      allowedDecks: allowed,
      runsEnabled: 0,
      finalizationEnabled: 0,
      installationId: input.installationId ?? this.installationId,
      expiresAt: new Date(this.now() + RUNNER_GRANT_TTL_MS).toISOString(),
      grantKind: RUNNER_GRANT_KIND,
      runId,
      workspaceRoot,
      profile: input.profile,
      submitter,
      issuer,
      allowedTools,
      repositoryScope,
    });
  }

  private insertGrant(row: {
    label: string;
    defaultDeck: string;
    allowedDecks: string[];
    runsEnabled: 0 | 1;
    finalizationEnabled: 0 | 1;
    installationId: string;
    expiresAt: string | null;
    grantKind: string;
    runId: string | null;
    workspaceRoot: string | null;
    profile: RunnerGrantProfile | null;
    submitter: string | null;
    issuer: string;
    allowedTools: string[] | null;
    repositoryScope: JobGrantRepositoryScope | null;
  }): IssuedGrant {
    // Defense in depth: a runner row can never be inserted with run or
    // finalization authority, whatever a future caller passes in.
    const isRunner = row.grantKind === RUNNER_GRANT_KIND;
    const id = `ag_${randomUUID()}`;
    const secret = randomBytes(32).toString('base64url');
    this.db
      .prepare(
        `INSERT INTO agent_grants
         (id, label, verifier_version, secret_hash, default_deck, allowed_decks, runs_enabled,
          finalization_enabled, installation_id, created_at, expires_at, revoked_at, last_used_at,
          grant_kind, run_id, workspace_root, profile, submitter, issuer, allowed_tools, repository_scope)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        row.label,
        GRANT_VERIFIER_VERSION,
        hashSecret(secret),
        row.defaultDeck,
        JSON.stringify(row.allowedDecks),
        isRunner ? 0 : row.runsEnabled,
        isRunner ? 0 : row.finalizationEnabled,
        row.installationId,
        this.nowIso(),
        row.expiresAt,
        row.grantKind,
        row.runId,
        row.workspaceRoot,
        row.profile,
        row.submitter,
        row.issuer,
        row.allowedTools ? JSON.stringify(row.allowedTools) : null,
        // Defense in depth: only runner rows may carry a repository scope.
        isRunner && row.repositoryScope ? JSON.stringify(row.repositoryScope) : null,
      );
    return {
      grant: this.getGrant(id)!,
      token: `${GRANT_TOKEN_PREFIX}_${id}_${secret}`,
    };
  }

  /**
   * NOT-1268: renew a runner grant before expiry, by its issuer only. A
   * successful renewal rotates the secret (the previous bearer is rejected
   * from that moment) and extends access by one runner TTL from now.
   * Renewal is runner-only: a legacy agent grant (`grant_kind: 'agent'`)
   * keeps its established lifetime semantics and is refused as
   * `not_runner` without rotating its secret or touching its expiry —
   * the five-minute TTL must never silently replace a permanent or
   * custom-expiry legacy credential. Every failure — unknown id, legacy
   * kind, wrong issuer, revoked, already expired — mints nothing and
   * changes nothing, so a rejected renewal can never resurrect a grant.
   * `presentedIssuer` must be the caller's authenticated identity (the
   * route derives it from the caller's credential, never request data).
   */
  renewGrant(id: string, presentedIssuer: string): RenewGrantResult {
    const row = this.db
      .prepare(`SELECT ${GRANT_COLUMNS} FROM agent_grants WHERE id = ?`)
      .get(id) as GrantRow | undefined;
    if (!row) {
      return { ok: false, reason: 'unknown' };
    }
    if ((row.grant_kind ?? AGENT_GRANT_KIND) !== RUNNER_GRANT_KIND) {
      return { ok: false, reason: 'not_runner' };
    }
    const issuer = presentedIssuer?.trim() ?? '';
    if (!issuer || issuer !== (row.issuer?.trim() ?? '')) {
      return { ok: false, reason: 'wrong_issuer' };
    }
    if (row.revoked_at) {
      return { ok: false, reason: 'revoked' };
    }
    if (row.expires_at && Date.parse(row.expires_at) <= this.now()) {
      return { ok: false, reason: 'expired' };
    }
    const secret = randomBytes(32).toString('base64url');
    const expiresAt = new Date(this.now() + RUNNER_GRANT_TTL_MS).toISOString();
    this.db
      .prepare(`UPDATE agent_grants SET secret_hash = ?, expires_at = ? WHERE id = ? AND revoked_at IS NULL`)
      .run(hashSecret(secret), expiresAt, row.id);
    return {
      ok: true,
      grant: this.getGrant(row.id)!,
      token: `${GRANT_TOKEN_PREFIX}_${row.id}_${secret}`,
    };
  }

  getGrant(id: string): ClientGrantPublic | null {
    const row = this.db
      .prepare(`SELECT ${GRANT_COLUMNS} FROM agent_grants WHERE id = ?`)
      .get(id) as GrantRow | undefined;
    return row ? toPublicGrant(row) : null;
  }

  listGrants(): ClientGrantPublic[] {
    const rows = this.db
      .prepare(`SELECT ${GRANT_COLUMNS} FROM agent_grants ORDER BY created_at ASC`)
      .all() as GrantRow[];
    return rows.map(toPublicGrant);
  }

  /**
   * Authenticate a bearer token. Returns the grant principal on success,
   * null for every failure mode (unknown id, secret mismatch, expired,
   * revoked) — callers map all of them to one uniform 401 with no oracle.
   * Touches `last_used_at` on success only.
   */
  authenticateToken(token: string): GrantPrincipal | null {
    const parsed = parseGrantToken(token);
    if (!parsed) {
      // Same-cost dummy comparison so malformed input is not measurably
      // cheaper than a secret mismatch.
      dummyCompare();
      return null;
    }
    const row = this.db
      .prepare(`SELECT ${GRANT_COLUMNS} FROM agent_grants WHERE id = ?`)
      .get(parsed.grantId) as GrantRow | undefined;
    if (!row) {
      dummyCompare();
      return null;
    }
    if (!verifierMatches(parsed.secret, row.secret_hash)) {
      return null;
    }
    if (row.revoked_at) {
      return null;
    }
    if (row.expires_at && Date.parse(row.expires_at) <= this.now()) {
      return null;
    }
    this.db
      .prepare(`UPDATE agent_grants SET last_used_at = ? WHERE id = ?`)
      .run(this.nowIso(), row.id);
    const isRunner = (row.grant_kind ?? AGENT_GRANT_KIND) === RUNNER_GRANT_KIND;
    return {
      kind: 'grant',
      grantId: row.id,
      grantKind: row.grant_kind ?? AGENT_GRANT_KIND,
      label: row.label,
      defaultDeck: row.default_deck,
      // NOT-1267 single-deck + no-capability invariants, enforced at auth
      // too: a runner row persisted before these checks existed (extra
      // decks, or run/finalization flags flipped on by the legacy
      // capabilities route) authenticates scoped to its default deck with
      // both capabilities off, so it can never widen itself at MCP or
      // present itself as a general run grant on /api/agent-runs.
      allowedDecks: isRunner ? [row.default_deck] : parseAllowedDecks(row.allowed_decks),
      runsEnabled: isRunner ? false : row.runs_enabled === 1,
      finalizationEnabled: isRunner ? false : row.finalization_enabled === 1,
      runId: row.run_id,
      workspaceRoot: row.workspace_root,
      profile: runnerProfileOf(row),
      submitter: row.submitter,
      issuer: row.issuer,
      allowedTools: parseAllowedTools(row.allowed_tools),
      repositoryScope: isRunner
        ? parseJobGrantRepositoryScope(row.repository_scope)
        : null,
    };
  }

  private isRunnerGrant(id: string): boolean {
    const row = this.db
      .prepare(`SELECT grant_kind FROM agent_grants WHERE id = ?`)
      .get(id) as { grant_kind: string | null } | undefined;
    return !!row && (row.grant_kind ?? AGENT_GRANT_KIND) === RUNNER_GRANT_KIND;
  }

  /**
   * Owner toggle for the agent-run capability (NOT-480). Revoked grants stay
   * revoked; returns false when the grant is unknown or revoked.
   *
   * Runner grants can never be enabled here (NOT-1267/1268 invariant,
   * enforced in the store as defense in depth behind the route's
   * rejection): a scoped runner bearer must never become a general run
   * grant able to supply its own run/cwd/profile on /api/agent-runs.
   * Enabling one returns false and changes nothing; disabling keeps the
   * (already-off) capability off.
   */
  setRunsEnabled(id: string, enabled: boolean): boolean {
    if (enabled && this.isRunnerGrant(id)) {
      return false;
    }
    const result = this.db
      .prepare(`UPDATE agent_grants SET runs_enabled = ? WHERE id = ? AND revoked_at IS NULL`)
      .run(enabled ? 1 : 0, id);
    return result.changes > 0;
  }

  /**
   * Owner toggle for the run-finalization capability (NOT-486); same rules
   * as runs, including the runner-grant refusal to enable.
   */
  setFinalizationEnabled(id: string, enabled: boolean): boolean {
    if (enabled && this.isRunnerGrant(id)) {
      return false;
    }
    const result = this.db
      .prepare(`UPDATE agent_grants SET finalization_enabled = ? WHERE id = ? AND revoked_at IS NULL`)
      .run(enabled ? 1 : 0, id);
    return result.changes > 0;
  }

  /**
   * Revoke a grant. There is no un-revoke: a re-issued grant for the same
   * agent is a new id with a new secret. Returns false when unknown.
   */
  revokeGrant(id: string): boolean {
    const result = this.db
      .prepare(`UPDATE agent_grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`)
      .run(this.nowIso(), id);
    return result.changes > 0;
  }
}

function requireTrimmed(value: string | undefined, message: string): string {
  const trimmed = value?.trim();
  if (!trimmed) {
    throw new Error(message);
  }
  return trimmed;
}

function resolveAllowedDecks(defaultDeck: string, allowedDecks: string[] | undefined): string[] {
  const allowed = [
    ...new Set((allowedDecks ?? [defaultDeck]).map((d) => d.trim()).filter(Boolean)),
  ];
  if (!allowed.includes(defaultDeck)) {
    allowed.push(defaultDeck);
  }
  return allowed;
}

function toPublicGrant(row: GrantRow): ClientGrantPublic {
  return {
    id: row.id,
    label: row.label,
    defaultDeck: row.default_deck,
    allowedDecks: parseAllowedDecks(row.allowed_decks),
    runsEnabled: row.runs_enabled === 1,
    finalizationEnabled: row.finalization_enabled === 1,
    installationId: row.installation_id,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    lastUsedAt: row.last_used_at,
    grantKind: row.grant_kind ?? AGENT_GRANT_KIND,
    runId: row.run_id,
    workspaceRoot: row.workspace_root,
    profile: runnerProfileOf(row),
    submitter: row.submitter,
    issuer: row.issuer,
    allowedTools: parseAllowedTools(row.allowed_tools),
    repositoryScope:
      (row.grant_kind ?? AGENT_GRANT_KIND) === RUNNER_GRANT_KIND
        ? parseJobGrantRepositoryScope(row.repository_scope)
        : null,
  };
}

/** Fail closed: only a stored owner-approved profile name survives. */
function runnerProfileOf(row: GrantRow): RunnerGrantProfile | null {
  return row.profile === 'readonly' || row.profile === 'edit' ? row.profile : null;
}

function parseAllowedDecks(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((d): d is string => typeof d === 'string') : [];
  } catch {
    return [];
  }
}

function parseAllowedTools(raw: string | null): string[] | null {
  if (!raw) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((d): d is string => typeof d === 'string') : null;
  } catch {
    return null;
  }
}

/** Constant-time comparison of the presented secret against the stored verifier. */
function verifierMatches(secret: string, storedHex: string): boolean {
  let presented: Buffer;
  let stored: Buffer;
  try {
    presented = Buffer.from(hashSecret(secret), 'hex');
    stored = Buffer.from(storedHex, 'hex');
  } catch {
    return false;
  }
  if (presented.length !== stored.length) {
    return false;
  }
  return timingSafeEqual(presented, stored);
}

/** Burn comparable time when there is nothing to compare against (unknown id / malformed). */
function dummyCompare(): void {
  const a = Buffer.from(hashSecret('agent-deck-grant-dummy'), 'hex');
  const b = Buffer.from(hashSecret('agent-deck-grant-dummy-other'), 'hex');
  timingSafeEqual(a, b);
}
