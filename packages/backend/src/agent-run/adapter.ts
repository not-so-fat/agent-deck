/**
 * Shared run-record vocabulary (NOT-479, trimmed by NOT-1313).
 *
 * Deck no longer spawns local workers: the client adapters, run service,
 * worker-memory wrapper, wake dispatcher, and Runner forwarding transport
 * that used to live here are retired. What remains is the vocabulary the
 * retained boundaries still read — legacy run records (`records.ts`), the
 * worker-session listener (`profiles.ts`), and the playbook pin the MCP
 * launcher honors (`PLAYBOOK_PIN_ENV_VAR`).
 */

/** Tool profiles live in the shared definition (NOT-669); re-exported here. */
export { RUN_TOOL_PROFILES, type RunToolsProfile } from './profiles';

/** Clients whose runs exist in legacy records under `~/.agent-deck/runs/`. */
export const RUN_SUPPORTED_CLIENTS = ['claude', 'codex', 'cursor', 'muse'] as const;
export type RunClient = (typeof RUN_SUPPORTED_CLIENTS)[number];

/** Clients with a ticket but no adapter yet (separate tickets, blocked by NOT-404). */
export const RUN_FUTURE_CLIENTS = [] as const;

export function isSupportedRunClient(value: string): value is RunClient {
  return (RUN_SUPPORTED_CLIENTS as readonly string[]).includes(value);
}

export function isFutureRunClient(value: string): boolean {
  return (RUN_FUTURE_CLIENTS as readonly string[]).includes(value);
}

export function missingRunClientMessage(): string {
  return '--client is required: pass --client claude, --client codex, --client cursor, or --client muse';
}

export function runClientMessage(client: string): string {
  if (isFutureRunClient(client)) {
    return `Client adapter "${client}" is not available yet (supported clients: claude, codex, cursor, muse)`;
  }
  return `--client must be one of: claude, codex, cursor, muse (got "${client}")`;
}

/**
 * Pinned playbook version for one run (NOT-537). Same shape as the shared
 * `PlaybookPin`, declared here because agent-run imports nothing outside
 * node built-ins and its own modules (see the module-boundary test).
 */
export type RunPlaybookPin = {
  playbookId: string;
  versionId: string;
};

/**
 * Env var `mcp-launch` reads and turns into the playbook-pin header
 * (NOT-537). The launcher keeps honoring it for the stdio hosts that
 * connect through it (Muse, Claude Desktop). Never carried
 * by process inheritance: MCP servers start with a restricted env, so an
 * inherited variable would silently never arrive and the run would read
 * the live playbook.
 */
export const PLAYBOOK_PIN_ENV_VAR = 'AGENT_DECK_PLAYBOOK_PIN';
