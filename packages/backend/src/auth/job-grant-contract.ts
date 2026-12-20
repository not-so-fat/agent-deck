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
