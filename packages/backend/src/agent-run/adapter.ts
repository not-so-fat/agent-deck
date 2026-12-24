/** NOT-1393: run-bound tool profiles were removed with per-run grants. */

/**
 * Env var `mcp-launch` reads and turns into the playbook-pin header
 * (NOT-537). The launcher keeps honoring it for the stdio hosts that
 * connect through it (Muse, Claude Desktop). Never carried
 * by process inheritance: MCP servers start with a restricted env, so an
 * inherited variable would silently never arrive and the run would read
 * the live playbook.
 */
export const PLAYBOOK_PIN_ENV_VAR = 'AGENT_DECK_PLAYBOOK_PIN';
