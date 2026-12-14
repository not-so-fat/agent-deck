import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';



export type CodexClassification =
  | 'missing'
  | 'disabled'
  | 'compatible'
  | 'version-mismatch'
  | 'legacy-http'
  | 'unknown-transport'
  | 'ambiguous-source';

export type CodexTransport = 'mcp-launch' | 'direct-http' | 'none' | 'unknown';

export type CodexRunResult = { code: number; stdout: string; stderr: string };
export type CodexRunner = (args: string[]) => Promise<CodexRunResult>;

export const AGENT_DECK_PLUGIN_NAME = 'agent-deck';
export const DEFAULT_PLUGIN_SELECTOR = 'agent-deck@agent-deck';
const OFFICIAL_MARKETPLACE_URL = 'https://github.com/not-so-fat/agent-deck.git';

function codexBin(): string {
  return process.env.CODEX_BIN?.trim() || 'codex';
}

/**
 * NOT-576: every `codex` subprocess is time-bounded so a hung Codex CLI
 * can never block `agent-deck upgrade` forever. Default 60s, overridable
 * by `AGENT_DECK_CODEX_TIMEOUT_MS` (positive integer milliseconds).
 */
export function codexTimeoutMs(): number {
  const raw = process.env.AGENT_DECK_CODEX_TIMEOUT_MS?.trim();
  if (raw) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.floor(parsed);
    }
  }
  return 60_000;
}

function codexTimeoutResult(args: string[], timeoutMs: number, stdout = '', stderr = ''): CodexRunResult {
  const line = `codex ${args.join(' ')} timed out after ${timeoutMs}ms`;
  return { code: 1, stdout, stderr: stderr ? `${stderr}\n${line}` : line };
}

/**
 * NOT-576: race an injected runner against the same timeout so a runner
 * that never settles still yields a reportable failure. The real
 * `runCodexCommand` already bounds and kills its own subprocess, so it
 * runs directly: wrapping it would resolve first (same duration, earlier
 * timer) and let the CLI exit before its SIGKILL timer fires, orphaning
 * the hung child.
 */
async function runRunnerWithTimeout(runner: CodexRunner, args: string[]): Promise<CodexRunResult> {
  if (runner === runCodexCommand) {
    return runner(args);
  }
  const timeoutMs = codexTimeoutMs();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeoutPromise = new Promise<CodexRunResult>((resolve) => {
      timer = setTimeout(() => {
        resolve(codexTimeoutResult(args, timeoutMs));
      }, timeoutMs);
      timer.unref?.();
    });
    return await Promise.race([runner(args), timeoutPromise]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export function runCodexCommand(args: string[]): Promise<CodexRunResult> {
  const bin = codexBin();
  const timeoutMs = codexTimeoutMs();
  return new Promise((resolve) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // Already exited; the close handler is suppressed via `settled`.
      }
      resolve(codexTimeoutResult(args, timeoutMs, stdout, stderr));
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', (error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve({ code: 127, stdout: '', stderr: error instanceof Error ? error.message : String(error) });
    });
    // Resolve on 'close', not 'exit': 'exit' can fire before piped stdio is
    // fully flushed, which drops JSON output under load and breaks parsing.
    child.on('close', (code) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

export function formatCodexCommand(args: readonly string[]): string {
  return `codex ${args.join(' ')}`;
}

/**
 * NOT-749: local-only listing commands. Verified against an authenticated
 * Codex 0.169.0 home with remote plugin traffic forced to hang:
 *
 * - `codex plugin marketplace list --json` reads configured marketplaces
 *   from disk (≈0.1s).
 * - `codex plugin list --marketplace <name> --json` lists only that
 *   configured marketplace (≈0.1s) — no remote catalog request.
 * - Unscoped `codex plugin list [--available] --json` contacts the remote
 *   plugin catalog and stalls for the full subprocess timeout, *even with*
 *   `--disable remote_plugin`; Agent Deck never runs it.
 *
 * Nothing here changes the user's Codex config.
 */
export const MARKETPLACE_LIST_ARGS: readonly string[] = ['plugin', 'marketplace', 'list', '--json'];

export function scopedPluginListArgs(marketplace: string): string[] {
  return ['plugin', 'list', '--marketplace', marketplace, '--json'];
}

// Reserved by Codex for its remote catalog, even when supplied as a scope.
const REMOTE_CATALOG_MARKETPLACE = 'openai-curated-remote';

export type CodexInvocation = CodexRunResult & { command: string };
type CodexInvoker = (args: string[]) => Promise<CodexInvocation>;

/**
 * Runs one bounded Codex subcommand; each result carries the exact command
 * that ran so failures can name it.
 */
function createCodexInvoker(runner: CodexRunner): CodexInvoker {
  return async (args) => {
    const result = await runRunnerWithTimeout(runner, args);
    return { ...result, command: formatCodexCommand(args) };
  };
}

function createMutationInvoker(invoke: CodexInvoker): CodexInvoker {
  let overrideSupported = true;
  return async (args) => {
    if (overrideSupported) {
      const result = await invoke(['--disable', 'remote_plugin', ...args]);
      const rejectedOverride =
        result.code !== 0 && result.code !== 127 &&
        /unknown feature[^\n]*remote_plugin|(?:unexpected|unrecognized|unknown) (?:argument|option|flag)[^\n]*--disable|Found argument '--disable'/i
          .test(`${result.stderr}\n${result.stdout}`);
      if (!rejectedOverride) {
        return result;
      }
      // Older CLIs may reject the override before running the subcommand.
      // The selector still names a configured local or Git marketplace.
      overrideSupported = false;
    }
    return invoke(args);
  };
}

/** Failure detail naming the exact subcommand that failed. */
export function describeCodexFailure(result: CodexInvocation): string {
  const detail = result.stderr.trim() || result.stdout.trim();
  if (detail.includes(result.command)) {
    return detail;
  }
  return `\`${result.command}\` exited ${result.code}${detail ? `: ${detail}` : ''}`;
}

type JsonRecord = Record<string, unknown>;

function asArray(value: unknown): unknown[] {
  if (Array.isArray(value)) {
    return value;
  }
  if (value && typeof value === 'object') {
    const record = value as JsonRecord;
    for (const key of ['installed', 'plugins', 'marketplaces', 'items', 'data', 'results']) {
      if (Array.isArray(record[key])) {
        return record[key] as unknown[];
      }
    }
  }
  return [];
}

/**
 * Installed-plugin entries eligible for classification. The current
 * `codex plugin list --json` contract reports two distinct sets:
 * `installed[]` (eligible) and `available[]` (discovery-only, never
 * installed). Legacy shapes without an `installed` key fall back to the
 * historical `plugins[]`-style keys via {@link asArray}.
 */
function extractInstalledEntries(parsed: unknown): unknown[] {
  const record = asRecord(parsed);
  if (record && Array.isArray(record.installed)) {
    return record.installed as unknown[];
  }
  return asArray(parsed);
}

function asRecord(value: unknown): JsonRecord | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as JsonRecord) : null;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function firstString(record: JsonRecord, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = asString(record[key]);
    if (value) {
      return value;
    }
  }
  return undefined;
}

