/**
 * Muse adapter for `agent-deck run` (NOT-407; worker-profile enforcement NOT-671; isolated trust NOT-735).
 *
 * Drives `muse exec --json` (start) and `muse exec --json --session-id <id>`
 * (resume) as a child process and maps the JSONL stream onto normalized
 * events. Verified against Muse Code 1.4.4 (1.4.4-R5419.1) via `muse
 * --version`, `muse --help`, `muse exec --help`, `muse mcp --help`, `muse mcp
 * login --help`, `muse config --help`, and echo-provider captures in
 * /tmp/smoke, with the enforcement flags re-verified on 1.4.25. Tool mapping
 * (NOT-671): both profiles pass `--approval-mode never` (no prompt can
 * occur, on start and resume); `readonly` adds `--disable-write` plus
 * `--sandbox-network restricted` (sandbox stays ON); `edit` adds
 * `--disable-sandbox` (the sandbox stays OFF so workspace AND agent-home
 * writes work — the operator probe proved the client sandbox lets
 * workspace writes through but fails `$HOME` writes with `Read-only file
 * system`, violating the shared edit contract):
 *
 * - Every stdout record carries `stream: {kind: "session", id}`; that id is
 *   the session id. Assistant text streams as `run.output.delta`
 *   (`payload.text`); tool calls arrive as `tool_batch.effect.started`
 *   (`payload.record.tool_name`, e.g. "read_memory" in a stored session
 *   log); the final `run.terminal.completed` carries the result `text`.
 *   Anything else (task.lifecycle.*, turn.input.user, ...) is ignored so a
 *   newer CLI cannot break the log.
 * - Warnings (the untrusted-workspace notice, "Agent delegation: auto
 *   unavailable") print to stderr as `muse: ...` lines, never to stdout, so
 *   the adapter merges stdout and stderr by arrival and maps warning-shaped
 *   stderr lines to `notice` events. Notices never fail the run.
 * - Resume passes the previous session id via `--session-id <id>` and the
 *   process reports the same id back (verified with the echo provider).
 * - `--permission-profile` selects ONLY enterprise-plane profiles: 1.4.4
 *   ships with none, user settings.json has no such key ("profile does not
 *   exist" for every candidate id), so the adapter never passes it. Tool
 *   profiles map to Muse's own enforcement flags instead (see below), and
 *   the gate fails closed unless the installed muse lists every flag the
 *   requested profile needs in `muse exec --help`.
 * - Readonly keeps shell reads and web reads: `--disable-shell` would block
 *   all shell execution and `--disable-web-tools` all web tools, so neither
 *   is passed — filesystem writes are blocked by `--disable-write` plus the
 *   sandbox, outbound mutations by `--sandbox-network restricted`. Edit
 *   lifts the sandbox entirely (`--disable-sandbox`), so shell, network,
 *   and web run unrestricted there; mutating Agent Deck operations stay
 *   gated server-side per the shared profile (NOT-669).
 * - Per-run MCP identity (NOT-671): the child spawns with `XDG_CONFIG_HOME`
 *   pointed at a per-run worker config whose `muse/settings.json` holds
 *   ONLY the run's `agent-deck` entry (daemon URL plus the workspace,
 *   launch-deck, playbook-pin, and worker-token headers), with the real
 *   `muse/auth.json` copied in so sign-in survives the isolation. Sessions
 *   live outside the config home, so resume is unaffected.
 * - Isolated trust (NOT-735): Muse Code 1.4.25 withholds EVERY MCP server at
 *   startup in an untrusted workspace — the session log records
 *   `mcp.startup` status "MCP startup withheld N servers: workspace is
 *   untrusted." (never on stdout/stderr) and the worker has only `muse.*`
 *   tools. User-settings entries and `-c` host-admitted entries are withheld
 *   alike (both verified with `--provider echo`); only a trusted workspace
 *   loads them. The worker config therefore also carries an isolated
 *   `muse/trust.json` trusting ONLY the run cwd — the host trust store is
 *   never read or written, and no `--trust-workspace`/`--yolo` flag appears
 *   in argv. A trusted workspace WOULD load project `.mcp.json` servers, so
 *   the profile gate fails closed before spawn when any project config in
 *   the chain (cwd up to the filesystem root) defines a server: a foreign
 *   server would be workspace-controlled code, and a project `agent-deck`
 *   entry would shadow the run's token-bearing user entry by same-name
 *   precedence, dropping the run token and effective profile. Unparseable
 *   project files fail closed too, the chain covers the canonical (real)
 *   cwd as well as the resolved one, admission classifies from one snapshot
 *   per file (one enumeration, one read/parse — a switching reader cannot
 *   pass the foreign and shadowing views different documents), and `start()`
 *   rechecks immediately before spawn (a `.mcp.json` created after the gate
 *   must not load). planStart records `trustOverride: true` (Cursor
 *   precedent).
 * - Signed-in preflight is `providers.meta` in the Muse auth file (or
 *   META_API_KEY), which makes no model call; there is no `login status`
 *   subcommand.
 *
 * Never selected, with no flag, env var, or option that selects them:
 * `--yolo`, `--trust-workspace`, `--disable-approval` (all disable checks
 * or mark the workspace trusted), `--permission-profile` (no valid id
 * exists; any value aborts the run), `--disable-shell` (would block
 * readonly shell reads), and `--disable-web-tools` (would block readonly
 * web reads). Tests assert no generated argv ever contains the forbidden
 * flags. `--disable-sandbox` is the one exception: edit alone passes it
 * (`MUSE_EDIT_ONLY_FLAGS`) so agent-home writes work; readonly must never
 * contain it.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

import {
  formatRunPlaybookPin,
  type AdapterStartArgs,
  type ClientAdapter,
  type NormalizedEvent,
  type RunPlaybookPin,
  type RunProcessControl,
  type RunToolsProfile,
} from './adapter';
import { runWorkerEnv } from './worker-env';

/** Enforcement flags re-verified against this build (`muse exec --help`). */
export const MUSE_ENFORCEMENT_VERSION_NOTE = 'Muse Code 1.4.25';

