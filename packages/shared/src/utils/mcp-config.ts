/**
 * NOT-597: moved from `packages/cli/src/mcp-config.ts` so the daemon
 * (backend approval path) and `agent-deck use` share one writer for
 * per-folder MCP entries. The CLI re-exports this module; new code
 * imports from `@agent-deck/shared`.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { AGENT_DECK_STANDING_ADMIN_HEADER } from '../constants/trusted-session';
import { ensureGitExcluded } from './git-exclude';
import { gitChildEnv } from './git-scope';
import { sanitizeJsonText } from './strip-ansi';

/** Shared recovery sentence for Cursor MCP diagnostics and docs (NOT-50, pure-MCP form NOT-567). */
export const CURSOR_MCP_RECOVERY_HINT =
  'If Agent Deck tools are missing in Cursor, run `agent-deck setup --client cursor`, approve the project agent-deck server, run `agent-deck use <deck>` in the folder, then reload MCP.';

export type McpClient = 'cursor' | 'claude' | 'claude-desktop' | 'muse' | 'codex';
export type SetupScope = 'global' | 'project';

/** Muse user settings require this exact schema version (NOT-387). */
export const MUSE_SCHEMA_VERSION = 1;

export interface McpEndpoint {
  host: string;
  mcpPort: number;
}

/**
 * NOT-1427: how a written entry presents the admin secret so the client
 * connection is a standing-admin session. `literal` embeds the secret as
 * the `x-agent-deck-standing-admin` header value (the holding config file
 * must be mode 600 — see {@link writeJsonFile} options); `headersHelper`
 * names a helper executable Claude Code runs at connect time to obtain
 * the header (the helper reads the admin-secret file, so replacing the
 * secret needs no re-run and no literal lands in the client config).
 * Callers that pass neither keep the legacy headerless shape.
 */
export type StandingAdminPresentation =
  | { kind: 'literal'; secret: string }
  | { kind: 'headersHelper'; helperPath: string };

export interface AgentDeckEntryOptions {
  workspaceRoot?: string;
  standingAdmin?: StandingAdminPresentation;
}

function literalStandingAdminHeader(
  standingAdmin: StandingAdminPresentation | undefined,
): Record<string, string> | undefined {
  return standingAdmin?.kind === 'literal' && standingAdmin.secret
    ? { [AGENT_DECK_STANDING_ADMIN_HEADER]: standingAdmin.secret }
    : undefined;
}

function headersHelperPath(
  standingAdmin: StandingAdminPresentation | undefined,
): string | undefined {
  return standingAdmin?.kind === 'headersHelper' && standingAdmin.helperPath
    ? standingAdmin.helperPath
    : undefined;
}

export function buildMcpUrl({ host, mcpPort }: McpEndpoint): string {
  return `http://${host}:${mcpPort}/mcp`;
}

/** Muse honors XDG_CONFIG_HOME for its user settings; otherwise ~/.config. */
export function resolveMuseGlobalConfigDir(home: string = os.homedir()): string {
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  return xdg ? xdg : path.join(home, '.config');
}

export function resolveConfigPath(
  client: McpClient,
  scope: SetupScope,
  cwd: string = process.cwd(),
): string {
  const home = os.homedir();

  switch (client) {
    case 'cursor':
      return scope === 'project'
        ? path.join(cwd, '.cursor', 'mcp.json')
        : path.join(home, '.cursor', 'mcp.json');
    case 'claude':
      return scope === 'project'
        ? path.join(cwd, '.mcp.json')
        : path.join(home, '.claude.json');
    case 'claude-desktop':
      if (process.platform === 'darwin') {
        return path.join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
      }
      if (process.platform === 'win32') {
        return path.join(process.env.APPDATA ?? home, 'Claude', 'claude_desktop_config.json');
      }
      return path.join(home, '.config', 'Claude', 'claude_desktop_config.json');
    case 'muse':
      if (scope === 'project') {
        return path.join(cwd, '.mcp.json');
      }
      return path.join(resolveMuseGlobalConfigDir(home), 'muse', 'settings.json');
    case 'codex':
      return scope === 'project'
        ? path.join(cwd, '.codex', 'config.toml')
        : path.join(home, '.codex', 'config.toml');
    default:
      throw new Error(`Unsupported client: ${client satisfies never}`);
  }
}

/** Pure-HTTP Codex entry: URL plus the workspace header only (NOT-563). */
export type CodexAgentDeckEntry = {
  url: string;
  http_headers: Record<string, string>;
};

/**
 * Pure-HTTP entry for a Codex project config (`<folder>/.codex/config.toml`).
 * The daemon resolves the deck from `.agent-deck/use.json` — no deck id here.
 */
export function buildCodexAgentDeckEntry(
  endpoint: McpEndpoint,
  options: { workspaceRoot: string; standingAdmin?: StandingAdminPresentation },
): CodexAgentDeckEntry {
  return {
    url: buildMcpUrl(endpoint),
    http_headers: {
      'x-agent-deck-workspace': path.resolve(options.workspaceRoot),
      ...literalStandingAdminHeader(options.standingAdmin),
    },
  };
}

/**
 * Global headerless HTTP fallback entry (NOT-565, design §4): folders with
 * no assignment connect everywhere over pure MCP and land in the existing
 * unassigned (explain-only) session. No headers, no executable lookup.
 * Per-folder entries written by `agent-deck use` use the same server name,
 * so they shadow this fallback where an assignment exists.
 */
export function buildGlobalFallbackHttpEntry(
  endpoint: McpEndpoint,
  options?: { standingAdmin?: StandingAdminPresentation },
): Record<string, unknown> {
  const entry: Record<string, unknown> = {
    type: 'http',
    url: buildMcpUrl(endpoint),
  };
  const literal = literalStandingAdminHeader(options?.standingAdmin);
  if (literal) {
    entry.headers = literal;
  }
  const helper = headersHelperPath(options?.standingAdmin);
  if (helper) {
    entry.headersHelper = helper;
  }
  return entry;
}

/**
 * MCP client entry for the agent-deck server. Codex, Claude, Cursor, and
 * Muse connect over pure HTTP (NOT-563/565/567/570/571): the workspace
 * header names the folder and the daemon resolves the deck from
 * `.agent-deck/use.json` — no deck id in tracked config, no executable
 * lookup.
 *
 * A `workspaceRoot` selects the per-folder HTTP form; without one the
 * client gets the global headerless HTTP fallback (NOT-565/567/570).
 * Claude Desktop still uses the trusted local launcher, which reads the
 * folder assignment at runtime. The retired Muse launcher shape (NOT-387:
 * command/args/env only, no type or workspace pin) is never built —
 * legacy entries are detected with {@link isLegacyMuseLaunchEntry} and
 * converted by the upgrade path (NOT-572).
 */
