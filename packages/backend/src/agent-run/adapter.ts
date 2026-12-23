/** Tool profiles live in the shared definition (NOT-669); re-exported here. */
export { RUN_TOOL_PROFILES, type RunToolsProfile } from './profiles';

/**
 * Env var `mcp-launch` reads and turns into the playbook-pin header
 * (NOT-537). The launcher keeps honoring it for the stdio hosts that
 * connect through it (Muse, Claude Desktop). Never carried
 * by process inheritance: MCP servers start with a restricted env, so an
 * inherited variable would silently never arrive and the run would read
 * the live playbook.
 */
export const PLAYBOOK_PIN_ENV_VAR = 'AGENT_DECK_PLAYBOOK_PIN';