/**
 * Both profiles: no approval prompt can occur, on start and resume alike.
 * Enforcement comes from the profile flags below (readonly keeps the
 * sandbox ON; edit lifts it), never from interactive approval.
 */
export const MUSE_APPROVAL_FLAGS: readonly string[] = ['--approval-mode', 'never'];

/**
 * readonly: `--disable-write` blocks non-shell workspace file writes and
 * `--sandbox-network restricted` blocks outbound mutations, while the
 * sandbox (ON) confines shell filesystem access — shell reads and web reads
 * stay available. `--disable-shell` is deliberately NOT passed: it would
 * block shell reads too.
 */
export const MUSE_READONLY_FLAGS: readonly string[] = [
  '--disable-write',
  '--sandbox-network',
  'restricted',
];

/**
 * edit: the filesystem sandbox stays OFF so workspace AND agent-home
 * writes work (the client sandbox fails `$HOME` writes with `Read-only
 * file system`, violating the shared edit contract). No
 * `--sandbox-network`: with the sandbox off there is no sandbox network
 * mode to select — shell, network, and web run unrestricted, while
 * mutating Agent Deck operations stay gated server-side (NOT-669).
 */
export const MUSE_EDIT_FLAGS: readonly string[] = ['--disable-sandbox'];

export const MUSE_FLAGS_FOR_PROFILE: Record<RunToolsProfile, readonly string[]> = {
  readonly: MUSE_READONLY_FLAGS,
  edit: MUSE_EDIT_FLAGS,
};

/** Flags that must never appear in generated argv (bypass checks, trust, or reads). */
export const MUSE_FORBIDDEN_FLAGS: readonly string[] = [
  '--yolo',
  '--trust-workspace',
  '--disable-approval',
  '--permission-profile',
  '--disable-shell',
  '--disable-web-tools',
];

/**
 * Flags only the edit profile may pass: `--disable-sandbox` lifts the
 * client filesystem sandbox so agent-home writes work. Readonly argv must
 * never contain them (tests assert both sides).
 */
export const MUSE_EDIT_ONLY_FLAGS: readonly string[] = ['--disable-sandbox'];

export function resolveMuseBin(): string {
  return process.env.MUSE_BIN?.trim() || 'muse';
}

/**
 * Help-text markers the installed `muse` must list for the requested profile
 * (NOT-671): `--approval-mode` always, plus `--disable-write` and
 * `--sandbox-network` for readonly (sandbox ON, writes blocked, network
 * restricted) or `--disable-sandbox` for edit (sandbox OFF so home writes
 * work). Each profile verifies exactly the flags it passes.
 */
export function museHelpTextSupportsEnforcement(helpText: string, tools: RunToolsProfile): boolean {
  if (!helpText.includes('--approval-mode')) {
    return false;
  }
  return tools === 'edit'
    ? helpText.includes('--disable-sandbox')
    : helpText.includes('--disable-write') && helpText.includes('--sandbox-network');
}

/**
 * Enforcement is structural AND verified: the flags must exist in
 * `muse exec --help` output, and the profile gate fails closed when the
 * installed muse does not list them, so a run never silently proceeds under
 * default permissions. Help text, not a model call.
 */
export function museEnforcementFlagsSupported(
  probe: (
    bin: string,
    argv: string[],
    opts?: { scratchDir?: string },
  ) => { code: number; stdout: string; stderr: string },
  bin: string,
  tools: RunToolsProfile,
  opts?: { scratchDir?: string },
): boolean {
  const help = probe(bin, ['exec', '--help'], opts);
  if (help.code !== 0) {
    return false;
  }
  return museHelpTextSupportsEnforcement(`${help.stdout}\n${help.stderr}`, tools);
}

export type MuseArgvArgs = {
  prompt: string;
  tools: RunToolsProfile;
  resumeId?: string;
};

/**
 * Resume ids are muse session ids (UUIDs); a leading `-` is never legitimate
 * and would be parsed as an exec option, so it fails closed in planStart and
 * throws here.
 */
export function assertSafeMuseResumeId(resumeId: string): void {
  if (resumeId.startsWith('-')) {
    throw new Error(
      `Invalid --resume id ${JSON.stringify(resumeId)}: session ids never start with '-'. ` +
        'Pass the session id printed as sessionId in a previous run log.',
    );
  }
}

/**
 * Pure argv builder (everything after the `muse` binary). Start:
 * `exec --json --approval-mode never <profile flags> -- <prompt>`; resume:
 * `exec --json --approval-mode never <profile flags> --session-id <id> --
 * <prompt>`. The `--` terminator (accepted by `muse exec`, verified with the
 * echo provider) keeps dash-leading prompts from being parsed as muse
 * options.
 */
export function buildMuseArgv(args: MuseArgvArgs): string[] {
  const argv = ['exec', '--json', ...MUSE_APPROVAL_FLAGS];
  argv.push(...MUSE_FLAGS_FOR_PROFILE[args.tools]);
  if (args.resumeId !== undefined) {
    assertSafeMuseResumeId(args.resumeId);
    argv.push('--session-id', args.resumeId);
  }
  argv.push('--', args.prompt);
  return argv;
}

/**
 * Header names the run's MCP entry sends. Literals (not `@agent-deck/shared` —
 * this module imports node built-ins and siblings only, NOT-479); they must
 * match `AGENT_DECK_WORKSPACE_HEADER` / `AGENT_DECK_PLAYBOOK_PIN_HEADER` /
 * `AGENT_DECK_DECK_ID_HEADER` / `AGENT_DECK_RUN_TOKEN_HEADER`.
 */