export function buildAgentDeckEntry(
  client: McpClient,
  endpoint: McpEndpoint,
  options?: AgentDeckEntryOptions,
): Record<string, unknown> {
  if (client === 'codex') {
    if (!options?.workspaceRoot) {
      throw new Error(
        'buildAgentDeckEntry(codex) requires options.workspaceRoot for the x-agent-deck-workspace header',
      );
    }
    return buildCodexAgentDeckEntry(endpoint, {
      workspaceRoot: options.workspaceRoot,
      standingAdmin: options.standingAdmin,
    });
  }

  if (client === 'claude-desktop') {
    return {
      command: 'agent-deck',
      args: ['mcp-launch'],
    };
  }

  if (client === 'muse' || client === 'claude') {
    // NOT-571: Muse writes the identical entry Claude writes (NOT-563) —
    // the same <folder>/.mcp.json, the same shape — so the two clients no
    // longer overwrite each other's agent-deck entry. NOT-1427 keeps that
    // invariant for the shared per-folder file: both take the literal
    // presentation there. The `headersHelper` presentation is Claude-only
    // (its global ~/.claude.json file) and never passed for Muse.
    if (options?.standingAdmin?.kind === 'headersHelper' && client === 'muse') {
      throw new Error(
        'buildAgentDeckEntry(muse) cannot use a headersHelper standing-admin presentation; pass a literal presentation',
      );
    }
    if (options?.workspaceRoot) {
      // Per-folder pure-MCP entry: the daemon resolves the deck from
      // `.agent-deck/use.json` — no deck id in the file.
      const headers: Record<string, string> = {
        'x-agent-deck-workspace': path.resolve(options.workspaceRoot),
        ...literalStandingAdminHeader(options.standingAdmin),
      };
      const entry: Record<string, unknown> = {
        type: 'http',
        url: buildMcpUrl(endpoint),
        headers,
      };
      const helper = headersHelperPath(options.standingAdmin);
      if (helper) {
        entry.headersHelper = helper;
      }
      return entry;
    }
    // Global setup fallback: headerless pure HTTP unless the caller asks
    // for a standing-admin presentation (NOT-1427 `setup` does).
    return buildGlobalFallbackHttpEntry(endpoint, { standingAdmin: options?.standingAdmin });
  }

  if (client === 'cursor') {
    if (options?.workspaceRoot) {
      // NOT-567 per-folder pure-MCP entry: the daemon resolves the deck
      // from `.agent-deck/use.json` — no deck id in the file. Cursor
      // does not interpolate `${workspaceFolder}` in header values, so
      // the absolute folder path is written out.
      return {
        url: buildMcpUrl(endpoint),
        headers: {
          'x-agent-deck-workspace': path.resolve(options.workspaceRoot),
          ...literalStandingAdminHeader(options.standingAdmin),
        },
      };
    }
    // NOT-567 global setup fallback: headerless pure HTTP unless the
    // caller asks for a standing-admin presentation (NOT-1427 `setup`
    // does). Unassigned folders connect through it and land in the
    // explain-only session.
    const literal = literalStandingAdminHeader(options?.standingAdmin);
    return literal
      ? { url: buildMcpUrl(endpoint), headers: literal }
      : { url: buildMcpUrl(endpoint) };
  }

  throw new Error(`Unsupported client: ${client satisfies never}`);
}

/**
 * Pure-MCP HTTP entry (NOT-567): a `url` with no `command` — the
 * per-folder entry carrying the workspace header, or the headerless
 * global fallback. No executable lookup on the connection path.
 */
export function isHttpAgentDeckEntry(entry: unknown): boolean {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return false;
  }
  const record = entry as Record<string, unknown>;
  return typeof record.url === 'string' && typeof record.command !== 'string';
}

/**
 * Raw `x-agent-deck-workspace` header value from a pure-MCP HTTP entry
 * (NOT-567). Returned as-is: Cursor sends header values literally, so a
 * value carrying `${...}` interpolation is for the caller to flag, never
 * to resolve.
 */
export function readHttpWorkspaceHeader(entry: unknown): string | undefined {
  return readHttpHeader(entry, 'x-agent-deck-workspace');
}

/**
 * One named header value from a pure-MCP HTTP entry (NOT-1427): JSON
 * clients carry `headers`, Codex's JSON/object forms carry
 * `http_headers`. Returned as-is; never resolved or expanded.
 */
export function readHttpHeader(entry: unknown, headerName: string): string | undefined {
  if (!isHttpAgentDeckEntry(entry)) {
    return undefined;
  }
  const record = entry as Record<string, unknown>;
  for (const key of ['headers', 'http_headers'] as const) {
    const headers = record[key];
    if (!headers || typeof headers !== 'object' || Array.isArray(headers)) {
      continue;
    }
    const value = (headers as Record<string, unknown>)[headerName];
    if (typeof value === 'string' && value.length > 0) {
      return value;
    }
  }
  return undefined;
}

/**
 * True when a written entry presents the admin secret (NOT-1427): a
 * non-empty `x-agent-deck-standing-admin` literal header, or a Claude
 * Code `headersHelper` (which supplies the header at connect time).
 * Presence only — the value is never returned.
 */
export function entryPresentsStandingAdmin(entry: unknown): boolean {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return false;
  }
  const record = entry as Record<string, unknown>;
  if (typeof record.headersHelper === 'string' && record.headersHelper.trim().length > 0) {
    return true;
  }
  return readHttpHeader(entry, AGENT_DECK_STANDING_ADMIN_HEADER) !== undefined;
}

/**
 * Pre-1.7 Cursor/HTTP entries used bare `url` with no deck-assignment
 * launcher. Same url-without-command shape as {@link isHttpAgentDeckEntry};
 * kept under this name for the Claude legacy paths.
 */
export function isLegacyBareHttpAgentDeckEntry(entry: unknown): boolean {
  return isHttpAgentDeckEntry(entry);
}

export function isMcpLaunchEntry(entry: unknown): boolean {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return false;
  }
  const record = entry as Record<string, unknown>;
  if (typeof record.command !== 'string') {
    return false;
  }
  const commandName = record.command.replaceAll('\\', '/').split('/').pop();
  if (commandName !== 'agent-deck' && commandName !== 'agent-deck.cmd') {
    return false;
  }
  const args = record.args;
  return Array.isArray(args) && args.length === 1 && args[0] === 'mcp-launch';
}

/**
 * True when a JSON `agent-deck` entry is a legacy Claude Code launcher
 * entry (NOT-566): an `agent-deck mcp-launch` entry carrying
 * `type: 'stdio'` or an `AGENT_DECK_WORKSPACE` env pin. Every launcher
 * entry `use`/`setup --client claude` ever wrote carries at least one of
 * those markers — project entries carry both, global entries the type.
 *
 * Muse-shaped launcher entries carry the same command/args but never
 * `type` or the workspace pin, so they never match here; they match
 * {@link isLegacyMuseLaunchEntry} instead, and the upgrade rewrite
 * handles each marker with its own conversion (NOT-572).
 */
export function isLegacyClaudeLaunchEntry(entry: unknown): boolean {
  if (!isMcpLaunchEntry(entry)) {
    return false;
  }
  const record = entry as Record<string, unknown>;
  if (record.type === 'stdio') {
    return true;
  }
  const env = record.env;
  if (!env || typeof env !== 'object' || Array.isArray(env)) {
    return false;
  }
  const workspaceRoot = (env as Record<string, unknown>).AGENT_DECK_WORKSPACE;
  return typeof workspaceRoot === 'string' && workspaceRoot.length > 0;
}

/**
 * True when a JSON `agent-deck` entry is a legacy Muse launcher entry
 * (NOT-387 shape, retired NOT-572): an `agent-deck mcp-launch` entry
 * with neither Claude marker — no `type: 'stdio'`, no
 * `AGENT_DECK_WORKSPACE` env pin. Every launcher entry older
 * `use --client muse` and `setup --client muse --scope project` wrote
 * has exactly this shape (command/args/env only). Nothing builds it;
 * the upgrade path converts it to the HTTP shape (or removes it when
 * the folder has no assignment), and setup/use only detect it for
 * legacy warnings.
 */
export function isLegacyMuseLaunchEntry(entry: unknown): boolean {
  return isMcpLaunchEntry(entry) && !isLegacyClaudeLaunchEntry(entry);
}

export function readJsonFile(filePath: string): Record<string, unknown> {
  if (!fs.existsSync(filePath)) {
    return {};
  }

  const raw = sanitizeJsonText(fs.readFileSync(filePath, 'utf8').trim());
  if (!raw) {
    return {};
  }

  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object in ${filePath}`);
  }

  return parsed as Record<string, unknown>;
}

/**
 * Merge into Muse global settings: sets schema_version when absent, rejects
 * an incompatible existing schema version with an actionable error (caller
 * must leave the file untouched), and preserves every unrelated root key
 * and MCP server. Project .mcp.json uses the plain merge — it has no
 * schema_version and is shared with Claude Code.
 */
export function mergeMuseServerConfig(
  existing: Record<string, unknown>,
  entry: Record<string, unknown>,
  configPath: string,
): Record<string, unknown> {
  const schemaVersion = existing.schema_version;
  if (schemaVersion !== undefined && schemaVersion !== MUSE_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported schema_version in ${configPath}: expected ${MUSE_SCHEMA_VERSION}, found ${JSON.stringify(schemaVersion)}. ` +
        'Update Muse or fix the file manually, then re-run setup.',
    );
  }
  return {
    ...mergeMcpServerConfig(existing, entry),
    schema_version: MUSE_SCHEMA_VERSION,
  };
}

