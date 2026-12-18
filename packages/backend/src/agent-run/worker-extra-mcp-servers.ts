/**
 * Owner-listed extra MCP servers for worker runs (NOT-1192).
 *
 * Host-local allowlist loaded from the JSON file named by
 * {@link WORKER_EXTRA_MCP_SERVERS_FILE_ENV} (typically set in
 * `~/.config/agent-cloud/deck.env` on the agent box). Every Claude,
 * Cursor, and Muse worker run merges the listed stdio servers into its
 * per-run MCP config beside the inline `agent-deck` entry; Codex workers
 * are unchanged in v1.
 *
 * Fail-closed contract: when the env var is unset, or the file is
 * missing or unreadable, the load is empty with no warning and behavior
 * is identical to the pre-feature worker isolation (agent-deck only,
 * NOT-671/NOT-672 defaults intact). When the file is readable but
 * invalid — malformed JSON, a non-stdio entry, or a bad tool list — the
 * whole file is rejected: the load is empty and carries a warning with a
 * generic reason (validated server names and the file path only — never
 * env values, commands, args, tool names, keys, or other file contents),
 * and the run continues with agent-deck only.
 * Project/workspace MCP configs never feed this loader; the owner file
 * is the only source.
 *
 * Schema (stdio only in v1):
 *
 * ```json
 * {
 *   "servers": {
 *     "echomem": {
 *       "command": "echomem-mcp",
 *       "args": ["serve"],
 *       "env": { "EXAMPLE": "value" },
 *       "tools": { "readonly": ["search_memories"], "edit": ["search_memories", "save_conversation"] }
 *     }
 *   }
 * }
 * ```
 *
 * `tools` lists the allowed tool names per run profile (`tools` from
 * `start_run`). Claude enforces the lists in `decideClaudeToolCall`;
 * Cursor and Muse attach the whole server (those clients have no
 * per-tool worker gate) — see `docs/SETUP.md`.
 *
 * Node built-ins and sibling modules only (see the module-boundary test).
 */
import fs from 'node:fs';

import type { RunToolsProfile } from './profiles';

/** Env var naming the owner JSON file (read from the daemon/worker env). */
export const WORKER_EXTRA_MCP_SERVERS_FILE_ENV = 'AGENT_DECK_WORKER_MCP_SERVERS_FILE';

/**
 * Server name the per-run `agent-deck` entry always owns. An owner entry
 * with this name would shadow (or be shadowed by) the authenticated run
 * entry, so the loader rejects it and the whole file fails closed.
 */
export const WORKER_EXTRA_MCP_RESERVED_SERVER_NAME = 'agent-deck';

/** Allowed tool names for one extra server, per run profile. */
export type WorkerExtraMcpServerTools = {
  readonly: string[];
  edit: string[];
};

/** One validated stdio server from the owner file. */
export type WorkerExtraMcpServer = {
  name: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
  tools: WorkerExtraMcpServerTools;
};

/**
 * Result of loading the owner file. `warnings` carry human-readable
 * fail-closed notes for the run log (generic reasons, validated server
 * names and the file path only — never file contents or secrets);
 * an empty load with no warnings means "no extras configured".
 */
export type WorkerExtraMcpLoad = {
  servers: WorkerExtraMcpServer[];
  names: string[];
  warnings: string[];
};

/** Stdio entry shape shared by Cursor/Muse worker documents. */
export type WorkerExtraMcpStdioEntry = {
  command: string;
  args: string[];
  env?: Record<string, string>;
};

const MAX_SERVERS = 32;
const MAX_TOOLS_PER_LIST = 256;
const MAX_FILE_BYTES = 1_048_576;
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
/**
 * Tool names follow the MCP naming shape, which may contain dots
 * (for example `memory.search`) as segment separators between
 * alphanumeric segments. Wildcards and `__` separators stay rejected
 * (see {@link validToolName}).
 */
const TOOL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*(?:\.[A-Za-z0-9][A-Za-z0-9_-]*)*$/;
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SERVER_ENTRY_KEYS: ReadonlySet<string> = new Set(['command', 'args', 'env', 'tools', 'type']);
const RUN_PROFILES: readonly RunToolsProfile[] = ['readonly', 'edit'];

function emptyLoad(warnings: string[] = []): WorkerExtraMcpLoad {
  return { servers: [], names: [], warnings };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalid(reason: string): WorkerExtraMcpLoad {
  return emptyLoad([
    `Worker extra MCP servers file is invalid (${reason}); continuing with agent-deck only.`,
  ]);
}

function validMcpName(name: string, maxLength: number): boolean {
  return name.length >= 1 && name.length <= maxLength && NAME_PATTERN.test(name) && !name.includes('__');
}

function validToolName(name: string): boolean {
  return (
    name.length >= 1 &&
    name.length <= 128 &&
    TOOL_NAME_PATTERN.test(name) &&
    !name.includes('__') &&
    !name.includes('*')
  );
}

function parseToolList(
  serverName: string,
  profile: RunToolsProfile,
  value: unknown,
): { tools: string[] } | { error: string } {
  if (!Array.isArray(value)) {
    return { error: `server "${serverName}" tools.${profile} must be an array of tool names` };
  }
  if (value.length > MAX_TOOLS_PER_LIST) {
    return { error: `server "${serverName}" tools.${profile} lists more than ${MAX_TOOLS_PER_LIST} tools` };
  }
  const tools: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || !validToolName(entry)) {
      return {
        error: `server "${serverName}" tools.${profile} contains an invalid tool name (expected [A-Za-z0-9][A-Za-z0-9_-]* segments joined by single dots, without "__", no wildcards)`,
      };
    }
    if (!tools.includes(entry)) {
      tools.push(entry);
    }
  }
  return { tools };
}