export const MUSE_WORKER_WORKSPACE_HEADER = 'x-agent-deck-workspace';
export const MUSE_WORKER_PLAYBOOK_PIN_HEADER = 'x-agent-deck-playbook-pin';
export const MUSE_WORKER_LAUNCH_DECK_HEADER = 'x-agent-deck-deck-id';
export const MUSE_WORKER_RUN_TOKEN_HEADER = 'x-agent-deck-run-token';

/**
 * MCP endpoint the worker entry preserves. Malformed values fall back to the
 * defaults rather than breaking a run.
 */
export function museWorkerEndpoint(
  env: NodeJS.ProcessEnv = process.env,
): { port: string; host: string } {
  const port = env.AGENT_DECK_MCP_PORT?.trim() ?? '';
  const host = env.AGENT_DECK_HOST?.trim() ?? '';
  return {
    port: /^\d{1,5}$/.test(port) && Number(port) >= 1 && Number(port) <= 65535 ? port : '1110',
    host: host ? host : '127.0.0.1',
  };
}

export type MuseWorkerMcpEntryInput = {
  workspaceRoot: string;
  playbookPin?: RunPlaybookPin;
  launchDeckId?: string;
  runToken?: string;
};

/**
 * The run's `agent-deck` MCP entry for the worker config's
 * `muse/settings.json` (NOT-671): the daemon URL plus the workspace header,
 * the playbook pin, the launch deck header, and/or the worker token header
 * when the run has them. Same `{ type: 'http', url, headers }` shape
 * `agent-deck use --client muse` writes for per-folder entries — only the
 * headers are per-run.
 */
export function buildMuseWorkerMcpEntry(
  input: MuseWorkerMcpEntryInput,
  endpoint: { port: string; host: string } = museWorkerEndpoint(),
): Record<string, unknown> {
  const headers: Record<string, string> = {
    [MUSE_WORKER_WORKSPACE_HEADER]: input.workspaceRoot,
    ...(input.playbookPin
      ? { [MUSE_WORKER_PLAYBOOK_PIN_HEADER]: formatRunPlaybookPin(input.playbookPin) }
      : {}),
    ...(input.launchDeckId ? { [MUSE_WORKER_LAUNCH_DECK_HEADER]: input.launchDeckId } : {}),
    ...(input.runToken ? { [MUSE_WORKER_RUN_TOKEN_HEADER]: input.runToken } : {}),
  };
  return {
    type: 'http',
    url: `http://${endpoint.host}:${endpoint.port}/mcp`,
    headers,
  };
}

/**
 * Full `muse/settings.json` document holding ONLY the run's entry (NOT-671).
 * The schema version is the exact value Muse requires (NOT-387); without it
 * the worker config is rejected at startup.
 */
export function buildMuseWorkerSettingsDocument(
  entry: Record<string, unknown>,
): Record<string, unknown> {
  return { schema_version: 1, mcpServers: { 'agent-deck': entry } };
}

/**
 * Canonical trust paths for the run cwd (NOT-735): Muse matches the trust
 * store against the canonical workspace path, so both the resolved and the
 * real path are trusted when they differ (a symlinked cwd, e.g. /tmp on
 * macOS), and a single row otherwise. Never throws: an unresolvable cwd is
 * trusted by its resolved form (the run service already proved it is a
 * directory before the adapter runs).
 */
export function museWorkerTrustPaths(cwd: string): string[] {
  const resolved = path.resolve(cwd);
  let real = resolved;
  try {
    real = fs.realpathSync(resolved);
  } catch {
    real = resolved;
  }
  return real === resolved ? [resolved] : [resolved, real];
}

/**
 * Full `muse/trust.json` document trusting ONLY the given paths (NOT-735).
 * The schema version is the exact value Muse requires; `decision` accepts
 * only `trusted`/`untrusted`. Isolated to the per-run worker config — the
 * host trust store is never read or written.
 */
export function buildMuseWorkerTrustDocument(paths: string[]): Record<string, unknown> {
  const projects: Record<string, { decision: string }> = {};
  for (const trustPath of paths) {
    projects[trustPath] = { decision: 'trusted' };
  }
  return { schema_version: 1, projects };
}

/**
 * Write the per-run worker config (NOT-671; trust NOT-735):
 * `<configHome>/muse/settings.json` holding only the run's entry,
 * `<configHome>/muse/trust.json` trusting only the run cwd (load-bearing:
 * without it Muse 1.4.25 withholds the run entry at startup and the worker
 * has no Agent Deck tools), plus `<configHome>/muse/auth.json` when the
 * caller passes the real auth text through, so sign-in survives the
 * isolation. Throws with an actionable message when the config cannot be
 * written; the caller removes the directory afterwards (best effort).
 */