export function mergeMcpServerConfig(
  existing: Record<string, unknown>,
  entry: Record<string, unknown>,
): Record<string, unknown> {
  const currentServers = existing.mcpServers;
  const mcpServers =
    currentServers && typeof currentServers === 'object' && !Array.isArray(currentServers)
      ? { ...(currentServers as Record<string, unknown>) }
      : {};

  mcpServers['agent-deck'] = entry;

  return {
    ...existing,
    mcpServers,
  };
}

function windowsRefusalError(filePath: string): Error {
  return new Error(
    `Refusing to write the agent-deck admin secret into ${filePath}: it must be readable only by its owner. ` +
      `Fix: restrict the ACL to your user only (for example: icacls "${filePath}" /inheritance:r /grant:r %USERNAME%:F), then re-run setup.`,
  );
}

function currentWindowsUsername(): string | undefined {
  const fromEnv = process.env.USERNAME?.trim();
  if (fromEnv) {
    return fromEnv;
  }
  try {
    return os.userInfo().username?.trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Pure owner-only verdict over `icacls <file>` output (NOT-1427 repair
 * round 4): true only when an ACE line grants the current user and no
 * ACE line grants a broad principal. Matching is by ACE *principal* —
 * the token before `:(` on lines containing `:(` — never a substring
 * scan of the whole output: the first line echoes the file path
 * (e.g. `C:\Users\alice\...`), which contains the username but grants
 * nothing, and a merely similar principal (`alice2`) is not the owner
 * (`alice`). Broad principals are matched exactly (name or SID).
 */
export function windowsAclProvesOwnerOnly(aclOutput: string, username: string): boolean {
  const broadPrincipals = new Set([
    'everyone',
    's-1-1-0',
    'builtin\\users',
    's-1-5-32-545',
    'nt authority\\authenticated users',
    'authenticated users',
    's-1-5-11',
  ]);
  const bareName = username.split('\\').pop() ?? username;
  const ownerNames = new Set([username.toLowerCase(), bareName.toLowerCase()]);
  let ownerPresent = false;
  for (const line of aclOutput.split(/\r?\n/)) {
    const aceAt = line.indexOf(':(');
    if (aceAt < 0) {
      continue;
    }
    // ACE lines are indented continuations (`    DOMAIN\user:(F)`), so
    // the trimmed text before `:(` is the principal. It may itself
    // contain a space (`NT AUTHORITY\Authenticated Users`), and in
    // single-line listings it may be preceded by the file path — match
    // both the whole text and its last whitespace token, exactly.
    const before = line.slice(0, aceAt).trim().toLowerCase();
    if (!before) {
      continue;
    }
    const candidates = [before, before.split(/\s+/).pop() ?? before];
    // Broad principals may contain a space (`NT AUTHORITY\Authenticated
    // Users`) and, on a path-prefixed single-line listing, sit after the
    // echoed file path — match them as the whole text, the last token,
    // or a trailing suffix, never as a bare substring (a principal like
    // `not-everyone` must not match `everyone`).
    const isBroad = [...broadPrincipals].some(
      (principal) => candidates.includes(principal) || before.endsWith(` ${principal}`),
    );
    if (isBroad) {
      return false;
    }
    const ownerPresentForLine =
      candidates.some((principal) => {
        const principalBare = principal.split('\\').pop() ?? principal;
        return ownerNames.has(principal) || ownerNames.has(principalBare);
      }) ||
      // Spaced usernames (`DOMAIN\Alice Smith`) on a path-prefixed line:
      // the owner name trails the echoed path as a suffix.
      [...ownerNames].some((name) => name && before.endsWith(` ${name}`));
    if (ownerPresentForLine) {
      ownerPresent = true;
    }
  }
  return ownerPresent;
}

/**
 * Windows ACL equivalent of mode 600: remove inherited/group ACEs and
 * grant the current user full control, then verify via `icacls` that no
 * broad principal (Everyone, BUILTIN\Users, Authenticated Users) retains
 * access. Returns false when icacls is unavailable, fails, or the verify
 * output cannot prove the file is owner-only — callers must then refuse
 * the literal write (see {@link prepareUserOnlyConfigFile}).
 */
function tightenWindowsAclToOwner(filePath: string): boolean {
  const username = currentWindowsUsername();
  if (!username || !fs.existsSync(filePath)) {
    return false;
  }
  const grant = spawnSync(
    'icacls',
    [filePath, '/inheritance:r', '/grant:r', `${username}:F`],
    { encoding: 'utf8' },
  );
  if (grant.error || grant.status !== 0) {
    return false;
  }
  const listed = spawnSync('icacls', [filePath], { encoding: 'utf8' });
  if (listed.error || listed.status !== 0 || typeof listed.stdout !== 'string') {
    return false;
  }
  return windowsAclProvesOwnerOnly(listed.stdout, username);
}

/**
 * NOT-1427: a config file holding a literal admin-secret copy must be
 * readable by its owner alone. Tightens an existing file to mode 600
 * before the write and verifies after; when the mode cannot be made
 * owner-only the write stops with an error naming the file and the fix
 * (the secret value is never in the message). On Windows there are no
 * POSIX mode bits, so the equivalent ACL check/tightening runs through
 * `icacls` (see {@link tightenWindowsAclToOwner}); when that cannot
 * prove the file is owner-only the literal write is refused with the
 * same file-and-fix message — a literal secret is never written on the
 * strength of an unverified ACL. `platform` is injectable for tests.
 */
export function prepareUserOnlyConfigFile(
  filePath: string,
  mode = 0o600,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform === 'win32') {
    if (!fs.existsSync(filePath) || !tightenWindowsAclToOwner(filePath)) {
      throw windowsRefusalError(filePath);
    }
    return;
  }
  try {
    if (!fs.existsSync(filePath) || (fs.statSync(filePath).mode & 0o077) !== 0) {
      fs.chmodSync(filePath, mode);
    }
  } catch {
    throw new Error(
      `Refusing to write the agent-deck admin secret into ${filePath}: it must be readable only by its owner (mode 600). ` +
        `Fix: chmod 600 ${filePath}, then re-run setup.`,
    );
  }
  if ((fs.statSync(filePath).mode & 0o077) !== 0) {
    throw new Error(
      `Refusing to write the agent-deck admin secret into ${filePath}: it must be readable only by its owner (mode 600). ` +
        `Fix: chmod 600 ${filePath}, then re-run setup.`,
    );
  }
}

function enforceUserOnlyMode(filePath: string, mode: number): void {
  prepareUserOnlyConfigFile(filePath, mode);
}

/**
 * Pre-write gate for a file that will hold a literal admin secret: the
 * file is made owner-only (mode 600 / Windows ACL) BEFORE any secret
 * bytes land. A not-yet-existing file starts as an empty placeholder so
 * its permissions/ACL can be tightened first; when tightening fails the
 * placeholder is removed again and the error names the file and fix.
 * No secret is ever written into a file whose owner-only access was not
 * proven first.
 */
function prepareFileBeforeSecretWrite(filePath: string, mode: number): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  let createdEmpty = false;
  if (!fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, '', { encoding: 'utf8', mode });
    createdEmpty = true;
  }
  try {
    prepareUserOnlyConfigFile(filePath, mode);
  } catch (error) {
    if (createdEmpty) {
      try {
        fs.unlinkSync(filePath);
      } catch {
        // best effort: the placeholder holds no secret
      }
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Byte-preserving JSON writes for MCP configs (NOT-1427 repair): setup/use
// rewrite only the managed `agent-deck` entry (and Muse's top-level
// `schema_version`). Everything else in the file — formatting, whitespace,
// escapes, unrelated entries and keys — stays byte-identical. A small
// span-tracking JSON scanner locates the managed values in the existing
// text; when the new document differs anywhere else, or the text cannot
// be scanned, callers fall back to the legacy full serialization.
// ---------------------------------------------------------------------------

interface JsonSpanProp {
  key: string;
  keyStart: number;
  valueStart: number;
  valueEnd: number;
  commaAfter: number | undefined;
}

interface JsonObjectSpan {
  start: number;
  end: number;
  props: JsonSpanProp[];
}

function skipJsonWs(text: string, pos: number): number {
  let i = pos;
  while (i < text.length && (text[i] === ' ' || text[i] === '\t' || text[i] === '\n' || text[i] === '\r')) {
    i += 1;
  }
  return i;
}

function scanJsonString(text: string, pos: number): number {
  let i = pos + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '"') {
      return i + 1;
    }
    i += 1;
  }
  throw new Error('unterminated JSON string');
}

