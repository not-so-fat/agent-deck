import {
  createAgentRunService,
  createRunnerExecutorFromEnv,
  isRunnerExecutorEnabled,
  RUNNER_OWNER_ENV_VAR,
  type AgentRunService,
  type AgentRunServiceDeps,
} from '../agent-run';
import { ClientGrantStore } from '../auth/client-grants';
import { resolveDeckRef } from '../lib/deck-resolve';
import type { DatabaseManager } from '../models/database';
import { readUseManifest } from '../playbooks/stub-sync';
import { createStoreRunnerGrantProvider } from './runner-grant';

/**
 * NOT-480: the NOT-479 run service wired to the backend host. Decks resolve
 * through the backend database; the folder assignment is the `cwd`'s own v3
 * `.agent-deck/use.json`, read-only (the API never rewrites it, and a legacy
 * or missing assignment fails closed as unassigned).
 */
export function createBackendAgentRunService(
  db: DatabaseManager,
  homeDir: string,
  overrides: Partial<AgentRunServiceDeps> = {},
  grantStore?: ClientGrantStore,
): AgentRunService {
  return createAgentRunService({ ...backendAgentRunDeps(db, homeDir, grantStore), ...overrides });
}

/** The host's grant store: the server's own when given, else one over the db handle. */
function resolveGrantStore(db: DatabaseManager, grantStore?: ClientGrantStore): ClientGrantStore | null {
  if (grantStore) {
    return grantStore;
  }
  try {
    return typeof db.getSqliteDatabase === 'function'
      ? new ClientGrantStore(db.getSqliteDatabase())
      : null;
  } catch {
    return null;
  }
}

/** The backend host's run-service lookups (exported for tests). */
export function backendAgentRunDeps(
  db: DatabaseManager,
  homeDir: string,
  grantStore?: ClientGrantStore,
): AgentRunServiceDeps {
  const store = resolveGrantStore(db, grantStore);
  return {
    homeDir,
    // NOT-1279: reversible executor flag (per submission) plus the
    // production Runner transport from the environment: the NOT-1272
    // submit client over an HTTP message transport to
    // `AGENT_DECK_RUNNER_URL`. Each submit mints its own NOT-1268 scoped
    // grant (bound to run/workspace/deck/profile) through the store
    // provider and renews it before expiry; without a store the static
    // grant env pair applies. With the flag on and configuration
    // complete, starts forward to the Runner; incomplete configuration
    // refuses before send and the service takes its local fallback.
    // Tests may still override both via `overrides`.
    runnerExecutor: createRunnerExecutorFromEnv(
      process.env,
      store
        ? createStoreRunnerGrantProvider(store, {
            submitter: process.env[RUNNER_OWNER_ENV_VAR],
          })
        : undefined,
    ),
    runnerExecutorEnabled: () => isRunnerExecutorEnabled(),
    async resolveDeck(ref) {
      const deck = await resolveDeckRef(db, ref);
      return deck ? { id: deck.id, name: deck.name } : null;
    },
    async resolveDeckBinding(cwd) {
      const manifest = readUseManifest(cwd);
      return manifest ? { deckId: manifest.deckId, deckName: manifest.deckName } : {};
    },
    // NOT-539: pinned runs started from an MCP session (same lookup as the CLI's).
    async resolvePlaybookPin(input) {
      const version = await db.getPlaybookVersion(input.versionId);
      const onDeck = await db.getDeckPlaybooksForDeck(input.deckId);
      return {
        versionPlaybookId: version ? version.playbookId : null,
        playbookOnDeck: onDeck.some((playbook) => playbook.id === input.playbookId),
      };
    },
  };
}