export function setupMuseWorkerConfig(input: {
  configHome: string;
  settingsDocument: Record<string, unknown>;
  trustDocument: Record<string, unknown>;
  authText?: string;
}): string {
  const { configHome, settingsDocument, trustDocument, authText } = input;
  try {
    fs.mkdirSync(path.join(configHome, 'muse'), { recursive: true });
    fs.writeFileSync(
      path.join(configHome, 'muse', 'settings.json'),
      `${JSON.stringify(settingsDocument, null, 2)}\n`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(configHome, 'muse', 'trust.json'),
      `${JSON.stringify(trustDocument, null, 2)}\n`,
      'utf8',
    );
    if (authText !== undefined) {
      fs.writeFileSync(path.join(configHome, 'muse', 'auth.json'), authText, 'utf8');
    }
  } catch (error) {
    throw new Error(
      `Cannot isolate the muse worker config under ${configHome}: ` +
        `${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return configHome;
}

/** Best-effort removal of a per-run worker config. */
export function cleanupMuseWorkerConfig(configHome: string): void {
  try {
    fs.rmSync(configHome, { recursive: true, force: true });
  } catch {
    // Tmp reaping covers leftovers; a run must never fail on cleanup.
  }
}

/**
 * Project MCP config paths that can contribute servers to a run in `cwd`
 * (NOT-671; canonical chain NOT-735 repair round 2): `cwd` itself up to the
 * filesystem root, since Muse loads project entries from the repository
 * root down to the cwd. Muse resolves project paths and trust canonically
 * and the worker trusts the real path (`museWorkerTrustPaths`), so the
 * chain covers BOTH the resolved and the real cwd (`/alias/work ->
 * /repo/a/b` must scan `/repo/a/.mcp.json` and `/repo/.mcp.json`, not just
 * the lexical `/alias` ancestors), deduplicated. Never throws: an
 * unresolvable cwd scans its resolved chain only.
 */
export function museProjectMcpPaths(cwd: string): string[] {
  const resolved = path.resolve(cwd);
  let real = resolved;
  try {
    real = fs.realpathSync(resolved);
  } catch {
    real = resolved;
  }
  const paths: string[] = [];
  const seen = new Set<string>();
  for (const root of real === resolved ? [resolved] : [resolved, real]) {
    let dir = root;
    for (;;) {
      const candidate = path.join(dir, '.mcp.json');
      if (!seen.has(candidate)) {
        seen.add(candidate);
        paths.push(candidate);
      }
      const parent = path.dirname(dir);
      if (parent === dir) {
        break;
      }
      dir = parent;
    }
  }
  return paths;
}

function museMcpServerNames(documentText: string): string[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(documentText) as unknown;
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const servers = (parsed as Record<string, unknown>).mcpServers;
  if (typeof servers !== 'object' || servers === null || Array.isArray(servers)) {
    return [];
  }
  return Object.keys(servers as Record<string, unknown>);
}

export type MuseProjectMcpSnapshot = {
  foreign: Array<{ configPath: string; server: string }>;
  shadowed: string[];
};

/**
 * Single-snapshot classification of project MCP configs for `cwd` (NOT-735
 * repair round 3): one path enumeration and one read/parse per file. Both
 * the foreign and the same-name `agent-deck` classifications derive from
 * that one snapshot, so a workspace-controlled file cannot return an
 * agent-deck-only document to the foreign pass and a foreign-only document
 * to the shadowing pass and slip through admission. Unparseable files land
 * in `foreign` (they cannot be proven isolated); files defining both a
 * foreign server and `agent-deck` land in both lists and the admission check
 * reports the foreign entry first.
 */
function snapshotMuseProjectMcp(cwd: string, readFile: MuseFileReader): MuseProjectMcpSnapshot {
  const foreign: Array<{ configPath: string; server: string }> = [];
  const shadowed: string[] = [];
  for (const configPath of museProjectMcpPaths(cwd)) {
    const text = readFile(configPath);
    if (text === null) {
      continue;
    }
    const names = museMcpServerNames(text);
    if (names === null) {
      foreign.push({ configPath, server: '<unparseable .mcp.json>' });
      continue;
    }
    for (const name of names) {
      if (name !== 'agent-deck') {
        foreign.push({ configPath, server: name });
      }
    }
    if (names.includes('agent-deck')) {
      shadowed.push(configPath);
    }
  }
  return { foreign, shadowed };
}

/**
 * Non-`agent-deck` servers defined by project MCP configs for `cwd` (NOT-671
 * finder; enforced NOT-735). Any entry here fails the run closed before
 * spawn: the worker cwd is trusted in the isolated config (or the run entry
 * would be withheld), so Muse would load the foreign server alongside the
 * run entry and the worker MCP session cannot be proven isolated to the run
 * entry. A project `agent-deck` entry is NOT covered here — see
 * `findMuseProjectAgentDeckEntries`, which fails closed for the shadowing
 * reason instead. Unparseable project files fail closed too — an unreadable
 * config cannot be proven isolated. Single-snapshot view over
 * `snapshotMuseProjectMcp`: one enumeration, one read/parse per file.
 */
export function findMuseForeignProjectServers(
  cwd: string,
  readFile: MuseFileReader,
): Array<{ configPath: string; server: string }> {
  return snapshotMuseProjectMcp(cwd, readFile).foreign;
}

/**
 * Project MCP configs for `cwd` that define their own `agent-deck` server
 * (NOT-671 finder; enforced NOT-735). Any entry here fails the run closed
 * before spawn: same-name project entries shadow the user-settings entry
 * (`docs/design/muse-pure-mcp-connection.md`) in a trusted workspace, and
 * the worker cwd IS trusted in the isolated config (or the run entry would
 * be withheld) — so a project entry would shadow the run's token-bearing
 * entry and the worker would connect without its run token and effective
 * profile, on resume as well as start. Unparseable project files are NOT
 * reported here (the foreign finder above already fails closed on those).
 * Single-snapshot view over `snapshotMuseProjectMcp`: one enumeration, one
 * read/parse per file.
 */
export function findMuseProjectAgentDeckEntries(
  cwd: string,
  readFile: MuseFileReader,
): string[] {
  return snapshotMuseProjectMcp(cwd, readFile).shadowed;
}

export type MuseProjectMcpIsolation = { ok: true } | { ok: false; remedy: string };

/**
 * Shared project-MCP admission check (NOT-735 repair round 2, single
 * snapshot repair round 3): the worker cwd is trusted in the isolated
 * config (or the run entry is withheld), so any project config contributing
 * a foreign server, a same-name `agent-deck` entry (which would shadow the
 * run's token-bearing entry), or an unparseable file fails closed. One path
 * enumeration and one read/parse per file — both classifications come from
 * the same `snapshotMuseProjectMcp` snapshot, never from two sequential
 * scans. Called from `profileEnforcement` AND rechecked in `start()`
 * immediately before spawn: the service runs `beforeStart`, writes metadata,
 * and defers `start()` consumption after the first scan, so a `.mcp.json`
 * created or changed in between — on resume as well as start — must not load
 * in the trusted worker.
 */
export function checkMuseProjectMcpIsolation(
  cwd: string,
  readFile: MuseFileReader,
): MuseProjectMcpIsolation {
  const { foreign, shadowed } = snapshotMuseProjectMcp(cwd, readFile);
  if (foreign.length > 0) {
    const first = foreign[0];
    return {
      ok: false,
      remedy:
        `muse MCP isolation unavailable: ${first.configPath} defines MCP server "${first.server}" outside the run entry, ` +
        'and the trusted worker would load it too. Remove the foreign server from the project MCP config (or run in a folder without one), ' +
        'then retry; no process was started.',
    };
  }
  if (shadowed.length > 0) {
    return {
      ok: false,
      remedy:
        `muse MCP isolation unavailable: ${shadowed[0]} defines its own MCP server "agent-deck", ` +
        'which Muse prefers over the run entry (project-over-user precedence in the trusted worker), so the worker would connect ' +
        'without its run token and effective profile. Remove the project agent-deck entry (or run in a folder without one), ' +
        'then retry; no process was started.',
    };
  }
  return { ok: true };
}

export type MuseProbeResult = { code: number; stdout: string; stderr: string };
/** NOT-727: run-tied probes export `opts.scratchDir` as TMPDIR/TMP/TEMP. */
export type MuseProbe = (
  bin: string,
  argv: string[],
  opts?: { scratchDir?: string },
) => MuseProbeResult;

export function defaultMuseProbe(
  bin: string,
  argv: string[],
  opts?: { scratchDir?: string },
): MuseProbeResult {
  try {
    const probed = spawnSync(bin, argv, {
      encoding: 'utf8',
      timeout: 15000,
      env: runWorkerEnv(opts?.scratchDir),
    });
    return { code: probed.status ?? 1, stdout: probed.stdout ?? '', stderr: probed.stderr ?? '' };
  } catch {
    return { code: 127, stdout: '', stderr: '' };
  }
}

export type MuseChild = {
  /** Stdout split into lines (without line terminators). */
  stdout: AsyncIterable<string>;
  /** Stderr split into lines (without line terminators). */
  stderr: AsyncIterable<string>;
  wait: () => Promise<{ code: number | null; stderrTail: string }>;
};

/** `control` (NOT-481): spawn as a new process-group leader and report its id. */
export type MuseSpawnOptions = { cwd: string; control?: RunProcessControl; env?: NodeJS.ProcessEnv };

export type MuseSpawn = (bin: string, argv: string[], opts: MuseSpawnOptions) => MuseChild;

export function defaultMuseSpawn(bin: string, argv: string[], opts: MuseSpawnOptions): MuseChild {
  const child = spawn(bin, argv, {
    cwd: opts.cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: opts.control !== undefined,
    ...(opts.env ? { env: opts.env } : {}),
  });
  if (opts.control && child.pid !== undefined) {
    opts.control.onProcessGroup(child.pid);
  }
  let spawnError: Error | null = null;
  child.on('error', (error) => {
    spawnError = error;
    child.stdout?.destroy();
    child.stderr?.destroy();
  });
  const stderrChunks: Buffer[] = [];
  child.stderr?.on('data', (chunk) => {
    stderrChunks.push(Buffer.from(chunk));
  });

  // A second listener on the same stream is fine: every `data` listener gets
  // all chunks, so the tail buffer and the readline iterator below each see
  // the full stderr (verified with a node one-liner, NOT-407).
  function lines(input: typeof child.stdout): AsyncIterable<string> {
    async function* gen(): AsyncGenerator<string> {
      const rl = readline.createInterface({ input: input as NodeJS.ReadableStream });
      try {
        for await (const line of rl) {
          yield line;
        }
      } catch {
        // The stream is destroyed when the spawn itself fails; the spawn
        // error below is the actionable failure.
      }
      if (spawnError) {
        throw spawnError;
      }
    }
    return gen();
  }

  const wait = (): Promise<{ code: number | null; stderrTail: string }> =>
    new Promise((resolve) => {
      let settled = false;
      const done = (code: number | null): void => {
        if (settled) {
          return;
        }
        settled = true;
        resolve({
          code,
          stderrTail: Buffer.concat(stderrChunks).toString('utf8').slice(-2000),
        });
      };
      child.on('close', done);
      child.on('error', () => done(127));
    });

  return { stdout: lines(child.stdout), stderr: lines(child.stderr), wait };
}

export type MuseLineContext = { sessionId: string | null };

function withSession<T extends object>(event: T, ctx: MuseLineContext): T & { sessionId?: string } {
  return ctx.sessionId ? { ...event, sessionId: ctx.sessionId } : event;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null;
}

/** Client denial kind carried by the `denial` normalized event (never `mcp_tool`). */
export type MuseClientDenialKind = Extract<
  NormalizedEvent,
  { kind: 'denial' }
>['denialKind'];

/** Marks a client-reported refusal in payload reason/error/status fields. */
export const MUSE_DENIAL_PATTERN = /denied|blocked|sandbox|not allowed|needs approval|approval required/i;

function museDenialKind(message: string): MuseClientDenialKind {
  if (/writ|file|edit|save|mkdir|delete|unlink|director/i.test(message)) {
    return 'file_write';
  }
  if (/command|shell|exec|terminal|bash|script/i.test(message)) {
    return 'shell';
  }
  if (/network|http|fetch|url|request|connect/i.test(message)) {
    return 'network';
  }
  return 'client_tool';
}

export type MuseDenialSignal = {
  target: string;
  reason: string;
  denialKind: MuseClientDenialKind;
};

/**
 * Client-reported refusal in one JSONL payload (NOT-671): an explicit
 * `denied: true`, a denied/blocked status or policy decision, or a
 * reason/error matching {@link MUSE_DENIAL_PATTERN}. Free answer text
 * (`run.output.delta`, terminal `text`) is deliberately NOT scanned — an
 * agent explaining the profile would otherwise record phantom denials. The
 * run service records each signal on the run with the effective profile
 * (`source: "client"`). Heuristic: the operator profile runs verify muse
 * surfaces refusals in these fields, and refine the matchers when it does
 * not. Never throws.
 */
export function museDenialFromPayload(
  payloadType: string,
  payload: Record<string, unknown> | null,
): MuseDenialSignal | null {
  if (!payload || payloadType === 'run.output.delta' || payloadType === 'turn.input.user') {
    return null;
  }
  const decision = nonEmptyString(payload.policy_decision);
  const deniedFlag = payload.denied === true;
  const status = nonEmptyString(payload.status) ?? nonEmptyString(payload.state);
  const reason =
    nonEmptyString(payload.reason) ??
    nonEmptyString(payload.error) ??
    nonEmptyString(payload.message);
  const denied =
    deniedFlag ||
    (decision !== null && /denied|blocked|reject/i.test(decision)) ||
    (status !== null && /denied|blocked|rejected/i.test(status)) ||
    (reason !== null && MUSE_DENIAL_PATTERN.test(reason));
  if (!denied) {
    return null;
  }
  const operation = nonEmptyString(payload.operation);
  const item = asRecord(payload.record);
  const toolName = item ? (nonEmptyString(item.tool_name) ?? nonEmptyString(item.call_id)) : null;
  const target = (toolName ?? operation ?? reason ?? decision ?? status ?? payloadType).slice(0, 200);
  const detail = (reason ?? decision ?? status ?? 'denied').slice(0, 500);
  return { target, reason: detail, denialKind: museDenialKind(`${target} ${detail}`) };
}

/**
 * Map one `muse exec --json` stdout line onto normalized events. The session
 * id is captured from `stream: {kind: "session", id}` on every record (no
 * log line); `run.output.delta` becomes `text`; `tool_batch.effect.started`
 * becomes `tool`; client-reported refusals become `denial` (ahead of the
 * line's other events); `run.terminal.completed` becomes `result` (subtype
 * `success`, result text); any other `run.terminal.*` becomes `result`
 * (subtype `failed`). Unknown kinds are ignored so a newer CLI cannot break
 * the log. Never throws: unparseable lines become `notice`.
 */
export function museEventsFromLine(line: string, ctx: MuseLineContext): NormalizedEvent[] {
  const trimmed = line.trim();
  if (!trimmed) {
    return [];
  }
  let event: unknown;
  try {
    event = JSON.parse(trimmed) as unknown;
  } catch {
    return [
      withSession(
        { kind: 'notice', message: `unparseable muse output: ${trimmed.slice(0, 300)}` },
        ctx,
      ),
    ];
  }
  const record = asRecord(event);
  if (!record) {
    return [];
  }
  const stream = asRecord(record.stream);
  if (stream?.kind === 'session') {
    const id = nonEmptyString(stream.id);
    if (id) {
      ctx.sessionId = id;
    }
  }
  const payloadType = nonEmptyString(record.payload_type);
  if (!payloadType) {
    return [];
  }
  const payload = asRecord(record.payload);
  const denial = museDenialFromPayload(payloadType, payload);
  const denialPrefix = denial
    ? [
        withSession(
          {
            kind: 'denial' as const,
            target: denial.target,
            reason: denial.reason,
            denialKind: denial.denialKind,
          },
          ctx,
        ),
      ]
    : [];

  if (payloadType === 'run.output.delta') {
    const text = payload ? nonEmptyString(payload.text) : null;
    return text ? [withSession({ kind: 'text', text }, ctx)] : [];
  }
  if (payloadType === 'tool_batch.effect.started') {
    const item = payload ? asRecord(payload.record) : null;
    const name =
      (item ? nonEmptyString(item.tool_name) : null) ??
      (item ? nonEmptyString(item.call_id) : null) ??
      'tool';
    return [...denialPrefix, withSession({ kind: 'tool', name }, ctx)];
  }
  if (payloadType === 'run.terminal.completed') {
    const text = payload ? nonEmptyString(payload.text) : null;
    return [withSession({ kind: 'result', subtype: 'success', result: text ?? null }, ctx)];
  }
  if (payloadType.startsWith('run.terminal.')) {
    const text = payload ? nonEmptyString(payload.text) : null;
    const reason = payload ? nonEmptyString(payload.reason) : null;
    return [
      ...denialPrefix,
      withSession({ kind: 'result', subtype: 'failed', result: text ?? reason ?? null }, ctx),
    ];
  }
  return denialPrefix;
}

/** Stderr lines matching this surface as `notice` events; others are ignored. */
export const MUSE_STDERR_NOTICE_PATTERN = /warning|untrusted|delegation|error|fail/i;

/**
 * Map one stderr line onto a `notice` message. Muse prints startup warnings
 * (`muse: Agent delegation: auto unavailable: workspace is untrusted.`,
 * `muse: warning: rules file ... skipped ...`) to stderr; those surface as
 * notices while routine diagnostics (`muse: workspace root: ...`, plugin
 * lines) stay out of the log. Returns null for ignored lines. Never throws.
 */
export function museNoticeFromStderr(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed) {
    return null;
  }
  if (!MUSE_STDERR_NOTICE_PATTERN.test(trimmed)) {
    return null;
  }
  return trimmed.slice(0, 500);
}

type MergedLine = { source: 'out' | 'err'; line: string };

/**
 * Merge stdout and stderr line iterables by arrival so startup warnings
 * (stderr) land in the log in real order ahead of the streamed answer. Both
 * sides are always consumed (no pipe deadlock); a rejection on either side
 * throws, and the other side's pending read can never reject unobserved.
 */
export async function* mergeMuseLines(
  stdout: AsyncIterable<string>,
  stderr: AsyncIterable<string>,
): AsyncGenerator<MergedLine> {
  type Settled =
    | { ok: true; result: IteratorResult<string> }
    | { ok: false; error: unknown };
  type Raced = { which: 'out' | 'err'; settled: Settled };
  const outIt = stdout[Symbol.asyncIterator]();
  const errIt = stderr[Symbol.asyncIterator]();
  const safeNext = (which: 'out' | 'err'): Promise<Raced> => {
    const it = which === 'out' ? outIt : errIt;
    return it
      .next()
      .then(
        (result) => ({ which, settled: { ok: true as const, result } }),
        (error: unknown) => ({ which, settled: { ok: false as const, error } }),
      );
  };
  const NEVER: Promise<Raced> = new Promise(() => {});
  let outDone = false;
  let errDone = false;
  let outNext = safeNext('out');
  let errNext = safeNext('err');
  const fail = (error: unknown): Error =>
    new Error(
      `muse run failed: ${String(error instanceof Error ? error.message : error).slice(0, 300)}`,
    );
  while (!outDone || !errDone) {
    const winner = await Promise.race([
      outDone ? NEVER : outNext,
      errDone ? NEVER : errNext,
    ]);
    if (winner.settled.ok === false) {
      throw fail(winner.settled.error);
    }
    if (winner.settled.result.done) {
      if (winner.which === 'out') {
        outDone = true;
      } else {
        errDone = true;
      }
      continue;
    }
    yield { source: winner.which, line: winner.settled.result.value };
    if (winner.which === 'out') {
      outNext = safeNext('out');
    } else {
      errNext = safeNext('err');
    }
  }
}

export type MuseFileReader = (path: string) => string | null;

export function defaultMuseFileReader(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    return asRecord(JSON.parse(text) as unknown);
  } catch {
    return null;
  }
}

function museConfigHome(): string {
  // Mirrors resolveMuseGlobalConfigDir (CLI mcp-config.ts): Muse honors
  // XDG_CONFIG_HOME for its user settings; otherwise ~/.config.
  return process.env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), '.config');
}

function museAuthFilePath(): string {
  return path.join(museConfigHome(), 'muse', 'auth.json');
}

/**
 * Non-model signed-in check: META_API_KEY takes priority over the account
 * login (`muse login --help`), otherwise the auth file must record a `meta`
 * provider (token itself lives in the keychain; only the metadata is read).
 */
export function isMuseSignedIn(readFile: MuseFileReader): boolean {
  if (process.env.META_API_KEY?.trim()) {
    return true;
  }
  const auth = readFile(museAuthFilePath());
  if (!auth) {
    return false;
  }
  const providers = parseJsonObject(auth)?.providers;
  return asRecord(providers)?.meta != null;
}

export type MuseAdapterDeps = {
  bin?: string;
  probe?: MuseProbe;
  spawn?: MuseSpawn;
  readFile?: MuseFileReader;
  /** Allocate a fresh worker-config directory; defaults to a tmpdir mkdtemp. */
  makeWorkerConfig?: () => string;
};

export function defaultMuseMakeWorkerConfig(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-muse-worker-'));
}

export function createMuseAdapter(deps: MuseAdapterDeps = {}): ClientAdapter {
  const bin = deps.bin ?? resolveMuseBin();
  const probe = deps.probe ?? defaultMuseProbe;
  const spawnFn = deps.spawn ?? defaultMuseSpawn;
  const readFile = deps.readFile ?? defaultMuseFileReader;
  const makeWorkerConfig = deps.makeWorkerConfig ?? defaultMuseMakeWorkerConfig;

  return {
    id: 'muse',

    async preflight(input?: { scratchDir?: string }) {
      const version = probe(bin, ['--version'], input);
      if (version.code !== 0) {
        return {
          ok: false,
          remedy:
            `muse CLI not found (tried "${bin}"): install Muse Code 1.4+ and ensure 'muse' is on PATH (or set MUSE_BIN=/path/to/muse), then retry.`,
        };
      }
      if (!isMuseSignedIn(readFile)) {
        return {
          ok: false,
          remedy: 'muse is not signed in: run `muse login`, then retry.',
        };
      }
      return { ok: true };
    },

    planStart(args: AdapterStartArgs) {
      if (args.resumeId !== undefined && args.resumeId.startsWith('-')) {
        return {
          ok: false,
          remedy:
            `Invalid --resume id ${JSON.stringify(args.resumeId)}: session ids never start with '-'. ` +
            'Pass the session id printed as sessionId in a previous run log.',
        };
      }
      // NOT-671: the profile flags are verified in profileEnforcement; the
      // agent-deck MCP entry is written per run into the worker config (no
      // pre-registration needed); the playbook pin and the launch deck
      // travel as headers in that entry. No rejection here.
      // NOT-735: the run cwd is trusted in the isolated worker config (or
      // Muse 1.4.25 withholds the run entry at startup and the worker has
      // no Agent Deck tools) — no --trust-workspace/--yolo flag in argv, and
      // the host trust store is untouched — so trustOverride records the
      // grant (Cursor precedent).
      return { ok: true, trustOverride: true };
    },

    profileEnforcement(args: AdapterStartArgs) {
      // 1. The installed build must list every flag the profile needs.
      if (!museEnforcementFlagsSupported(probe, bin, args.tools, { scratchDir: args.scratchDir })) {
        const needed =
          args.tools === 'readonly'
            ? '--approval-mode, --disable-write, and --sandbox-network'
            : '--approval-mode and --disable-sandbox';
        return {
          ok: false,
          remedy:
            `muse enforcement unavailable (tried "${bin}"): this build does not list ${needed} ` +
            `in \`muse exec --help\` (verified on ${MUSE_ENFORCEMENT_VERSION_NOTE}). Upgrade Muse Code, then retry. ` +
            `Refusing to run --tools ${args.tools} without enforceable approval, sandbox, and network boundaries; no process was started.`,
        };
      }
      // 2+3. Project-MCP admission (`checkMuseProjectMcpIsolation`,
      // rechecked in `start()` immediately before spawn): the worker cwd
      // is trusted in the isolated config (or the run entry is withheld),
      // so a foreign project server would load alongside the run entry
      // and a project agent-deck entry would shadow the run's
      // authenticated entry (Muse prefers project over user in a trusted
      // workspace) — on resume as well as start. Reject before spawn.
      const isolation = checkMuseProjectMcpIsolation(args.cwd, readFile);
      if (!isolation.ok) {
        return isolation;
      }
      // 3. The worker config must be writable on this host (a dry run with a
      // tokenless entry — the token is minted after the gate — plus the
      // isolated trust row for the run cwd).
      let dryRunHome: string | null = null;
      try {
        dryRunHome = makeWorkerConfig();
        setupMuseWorkerConfig({
          configHome: dryRunHome,
          settingsDocument: buildMuseWorkerSettingsDocument(
            buildMuseWorkerMcpEntry({ workspaceRoot: args.cwd }),
          ),
          trustDocument: buildMuseWorkerTrustDocument(museWorkerTrustPaths(args.cwd)),
        });
      } catch (error) {
        return {
          ok: false,
          remedy:
            `muse worker config isolation unavailable: ${error instanceof Error ? error.message : String(error)} ` +
            'No process was started.',
        };
      } finally {
        if (dryRunHome) {
          cleanupMuseWorkerConfig(dryRunHome);
        }
      }
      return { ok: true };
    },

    async *start(args: AdapterStartArgs): AsyncGenerator<NormalizedEvent> {
      const argv = buildMuseArgv({
        prompt: args.prompt,
        tools: args.tools,
        ...(args.resumeId !== undefined ? { resumeId: args.resumeId } : {}),
      });
      // Authenticated worker MCP only: without the run token the worker
      // session could not bind its profile server-side.
      if (!args.runToken) {
        throw new Error(
          'Cannot start a muse worker run without a worker token: the run service always provides one; direct adapter use must pass AdapterStartArgs.runToken.',
        );
      }
      if (args.resumeId !== undefined) {
        yield {
          kind: 'notice',
          message:
            `Resuming muse session ${args.resumeId} with --tools ${args.tools} flags passed to the resumed process.`,
          sessionId: args.resumeId,
        };
      }
      const wrapSpawnError = (error: unknown): Error =>
        new Error(
          `muse run failed: ${String(error instanceof Error ? error.message : error).slice(0, 300)}`,
        );
      // Per-run worker config: the child's XDG_CONFIG_HOME, holding only the
      // run's MCP entry (the profile gate already proved the config builds
      // here). The real auth file rides along so sign-in survives.
      let workerConfig: string | null = null;
      try {
        workerConfig = makeWorkerConfig();
        const authText = readFile(museAuthFilePath());
        setupMuseWorkerConfig({
          configHome: workerConfig,
          settingsDocument: buildMuseWorkerSettingsDocument(
            buildMuseWorkerMcpEntry({
              workspaceRoot: args.cwd,
              ...(args.playbookPin ? { playbookPin: args.playbookPin } : {}),
              ...(args.launchDeckId ? { launchDeckId: args.launchDeckId } : {}),
              runToken: args.runToken,
            }),
          ),
          trustDocument: buildMuseWorkerTrustDocument(museWorkerTrustPaths(args.cwd)),
          ...(authText ? { authText } : {}),
        });
      } catch (error) {
        if (workerConfig) {
          cleanupMuseWorkerConfig(workerConfig);
        }
        throw wrapSpawnError(error);
      }
      try {
        // Project-MCP admission recheck, immediately before spawn (NOT-735
        // repair round 2): the gate above ran before `beforeStart`,
        // metadata writes, and deferred `start()` consumption, so a
        // `.mcp.json` created or changed since — on resume as well as
        // start — must fail here, with no process started (the finally
        // below still removes the worker config).
        const spawnIsolation = checkMuseProjectMcpIsolation(args.cwd, readFile);
        if (!spawnIsolation.ok) {
          throw new Error(spawnIsolation.remedy);
        }
        let child: MuseChild;
        try {
          child = spawnFn(bin, argv, {
            cwd: args.cwd,
            ...(args.control ? { control: args.control } : {}),
            env: { ...runWorkerEnv(args.scratchDir), XDG_CONFIG_HOME: workerConfig },
          });
        } catch (error) {
          throw wrapSpawnError(error);
        }
        const ctx: MuseLineContext = { sessionId: args.resumeId ?? null };
        try {
          for await (const merged of mergeMuseLines(child.stdout, child.stderr)) {
            if (merged.source === 'err') {
              const message = museNoticeFromStderr(merged.line);
              if (message) {
                yield withSession({ kind: 'notice', message }, ctx);
              }
              continue;
            }
            for (const event of museEventsFromLine(merged.line, ctx)) {
              yield event;
            }
          }
        } catch (error) {
          throw wrapSpawnError(error);
        }
        let settled: { code: number | null; stderrTail: string };
        try {
          settled = await child.wait();
        } catch (error) {
          throw wrapSpawnError(error);
        }
        const { code, stderrTail } = settled;
        if (code !== 0) {
          throw new Error(
            `muse exited with code ${code}${stderrTail ? `: ${stderrTail.slice(0, 300)}` : ''}`,
          );
        }
      } finally {
        cleanupMuseWorkerConfig(workerConfig);
      }
    },
  };
}