function parseServer(
  name: string,
  value: unknown,
): { server: WorkerExtraMcpServer } | { error: string } {
  if (!validMcpName(name, 64)) {
    // Generic reason: an invalid name is arbitrary file text, and warnings
    // land in the persistent run log.
    return {
      error: 'a server name is invalid (expected [A-Za-z0-9][A-Za-z0-9_-]* without "__")',
    };
  }
  if (name.toLowerCase() === WORKER_EXTRA_MCP_RESERVED_SERVER_NAME) {
    return { error: 'the server name "agent-deck" is reserved for the per-run agent-deck entry' };
  }
  if (!isPlainObject(value)) {
    return { error: `server "${name}" must be an object with command/args/env/tools` };
  }
  for (const key of Object.keys(value)) {
    if (!SERVER_ENTRY_KEYS.has(key)) {
      return {
        error: `server "${name}" has an unsupported key (stdio entries carry only command, args, env, tools)`,
      };
    }
  }
  if (value.type !== undefined && value.type !== 'stdio') {
    // Generic reason: the rejected type value is arbitrary file content.
    return { error: `server "${name}" is not a stdio entry; only stdio servers are supported` };
  }
  const command = value.command;
  if (typeof command !== 'string' || !command.trim() || /[\0\r\n]/.test(command)) {
    return { error: `server "${name}" needs a non-empty string command` };
  }
  let args: string[] = [];
  if (value.args !== undefined) {
    if (!Array.isArray(value.args) || value.args.some((arg) => typeof arg !== 'string' || arg.includes('\0'))) {
      return { error: `server "${name}" args must be an array of strings` };
    }
    args = [...(value.args as string[])];
  }
  let env: Record<string, string> | undefined;
  if (value.env !== undefined) {
    if (!isPlainObject(value.env)) {
      return { error: `server "${name}" env must be an object of string values` };
    }
    env = {};
    for (const [key, entryValue] of Object.entries(value.env)) {
      if (!ENV_KEY_PATTERN.test(key) || typeof entryValue !== 'string' || entryValue.includes('\0')) {
        return { error: `server "${name}" env must map env-var names to string values` };
      }
      env[key] = entryValue;
    }
  }
  if (!isPlainObject(value.tools)) {
    return { error: `server "${name}" needs a tools object with readonly and edit tool lists` };
  }
  for (const key of Object.keys(value.tools)) {
    if (!(RUN_PROFILES as readonly string[]).includes(key)) {
      return { error: `server "${name}" tools has an unsupported profile (expected readonly/edit)` };
    }
  }
  const tools = {} as WorkerExtraMcpServerTools;
  for (const profile of RUN_PROFILES) {
    const parsed = parseToolList(name, profile, value.tools[profile]);
    if ('error' in parsed) {
      return { error: parsed.error };
    }
    tools[profile] = parsed.tools;
  }
  return {
    server: {
      name,
      command: command.trim(),
      args,
      ...(env ? { env } : {}),
      tools,
    },
  };
}

/**
 * Parse and validate owner-file text. Never throws: any invalidity
 * rejects the whole file (empty load + one warning), so a typo can never
 * widen a worker beyond the per-run `agent-deck` entry.
 */
export function parseWorkerExtraMcpServers(text: string): WorkerExtraMcpLoad {
  if (text.length > MAX_FILE_BYTES) {
    return invalid(`file exceeds ${MAX_FILE_BYTES} bytes`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    // Generic reason only: parser diagnostics quote the input text, and
    // warnings land in the persistent run log.
    return invalid('malformed JSON');
  }
  if (!isPlainObject(parsed)) {
    return invalid('top level must be an object with a "servers" map');
  }
  for (const key of Object.keys(parsed)) {
    if (key !== 'servers') {
      return invalid('unsupported top-level key (expected only "servers")');
    }
  }
  if (!isPlainObject(parsed.servers)) {
    return invalid('"servers" must be an object mapping server names to stdio entries');
  }
  const entries = Object.entries(parsed.servers);
  if (entries.length > MAX_SERVERS) {
    return invalid(`more than ${MAX_SERVERS} servers listed`);
  }
  const servers: WorkerExtraMcpServer[] = [];
  for (const [name, value] of entries) {
    const result = parseServer(name, value);
    if ('error' in result) {
      return invalid(result.error);
    }
    servers.push(result.server);
  }
  servers.sort((a, b) => a.name.localeCompare(b.name));
  return { servers, names: servers.map((server) => server.name), warnings: [] };
}

/** The owner-file path from `env`, or undefined when unset/blank. */
export function workerExtraMcpServersFilePath(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const path = env[WORKER_EXTRA_MCP_SERVERS_FILE_ENV]?.trim();
  return path ? path : undefined;
}

type ReadFileOutcome = { text: string } | { missing: true } | { error: string };

function defaultReadWorkerExtraMcpFile(filePath: string): ReadFileOutcome {
  try {
    return { text: fs.readFileSync(filePath, 'utf8') };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { missing: true };
    }
    // Errno code only: error messages embed the file path and OS details.
    return { error: `read failed (${code ?? 'unknown error'})` };
  }
}

