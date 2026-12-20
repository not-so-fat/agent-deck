/**
 * NOT-1267: v1 job-grant contracts (producer side) consumed by NOT-1268.
 *
 * This module is the single source of truth for the wire/store shape of a
 * scoped Runner grant: one run, one workspace, one owner-approved deck and
 * worker profile, an opaque bearer valid five minutes per issuance or
 * renewal, issued by a locally authenticated dispatcher for a recorded
 * submitter. The grant store (`client-grants.ts`), the HTTP routes
 * (`routes/agent-grants.ts`), and the MCP server all consume these
 * definitions instead of re-deriving them, and the consumer fixture
 * (`job-grant-v1.fixture.json`, replayed by `mcp-server.grant-auth.test.ts`)
 * pins the values the fixtures assert.
 *
 * Consumption note for NOT-1267: this module and the consumer fixture
 * (`job-grant-v1.fixture.json`) are the v1 producer contract at their
 * canonical paths, consumed unchanged by NOT-1268 — the grant store,
 * the HTTP routes, and the replay fixture import/read these exact paths
 * instead of restating the shape. On rebase onto merged NOT-1267,
 * replace these two files with the merged originals: every consumer
 * import and fixture read names these paths, so the merged originals
 * slot in without consumer edits. Do not edit the contract shape on
 * the consumer side.
 *
 * Single-deck binding (v1): `JobGrantScope.deckId` is singular. A runner
 * grant's persisted `allowedDecks` is exactly `[deckId]` —
 * `runnerGrantAllowedDecks` below is the one resolver both the route and
 * the store use, and extra decks are rejected, never silently widened.
 * Runner grants also never carry the agent-run/finalization capabilities:
 * issuance forces both off, the capabilities route rejects runner grants,
 * and the store refuses to enable either flag on one.
 *
 * Identity rules (v1):
 * - `issuer` is the authenticated dispatcher's identity — never request
 *   data. A caller holding the box admin secret (the local trusted writer)
 *   presents its dispatcher id in `JOB_GRANT_DISPATCHER_HEADER`; the owner
 *   dashboard issues as `owner`. Renewal must present the same identity.
 * - `submitter` is the run submitter as asserted by that authenticated
 *   dispatcher (slug-validated here and at the route); a grant bound to a
 *   local run record additionally agrees with the record at issuance time
 *   in the route layer.
 * - Legacy agent grants (`grantKind: 'agent'`) are outside this contract:
 *   they carry no runner binding and are never renewed through it.
 */

export const JOB_GRANT_CONTRACT_VERSION = 'v1';

/** Header an admin-secret-authenticated local dispatcher uses to name itself. */
export const JOB_GRANT_DISPATCHER_HEADER = 'x-agent-deck-dispatcher-id';
/** Dispatcher identity when the trusted writer names none. */
export const DEFAULT_DISPATCHER_ID = 'local-dispatcher';
/** Issuer for grants minted by the owner dashboard principal. */
export const JOB_GRANT_OWNER_ISSUER = 'owner';

/** Five minutes per issuance/renewal — the only runner-grant lifetime. */
export const RUNNER_GRANT_TTL_MS = 5 * 60_000;
export const RUNNER_GRANT_KIND = 'runner';
export const AGENT_GRANT_KIND = 'agent';

/** Owner-approved worker profiles a runner grant may bind (NOT-669 pair). */
export type JobGrantProfile = 'readonly' | 'edit';
export type RunnerGrantProfile = JobGrantProfile;
export const JOB_GRANT_PROFILES: readonly JobGrantProfile[] = ['readonly', 'edit'];
export const RUNNER_GRANT_PROFILES: readonly RunnerGrantProfile[] = JOB_GRANT_PROFILES;

/**
 * Credential tools a runner grant can never use, whatever its profile or
 * explicit allowlist says: owner-approved credential execution and the
 * deprecated credential deck-card mutators (which link/unlink deck
 * credentials). Metadata-only credential listing stays profile-gated.
 */
export const RUNNER_GRANT_CREDENTIAL_TOOLS: readonly string[] = [
  'run_with_credentials',
  'add_credential_to_bound_deck',
  'remove_credential_from_bound_deck',
];

/**
 * Workspace-rebinding tools a runner grant can never use. The grant's
 * workspace is bound immutably at issuance; `bind_workspace` accepts an
 * arbitrary `workspaceRoot` and rewrites the live session binding (with
 * stub synchronization when enabled), so even the `edit` profile — which
 * allows it for local worker sessions — must not reach it here.
 */
export const RUNNER_GRANT_WORKSPACE_TOOLS: readonly string[] = ['bind_workspace'];

/** The scope one v1 job grant binds. Every field is required at issuance. */
export type JobGrantScope = {
  runId: string;
  workspaceRoot: string;
  deckId: string;
  profile: JobGrantProfile;
};

/**
 * NOT-1289: versioned optional repository extension on a v1 job grant.
 *
 * A runner grant may additionally authorize exactly one GitHub repository
 * for exactly one installation, for one operation. The extension is
 * optional end to end: grants issued without it keep the v1 shape
 * (`repositoryScope: null`) and consumers that never look at the field
 * are unaffected (compatibility fixture:
 * `job-grant-repository-v1.fixture.json`). When present, its
 * `extensionVersion` names the extension revision — unknown versions
 * fail closed (null) instead of being partially honored.
 */
export const JOB_GRANT_REPOSITORY_EXTENSION_VERSION = 'v1';

/** Repository operations a grant extension may authorize. Default: read. */
export type JobGrantRepositoryOperation = 'read' | 'push';
export const JOB_GRANT_REPOSITORY_OPERATIONS: readonly JobGrantRepositoryOperation[] = [
  'read',
  'push',
];