function scanJsonValue(text: string, pos: number): number {
  const start = skipJsonWs(text, pos);
  const ch = text[start];
  if (ch === '"') {
    return scanJsonString(text, start);
  }
  if (ch === '{') {
    return scanJsonObject(text, start).end;
  }
  if (ch === '[') {
    let i = skipJsonWs(text, start + 1);
    if (text[i] === ']') {
      return i + 1;
    }
    for (;;) {
      i = scanJsonValue(text, i);
      i = skipJsonWs(text, i);
      if (text[i] === ']') {
        return i + 1;
      }
      if (text[i] !== ',') {
        throw new Error('expected , or ] in JSON array');
      }
      i += 1;
    }
  }
  let i = start;
  while (i < text.length && !' \t\n\r,}]'.includes(text[i])) {
    i += 1;
  }
  if (i === start) {
    throw new Error('invalid JSON value');
  }
  return i;
}

function scanJsonObject(text: string, start: number): JsonObjectSpan {
  const props: JsonSpanProp[] = [];
  let i = skipJsonWs(text, start + 1);
  if (text[i] === '}') {
    return { start, end: i + 1, props };
  }
  for (;;) {
    i = skipJsonWs(text, i);
    const keyStart = i;
    const keyEnd = scanJsonString(text, i);
    const key = JSON.parse(text.slice(keyStart, keyEnd)) as string;
    i = skipJsonWs(text, keyEnd);
    if (text[i] !== ':') {
      throw new Error('expected : in JSON object');
    }
    const valueStart = skipJsonWs(text, i + 1);
    const valueEnd = scanJsonValue(text, valueStart);
    i = skipJsonWs(text, valueEnd);
    let commaAfter: number | undefined;
    if (text[i] === ',') {
      commaAfter = i;
      i += 1;
    }
    props.push({ key, keyStart, valueStart, valueEnd, commaAfter });
    i = skipJsonWs(text, i);
    if (text[i] === '}') {
      return { start, end: i + 1, props };
    }
    if (commaAfter === undefined) {
      throw new Error('expected , or } in JSON object');
    }
  }
}

function findLastSpanProp(obj: JsonObjectSpan, key: string): JsonSpanProp | undefined {
  for (let i = obj.props.length - 1; i >= 0; i -= 1) {
    if (obj.props[i].key === key) {
      return obj.props[i];
    }
  }
  return undefined;
}

function jsonLineIndentAt(text: string, pos: number): string {
  const lineStart = text.lastIndexOf('\n', pos - 1) + 1;
  const prefix = text.slice(lineStart, pos);
  return prefix.trim() === '' ? prefix : '';
}

function prettyJsonWithIndent(value: unknown, indent: string): string {
  return JSON.stringify(value, null, 2).split('\n').join(`\n${indent}`);
}

function spliceSpan(text: string, start: number, end: number, replacement: string): string {
  return `${text.slice(0, start)}${replacement}${text.slice(end)}`;
}

function childIndentOf(text: string, obj: JsonObjectSpan, parentIndent: string): string {
  if (obj.props.length > 0) {
    const detected = jsonLineIndentAt(text, obj.props[0].keyStart);
    if (detected) {
      return detected;
    }
  }
  return `${parentIndent}  `;
}

function insertSpanProp(
  text: string,
  obj: JsonObjectSpan,
  key: string,
  value: unknown,
  parentIndent: string,
): string {
  const childIndent = childIndentOf(text, obj, parentIndent);
  if (obj.props.length === 0) {
    const whole = prettyJsonWithIndent({ [key]: value }, parentIndent);
    return spliceSpan(text, obj.start, obj.end, whole);
  }
  const last = obj.props[obj.props.length - 1];
  const entryText = `${JSON.stringify(key)}: ${prettyJsonWithIndent(value, childIndent)}`;
  return spliceSpan(text, last.valueEnd, last.valueEnd, `,\n${childIndent}${entryText}`);
}

function removeSpanProp(text: string, obj: JsonObjectSpan, prop: JsonSpanProp): string {
  const index = obj.props.indexOf(prop);
  if (obj.props.length === 1) {
    return spliceSpan(text, prop.keyStart, prop.valueEnd, '');
  }
  if (index < obj.props.length - 1) {
    const end = (prop.commaAfter ?? prop.valueEnd - 1) + 1;
    return spliceSpan(text, prop.keyStart, end, '');
  }
  const previous = obj.props[index - 1];
  const start = previous.commaAfter ?? previous.valueEnd;
  return spliceSpan(text, start, prop.valueEnd, '');
}