export interface CodexInstalledPlugin {
  name: string;
  version?: string;
  selector: string;
  enabled: boolean;
  marketplace?: string;
  root?: string;
}

export interface CodexMarketplace {
  name: string;
  root?: string;
  source: 'local' | 'git' | 'unknown';
  gitUrl?: string;
}

function marketplacePart(selector: string): string | undefined {
  const at = selector.indexOf('@');
  if (at <= 0 || at === selector.length - 1) {
    return undefined;
  }
  return selector.slice(at + 1);
}

/**
 * Local source root from the current nested `source.path` /
 * `marketplaceSource` shape, e.g.
 * `{ source: { source: 'local', path: '<root>' } }` or
 * `{ marketplaceSource: { sourceType: 'local', source: '<root>' } }`.
 * The kind strings (`source: 'local'`) are never roots.
 */
function nestedSourcePath(record: JsonRecord): string | undefined {
  const source = asRecord(record.source);
  if (source) {
    const fromSource = firstString(source, [
      'path',
      'root',
      'location',
      'dir',
      'install_root',
      'installRoot',
    ]);
    if (fromSource) {
      return fromSource;
    }
  }
  const marketplaceSource = asRecord(record.marketplaceSource ?? record.marketplace_source);
  if (marketplaceSource) {
    const direct = firstString(marketplaceSource, ['path', 'root', 'location', 'dir']);
    if (direct) {
      return direct;
    }
    // A Git marketplace reports its remote URL here, never a local root.
    const candidate = asString(marketplaceSource.source);
    if (
      candidate &&
      nestedSourceKind(record) !== 'git' &&
      !GIT_URL_PATTERN.test(candidate) &&
      /[/\\]/.test(candidate)
    ) {
      return candidate;
    }
  }
  return undefined;
}

const GIT_URL_PATTERN = /^(https?:|git@|ssh:|git:)/i;

/**
 * Authoritative source kind from the nested `marketplaceSource.sourceType`
 * that Codex 0.169.0 reports, e.g.
 * `{ root: '<CODEX_HOME>/.tmp/marketplaces/agent-deck', marketplaceSource: { sourceType: 'git', source: 'https://…' } }`.
 * For a Git marketplace `root` is the local checkout, so it must never be
 * used to infer `local` when this field is present.
 */
function nestedSourceKind(record: JsonRecord): 'local' | 'git' | undefined {
  const marketplaceSource = asRecord(record.marketplaceSource ?? record.marketplace_source);
  if (!marketplaceSource) {
    return undefined;
  }
  const kind = firstString(marketplaceSource, ['sourceType', 'source_type', 'type', 'kind']) ?? '';
  if (/git/i.test(kind)) {
    return 'git';
  }
  if (/local|path|dir|file/i.test(kind)) {
    return 'local';
  }
  return undefined;
}

function parseInstalledPlugin(entry: unknown): CodexInstalledPlugin | null {
  const record = asRecord(entry);
  if (!record) {
    return null;
  }
  // An entry explicitly marked not-installed (e.g. a discovery-only
  // `available[]` row) is never eligible for installed classification.
  if (record.installed === false) {
    return null;
  }
  if (typeof record.installed === 'string' && ['false', 'no', 'off', '0'].includes(record.installed.toLowerCase())) {
    return null;
  }
  const selectorFromField = firstString(record, ['selector', 'pluginId', 'plugin_id']);
  let name = firstString(record, ['name', 'plugin', 'id']) ?? '';
  if ((!name || name.includes('@')) && selectorFromField) {
    const at = selectorFromField.indexOf('@');
    name = at > 0 ? selectorFromField.slice(0, at) : selectorFromField;
  }
  const marketplace = firstString(record, ['marketplace', 'marketplace_name', 'marketplaceName', 'registry']);
  const selector = selectorFromField ?? (marketplace ? `${name}@${marketplace}` : name);
  if (!name && !selector) {
    return null;
  }
  const rawEnabled = record.enabled ?? record.active ?? record.disabled;
  let enabled = true;
  if (typeof record.enabled === 'boolean') {
    enabled = record.enabled;
  } else if (typeof record.active === 'boolean') {
    enabled = record.active;
  } else if (typeof record.disabled === 'boolean') {
    enabled = !record.disabled;
  } else if (typeof rawEnabled === 'string') {
    enabled = !['false', 'no', 'off', 'disabled'].includes(rawEnabled.toLowerCase());
  }
  return {
    name,
    version: firstString(record, ['version']),
    selector,
    enabled,
    marketplace,
    root:
      firstString(record, ['install_root', 'root', 'path', 'location', 'dir', 'installRoot']) ??
      nestedSourcePath(record),
  };
}

