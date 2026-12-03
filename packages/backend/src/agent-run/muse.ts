/**
 * Muse adapter for `agent-deck run` (NOT-407; worker-profile enforcement NOT-671; session
 * admission NOT-735 repair round 5).
 *
 * Drives one `muse serve` session host over stdio (see `./muse-serve`) and
 * maps its notifications onto normalized events. Verified against Muse Code
 * 1.4.25 (1.4.25-R9361.1) via `muse --version`, `muse serve --help`, and
 * echo-provider session captures. Tool mapping (NOT-671): the serve host
 * spawns with the profile's sandbox posture — readonly passes
 * `--disable-write` plus `--sandbox-network restricted` (sandbox stays ON),
 * edit passes `--disable-sandbox` (the sandbox stays OFF so workspace AND
 * agent-home writes work) — and every session starts (or resumes) with the
 * wire approval mode `denyUnmatched`, so no prompt can occur on start or
 * resume:
 *
 * - Per-session MCP admission (NOT-735): the worker config's
 *   `muse/settings.json` holds NO MCP entry and there is NO `trust.json` —
 *   the worker workspace stays untrusted, the host trust store is never
 *   read or written, and no `--trust-workspace`/`--yolo` flag appears in
 *   argv. The run's `agent-deck` entry (daemon URL plus the workspace,
 *   launch-deck, playbook-pin, and worker-token headers) travels in the
 *   `session/start` (or `session/resume`) admission config, and the driver
 *   enforces the exact echo (`admittedSessionMcpServers: ["agent-deck"]`),
 *   the wire approval echo (`denyUnmatched`), an EMPTY host-global roster
 *   (startup withhold: no settings/plugin/project server loads in the
 *   untrusted worker), and the exact session roster (only `agent-deck`
 *   from `session`) before sending a turn. A foreign project `.mcp.json`
 *   cannot load — suppression is structural (the host withholds project
 *   MCP in untrusted workspaces), not a file scan, so there is no
 *   check-then-read race. planStart records `trustOverride: false`.
 * - The turn prompt travels as `turn/start` text input; text streams as
 *   `item/delta` on the open `agentMessage` (`text` events), the
 *   authoritative reply is that item's `item/completed` text, tool calls
 *   open as `toolCall` items (`tool` events), and our `turn/completed`
 *   becomes `result` (`completed` → `success`, anything else → `failed`).
 *   Token usage travels in `usage`, never in `result`. Anything else is
 *   ignored so a newer host cannot break the log.
 * - Resume spawns a fresh host and re-admits the same entry via
 *   `session/resume` (sessions are durable under the shared data home, so
 *   resume is unaffected by the per-run config isolation); the echo and
 *   roster checks apply to resume results too.
 * - `--permission-profile` selects ONLY enterprise-plane profiles (1.4.4
 *   shipped none), so the adapter never passes it. Unsupported builds fail
 *   closed: a host that refuses admission (`session_mcp_admission_unserved`)
 *   or withholds the `sessionMcp` grant gets the upgrade remedy and no turn
 *   is sent.
 * - Readonly keeps shell reads and web reads: `--disable-shell` would block
 *   all shell execution, so it is never passed — filesystem writes are
 *   blocked by `--disable-write` plus the sandbox, outbound mutations by
 *   `--sandbox-network restricted`. Edit lifts the sandbox entirely
 *   (`--disable-sandbox`), so shell, network, and web run unrestricted
 *   there; mutating Agent Deck operations stay gated server-side per the
 *   shared profile (NOT-669).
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
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { type AdapterStartArgs, type ClientAdapter, type NormalizedEvent } from './adapter';
import {
  assertMuseAdmissionEcho,
  assertMuseApprovalEcho,
  assertMuseHostMcpEmpty,
  assertMuseSessionMcpGranted,
  assertMuseSessionRoster,
  buildMuseServeArgv,
  buildMuseSessionMcpEntry,
  buildMuseSessionResumeParams,
  buildMuseSessionStartParams,
  buildMuseTurnStartParams,
  createMuseServeStreamContext,
  defaultMuseServeSpawn,
  isMuseServeTurnCompleted,
  MUSE_MSP_CLIENT_NAME,
  MUSE_MSP_CLIENT_VERSION,
  MUSE_SERVE_ADMISSION_ENV_VAR,
  MUSE_SERVE_RPC_TIMEOUT_MS,
  MUSE_SERVE_VERSION_NOTE,
  MUSE_SESSION_MCP_CAPABILITY,
  museAdmissionUnservedRemedy,
  museCommandId,
  museServeEnforcementSupported,
  museServeEventsFromNotification,
  MuseServeConnection,
  MuseServeResponseError,
  type MuseServeChild,
  type MuseServeSpawn,
} from './muse-serve';
import { runWorkerEnv } from './worker-env';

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
 * Resume ids are muse session ids (UUIDs); a leading `-` is never legitimate,
 * so it fails closed in planStart and throws here.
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
 * Full `muse/settings.json` document for the per-run worker config
 * (NOT-735 repair round 5): schema version ONLY. The worker carries no MCP
 * entry in settings — the run's `agent-deck` entry travels in the session
 * admission config, so the run token is never written to a settings file.
 * The schema version is the exact value Muse requires (NOT-387); without
 * it the worker config is rejected at startup.
 */