function setObjectPropSpan(
  text: string,
  obj: JsonObjectSpan,
  key: string,
  value: unknown,
  parentIndent: string,
  present: boolean,
): string {
  const prop = findLastSpanProp(obj, key);
  if (!present) {
    return prop ? removeSpanProp(text, obj, prop) : text;
  }
  if (!prop) {
    return insertSpanProp(text, obj, key, value, parentIndent);
  }
  const indent = jsonLineIndentAt(text, prop.keyStart);
  return spliceSpan(text, prop.valueStart, prop.valueEnd, prettyJsonWithIndent(value, indent));
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function stableJsonStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableJsonStringify(entry)).join(',')}]`;
  }
  if (isPlainRecord(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJsonStringify(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'undefined';
}

/** The document with the managed keys removed, for difference detection. */
function withoutManagedJsonKeys(data: Record<string, unknown>): Record<string, unknown> {
  const clone = JSON.parse(JSON.stringify(data)) as Record<string, unknown>;
  // Managed top-level keys setup may set in the same file: Muse's
  // schema_version and the terminal statusLine (Claude Code's
  // ~/.claude.json holds both mcpServers and statusLine, and setup's
  // statusline install runs right after the MCP entry write).
  delete clone.schema_version;
  delete clone.statusLine;
  if (isPlainRecord(clone.mcpServers)) {
    delete clone.mcpServers['agent-deck'];
    // An mcpServers block that held only the managed entry normalizes to
    // absent, so "no block yet" and "block with just agent-deck" compare
    // equal on both sides.
    if (Object.keys(clone.mcpServers).length === 0) {
      delete clone.mcpServers;
    }
  }
  return clone;
}

/**
 * Splice only the managed changes (`schema_version`, `statusLine`,
 * `mcpServers.agent-deck`) from `next` into the existing JSON text,
 * preserving every other byte.
 * Returns null when `next` differs anywhere else, the existing text does
 * not scan as a JSON object, or the spliced result would not parse to
 * exactly `next` — callers then fall back to full serialization.
 */
export function spliceManagedJsonEntry(
  existingText: string,
  next: Record<string, unknown>,
): string | null {
  let text = existingText;
  let root: JsonObjectSpan;
  try {
    const rootStart = skipJsonWs(text, 0);
    if (text[rootStart] !== '{') {
      return null;
    }
    root = scanJsonObject(text, rootStart);
  } catch {
    return null;
  }
  const existingParsed = (() => {
    try {
      return JSON.parse(text) as Record<string, unknown>;
    } catch {
      return null;
    }
  })();
  if (!existingParsed || !isPlainRecord(existingParsed)) {
    return null;
  }
  if (
    stableJsonStringify(withoutManagedJsonKeys(existingParsed)) !==
    stableJsonStringify(withoutManagedJsonKeys(next))
  ) {
    return null;
  }

  // Managed top-level keys (Muse schema_version, statusLine): set or
  // remove each by splicing only its value span. Re-scan between edits
  // because each splice may shift offsets.
  for (const managedKey of ['schema_version', 'statusLine'] as const) {
    const present = Object.prototype.hasOwnProperty.call(next, managedKey);
    const currentRoot = scanJsonObject(text, skipJsonWs(text, 0));
    text = setObjectPropSpan(text, currentRoot, managedKey, next[managedKey], '', present);
  }

  // mcpServers.agent-deck. Re-scan after the schema_version splice,
  // which may have shifted offsets.
  root = scanJsonObject(text, skipJsonWs(text, 0));
  const nextServers = next.mcpServers;
  const existingServersProp = findLastSpanProp(root, 'mcpServers');
  if (nextServers !== undefined && !isPlainRecord(nextServers)) {
    return null;
  }
  if (existingServersProp && text[existingServersProp.valueStart] !== '{') {
    return null;
  }
  const nextHasEntry =
    isPlainRecord(nextServers) &&
    Object.prototype.hasOwnProperty.call(nextServers, 'agent-deck');
  if (!existingServersProp) {
    if (nextServers === undefined) {
      // No mcpServers on either side (schema_version splice above stands).
    } else if (!nextHasEntry) {
      return null;
    } else {
      text = insertSpanProp(text, root, 'mcpServers', nextServers, '');
    }
  } else {
    const serversProp = findLastSpanProp(root, 'mcpServers');
    if (!serversProp) {
      return null;
    }
    const serversObj = scanJsonObject(text, serversProp.valueStart);
    const serversIndent = jsonLineIndentAt(text, serversProp.keyStart);
    if (nextServers === undefined) {
      // Existing servers would be dropped wholesale — only splice-safe
      // when removing the entry leaves them otherwise identical, which
      // the difference check above already guarantees for next present;
      // an absent next mcpServers with surviving servers is a managed
      // removal of the whole block, handled by the fallback instead.
      return null;
    }
    const nextEntry = isPlainRecord(nextServers) ? nextServers['agent-deck'] : undefined;
    text = setObjectPropSpan(
      text,
      serversObj,
      'agent-deck',
      nextEntry,
      serversIndent,
      nextHasEntry,
    );
  }

  try {
    const reparsed = JSON.parse(text) as Record<string, unknown>;
    if (stableJsonStringify(reparsed) !== stableJsonStringify(next)) {
      return null;
    }
  } catch {
    return null;
  }
  return text;
}

export function writeJsonFile(
  filePath: string,
  data: Record<string, unknown>,
  options?: { mode?: number },
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  // Compute the bytes before the owner-only gate may create an empty
  // placeholder file. When only the managed MCP entry changes, splice
  // it into the existing text so unrelated bytes stay byte-identical.
  let content = `${JSON.stringify(data, null, 2)}\n`;
  if (fs.existsSync(filePath)) {
    const raw = fs.readFileSync(filePath, 'utf8');
    if (raw.trim()) {
      content = spliceManagedJsonEntry(raw, data) ?? content;
    }
  }
  if (options?.mode !== undefined) {
    prepareFileBeforeSecretWrite(filePath, options.mode);
  }
  fs.writeFileSync(filePath, content, {
    encoding: 'utf8',
    ...(options?.mode !== undefined ? { mode: options.mode } : {}),
  });
  if (options?.mode !== undefined) {
    enforceUserOnlyMode(filePath, options.mode);
  }
}

export function readTextFile(filePath: string): string {
  if (!fs.existsSync(filePath)) {
    return '';
  }
  return fs.readFileSync(filePath, 'utf8');
}

export function writeTextFile(filePath: string, text: string, options?: { mode?: number }): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  if (options?.mode !== undefined) {
    prepareFileBeforeSecretWrite(filePath, options.mode);
  }
  fs.writeFileSync(filePath, text, {
    encoding: 'utf8',
    ...(options?.mode !== undefined ? { mode: options.mode } : {}),
  });
  if (options?.mode !== undefined) {
    enforceUserOnlyMode(filePath, options.mode);
  }
}

/**
 * Matches our managed Codex section headers: the `[mcp_servers.agent-deck]`
 * parent plus any `[mcp_servers.agent-deck.<sub>]` sub-table (the layout
 * `codex mcp add --env` writes). Bare or quoted key, whitespace-tolerant,
 * with any trailing comment. Never matches a merely prefixed sibling such
 * as `[mcp_servers.agent-deck-env]`.
 */
const CODEX_AGENT_DECK_SECTION_RE =
  /^\s*\[\s*mcp_servers\s*\.\s*("agent-deck"|'agent-deck'|agent-deck)\s*(\.\s*[^\]#]+)?\]\s*(?:#.*)?$/;

/** Matches a bare `[mcp_servers]` section header holding dotted/inline keys. */
const CODEX_MCP_SERVERS_SECTION_RE =
  /^\s*\[\s*("mcp_servers"|'mcp_servers'|mcp_servers)\s*\]\s*(?:#.*)?$/;

/** Matches an `agent-deck` key definition start inside `[mcp_servers]`. */
const CODEX_MCP_SERVERS_AGENT_DECK_KEY_RE =
  /^\s*("agent-deck"|'agent-deck'|agent-deck)\s*(?=[.=])/;

function isTomlSectionHeader(line: string): boolean {
  return line.trimStart().startsWith('[');
}

/**
 * Net `{`/`[` minus `}`/`]` depth change of one TOML line, ignoring string
 * literals and `#` comments so braces inside values never unbalance the
 * scan. Used to skip multi-line inline tables when removing stale keys.
 */
function tomlBracketDelta(line: string): number {
  let code = '';
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (ch === '"') {
      i += 1;
      while (i < line.length && line[i] !== '"') {
        i += line[i] === '\\' ? 2 : 1;
      }
      i += 1;
    } else if (ch === "'") {
      i += 1;
      while (i < line.length && line[i] !== "'") {
        i += 1;
      }
      i += 1;
    } else if (ch === '#') {
      break;
    } else {
      code += ch;
      i += 1;
    }
  }
  let delta = 0;
  for (const c of code) {
    if (c === '{' || c === '[') {
      delta += 1;
    } else if (c === '}' || c === ']') {
      delta -= 1;
    }
  }
  return delta;
}

export function escapeTomlBasicString(value: string): string {
  return value
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('\n', '\\n')
    .replaceAll('\r', '\\r')
    .replaceAll('\t', '\\t');
}

/**
 * Canonical `[mcp_servers.agent-deck]` TOML block (NOT-563). No trailing
 * newline — the merge helper owns file framing.
 */
export function formatCodexMcpSection(entry: CodexAgentDeckEntry): string {
  const headers = Object.entries(entry.http_headers)
    .map(
      ([name, value]) => `"${escapeTomlBasicString(name)}" = "${escapeTomlBasicString(value)}"`,
    )
    .join(', ');
  return [
    '[mcp_servers.agent-deck]',
    `url = "${escapeTomlBasicString(entry.url)}"`,
    `http_headers = { ${headers} }`,
  ].join('\n');
}

/**
 * Canonical headerless `[mcp_servers.agent-deck]` TOML block: the global
 * unassigned-folder fallback (NOT-565, design §4). Same-name per-folder
 * entries written by `agent-deck use` shadow it. No trailing newline —
 * the merge helper owns file framing.
 */
export function formatCodexGlobalFallbackSection(
  endpoint: McpEndpoint,
  options?: { standingAdmin?: StandingAdminPresentation },
): string {
  const lines = [
    '[mcp_servers.agent-deck]',
    `url = "${escapeTomlBasicString(buildMcpUrl(endpoint))}"`,
  ];
  const literal = literalStandingAdminHeader(options?.standingAdmin);
  if (literal) {
    const headers = Object.entries(literal)
      .map(
        ([name, value]) => `"${escapeTomlBasicString(name)}" = "${escapeTomlBasicString(value)}"`,
      )
      .join(', ');
    lines.push(`http_headers = { ${headers} }`);
  }
  return lines.join('\n');
}

/**
 * True when Codex TOML defines any `agent-deck` server entry (NOT-574):
 * a managed `[mcp_servers.agent-deck]` section (or sub-table) in any
 * transport, or a dotted/inline `agent-deck` key under a bare
 * `[mcp_servers]` section. Other servers never match; a merely prefixed
 * sibling such as `[mcp_servers.agent-deck-env]` never matches.
 */