function parseMarketplace(entry: unknown): CodexMarketplace | null {
  const record = asRecord(entry);
  if (!record) {
    return null;
  }
  const name =
    firstString(record, ['name', 'selector', 'id', 'marketplace', 'marketplace_name']) ?? '';
  if (!name) {
    return null;
  }
  const root = firstString(record, ['root', 'path', 'location', 'dir', 'url']);
  // NOT-749: the nested sourceType wins; root-based heuristics are only a
  // fallback for older shapes without it.
  const nested = nestedSourceKind(record);
  if (nested) {
    const details = asRecord(record.marketplaceSource ?? record.marketplace_source);
    const gitUrl = nested === 'git' && details ? asString(details.source) : undefined;
    return { name, root, source: nested, gitUrl };
  }
  const kindRaw = firstString(record, ['source', 'kind', 'type']) ?? '';
  const urlLike = root !== undefined && GIT_URL_PATTERN.test(root);
  const source: CodexMarketplace['source'] =
    /git/i.test(kindRaw) || GIT_URL_PATTERN.test(kindRaw) || urlLike
      ? 'git'
      : /local|path|dir|file/i.test(kindRaw) || (root !== undefined && !urlLike)
        ? 'local'
        : 'unknown';
  return { name, root, source };
}

function isAgentDeckPlugin(plugin: CodexInstalledPlugin): boolean {
  if (plugin.name === AGENT_DECK_PLUGIN_NAME) {
    return true;
  }
  if (plugin.selector === DEFAULT_PLUGIN_SELECTOR || plugin.selector.startsWith('agent-deck@')) {
    return true;
  }
  return plugin.name.endsWith('/agent-deck');
}

export interface CodexPluginState {
  available: boolean;
  error?: string;
  cliVersion: string;
  installed: CodexInstalledPlugin[];
  marketplaces: CodexMarketplace[];
  classification?: CodexClassification;
  installedVersion?: string;
  selector?: string;
  /**
   * Installed plugin root as reported by `codex plugin list` (the Codex
   * versioned cache path, e.g. `~/.codex/plugins/cache/agent-deck/agent-deck/<version>/`,
   * when Codex materializes one). This is the version source of truth — not
   * the marketplace workspace path.
   */
  installedRoot?: string;
  /** Marketplace source root from `codex plugin marketplace list`. */
  marketplaceRoot?: string;
  /**
   * Back-compat alias: the installed root when known, else the marketplace
   * root. Prefer {@link installedRoot} / {@link marketplaceRoot}.
   */
  root?: string;
  marketplaceName?: string;
  sourceKind?: 'local' | 'git' | 'unknown';
  transport: CodexTransport;
}

function readTransport(root: string | undefined): CodexTransport {
  if (!root) {
    return 'unknown';
  }
  // NOT-565: the shipped plugin declares no MCP server (skills and
  // guidance only; the connection is plain host MCP config). A missing
  // `.mcp.json`, or one with no agent-deck server, is the expected
  // installed state — valid, never unknown.
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(root, '.mcp.json'), 'utf8');
  } catch {
    return 'none';
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return 'unknown';
  }
  const record = asRecord(parsed);
  const servers = record ? asRecord(record.mcpServers) : null;
  const entry = servers ? asRecord(servers[AGENT_DECK_PLUGIN_NAME]) : null;
  if (!entry) {
    return 'none';
  }
  const command = asString(entry.command) ?? '';
  const args = Array.isArray(entry.args)
    ? (entry.args as unknown[]).filter((a): a is string => typeof a === 'string')
    : [];
  if (command === 'agent-deck' && args.includes('mcp-launch')) {
    return 'mcp-launch';
  }
  const type = asString(entry.type) ?? '';
  const url = asString(entry.url) ?? '';
  if (type === 'http' || /^https?:/i.test(url)) {
    return 'direct-http';
  }
  return 'unknown';
}

/**
 * Read installed Agent Deck plugin state. NOT-749: inspection is local —
 * `plugin marketplace list` then `plugin list --marketplace <name>` per
 * configured marketplace (see {@link MARKETPLACE_LIST_ARGS}), so a slow or
 * unreachable remote plugin catalog cannot stall it. With no configured
 * marketplace the plugin is `missing` after a single local command.
 */
export async function inspectCodexPlugin(
  cliVersion: string,
  runner: CodexRunner = runCodexCommand,
): Promise<CodexPluginState> {
  return inspectWithInvoker(cliVersion, createCodexInvoker(runner));
}