/**
 * Load the owner file named by {@link WORKER_EXTRA_MCP_SERVERS_FILE_ENV}
 * in `env` (the daemon/worker environment — adapters pass their
 * `workerEnv()`-cleaned env). Unset, missing, or unreadable path →
 * empty load with no warning (identical to pre-feature isolation).
 * Readable but invalid → empty load with a warning for the run log.
 * Never throws.
 */
export function loadWorkerExtraMcpServers(
  env: NodeJS.ProcessEnv = process.env,
  readFile: (filePath: string) => ReadFileOutcome = defaultReadWorkerExtraMcpFile,
): WorkerExtraMcpLoad {
  const filePath = workerExtraMcpServersFilePath(env);
  if (!filePath) {
    return emptyLoad();
  }
  const outcome = readFile(filePath);
  if ('missing' in outcome) {
    return emptyLoad();
  }
  if ('error' in outcome) {
    // Unreadable behaves exactly like missing (deliverable 1): silent
    // agent-deck-only load, so adapters emit no extra notice.
    return emptyLoad();
  }
  const load = parseWorkerExtraMcpServers(outcome.text);
  if (load.warnings.length > 0) {
    return emptyLoad(load.warnings.map((warning) => warning.replace(
      'Worker extra MCP servers file is invalid',
      `Worker extra MCP servers file ${filePath} is invalid`,
    )));
  }
  return load;
}

/** Allowed tool names of `server` for `profile` (empty when unlisted). */
export function extraMcpAllowedTools(
  load: WorkerExtraMcpLoad,
  profile: RunToolsProfile,
  serverName: string,
): ReadonlySet<string> {
  const server = load.servers.find((entry) => entry.name === serverName);
  return new Set(server?.tools[profile] ?? []);
}

/** Per-server allowed tool sets of `load` for `profile`. */
export function extraMcpAllowedToolsByServer(
  load: WorkerExtraMcpLoad,
  profile: RunToolsProfile,
): Map<string, ReadonlySet<string>> {
  return new Map(load.servers.map((entry) => [entry.name, new Set(entry.tools[profile])]));
}

/** True when `load` lists `serverName` and allows `toolName` on `profile`. */
export function isExtraMcpToolAllowed(
  load: WorkerExtraMcpLoad,
  profile: RunToolsProfile,
  serverName: string,
  toolName: string,
): boolean {
  return extraMcpAllowedTools(load, profile, serverName).has(toolName);
}

/** Cursor/Muse stdio entry for one validated server (no `type` key). */
export function extraMcpStdioEntry(server: WorkerExtraMcpServer): WorkerExtraMcpStdioEntry {
  return {
    command: server.command,
    args: [...server.args],
    ...(server.env ? { env: { ...server.env } } : {}),
  };
}

/** Claude SDK stdio entry for one validated server (`type: 'stdio'`). */
export function extraMcpClaudeStdioEntry(
  server: WorkerExtraMcpServer,
): WorkerExtraMcpStdioEntry & { type: 'stdio' } {
  return { type: 'stdio', ...extraMcpStdioEntry(server) };
}

/** Name → stdio entry map for Cursor/Muse worker documents. */
export function extraMcpCursorEntries(
  load: WorkerExtraMcpLoad,
): Record<string, Record<string, unknown>> {
  return Object.fromEntries(load.servers.map((server) => [server.name, extraMcpStdioEntry(server)]));
}

/** Name → stdio entry map for Muse worker settings (user layer). */
export function extraMcpMuseEntries(
  load: WorkerExtraMcpLoad,
): Record<string, Record<string, unknown>> {
  return extraMcpCursorEntries(load);
}

/** Name → Claude SDK stdio entry map merged beside `agent-deck`. */
export function extraMcpClaudeEntries(
  load: WorkerExtraMcpLoad,
): Record<string, WorkerExtraMcpStdioEntry & { type: 'stdio' }> {
  return Object.fromEntries(
    load.servers.map((server) => [server.name, extraMcpClaudeStdioEntry(server)]),
  );
}

/**
 * Run-log notice naming the attached extra servers (names only — never
 * commands, args, or env values), or null when none are attached.
 */
export function extraMcpAttachNotice(load: WorkerExtraMcpLoad): string | null {
  return load.names.length > 0
    ? `Worker extra MCP servers attached: ${load.names.join(', ')}`
    : null;
}