export function codexTomlHasAgentDeckEntry(existingText: string): boolean {
  if (!existingText.includes('agent-deck')) {
    return false;
  }
  const lines = existingText.split('\n');
  const headerKind = new Map<number, 'managed' | 'servers' | 'other'>();
  for (const [index, line] of lines.entries()) {
    if (!isTomlSectionHeader(line)) {
      continue;
    }
    if (CODEX_AGENT_DECK_SECTION_RE.test(line)) {
      return true;
    }
    if (CODEX_MCP_SERVERS_SECTION_RE.test(line)) {
      headerKind.set(index, 'servers');
    } else {
      headerKind.set(index, 'other');
    }
  }
  const headerIdxs = [...headerKind.keys()];
  const rangeEnd = (headerIdx: number): number => {
    for (const candidate of headerIdxs) {
      if (candidate > headerIdx) {
        return candidate;
      }
    }
    return lines.length;
  };
  for (const [headerIdx, kind] of headerKind) {
    if (kind !== 'servers') {
      continue;
    }
    const end = rangeEnd(headerIdx);
    let depth = 0;
    let index = headerIdx + 1;
    while (index < end) {
      const line = lines[index];
      if (depth === 0 && CODEX_MCP_SERVERS_AGENT_DECK_KEY_RE.test(line)) {
        return true;
      }
      depth += tomlBracketDelta(line);
      if (depth < 0) {
        depth = 0;
      }
      index += 1;
    }
  }
  return false;
}

/**
 * True when Codex TOML defines the `agent-deck` server through the legacy
 * stdio launcher (NOT-566): a managed `[mcp_servers.agent-deck]` section
 * (or sub-table) whose body mentions `mcp-launch`, or a dotted/inline
 * `agent-deck` key under a bare `[mcp_servers]` section mentioning it.
 * Pure-HTTP sections, custom entries, and other servers never match —
 * only what the legacy-upgrade rewrite owns.
 */
export function codexTomlHasLauncherEntry(existingText: string): boolean {
  if (!existingText.includes('mcp-launch')) {
    return false;
  }
  const lines = existingText.split('\n');
  const headerKind = new Map<number, 'managed' | 'servers' | 'other'>();
  for (const [index, line] of lines.entries()) {
    if (!isTomlSectionHeader(line)) {
      continue;
    }
    if (CODEX_AGENT_DECK_SECTION_RE.test(line)) {
      headerKind.set(index, 'managed');
    } else if (CODEX_MCP_SERVERS_SECTION_RE.test(line)) {
      headerKind.set(index, 'servers');
    } else {
      headerKind.set(index, 'other');
    }
  }
  const headerIdxs = [...headerKind.keys()];
  const rangeEnd = (headerIdx: number): number => {
    for (const candidate of headerIdxs) {
      if (candidate > headerIdx) {
        return candidate;
      }
    }
    return lines.length;
  };

  for (const [headerIdx, kind] of headerKind) {
    const end = rangeEnd(headerIdx);
    if (kind === 'managed') {
      for (let index = headerIdx + 1; index < end; index += 1) {
        if (lines[index].includes('mcp-launch')) {
          return true;
        }
      }
      continue;
    }
    if (kind !== 'servers') {
      continue;
    }
    // Dotted/inline agent-deck definitions, same top-level-key rule as
    // the merge: a nested `agent-deck` key inside another server's inline
    // table belongs to that server, not to us.
    let depth = 0;
    let index = headerIdx + 1;
    while (index < end) {
      const line = lines[index];
      if (depth === 0 && CODEX_MCP_SERVERS_AGENT_DECK_KEY_RE.test(line)) {
        let block = line;
        depth += tomlBracketDelta(line);
        index += 1;
        while (depth > 0 && index < end) {
          block += `\n${lines[index]}`;
          depth += tomlBracketDelta(lines[index]);
          index += 1;
        }
        depth = 0;
        if (block.includes('mcp-launch')) {
          return true;
        }
        continue;
      }
      depth += tomlBracketDelta(line);
      if (depth < 0) {
        depth = 0;
      }
      index += 1;
    }
  }
  return false;
}

/**
 * True when Codex TOML's `agent-deck` entry presents the standing-admin
 * header (NOT-1427): the header name appears in a managed
 * `[mcp_servers.agent-deck]` section (or sub-table) or in a bare/dotted
 * `agent-deck` definition under `[mcp_servers]`. Presence only — the
 * value is never extracted.
 */
export function codexTomlPresentsStandingAdmin(existingText: string): boolean {
  if (!existingText.includes(AGENT_DECK_STANDING_ADMIN_HEADER)) {
    return false;
  }
  const lines = existingText.split('\n');
  let inManaged = false;
  let inServers = false;
  let depth = 0;
  let inAgentDeckBlock = false;
  for (const line of lines) {
    if (isTomlSectionHeader(line)) {
      inManaged = CODEX_AGENT_DECK_SECTION_RE.test(line);
      inServers = CODEX_MCP_SERVERS_SECTION_RE.test(line);
      depth = 0;
      inAgentDeckBlock = false;
      continue;
    }
    if (inManaged && line.includes(AGENT_DECK_STANDING_ADMIN_HEADER)) {
      return true;
    }
    if (inServers) {
      if (depth === 0 && CODEX_MCP_SERVERS_AGENT_DECK_KEY_RE.test(line)) {
        inAgentDeckBlock = true;
      }
      if (inAgentDeckBlock && line.includes(AGENT_DECK_STANDING_ADMIN_HEADER)) {
        return true;
      }
      depth += tomlBracketDelta(line);
      if (depth <= 0) {
        depth = 0;
        inAgentDeckBlock = false;
      }
    }
  }
  return false;
}

/**
 * Merge our managed section into existing Codex TOML, preserving every
 * unrelated byte. Stale agent-deck content in any form is removed first:
 * the parent section, every `[mcp_servers.agent-deck.<sub>]` sub-table
 * wherever it sits, and dotted/inline `agent-deck` keys under a bare
 * `[mcp_servers]` section (multi-line inline tables included). The first
 * managed section is replaced in place with its header normalized to the
 * bare form; otherwise the section is appended after a blank separator.
 * Idempotent: merging twice yields byte-identical text. The result ends
 * with exactly one newline when the section is the last content.
 */