async function inspectWithInvoker(
  cliVersion: string,
  invoke: CodexInvoker,
): Promise<CodexPluginState> {
  const base: CodexPluginState = {
    available: true,
    cliVersion,
    installed: [],
    marketplaces: [],
    transport: 'unknown',
  };

  // Discover the configured marketplaces before listing plugins by name.
  // A CLI that rejects the scope fails without invoking remote discovery.
  let marketplaceOut: CodexInvocation;
  try {
    marketplaceOut = await invoke([...MARKETPLACE_LIST_ARGS]);
  } catch (error) {
    return {
      ...base,
      available: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  if (marketplaceOut.code !== 0) {
    const missing = marketplaceOut.code === 127;
    // A failed marketplace list never becomes "no marketplaces": that would
    // misreport an installed plugin as missing.
    return {
      ...base,
      available: !missing,
      error: missing ? 'codex CLI not found' : describeCodexFailure(marketplaceOut),
    };
  }

  let marketplaceEntries: unknown[];
  try {
    marketplaceEntries = asArray(JSON.parse(marketplaceOut.stdout));
  } catch {
    return { ...base, error: `could not parse \`${marketplaceOut.command}\` output as JSON` };
  }
  const marketplaces = marketplaceEntries
    .map(parseMarketplace)
    .filter((m): m is CodexMarketplace => m !== null && m.name !== REMOTE_CATALOG_MARKETPLACE);

  const pluginEntries: unknown[] = [];
  const parseListing = (out: CodexInvocation): string | undefined => {
    try {
      pluginEntries.push(...extractInstalledEntries(JSON.parse(out.stdout)));
      return undefined;
    } catch {
      return `could not parse \`${out.command}\` output as JSON`;
    }
  };
  for (const marketplace of marketplaces) {
    const listOut = await invoke(scopedPluginListArgs(marketplace.name));
    if (listOut.code !== 0) {
      return { ...base, marketplaces, error: describeCodexFailure(listOut) };
    }
    const parseError = parseListing(listOut);
    if (parseError) {
      return { ...base, marketplaces, error: parseError };
    }
  }

  const seen = new Set<string>();
  const installed = pluginEntries
    .map(parseInstalledPlugin)
    .filter((p): p is CodexInstalledPlugin => p !== null)
    .filter(isAgentDeckPlugin)
    .filter((p) => {
      const key = JSON.stringify([p.selector, p.root, p.version, p.enabled]);
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    });

  if (installed.length === 0) {
    return { ...base, installed, marketplaces, classification: 'missing' };
  }

  const first = installed[0] as CodexInstalledPlugin;
  if (!first.enabled) {
    return {
      ...base,
      installed,
      marketplaces,
      classification: 'disabled',
      installedVersion: first.version,
      selector: first.selector,
      installedRoot: first.root,
      root: first.root,
      transport: readTransport(first.root),
    };
  }

  const selectors = [...new Set(installed.map((p) => p.selector))];
  const selector = selectors.length === 1 ? (selectors[0] as string) : undefined;
  const part = selector ? marketplacePart(selector) : undefined;

  const supplying =
    selector === undefined
      ? []
      : marketplaces.filter((m) => {
          if (part && (m.name === part || m.name === selector)) {
            return true;
          }
          const roots = installed.map((p) => p.root).filter(Boolean) as string[];
          return m.root !== undefined && roots.includes(m.root);
        });

  const distinctRoots = [...new Set(installed.map((p) => p.root).filter(Boolean))] as string[];
  const ambiguous = selectors.length > 1 || supplying.length > 1 || distinctRoots.length > 1;
  if (ambiguous) {
    const ambiguousRoot = distinctRoots.length === 1 ? distinctRoots[0] : first.root;
    return {
      ...base,
      installed,
      marketplaces,
      classification: 'ambiguous-source',
      installedVersion: first.version,
      selector,
      installedRoot: ambiguousRoot,
      root: ambiguousRoot,
      transport: readTransport(ambiguousRoot),
    };
  }

  const resolvedMarketplace = supplying.length === 1 ? (supplying[0] as CodexMarketplace) : undefined;
  // The installed root (Codex versioned cache path when present) is the
  // version source of truth; the marketplace root is only where Codex
  // re-reads from on `plugin add`. A sticky cache keeps serving the old
  // installed root after the marketplace workspace already has the new
  // `plugin.json`, so the two must stay distinguishable downstream.
  const installedRoot = observedVersionedCacheRoot(first.version) ?? first.root;
  const marketplaceRoot = resolvedMarketplace?.root;
  const root = installedRoot ?? marketplaceRoot;
  const marketplaceName = part ?? resolvedMarketplace?.name ?? first.marketplace;
  const sourceKind = resolvedMarketplace?.source ?? 'unknown';
  const transport = readTransport(installedRoot ?? marketplaceRoot);

  // NOT-565: the shipped plugin declares no MCP server, so `none` at
  // the current version is compatible. `legacy-http` means an outdated
  // plugin still carrying the earlier headerless HTTP entry.
  if (transport === 'direct-http' && first.version !== cliVersion) {
    return {
      ...base,
      installed,
      marketplaces,
      classification: 'legacy-http',
      installedVersion: first.version,
      selector,
      installedRoot,
      marketplaceRoot,
      root,
      marketplaceName,
      sourceKind,
      transport,
    };
  }

  if (first.version !== cliVersion) {
    return {
      ...base,
      installed,
      marketplaces,
      classification: 'version-mismatch',
      installedVersion: first.version,
      selector,
      installedRoot,
      marketplaceRoot,
      root,
      marketplaceName,
      sourceKind,
      transport,
    };
  }

  // `compatible` requires a verified transport: no plugin-declared
  // server (the current skills-only shape), or a recognised legacy shape
  // on already-installed plugins (the retired mcp-launch launcher entry,
  // or the earlier headerless HTTP entry). Only an unreadable or
  // unrecognised entry is unverifiable — never healthy.
  if (transport !== 'mcp-launch' && transport !== 'direct-http' && transport !== 'none') {
    return {
      ...base,
      installed,
      marketplaces,
      classification: 'unknown-transport',
      installedVersion: first.version,
      selector,
      installedRoot,
      marketplaceRoot,
      root,
      marketplaceName,
      sourceKind,
      transport,
    };
  }

  return {
    ...base,
    installed,
    marketplaces,
    classification: 'compatible',
    installedVersion: first.version,
    selector,
    installedRoot,
    marketplaceRoot,
    root,
    marketplaceName,
    sourceKind,
    transport,
  };
}

export function manualCodexCommands(selector: string): string[] {
  return [`codex plugin remove ${selector}`, `codex plugin add ${selector}`];
}

/**
 * NOT-564: the installed manifest (version + transport) is never a verified
 * connection. The manifest line stays visible but is labelled manifest-only.
 * NOT-574: live connection state for every host comes from the shared
 * host-connection classifier (`inspectHostConnection`), printed by
 * `runDoctor` in its own section — never from this plugin health check.
 */
export function formatCodexManifestLine(version: string, transport: CodexTransport): string {
  return `Codex plugin manifest: OK (${version}, ${transport}) (manifest-only, connection not verified)`;
}

export function remediationLine(selector: string): string {
  return `codex plugin remove ${selector} && codex plugin add ${selector}`;
}

/**
 * True when `root` is a Codex versioned plugin cache path, e.g.
 * `~/.codex/plugins/cache/agent-deck/agent-deck/1.11.7/`. Only such paths
 * are ever suggested for manual `rm -rf`: Agent Deck never removes cache
 * paths itself and never suggests removing a marketplace workspace path.
 */
export function isVersionedCodexCachePath(root: string | undefined): boolean {
  if (!root) {
    return false;
  }
  return /plugins[/\\]cache[/\\]agent-deck[/\\]agent-deck[/\\][^/\\]+/.test(root.replace(/\\/g, '/'));
}

/**
 * Manual cache-clear commands for a sticky installed root. Returns [] unless
 * the root is recognisably a versioned `plugins/cache/agent-deck` path, so
 * callers never print `rm -rf` against a marketplace workspace checkout.
 * Agent Deck never runs these itself — they are printed for the operator.
 */
export function stickyCacheClearCommands(installedRoot: string | undefined): string[] {
  if (!isVersionedCodexCachePath(installedRoot)) {
    return [];
  }
  return [`rm -rf "${installedRoot}"`];
}

function codexHomeDir(): string {
  const fromEnv = process.env.CODEX_HOME?.trim();
  if (fromEnv) {
    return fromEnv;
  }
  return path.join(os.homedir(), '.codex');
}

function officialMarketplacePin(marketplace: CodexMarketplace | undefined): string | undefined {
  const repo = marketplace?.gitUrl?.toLowerCase().replace(/\.git$/, '');
  if (marketplace?.name !== AGENT_DECK_PLUGIN_NAME || marketplace.source !== 'git' ||
      !repo || !/^https:\/\/github\.com\/not-so-fat\/agent[-_]deck$/.test(repo)) {
    return undefined;
  }

  // Codex 0.169 lists the repository but omits its ref. Read only the release
  // tag written by Codex in its own marketplace table. Leave custom refs alone.
  try {
    const config = fs.readFileSync(path.join(codexHomeDir(), 'config.toml'), 'utf8');
    const tableStart = /^ *\[marketplaces\.(?:agent-deck|"agent-deck"|'agent-deck')\] *(?:#[^\n]*)?\r?$/m;
    const table = config.split(tableStart)[1]?.split(/^ *\[/m)[0];
    return table?.match(/^ *ref *= *["'](v\d+\.\d+\.\d+)["'] *(?:#.*)?\r?$/m)?.[1];
  } catch {
    return undefined;
  }
}

function addOfficialMarketplace(mutate: CodexInvoker, ref: string): Promise<CodexInvocation> {
  return mutate(['plugin', 'marketplace', 'add', OFFICIAL_MARKETPLACE_URL, '--ref', ref]);
}

export async function setupCodexMarketplace(
  version: string,
  runner: CodexRunner = runCodexCommand,
): Promise<void> {
  const invoke = createCodexInvoker(runner);
  const mutate = createMutationInvoker(invoke);
  const listing = await mutate([...MARKETPLACE_LIST_ARGS]);
  if (listing.code === 127) return;
  if (listing.code !== 0) {
    console.warn(`Codex marketplace setup skipped (${describeCodexFailure(listing)}).`);
    return;
  }

  let entries: unknown[];
  try {
    entries = asArray(JSON.parse(listing.stdout));
  } catch {
    console.warn('Codex marketplace setup skipped (could not read marketplace list).');
    return;
  }
  const marketplace = entries.map(parseMarketplace).find((entry) => entry?.name === AGENT_DECK_PLUGIN_NAME);
  const ref = `v${version}`;
  if (!marketplace) {
    const added = await addOfficialMarketplace(mutate, ref);
    if (added.code === 0) {
      console.log(`Registered the Agent Deck Codex marketplace at ${ref}.`);
    } else {
      console.warn(`Codex marketplace setup skipped (${describeCodexFailure(added)}).`);
    }
    return;
  }

  // A host installer can invoke setup from the new CLI immediately after the
  // previous CLI activated it. Give that path the same pin migration as upgrade.
  const pin = officialMarketplacePin(marketplace);
  if (pin && pin !== ref) {
    await reconcileCodexPluginAfterUpgrade(version, runner, { alreadyCurrent: true });
  }
}

async function moveMarketplacePin(
  mutate: CodexInvoker,
  previousRef: string,
  nextRef: string,
): Promise<string | undefined> {
  const removed = await mutate(['plugin', 'marketplace', 'remove', AGENT_DECK_PLUGIN_NAME]);
  if (removed.code !== 0) return describeCodexFailure(removed);

  const added = await addOfficialMarketplace(mutate, nextRef);
  if (added.code === 0) return undefined;

  const restored = await addOfficialMarketplace(mutate, previousRef);
  const detail = describeCodexFailure(added);
  return restored.code === 0 ? detail : `${detail}; restoring ${previousRef} failed: ${describeCodexFailure(restored)}`;
}

/**
 * Versioned Codex plugin cache dir for an installed version, e.g.
 * `<CODEX_HOME>/plugins/cache/agent-deck/agent-deck/1.11.7/`, when it
 * exists on disk. Live Codex may list the marketplace workspace as the
 * plugin source path while actually serving a stale copy from this cache,
 * so an on-disk match takes precedence as the installed root. Returns
 * undefined when absent — inspection never implies a cache that is not there.
 */
function observedVersionedCacheRoot(installedVersion: string | undefined): string | undefined {
  if (!installedVersion || /[/\\]/.test(installedVersion) || installedVersion.includes('..')) {
    return undefined;
  }
  const candidate = path.join(
    codexHomeDir(),
    'plugins',
    'cache',
    'agent-deck',
    'agent-deck',
    installedVersion,
  );
  try {
    if (fs.statSync(candidate).isDirectory()) {
      return candidate;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function printStickyCacheBlock(installedRoot: string | undefined, selector: string): void {
  const commands = stickyCacheClearCommands(installedRoot);
  if (commands.length === 0) {
    return;
  }
  console.log('If remove/add keeps reporting the old version, Codex kept a sticky versioned cache.');
  console.log('Clear the Agent Deck cache path manually (never removed by Agent Deck itself), then re-add:');
  for (const command of commands) {
    console.log(`  ${command}`);
  }
  console.log(`  codex plugin add ${selector}`);
}

/** Local-only command an operator can run to inspect the plugin by hand. */
function localListHint(marketplaceName?: string): string {
  return marketplaceName
    ? `codex plugin list --marketplace ${marketplaceName} --json`
    : 'codex plugin marketplace list --json';
}

export interface CodexRecoverySource {
  sourceKind?: 'local' | 'git' | 'unknown';
  marketplaceRoot?: string;
  expectedVersion?: string;
}

/**
 * NOT-912: marketplace plugin version from the local checkout, when the
 * root is a readable Agent Deck tree (`.codex-plugin/plugin.json`). Used
 * only to decide whether a stale reinstall is a stale *source* (clearing
 * cache cannot help) or a sticky versioned cache (marketplace current).
 * Returns undefined when unreadable — callers fall back to showing cache
 * recovery for a recognised versioned cache path.
 */
function readMarketplacePluginVersion(marketplaceRoot: string): string | undefined {
  for (const rel of ['.codex-plugin/plugin.json', '.claude-plugin/plugin.json', 'plugin.json']) {
    try {
      const raw = fs.readFileSync(path.join(marketplaceRoot, rel), 'utf8');
      const version = asRecord(JSON.parse(raw))?.version;
      if (typeof version === 'string' && version.length > 0) {
        return version;
      }
    } catch {
      // Try the next candidate location.
    }
  }
  return undefined;
}

function printInspectionBeforeMutation(marketplaceName?: string): void {
  console.log('Inspect the configured sources before changing anything:');
  console.log('  codex plugin marketplace list --json');
  if (marketplaceName) {
    console.log(`  ${localListHint(marketplaceName)}`);
  }
}

function printLocalRecoveryBlock(
  selector: string,
  marketplaceName: string | undefined,
  marketplaceRoot: string | undefined,
  expectedVersion: string | undefined,
): void {
  const name = marketplaceName ?? AGENT_DECK_PLUGIN_NAME;
  const ref = expectedVersion ? `v${expectedVersion}` : undefined;
  if (marketplaceRoot) {
    console.log(`Marketplace \`${name}\` is a local source at ${marketplaceRoot}.`);
  } else {
    console.log(`Marketplace \`${name}\` is a local source.`);
  }
  if (ref) {
    console.log(`Update that source to ${ref} first — reinstalling alone re-reads the same stale files.`);
  } else {
    console.log('Update that source first — reinstalling alone re-reads the same stale files.');
  }
  console.log('To sync the plugin manually, run:');
  for (const command of manualCodexCommands(selector)) {
    console.log(`  ${command}`);
  }
  console.log(`Verify with: ${localListHint(name)}`);
  console.log('Note: `agent-deck setup --client codex` leaves a local marketplace registration intact.');
  if (ref) {
    console.log('Optional: to switch this machine to the official release instead, run:');
    console.log(`  codex plugin marketplace remove ${name}`);
    console.log(`  codex plugin marketplace add ${OFFICIAL_MARKETPLACE_URL} --ref ${ref}`);
    console.log(`  codex plugin add ${selector}`);
  }
}

function printPinRecoveryBlock(selector: string, marketplaceName: string, nextRef: string): void {
  console.log('To sync the plugin manually, run:');
  console.log(`  codex plugin marketplace remove ${marketplaceName}`);
  console.log(`  codex plugin marketplace add ${OFFICIAL_MARKETPLACE_URL} --ref ${nextRef}`);
  for (const command of manualCodexCommands(selector)) {
    console.log(`  ${command}`);
  }
  console.log(`Verify with: ${localListHint(marketplaceName)}`);
}

/**
 * NOT-912: source-aware manual recovery. Git sources refresh via
 * `marketplace upgrade`; local sources stay under user control (update the
 * checkout before reinstall, never a Git-only refresh); unknown sources
 * never suggest a Git-only command.
 */
function printManualSyncBlock(
  selector: string,
  marketplaceName?: string,
  source?: CodexRecoverySource,
): void {
  if (source?.sourceKind === 'local') {
    printLocalRecoveryBlock(selector, marketplaceName, source.marketplaceRoot, source.expectedVersion);
    return;
  }
  console.log('To sync the plugin manually, run:');
  if (source?.sourceKind === 'git' && marketplaceName) {
    console.log(`  codex plugin marketplace upgrade ${marketplaceName}`);
  }
  for (const command of manualCodexCommands(selector)) {
    console.log(`  ${command}`);
  }
}

function printLocalFailedAddBlock(
  selector: string,
  marketplaceName: string | undefined,
  marketplaceRoot: string | undefined,
  expectedVersion: string,
  installedRoot: string | undefined,
): void {
  const name = marketplaceName ?? AGENT_DECK_PLUGIN_NAME;
  const ref = `v${expectedVersion}`;
  if (marketplaceRoot) {
    console.log(`Marketplace \`${name}\` is a local source at ${marketplaceRoot}.`);
  } else {
    console.log(`Marketplace \`${name}\` is a local source.`);
  }
  console.log(`Update that source to ${ref} first — reinstalling alone re-reads the same stale files.`);
  console.log('To restore the plugin manually, run:');
  // Clearing cache cannot update a stale local source: only offer the
  // cache path when the marketplace itself looks current (or unreadable).
  const marketVersion = marketplaceRoot ? readMarketplacePluginVersion(marketplaceRoot) : undefined;
  const sourceStale = marketVersion !== undefined && marketVersion !== expectedVersion;
  if (!sourceStale && stickyCacheClearCommands(installedRoot).length > 0) {
    printStickyCacheBlock(installedRoot, selector);
  } else {
    console.log(`  codex plugin add ${selector}`);
  }
  console.log(`Verify with: ${localListHint(name)}`);
  console.log('Note: `agent-deck setup --client codex` leaves a local marketplace registration intact.');
  console.log('Optional: to switch this machine to the official release instead, run:');
  console.log(`  codex plugin marketplace remove ${name}`);
  console.log(`  codex plugin marketplace add ${OFFICIAL_MARKETPLACE_URL} --ref ${ref}`);
  console.log(`  codex plugin add ${selector}`);
}

/**
 * Reconcile the installed Agent Deck plugin after a CLI upgrade.
 * Pass `{ alreadyCurrent: true }` when the CLI was already current so
 * failure lines stay truthful (no "upgrade complete" claim).
 *
 * Only acts when exactly one installed selector and one source root resolve
 * from a successful marketplace listing. For a Git marketplace the
 * marketplace is refreshed first. Reinstalls through supported
 * `codex plugin remove` / `codex plugin add` commands, then re-reads plugin
 * state (which must verify a known transport — `none`, legacy
 * `mcp-launch`, or `direct-http` — before reporting OK). Never edits
 * Codex files directly: every failure path prints whether the CLI upgrade
 * succeeded and whether the plugin was left unchanged or was removed, plus
 * the exact manual Codex commands, and returns 1.
 */
export async function reconcileCodexPluginAfterUpgrade(
  expectedVersion: string,
  runner: CodexRunner = runCodexCommand,
  options: { alreadyCurrent?: boolean } = {},
): Promise<number> {
  const prefix = options.alreadyCurrent ? 'CLI already current' : 'CLI upgrade complete';
  // NOT-749: inspection and the post-install re-read use marketplace-scoped
  // listings only; refresh/remove/add are bounded local subcommands.
  const invoke = createCodexInvoker(runner);
  const state = await inspectWithInvoker(expectedVersion, invoke);
  const selector = state.selector ?? DEFAULT_PLUGIN_SELECTOR;

  if (!state.available) {
    console.log(`${prefix}; Codex plugin unchanged (codex CLI not found).`);
    printManualSyncBlock(selector);
    return 1;
  }
  if (state.error && !state.classification) {
    console.log(`${prefix}; Codex plugin unchanged (${state.error}).`);
    printManualSyncBlock(selector);
    return 1;
  }

  if (state.classification === 'compatible') {
    console.log(
      formatCodexManifestLine(state.installedVersion ?? expectedVersion, state.transport),
    );
    return 0;
  }

  if (state.classification === 'missing') {
    console.log(`${prefix}; Codex plugin unchanged (plugin not installed).`);
    printManualSyncBlock(selector);
    return 1;
  }

  if (state.classification === 'disabled') {
    console.log(`${prefix}; Codex plugin unchanged (plugin is disabled; leaving it as-is).`);
    printManualSyncBlock(selector, state.marketplaceName);
    return 1;
  }

  if (state.classification === 'ambiguous-source' || !state.selector || !state.root) {
    console.log(
      `${prefix}; Codex plugin unchanged (multiple sources could supply the installed plugin).`,
    );
    printInspectionBeforeMutation(state.marketplaceName);
    printManualSyncBlock(selector, state.marketplaceName, { sourceKind: 'unknown' });
    return 1;
  }

  if (state.sourceKind === 'unknown') {
    console.log(
      `${prefix}; Codex plugin unchanged (could not resolve a single marketplace source for the installed plugin).`,
    );
    printInspectionBeforeMutation(state.marketplaceName);
    printManualSyncBlock(selector, state.marketplaceName, { sourceKind: 'unknown' });
    return 1;
  }

  const mutate = createMutationInvoker(invoke);
  const targetSelector = state.selector;
  const marketplaceName = state.marketplaceName;

  const previousRef = officialMarketplacePin(state.marketplaces.find((entry) => entry.name === marketplaceName));
  const nextRef = `v${expectedVersion}`;
  let didMovePin = false;
  if (previousRef && previousRef !== nextRef) {
    const error = await moveMarketplacePin(mutate, previousRef, nextRef);
    if (error) {
      console.log(`${prefix}; Codex plugin unchanged (marketplace pin update failed: ${error}).`);
      if (marketplaceName) {
        printPinRecoveryBlock(targetSelector, marketplaceName, nextRef);
      } else {
        printManualSyncBlock(targetSelector, marketplaceName, { sourceKind: 'git' });
      }
      return 1;
    }
    didMovePin = true;
  } else if (state.sourceKind === 'git' && marketplaceName) {
    const refreshed = await mutate(['plugin', 'marketplace', 'upgrade', marketplaceName]);
    if (refreshed.code !== 0) {
      console.log(
        `${prefix}; Codex plugin unchanged (marketplace refresh failed: ${describeCodexFailure(refreshed)}).`,
      );
      printManualSyncBlock(targetSelector, marketplaceName, {
        sourceKind: 'git',
        expectedVersion,
      });
      console.log(`Verify with: ${localListHint(marketplaceName)}`);
      return 1;
    }
  }

  const removed = await mutate(['plugin', 'remove', targetSelector]);
  if (removed.code !== 0) {
    console.log(
      `${prefix}; Codex plugin unchanged (remove failed: ${describeCodexFailure(removed)}).`,
    );
    if (didMovePin) {
      // The marketplace already moved to the target pin: just retry remove/add.
      console.log('To sync the plugin manually, run:');
      for (const command of manualCodexCommands(targetSelector)) {
        console.log(`  ${command}`);
      }
      console.log(`Verify with: ${localListHint(marketplaceName)}`);
    } else {
      printManualSyncBlock(targetSelector, marketplaceName, {
        sourceKind: state.sourceKind,
        marketplaceRoot: state.marketplaceRoot,
        expectedVersion,
      });
      if (state.sourceKind === 'git') {
        console.log(`Verify with: ${localListHint(marketplaceName)}`);
      }
    }
    return 1;
  }

  const added = await mutate(['plugin', 'add', targetSelector]);
  if (added.code !== 0) {
    // `remove` already succeeded, so the plugin is uninstalled — not
    // "unchanged". Say so and print only the recovery commands.
    console.log(
      `${prefix}; Codex plugin removed but reinstall failed (add failed: ${describeCodexFailure(added)}).`,
    );
    if (state.sourceKind === 'local') {
      printLocalFailedAddBlock(
        targetSelector,
        marketplaceName,
        state.marketplaceRoot,
        expectedVersion,
        state.installedRoot ?? state.root,
      );
      return 1;
    }
    console.log('To restore the plugin manually, run:');
    if (marketplaceName && !didMovePin) {
      console.log(`  codex plugin marketplace upgrade ${marketplaceName}`);
    }
    // NOT-576: `add` can fail with `Directory not empty` when a sticky
    // versioned cache survives the remove. Print the same cache-clearing
    // recovery block as the version-mismatch branch when the installed
    // root is a known versioned cache path. Agent Deck never deletes it.
    const failedAddInstalledRoot = state.installedRoot ?? state.root;
    if (stickyCacheClearCommands(failedAddInstalledRoot).length > 0) {
      printStickyCacheBlock(failedAddInstalledRoot, targetSelector);
    } else {
      console.log(`  codex plugin add ${targetSelector}`);
    }
    console.log(`Verify with: ${localListHint(marketplaceName)}`);
    return 1;
  }

  const reread = await inspectWithInvoker(expectedVersion, invoke);
  if (reread.classification === 'compatible') {
    console.log(
      formatCodexManifestLine(reread.installedVersion ?? expectedVersion, reread.transport),
    );
    return 0;
  }

  if (!reread.classification) {
    // remove/add succeeded but the verification listing failed: name the
    // exact subcommand (e.g. a timed-out `plugin list`) instead of a bare
    // "unreadable".
    console.log(
      `${prefix}; Codex plugin reinstalled but post-install check failed (${reread.error ?? 'unknown error'}).`,
    );
    if (state.sourceKind !== 'local') {
      console.log(`Verify manually with: ${localListHint(marketplaceName)}`);
    }
    if (didMovePin) {
      console.log('To sync the plugin manually, run:');
      for (const command of manualCodexCommands(targetSelector)) {
        console.log(`  ${command}`);
      }
    } else {
      printManualSyncBlock(targetSelector, marketplaceName, {
        sourceKind: state.sourceKind,
        marketplaceRoot: state.marketplaceRoot,
        expectedVersion,
      });
    }
    return 1;
  }

  console.log(
    `${prefix}; Codex plugin still ${reread.classification ?? 'unreadable'} (installed ${reread.installedVersion ?? '(unknown)'}, expected ${expectedVersion}).`,
  );
  const rereadInstalledRoot = reread.installedRoot ?? reread.root;
  if (rereadInstalledRoot) {
    console.log(`Installed root: ${rereadInstalledRoot}`);
  }
  if (didMovePin) {
    console.log('To sync the plugin manually, run:');
    for (const command of manualCodexCommands(targetSelector)) {
      console.log(`  ${command}`);
    }
    console.log(`Verify with: ${localListHint(marketplaceName)}`);
    printStickyCacheBlock(rereadInstalledRoot, targetSelector);
    return 1;
  }
  const rereadKind = reread.sourceKind ?? state.sourceKind;
  const rereadMarketplaceRoot = reread.marketplaceRoot ?? state.marketplaceRoot;
  printManualSyncBlock(targetSelector, marketplaceName, {
    sourceKind: rereadKind,
    marketplaceRoot: rereadMarketplaceRoot,
    expectedVersion,
  });
  if (rereadKind !== 'local') {
    console.log(`Verify with: ${localListHint(marketplaceName)}`);
    printStickyCacheBlock(rereadInstalledRoot, targetSelector);
    return 1;
  }
  // NOT-912: a stale local checkout re-installs the same old files —
  // clearing cache cannot update the source, so only offer the cache path
  // when the marketplace itself looks current (or its version is unreadable).
  const rereadMarketVersion = rereadMarketplaceRoot
    ? readMarketplacePluginVersion(rereadMarketplaceRoot)
    : undefined;
  if (rereadMarketVersion === undefined || rereadMarketVersion === expectedVersion) {
    printStickyCacheBlock(rereadInstalledRoot, targetSelector);
  }
  return 1;
}

/**
 * Read-only `doctor` section for the Codex plugin (skills health only).
 * Never mutates Codex state: it only runs `codex plugin list` /
 * `codex plugin marketplace list` and reads the installed plugin's
 * bundled `.mcp.json` when present. Returns 0 when the plugin is
 * compatible (or Codex is entirely absent / no plugin installed — those
 * are warnings for non-Codex users), 1 when the installed plugin is
 * stale, disabled, ambiguous, or unreadable.
 *
 * NOT-564: a compatible manifest is reported manifest-only. NOT-574:
 * live connection state for every host comes from the shared
 * host-connection classifier in `runDoctor`'s own section — this check
 * never prints a connection line. Doctor never claims a verified
 * connection from a manifest read.
 */
export async function runCodexPluginDoctor(
  cliVersion: string,
  runner: CodexRunner = runCodexCommand,
): Promise<number> {
  const state = await inspectCodexPlugin(cliVersion, runner);

  if (!state.available) {
    console.log('WARN: Codex CLI not found (Codex plugin check skipped)');
    return 0;
  }
  if (state.error && !state.classification) {
    console.error(`FAIL: Codex plugin state unreadable (${state.error})`);
    console.log(`Run: ${localListHint()}`);
    return 1;
  }

  switch (state.classification) {
    case 'compatible': {
      console.log(formatCodexManifestLine(state.installedVersion ?? cliVersion, state.transport));
      return 0;
    }
    case 'missing': {
      console.log('WARN: Codex plugin not installed (expected agent-deck@agent-deck)');
      console.log(`Run: codex plugin add ${DEFAULT_PLUGIN_SELECTOR}`);
      return 0;
    }
    case 'disabled':
    case 'version-mismatch':
    case 'legacy-http':
    case 'unknown-transport':
    case 'ambiguous-source': {
      const selector = state.selector ?? DEFAULT_PLUGIN_SELECTOR;
      // The installed root is the version source of truth; the marketplace
      // root only shows where `plugin add` re-reads from. When a sticky
      // versioned cache survives, the two differ and only the installed
      // root explains the reported version.
      const installedRoot = state.installedRoot ?? state.root;
      const marketplaceRoot = state.marketplaceRoot ?? state.root ?? '(unknown)';
      const source = state.sourceKind ?? 'unknown';
      console.log(
        `Codex plugin: ${state.classification} (installed ${state.installedVersion ?? '(unknown)'}, expected ${cliVersion})`,
      );
      console.log(`Selector: ${selector}`);
      console.log(`Marketplace root: ${marketplaceRoot} (${source})`);
      if (installedRoot && installedRoot !== marketplaceRoot) {
        console.log(`Installed root: ${installedRoot}`);
      }
      console.log(`Transport: ${state.transport}`);
      console.log(`Remediation: ${remediationLine(selector)}`);
      if (
        state.classification === 'version-mismatch' ||
        state.classification === 'legacy-http' ||
        state.classification === 'unknown-transport'
      ) {
        printStickyCacheBlock(installedRoot, selector);
      }
      console.error(
        `FAIL: Codex plugin ${state.classification} (installed ${state.installedVersion ?? '(unknown)'}, expected ${cliVersion})`,
      );
      return 1;
    }
    default: {
      console.error(`FAIL: Codex plugin state unreadable (${state.error ?? 'unknown error'})`);
      return 1;
    }
  }
}