export function buildMuseWorkerSettingsDocument(): Record<string, unknown> {
  return { schema_version: 1 };
}

// Muse's denyUnmatched mode requires an exact MCP action rule even when
// the tool advertises readOnlyHint. The run token keeps the daemon's profile
// enforcement in effect, including the target check for call_service_tool.
const MUSE_WORKER_MCP_ACTIONS = [
  'get_session_context',
  'get_session_binding',
  'get_bound_deck',
  'get_playbook',
  'call_service_tool',
] as const;

/**
 * Write the per-run worker config: `<configHome>/muse/settings.json`
 * holding no MCP entry (session admission carries the run entry), plus
 * `<configHome>/muse/auth.json` when the caller passes the real auth text
 * through, so sign-in survives the isolation. There is deliberately NO
 * `trust.json` — the worker workspace stays untrusted and the host trust
 * store is never read or written. Throws with an actionable message when
 * the config cannot be written; the caller removes the directory afterwards
 * (best effort).
 */
export function setupMuseWorkerConfig(input: {
  configHome: string;
  settingsDocument: Record<string, unknown>;
  authText?: string;
  tokenBound?: boolean;
}): string {
  const { configHome, settingsDocument, authText } = input;
  try {
    fs.mkdirSync(path.join(configHome, 'muse'), { recursive: true });
    fs.writeFileSync(
      path.join(configHome, 'muse', 'settings.json'),
      `${JSON.stringify(settingsDocument, null, 2)}\n`,
      'utf8',
    );
    if (input.tokenBound) {
      // Muse 1.4.25 loads tool-action rules from the v2 approval store.
      const rules = MUSE_WORKER_MCP_ACTIONS.map((tool) => ({
        effect: 'allow',
        durability: 'local_persistent',
        reason: null,
        rule: { kind: 'tool_action', tool_name: `mcp__agent_deck__${tool}` },
      }));
      fs.writeFileSync(
        path.join(configHome, 'muse', 'approval-policy.json'),
        `${JSON.stringify({ schema_version: 2, rules }, null, 2)}\n`,
        'utf8',
      );
    }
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

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null;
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
  spawn?: MuseServeSpawn;
  readFile?: MuseFileReader;
  /** Allocate a fresh worker-config directory; defaults to a tmpdir mkdtemp. */
  makeWorkerConfig?: () => string;
  /** Per-RPC deadline for the bounded launch; defaults to 30s. */
  serveTimeoutMs?: number;
};

export function defaultMuseMakeWorkerConfig(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-muse-worker-'));
}

export function createMuseAdapter(deps: MuseAdapterDeps = {}): ClientAdapter {
  const bin = deps.bin ?? resolveMuseBin();
  const probe = deps.probe ?? defaultMuseProbe;
  const spawnFn = deps.spawn ?? defaultMuseServeSpawn;
  const readFile = deps.readFile ?? defaultMuseFileReader;
  const makeWorkerConfig = deps.makeWorkerConfig ?? defaultMuseMakeWorkerConfig;
  const serveTimeoutMs = deps.serveTimeoutMs ?? MUSE_SERVE_RPC_TIMEOUT_MS;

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
      // run's agent-deck entry travels in the session admission config (no
      // pre-registration needed); the playbook pin and the launch deck
      // travel as headers in that entry. No rejection here.
      // NOT-735 repair round 5: the worker workspace stays untrusted — no
      // trust.json, no --trust-workspace — and session admission carries
      // the run entry, so there is no trust guard to bypass and
      // trustOverride is false.
      return { ok: true, trustOverride: false };
    },

    profileEnforcement(args: AdapterStartArgs) {
      // 1. The installed build must list every flag the profile needs.
      if (!museServeEnforcementSupported(probe, bin, args.tools, { scratchDir: args.scratchDir })) {
        const needed =
          args.tools === 'readonly' ? '--disable-write and --sandbox-network' : '--disable-sandbox';
        return {
          ok: false,
          remedy:
            `muse enforcement unavailable (tried "${bin}"): this build does not list ${needed} ` +
            `in \`muse serve --help\` (verified on ${MUSE_SERVE_VERSION_NOTE}). Upgrade Muse Code, then retry. ` +
            `Refusing to run --tools ${args.tools} without enforceable sandbox and network boundaries; no process was started.`,
        };
      }
      // 2. The worker config must be writable on this host (a dry run with
      // the entryless settings document — the admission config, minted
      // after the gate, carries the run entry).
      let dryRunHome: string | null = null;
      try {
        dryRunHome = makeWorkerConfig();
        setupMuseWorkerConfig({
          configHome: dryRunHome,
          settingsDocument: buildMuseWorkerSettingsDocument(),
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
      // Per-run worker config: the child's XDG_CONFIG_HOME, holding no MCP
      // entry (session admission carries the run entry) and no trust store
      // (the worker stays untrusted). The real auth file rides along so
      // sign-in survives the isolation; sessions live under the shared data
      // home, so resume is unaffected.
      let workerConfig: string | null = null;
      try {
        workerConfig = makeWorkerConfig();
        const authText = readFile(museAuthFilePath());
        setupMuseWorkerConfig({
          configHome: workerConfig,
          settingsDocument: buildMuseWorkerSettingsDocument(),
          tokenBound: Boolean(args.runToken),
          ...(authText ? { authText } : {}),
        });
      } catch (error) {
        if (workerConfig) {
          cleanupMuseWorkerConfig(workerConfig);
        }
        throw wrapSpawnError(error);
      }
      let child: MuseServeChild;
      try {
        child = spawnFn(bin, buildMuseServeArgv({ tools: args.tools }), {
          cwd: args.cwd,
          ...(args.control ? { control: args.control } : {}),
          env: {
            ...runWorkerEnv(args.scratchDir),
            XDG_CONFIG_HOME: workerConfig,
            [MUSE_SERVE_ADMISSION_ENV_VAR]: '1',
          },
        });
      } catch (error) {
        cleanupMuseWorkerConfig(workerConfig);
        throw wrapSpawnError(error);
      }
      const conn = new MuseServeConnection(child, serveTimeoutMs);
      const signal = args.control?.signal;
      let activeTurn: { sessionId: string; turnId: string } | null = null;
      const onAbort = (): void => {
        const turn = activeTurn;
        activeTurn = null;
        if (turn) {
          try {
            conn.notify('turn/cancel', {
              commandId: museCommandId(),
              sessionId: turn.sessionId,
              turnId: turn.turnId,
            });
          } catch {
            // The kill below still applies; the service also kills the group.
          }
        }
        child.kill();
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener('abort', onAbort, { once: true });
        }
      }
      const failRequest = (method: string, error: unknown): Error => {
        if (
          error instanceof MuseServeResponseError &&
          error.reason === 'session_mcp_admission_unserved'
        ) {
          return new Error(museAdmissionUnservedRemedy(bin));
        }
        if (error instanceof MuseServeResponseError) {
          return new Error(`muse ${method} failed: ${error.message.slice(0, 300)}`);
        }
        return error instanceof Error ? error : new Error(String(error));
      };
      try {
        // 1. Handshake: request the sessionMcp capability, then the
        // initialized notification. No grant, no admission echo to trust.
        let initResult: unknown;
        try {
          initResult = await conn.request('initialize', {
            clientInfo: { name: MUSE_MSP_CLIENT_NAME, version: MUSE_MSP_CLIENT_VERSION },
            capabilities: {
              experimentalApi: true,
              requestedCapabilities: [MUSE_SESSION_MCP_CAPABILITY],
            },
          });
        } catch (error) {
          throw failRequest('initialize', error);
        }
        assertMuseSessionMcpGranted(initResult);
        conn.notify('initialized', {});
        // 2. Start (or resume) the session with the admission config
        // carrying ONLY the run's agent-deck entry.
        const entry = buildMuseSessionMcpEntry({
          workspaceRoot: args.cwd,
          ...(args.playbookPin ? { playbookPin: args.playbookPin } : {}),
          ...(args.launchDeckId ? { launchDeckId: args.launchDeckId } : {}),
          runToken: args.runToken,
        });
        const resuming = args.resumeId !== undefined;
        const sessionMethod = resuming ? 'session/resume' : 'session/start';
        let sessionId: string;
        try {
          const params = resuming
            ? buildMuseSessionResumeParams({
                commandId: museCommandId(),
                sessionId: args.resumeId as string,
                entry,
              })
            : buildMuseSessionStartParams({
                commandId: museCommandId(),
                workspaceRoot: args.cwd,
                entry,
              });
          const result = asRecord(await conn.request(sessionMethod, params));
          assertMuseAdmissionEcho(result?.admittedSessionMcpServers, sessionMethod);
          const session = asRecord(result?.session);
          assertMuseApprovalEcho(session);
          const sid = session ? nonEmptyString(session.sessionId) : null;
          if (!sid) {
            throw new Error(
              `muse ${sessionMethod} returned no session id; no turn was sent.`,
            );
          }
          if (resuming && sid !== args.resumeId) {
            throw new Error(
              `muse resume returned session ${sid}, expected ${args.resumeId}; no turn was sent.`,
            );
          }
          sessionId = sid;
        } catch (error) {
          throw failRequest(sessionMethod, error);
        }
        // 3. Roster verification BEFORE any turn: nothing may load at
        // startup in the untrusted worker, and the session must carry
        // exactly the admitted run entry.
        try {
          assertMuseHostMcpEmpty(await conn.request('mcpServer/list', {}));
          assertMuseSessionRoster(await conn.request('mcpServer/list', { sessionId }));
        } catch (error) {
          throw failRequest('mcpServer/list', error);
        }
        // 4. One foreground turn. The bounded launch refuses to queue or
        // steer: any disposition but `started` fails closed.
        let turnId: string;
        try {
          const ack = asRecord(
            await conn.request(
              'turn/start',
              buildMuseTurnStartParams({ commandId: museCommandId(), sessionId, prompt: args.prompt }),
            ),
          );
          const started = ack?.disposition === 'started' ? nonEmptyString(ack?.turnId) : null;
          if (!started) {
            throw new Error(
              `muse turn not started (disposition ${JSON.stringify(ack?.disposition) ?? 'unknown'}): ` +
                'the bounded launch runs one foreground turn and refuses to queue or steer.',
            );
          }
          turnId = started;
        } catch (error) {
          throw failRequest('turn/start', error);
        }
        activeTurn = { sessionId, turnId };
        const ctx = createMuseServeStreamContext(sessionId, turnId);
        for await (const notification of conn.events()) {
          if (signal?.aborted) {
            return;
          }
          for (const event of museServeEventsFromNotification(
            notification.method,
            notification.params,
            ctx,
          )) {
            yield event;
          }
          if (isMuseServeTurnCompleted(notification.method, notification.params, ctx)) {
            activeTurn = null;
            break;
          }
        }
        if (activeTurn !== null) {
          if (signal?.aborted) {
            return;
          }
          let tail = '';
          let code: number | null = null;
          try {
            const settled = await child.wait();
            tail = settled.stderrTail;
            code = settled.code;
          } catch {
            // The message below is the actionable failure.
          }
          throw new Error(
            `muse serve ended before the turn completed` +
              `${code !== null ? ` (exit ${code})` : ''}${tail ? `: ${tail.slice(0, 300)}` : ''}.`,
          );
        }
      } finally {
        if (signal) {
          signal.removeEventListener('abort', onAbort);
        }
        await conn.close();
        cleanupMuseWorkerConfig(workerConfig);
      }
    },
  };
}