export function mergeCodexTomlConfig(existingText: string, section: string): string {
  const lines = existingText.split('\n');
  const headerKind = new Map<number, 'managed' | 'servers' | 'other'>();
  for (const [index, line] of lines.entries()) {
    if (!isTomlSectionHeader(line)) {
      continue;
    }
    if (CODEX_AGENT_DECK_SECTION_RE.test(line)) {
      headerKind.set(index, 'managed');
    } else if (CODEX_MCP_SERVERS_SECTION_RE.test(line)) {
      headerKind.set(index, 'servers');
    } else {
      headerKind.set(index, 'other');
    }
  }
  const headerIdxs = [...headerKind.keys()];
  const rangeEnd = (headerIdx: number): number => {
    for (const candidate of headerIdxs) {
      if (candidate > headerIdx) {
        return candidate;
      }
    }
    return lines.length;
  };

  // Dotted/inline agent-deck definitions inside bare [mcp_servers] bodies.
  // Only top-level keys count, so a nested `agent-deck` key inside another
  // server's inline table is left alone.
  const removed = new Set<number>();
  for (const [headerIdx, kind] of headerKind) {
    if (kind !== 'servers') {
      continue;
    }
    const end = rangeEnd(headerIdx);
    let depth = 0;
    let index = headerIdx + 1;
    while (index < end) {
      const line = lines[index];
      if (depth === 0 && CODEX_MCP_SERVERS_AGENT_DECK_KEY_RE.test(line)) {
        depth += tomlBracketDelta(line);
        removed.add(index);
        index += 1;
        while (depth > 0 && index < end) {
          depth += tomlBracketDelta(lines[index]);
          removed.add(index);
          index += 1;
        }
        depth = 0;
        continue;
      }
      depth += tomlBracketDelta(line);
      if (depth < 0) {
        depth = 0;
      }
      index += 1;
    }
    // A removed key block takes one following blank separator with it when
    // it sits right after the header or between blank lines, so no doubled
    // blank line is left behind.
    for (let i = headerIdx + 1; i < end; i += 1) {
      if (!removed.has(i) || (i > headerIdx + 1 && removed.has(i - 1))) {
        continue;
      }
      let blockEnd = i;
      while (blockEnd + 1 < end && removed.has(blockEnd + 1)) {
        blockEnd += 1;
      }
      const after = blockEnd + 1;
      const beforeIsSeparator = i === headerIdx + 1 || lines[i - 1].trim() === '';
      if (after < end && !removed.has(after) && lines[after].trim() === '' && beforeIsSeparator) {
        removed.add(after);
      }
      i = blockEnd;
    }
  }

  const managedHeaders = headerIdxs.filter((index) => headerKind.get(index) === 'managed');
  const appendSection = (text: string): string => {
    let framed = text;
    if (framed !== '' && !framed.endsWith('\n')) {
      framed += '\n';
    }
    if (framed !== '' && !framed.endsWith('\n\n')) {
      framed += '\n';
    }
    return `${framed}${section}\n`;
  };
  if (managedHeaders.length === 0) {
    if (removed.size === 0) {
      return appendSection(existingText);
    }
    // Only dotted/inline definitions: drop them, then append. Inserting a
    // section header mid-body would reparent the remaining [mcp_servers]
    // keys under agent-deck.
    return appendSection(lines.filter((_, index) => !removed.has(index)).join('\n'));
  }

  for (const headerIdx of managedHeaders) {
    const end = rangeEnd(headerIdx);
    for (let index = headerIdx; index < end; index += 1) {
      removed.add(index);
    }
  }
  const first = managedHeaders[0];
  const firstEnd = rangeEnd(first);
  let nextKept = firstEnd;
  while (nextKept < lines.length && removed.has(nextKept)) {
    nextKept += 1;
  }
  // Keep one blank separator before the next surviving content when the
  // removed block had any: trailing blanks of the replaced range or blanks
  // in the gap up to the next kept line.
  let hadSeparator = false;
  for (let index = firstEnd - 1; index > first; index -= 1) {
    if (lines[index].trim() === '') {
      hadSeparator = true;
    } else {
      break;
    }
  }
  if (!hadSeparator) {
    for (let index = firstEnd; index < nextKept; index += 1) {
      if (lines[index].trim() === '') {
        hadSeparator = true;
        break;
      }
    }
  }
  const out: string[] = [];
  for (let index = 0; index < first; index += 1) {
    if (!removed.has(index)) {
      out.push(lines[index]);
    }
  }
  out.push(...section.split('\n'));
  const rest: string[] = [];
  for (let index = nextKept; index < lines.length; index += 1) {
    if (!removed.has(index)) {
      rest.push(lines[index]);
    }
  }
  if (hadSeparator && rest.some((line) => line.trim() !== '')) {
    out.push('');
  }
  out.push(...rest);
  const merged = out.join('\n');
  return merged.endsWith('\n') ? merged : `${merged}\n`;
}

/** Resolve symlinks (e.g. macOS /var → /private/var) for prefix compares. */
function canonicalizePath(filePath: string): string {
  const absolute = path.resolve(filePath);
  try {
    return fs.realpathSync(absolute);
  } catch {
    let ancestor = absolute;
    const rest: string[] = [];
    while (!fs.existsSync(ancestor)) {
      const parent = path.dirname(ancestor);
      if (parent === ancestor) {
        return absolute;
      }
      rest.unshift(path.basename(ancestor));
      ancestor = parent;
    }
    try {
      return path.join(fs.realpathSync(ancestor), ...rest);
    } catch {
      return absolute;
    }
  }
}

function gitToplevelFor(dir: string): string | undefined {
  let probe = canonicalizePath(dir);
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) {
      break;
    }
    probe = parent;
  }
  try {
    const result = spawnSync('git', ['-C', probe, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      env: gitChildEnv(),
    });
    if (result.status !== 0 || typeof result.stdout !== 'string') {
      return undefined;
    }
    const top = result.stdout.trim();
    return top ? canonicalizePath(top) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * NOT-1427 repair round 3: a literal standing-admin header in a per-folder
 * config inside a git work tree must never become committable. When the
 * file is untracked, its repo-relative path is added to `.git/info/exclude`
 * (local-only, via {@link ensureGitExcluded}) before the caller writes the
 * literal. When the file is already tracked (`git ls-files`), the literal
 * is refused: the presentation downgrades to the headerless shape with a
 * warning naming the file and the fix (`git rm --cached <path>`, then
 * re-run). The guard fails closed (NOT-1427 repair round 4): when
 * `git ls-files` cannot prove the file untracked (any exit other than
 * 0/1), or the exclude pattern cannot be added and verified in
 * `.git/info/exclude`, the literal is likewise refused with a warning.
 * Repair round 5 closes the remaining fail-open paths: the repo is
 * resolved from the file's own directory (a nested repo is protected by
 * its own exclude, not an outer repo's), a `.git` marker in any
 * ancestor whose repo cannot be resolved (corrupt HEAD, dubious
 * ownership, missing git) fails closed instead of reading as "outside
 * a repo", and the exclude is verified with `git check-ignore` — a
 * pattern merely present in `.git/info/exclude` loses to a `.gitignore`
 * negation by precedence, so presence alone does not prove the file
 * uncommittable. Outside a git work tree — or for non-literal
 * presentations — the presentation is returned unchanged. The secret
 * value is never in the warning.
 */
export function guardLiteralStandingAdminAgainstGit(
  presentation: StandingAdminPresentation | undefined,
  filePath: string,
  workspaceRoot: string,
): StandingAdminPresentation | undefined {
  if (!presentation || presentation.kind !== 'literal' || !presentation.secret) {
    return presentation;
  }
  const displayPath = path.resolve(filePath);
  const fileDir = path.dirname(canonicalizePath(filePath));
  // Resolve the repo that could actually commit this file: the nearest
  // one above the file's directory, not the workspace root (a nested
  // repo's `git add -A` ignores an outer repo's info/exclude).
  const toplevel = gitToplevelFor(fileDir) ?? gitToplevelFor(workspaceRoot);
  if (!toplevel) {
    // No repo resolved. A `.git` marker in any ancestor means we are
    // inside a repo git merely cannot read right now (corrupt HEAD,
    // safe.directory/dubious ownership, git binary missing) — fail
    // closed rather than write a committable literal (round 5).
    if (hasGitMarkerInAncestors(fileDir) || hasGitMarkerInAncestors(canonicalizePath(workspaceRoot))) {
      console.warn(
        `Refusing to write the agent-deck admin secret into ${displayPath}: it is inside a git work tree, but the repository could not be resolved (git rev-parse failed), so the file cannot be excluded from commits. Wrote the headerless entry instead. ` +
          `Fix: repair the repository state (or install git), then re-run setup/use.`,
      );
      return undefined;
    }
    return presentation;
  }
  const absolute = canonicalizePath(filePath);
  const rel = path.relative(toplevel, absolute);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    // The file is outside the resolved repo. If its own ancestors carry
    // a `.git` marker, its repo merely failed to resolve — fail closed;
    // with no marker anywhere it is genuinely outside any work tree.
    if (hasGitMarkerInAncestors(fileDir)) {
      console.warn(
        `Refusing to write the agent-deck admin secret into ${displayPath}: it is inside a git work tree, but that repository could not be resolved, so the file cannot be excluded from commits. Wrote the headerless entry instead. ` +
          `Fix: repair the repository state (or install git), then re-run setup/use.`,
      );
      return undefined;
    }
    return presentation;
  }
  const relPosix = rel.split(path.sep).join('/');
  // Escape gitignore glob metacharacters so the anchored pattern names
  // exactly this path (a folder named e.g. `a[b]` is literal, not a
  // character class).
  const excludePattern = `/${relPosix.replace(/\\/g, '\\\\').replace(/[*?[]/g, '\\$&')}`;
  let tracked: boolean;
  try {
    const result = spawnSync(
      'git',
      ['-C', toplevel, 'ls-files', '--error-unmatch', '--', relPosix],
      { encoding: 'utf8', env: gitChildEnv() },
    );
    // `git ls-files --error-unmatch` exits 0 (tracked) or 1 (untracked);
    // any other outcome (128 on a corrupt index, spawn failure) means
    // tracked state is unverifiable — fail closed rather than guess
    // "untracked" and write the literal where it could be committed
    // (NOT-1427 repair round 4).
    if (result.error || (result.status !== 0 && result.status !== 1)) {
      console.warn(
        `Refusing to write the agent-deck admin secret into ${displayPath}: could not verify whether it is git-tracked (git ls-files failed). Wrote the headerless entry instead. ` +
          `Fix: run \`git ls-files\` inside the repo (repairing a corrupt index if reported), then re-run setup/use.`,
      );
      return undefined;
    }
    tracked = result.status === 0;
  } catch {
    console.warn(
      `Refusing to write the agent-deck admin secret into ${displayPath}: could not verify whether it is git-tracked. Wrote the headerless entry instead. ` +
        `Fix: check the repository state inside the repo, then re-run setup/use.`,
    );
    return undefined;
  }
  if (tracked) {
    console.warn(
      `Refusing to write the agent-deck admin secret into tracked file ${displayPath}: a literal standing-admin header there could be committed and published. Wrote the headerless entry instead. ` +
        `Fix: untrack it (git rm --cached ${relPosix}), then re-run setup/use so the entry is excluded via .git/info/exclude.`,
    );
    return undefined;
  }
  try {
    ensureGitExcluded(toplevel, [excludePattern]);
  } catch {
    console.warn(
      `Refusing to write the agent-deck admin secret into ${displayPath}: could not add ${excludePattern} to .git/info/exclude, so the literal could be committed. Wrote the headerless entry instead. ` +
        `Fix: add ${excludePattern} to ${path.join(toplevel, '.git', 'info', 'exclude')}, then re-run setup/use.`,
    );
    return undefined;
  }
  // Verify the exclude actually landed: ensureGitExcluded silently
  // no-ops when its own git probe fails, which would leave the literal
  // committable. Only a verified pattern lets the literal through.
  if (!gitExcludeContains(toplevel, excludePattern)) {
    console.warn(
      `Refusing to write the agent-deck admin secret into ${displayPath}: ${excludePattern} is not present in .git/info/exclude, so the literal could be committed. Wrote the headerless entry instead. ` +
        `Fix: add ${excludePattern} to .git/info/exclude, then re-run setup/use.`,
    );
    return undefined;
  }
  // Verify git itself ignores the file (round 5): a `.gitignore`
  // negation outranks `.git/info/exclude` by precedence, so a present
  // pattern does not prove the file uncommittable. `git check-ignore
  // --no-index` exits 0 only when some ignore source actually covers
  // the path; anything else (not ignored, git error) fails closed.
  if (!gitPathIsIgnored(toplevel, relPosix)) {
    console.warn(
      `Refusing to write the agent-deck admin secret into ${displayPath}: git does not actually ignore it (git check-ignore disagrees with .git/info/exclude — a .gitignore negation outranks the exclude), so the literal could be committed. Wrote the headerless entry instead. ` +
        `Fix: remove the .gitignore negation for ${relPosix} (or untrack the file), then re-run setup/use.`,
    );
    return undefined;
  }
  return presentation;
}

