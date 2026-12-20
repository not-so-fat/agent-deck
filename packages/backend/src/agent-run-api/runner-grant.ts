/**
 * NOT-1279/NOT-1268: the production {@link RunnerGrantProvider} backed by
 * the client-grant store. Every Runner submit mints its own scoped grant
 * — bound to the Deck run id, the run's workspace, its deck, and its
 * tools profile, valid five minutes — instead of presenting one static
 * process-wide credential. Later operations renew that same grant
 * (issuer-only rotation via `renewGrant`) once it is inside the renewal
 * margin, or recover it after a restart by renewing the row bound to the
 * run; an expired grant mints nothing and the caller keeps whatever
 * credential it already had (fail closed, never a widened grant).
 *
 * This module lives outside `agent-run` (which stays node-builtins-only):
 * the executor consumes the provider interface, this host-side factory
 * consumes the store.
 */
import type { ClientGrantStore } from '../auth/client-grants';
import {
  DEFAULT_DISPATCHER_ID,
  isValidJobGrantIdentity,
} from '../auth/job-grant-contract';
import type { RunnerGrantProvider } from '../agent-run';

/** The grant-store surface the provider needs (structural for tests). */
export type RunnerGrantStore = Pick<ClientGrantStore, 'issueRunnerGrant' | 'renewGrant' | 'listGrants'>;

/** Renew when the bound grant has less than this much lifetime left. */
export const RUNNER_GRANT_RENEW_MARGIN_MS = 60_000;

export type StoreRunnerGrantProviderOptions = {
  /**
   * Dispatcher identity recorded as the grant issuer (renewal must
   * present it). Defaults to the contract's local dispatcher id; an
   * invalid slug also falls back to it — the store fails closed on
   * anything else, so never pass request data here.
   */
  issuer?: string;
  /** Run submitter recorded on the grant. Defaults to `issuer`. */
  submitter?: string;
  /** Clock seam (tests); defaults to `Date.now`. */
  now?: () => number;
};

export function createStoreRunnerGrantProvider(
  store: RunnerGrantStore,
  options: StoreRunnerGrantProviderOptions = {},
): RunnerGrantProvider {
  const now = options.now ?? Date.now;
  const issuer =
    options.issuer && isValidJobGrantIdentity(options.issuer) ? options.issuer.trim() : DEFAULT_DISPATCHER_ID;
  const submitter =
    options.submitter && isValidJobGrantIdentity(options.submitter) ? options.submitter.trim() : issuer;

  return {
    issueForRun(input) {
      const issued = store.issueRunnerGrant({
        label: `runner-run-${input.runId}`,
        defaultDeck: input.deckId,
        runId: input.runId,
        workspaceRoot: input.cwd,
        profile: input.tools,
        submitter,
        issuer,
      });
      return {
        grantId: issued.grant.id,
        authReference: issued.token,
        ...(issued.grant.expiresAt ? { expiresAt: issued.grant.expiresAt } : {}),
      };
    },
    credentialForRun(runId, current) {
      const row = store
        .listGrants()
        .find((grant) => grant.grantKind === 'runner' && grant.runId === runId);
      if (!row) {
        return null;
      }
      // Still comfortably valid and the caller already holds this grant:
      // keep its credential instead of rotating on every poll.
      if (
        current &&
        current.grantId === row.id &&
        row.expiresAt &&
        Date.parse(row.expiresAt) > now() + RUNNER_GRANT_RENEW_MARGIN_MS
      ) {
        return null;
      }
      const renewed = store.renewGrant(row.id, issuer);
      if (!renewed.ok) {
        return null;
      }
      return {
        grantId: renewed.grant.id,
        authReference: renewed.token,
        ...(renewed.grant.expiresAt ? { expiresAt: renewed.grant.expiresAt } : {}),
      };
    },
  };
}