/** The one repository + installation + operation one grant may authorize. */
export type JobGrantRepositoryScope = {
  extensionVersion: typeof JOB_GRANT_REPOSITORY_EXTENSION_VERSION;
  owner: string;
  repo: string;
  operation: JobGrantRepositoryOperation;
  installationId: string;
};

/** Caller-supplied repository request before normalization. */
export type JobGrantRepositoryRequest = {
  owner?: unknown;
  repo?: unknown;
  /** Omitted = `read` (least privilege by default). */
  operation?: unknown;
  installationId?: unknown;
  /** Omitted = the current extension version; anything else is refused. */
  extensionVersion?: unknown;
};

export type NormalizeRepositoryScopeResult =
  | { ok: true; scope: JobGrantRepositoryScope }
  | { ok: false; reason: 'unsupported_extension_version' | 'invalid_repository' | 'push_requires_edit' };

const REPOSITORY_OWNER_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const REPOSITORY_NAME_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;
const INSTALLATION_ID_PATTERN = /^\d{1,20}$/;

function trimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Least-privilege GitHub `contents` permission for an operation: `read`
 * maps to contents read, `push` (edit only) to contents write. Nothing
 * broader is ever requested — no other permission keys exist here.
 */
export function repositoryContentsPermission(
  operation: JobGrantRepositoryOperation,
): 'read' | 'write' {
  return operation === 'push' ? 'write' : 'read';
}

/**
 * NOT-1289: normalize a requested repository scope against the grant's
 * worker profile, failing closed. `push` requires the owner-approved
 * `edit` profile — a readonly grant can never carry contents-write
 * authority, and a request that asks for it is refused outright rather
 * than downgraded silently.
 */
export function normalizeJobGrantRepositoryScope(
  request: JobGrantRepositoryRequest,
  profile: JobGrantProfile,
): NormalizeRepositoryScopeResult {
  const extensionVersion =
    request.extensionVersion === undefined || request.extensionVersion === null
      ? JOB_GRANT_REPOSITORY_EXTENSION_VERSION
      : trimmedString(request.extensionVersion);
  if (extensionVersion !== JOB_GRANT_REPOSITORY_EXTENSION_VERSION) {
    return { ok: false, reason: 'unsupported_extension_version' };
  }
  const owner = trimmedString(request.owner);
  const repo = trimmedString(request.repo);
  const installationId = trimmedString(request.installationId);
  const operation =
    request.operation === undefined || request.operation === null
      ? 'read'
      : trimmedString(request.operation);
  if (
    !REPOSITORY_OWNER_PATTERN.test(owner) ||
    !REPOSITORY_NAME_PATTERN.test(repo) ||
    repo === '.' ||
    repo === '..' ||
    !INSTALLATION_ID_PATTERN.test(installationId) ||
    (operation !== 'read' && operation !== 'push')
  ) {
    return { ok: false, reason: 'invalid_repository' };
  }
  if (operation === 'push' && profile !== 'edit') {
    return { ok: false, reason: 'push_requires_edit' };
  }
  return {
    ok: true,
    scope: {
      extensionVersion: JOB_GRANT_REPOSITORY_EXTENSION_VERSION,
      owner,
      repo,
      operation: operation as JobGrantRepositoryOperation,
      installationId,
    },
  };
}

/**
 * Parse a persisted repository-scope JSON value fail-closed: malformed
 * JSON, an unknown extension version, or any invalid field reads as "no
 * repository authorized" (null), never as a partially honored scope.
 */
export function parseJobGrantRepositoryScope(raw: string | null): JobGrantRepositoryScope | null {
  if (!raw) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  // Profile was enforced at issuance; parse validates shape/version only.
  const normalized = normalizeJobGrantRepositoryScope(
    parsed as JobGrantRepositoryRequest,
    'edit',
  );
  return normalized.ok ? normalized.scope : null;
}

/** Identities recorded on a v1 job grant; issuer is authentication-derived. */
export type JobGrantIdentity = {
  issuer: string;
  submitter: string;
};

/** Audit event names for the v1 job-grant lifecycle (ids only, never bearers). */
export const JOB_GRANT_EVENTS = {
  issued: 'grant.created',
  renewed: 'grant.renewed',
  revoked: 'grant.revoked',
  toolDenied: 'grant.tool_denied',
} as const;

/**
 * Dispatcher/submitter identity shape: a bounded slug. The header or body
 * string is only ever *validated* against this — authority comes from the
 * credential that authenticated the caller, never from the string itself.
 */
const JOB_GRANT_IDENTITY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function isValidJobGrantIdentity(value: unknown): value is string {
  return typeof value === 'string' && JOB_GRANT_IDENTITY_PATTERN.test(value.trim());
}

/**
 * The one deck list a v1 runner grant may carry: exactly `[defaultDeck]`.
 * Returns `[defaultDeck]` when the caller supplied no decks or only the
 * default deck (after trim/dedupe), and `null` when any extra deck is
 * present — callers fail closed (route 400, store throw) instead of
 * persisting or silently dropping the extra deck. Authentication of
 * runner rows applies the same restriction, so a row persisted before
 * this invariant existed cannot widen beyond its default deck either.
 */
export function runnerGrantAllowedDecks(
  defaultDeck: string,
  allowedDecks?: readonly string[] | null,
): string[] | null {
  const deck = defaultDeck.trim();
  if (!deck) {
    return null;
  }
  const normalized = [
    ...new Set((allowedDecks ?? []).map((entry) => (typeof entry === 'string' ? entry.trim() : '')).filter(Boolean)),
  ];
  return normalized.every((entry) => entry === deck) ? [deck] : null;
}