/** True when `.git/info/exclude` in `toplevel` carries `pattern` as a line. */
function gitExcludeContains(toplevel: string, pattern: string): boolean {
  try {
    const result = spawnSync('git', ['-C', toplevel, 'rev-parse', '--git-path', 'info/exclude'], {
      encoding: 'utf8',
      env: gitChildEnv(),
    });
    if (result.status !== 0 || typeof result.stdout !== 'string' || !result.stdout.trim()) {
      return false;
    }
    const excludeRel = result.stdout.trim();
    const excludePath = path.isAbsolute(excludeRel) ? excludeRel : path.resolve(toplevel, excludeRel);
    const existing = fs.readFileSync(excludePath, 'utf8');
    return existing.split(/\r?\n/).some((line) => line.trim() === pattern);
  } catch {
    return false;
  }
}

/**
 * Filesystem-only `.git` marker probe (round 5): true when any ancestor
 * of `dir` carries a `.git` entry (directory for a normal repo, file for
 * a worktree/submodule). Used to tell "outside any repo" apart from
 * "inside a repo git cannot currently resolve" when rev-parse fails.
 */
function hasGitMarkerInAncestors(dir: string): boolean {
  let current = canonicalizePath(dir);
  for (;;) {
    try {
      if (fs.existsSync(path.join(current, '.git'))) {
        return true;
      }
    } catch {
      // unreadable level — keep climbing; the verdict stays fail-closed
      // only on a positive marker, and an unreadable ancestor of a real
      // repo still has its marker found at or below the repo root level
      // checked on the way up.
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return false;
    }
    current = parent;
  }
}

/**
 * True only when `git check-ignore --no-index` proves `relPosix` is
 * actually ignored in `toplevel` (exit 0). Any other outcome — not
 * ignored (1), git error (128), spawn failure — is false, so callers
 * fail closed.
 */
function gitPathIsIgnored(toplevel: string, relPosix: string): boolean {
  try {
    const result = spawnSync('git', ['-C', toplevel, 'check-ignore', '-q', '--no-index', '--', relPosix], {
      encoding: 'utf8',
      env: gitChildEnv(),
    });
    return !result.error && result.status === 0;
  } catch {
    return false;
  }
}

/**
 * NOT-597: shared per-folder writer used by `agent-deck use` and by the
 * daemon's human-approved assignment path. Writes only inside
 * `workspaceRoot` (project scope): JSON entries via
 * `mergeMcpServerConfig`, Codex TOML via `mergeCodexTomlConfig`.
 * Callers pass the explicit client list; `use` maps its `--client` flag,
 * the daemon passes cursor+claude+codex so later sessions start assigned
 * regardless of host. Never touches the global headerless fallback —
 * that is `setup`'s job.
 */
export function writePerFolderMcpEntries(
  workspaceRoot: string,
  endpoint: McpEndpoint,
  clients: McpClient[],
  options?: { standingAdmin?: Partial<Record<McpClient, StandingAdminPresentation>> },
): Array<{ client: McpClient; path: string }> {
  const written: Array<{ client: McpClient; path: string }> = [];
  const root = path.resolve(workspaceRoot);
  for (const client of clients) {
    if (client === 'claude-desktop') {
      // Claude Desktop uses the launcher (no per-folder HTTP entry).
      continue;
    }
    // NOT-571: `muse` writes the same headed `.mcp.json` entry Claude
    // writes (same file, same shape) — idempotent when both are passed.
    const configPath = resolveConfigPath(client, 'project', root);
    const resolved = path.resolve(configPath);
    if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
      throw new Error(`Refusing to write MCP config outside the workspace: ${configPath}`);
    }
    // NOT-1427 repair round 3: inside a git work tree, untracked managed
    // configs are excluded before the literal lands, and a tracked config
    // downgrades to the headerless shape with a warning (never publish
    // the admin secret via `git add -A`).
    const standingAdmin = guardLiteralStandingAdminAgainstGit(
      options?.standingAdmin?.[client],
      configPath,
      root,
    );
    const literalMode = standingAdmin?.kind === 'literal' ? { mode: 0o600 } : undefined;
    if (client === 'codex') {
      const section = formatCodexMcpSection(
        buildCodexAgentDeckEntry(endpoint, { workspaceRoot: root, standingAdmin }),
      );
      writeTextFile(configPath, mergeCodexTomlConfig(readTextFile(configPath), section), literalMode);
      written.push({ client, path: configPath });
      continue;
    }
    const entry = buildAgentDeckEntry(client, endpoint, { workspaceRoot: root, standingAdmin });
    const merged = mergeMcpServerConfig(readJsonFile(configPath), entry);
    writeJsonFile(configPath, merged, literalMode);
    written.push({ client, path: configPath });
  }
  return written;
}
