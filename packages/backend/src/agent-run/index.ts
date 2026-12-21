/**
 * `@agent-deck/backend/agent-run` — retained run-record and worker-
 * env surface (NOT-1313).
 *
 * Deck forwarding and local worker execution are retired: there is no
 * run service factory, no client spawn adapter, no worker-memory
 * wrapper, no wake dispatcher, and no Runner forwarding transport here.
 * What remains serves the retained boundaries only — legacy run-record
 * reads (`records`), worker tool profiles (`profiles`), client/pin
 * vocabulary (`adapter`), and the daemon-secret env scrubber
 * (`worker-env`). Node built-ins only: importing it never loads the
 * store, HTTP server, or vault.
 */
export * from './adapter';
export * from './records';
export * from './worker-env';
// Named (not `export *`): `RUN_TOOL_PROFILES`/`RunToolsProfile` already come
// through `./adapter`'s re-export, and a second star-export would shadow them.
export {
  RUN_TOKEN_HEADER,
  WORKER_ADMIN_ONLY_MCP_TOOLS,
  WORKER_DASHBOARD_ONLY_MUTATING_MCP_TOOLS,
  WORKER_EDIT_ALLOW_MCP_TOOLS,
  WORKER_EDIT_DENY_MCP_TOOLS,
  WORKER_LEGACY_DECK_CARD_MUTATING_MCP_TOOLS,
  WORKER_LEGACY_READ_MCP_TOOLS,
  WORKER_PROFILES,
  WORKER_READONLY_ALLOW_MCP_TOOLS,
  WORKER_READONLY_DENY_MCP_TOOLS,
  WORKER_SHARED_DENY_MCP_TOOLS,
  isMcpToolDeniedByProfile,
  mcpToolDenialReason,
  type WorkerFileWriteScope,
  type WorkerNetworkCapability,
  type WorkerProfile,
  type WorkerShellCapability,
} from './profiles';
