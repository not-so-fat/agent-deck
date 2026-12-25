#!/usr/bin/env node
/**
 * Trusted MCP launcher — reads the folder assignment and connects with launch headers.
 * Referenced from project MCP config instead of embedding deck ids in tracked files.
 *
 * Retained transport (NOT-566/567/572): Codex, Claude Code, Cursor, and
 * Muse connect over pure MCP now, but Claude Desktop still needs this
 * stdio launcher, so `agent-deck mcp-launch` stays supported. Legacy
 * launcher entries keep working and are rewritten to pure MCP by
 * `agent-deck upgrade` (Codex/Claude/Muse) or `setup`/`use` re-runs
 * (Cursor).
 */
import { spawn } from 'node:child_process';
import path from 'node:path';

import { PLAYBOOK_PIN_ENV_VAR } from '@agent-deck/backend/agent-run';
import {
  AGENT_DECK_DECK_ID_HEADER,
  AGENT_DECK_PLAYBOOK_PIN_HEADER,
  AGENT_DECK_STANDING_ADMIN_HEADER,
  AGENT_DECK_WORKSPACE_HEADER,
  assertTestOwnedPath,
  formatPlaybookPin,
  normalizePlaybookPin,
} from '@agent-deck/shared';
import { openAdminElevationApproval } from './admin-elevation';
import {
  openDashboardInBrowser,
  openDeckSwitchApproval,
  readDeckSwitchApproval,
} from './dashboard-open';
import { buildMcpUrl, type McpEndpoint } from './mcp-config';
import { readAdminSecret } from './admin-secret';
import { clearKeychainAssignment, readAssignment, writeAssignment } from './assignment';
import { readCliBackendPort } from './defaults';
import { readCurrentManagedVersion } from './managed';
import { warnIfInvokerStale } from './stale-cli-check';
import { getAgentDeckVersion } from './version';
import { McpStdioHttpBridge } from './mcp-bridge';

export type McpLaunchPlan = {
  workspaceRoot: string;
  mcpUrl: string;
  deckId?: string;
  deckName?: string;
  headers: string[];
  /** True when the folder has no assignment — connect without a deck header (NOT-50). */
  unassigned?: boolean;
};

export type McpBridgeKind = 'builtin' | 'supergateway';

/**
 * The built-in bridge re-initializes when the MCP server restarts (NOT-101);
 * supergateway does not, and stays wedged until it is killed by hand. Keep it
 * reachable as an escape hatch, but never as the default.
 */
export function resolveBridgeKind(value = process.env.AGENT_DECK_MCP_BRIDGE): McpBridgeKind {
  return value?.trim().toLowerCase() === 'supergateway' ? 'supergateway' : 'builtin';
}

/** `Name: value` launch headers → the header map the bridge sends on every request. */
export function parseLaunchHeaders(headers: string[]): Record<string, string> {
  const parsed: Record<string, string> = {};
  for (const header of headers) {
    const separator = header.indexOf(':');
    if (separator === -1) {
      continue;
    }
    const name = header.slice(0, separator).trim();
    const value = header.slice(separator + 1).trim();
    if (name && value) {
      parsed[name] = value;
    }
  }
  return parsed;
}

export const NO_ASSIGNMENT_MESSAGE =
  '[agent-deck] No deck assigned — run `agent-deck use <deck>` in this folder.';

/** Workspace override, rejected before any I/O when it escapes test-owned storage. */
export function resolveWorkspaceOverride(): string {
  const override = process.env.AGENT_DECK_WORKSPACE?.trim();
  if (!override) {
    return path.resolve(process.cwd());
  }
  return assertTestOwnedPath('AGENT_DECK_WORKSPACE', override);
}

/** Resolve launch headers from the folder assignment (migrating v2/Keychain → v3). */
export async function resolveMcpLaunchPlan(
  workspaceRoot = resolveWorkspaceOverride(),
  endpoint: McpEndpoint = {
    host: process.env.AGENT_DECK_HOST ?? '127.0.0.1',
    mcpPort: Number(process.env.AGENT_DECK_MCP_PORT ?? '1110'),
  },
): Promise<McpLaunchPlan> {
  const assignment = await readAssignment(workspaceRoot);
  // NOT-537: a pinned run's client sets this env on its agent-deck MCP
  // server entry, and `mcp-launch` turns it into the pin header. An invalid
  // value is dropped, so only a well-formed pin ever travels.
  const pin = normalizePlaybookPin(process.env[PLAYBOOK_PIN_ENV_VAR]);
  const pinHeader = pin ? `${AGENT_DECK_PLAYBOOK_PIN_HEADER}: ${formatPlaybookPin(pin)}` : undefined;
  // NOT-1439: bearer-free launch connections prove the admin secret.
  // Read (never ensured/logged) so a missing secret simply connects
  // headerless and the server answers the uniform 401 naming the fix.
  const standingSecret = await readAdminSecret();
  const standingHeader = standingSecret
    ? `${AGENT_DECK_STANDING_ADMIN_HEADER}: ${standingSecret}`
    : undefined;
  if (!assignment) {
    return {
      workspaceRoot,
      mcpUrl: buildMcpUrl(endpoint),
      headers: [
        `${AGENT_DECK_WORKSPACE_HEADER}: ${workspaceRoot}`,
        ...(pinHeader ? [pinHeader] : []),
        ...(standingHeader ? [standingHeader] : []),
      ],
      unassigned: true,
    };
  }

  if (assignment.needsMigration) {
    await writeAssignment(workspaceRoot, {
      deckId: assignment.deckId,
      deckName: assignment.deckName,
      ...(assignment.mcpUrl ? { mcpUrl: assignment.mcpUrl } : {}),
    });
    if (assignment.source === 'keychain') {
      await clearKeychainAssignment(workspaceRoot);
    }
  }

  const mcpUrl = assignment.mcpUrl ?? buildMcpUrl(endpoint);
  return {
    workspaceRoot,
    mcpUrl,
    deckId: assignment.deckId,
    deckName: assignment.deckName,
    headers: [
      `${AGENT_DECK_DECK_ID_HEADER}: ${assignment.deckId}`,
      `${AGENT_DECK_WORKSPACE_HEADER}: ${workspaceRoot}`,
      ...(pinHeader ? [pinHeader] : []),
      ...(standingHeader ? [standingHeader] : []),
    ],
  };
}

/**
 * The dashboard that can approve an elevation belongs to the MCP server that issued
 * it. The backend port is only known for the endpoint this process was launched
 * against, so any other MCP URL (an assignment that moved the bridge) has no
 * dashboard we can name — and minting a sign-in against the wrong one would fail
 * the approval and hand its admin secret to a server that did not ask for it.
 */
export function resolveApprovalBackendUrl(
  mcpUrl: string,
  endpoint: McpEndpoint,
  backendPort: number = readCliBackendPort(),
): string | undefined {
  try {
    const answered = new URL(mcpUrl);
    const launched = new URL(buildMcpUrl(endpoint));
    if (
      answered.protocol === launched.protocol &&
      answered.hostname === launched.hostname &&
      answered.port === launched.port
    ) {
      return `http://${endpoint.host}:${backendPort}`;
    }
  } catch {
    // An unparsable endpoint has no dashboard we can name.
  }
  return undefined;
}

/**
 * NOT-212: request ids the launcher already auto-opened a browser tab for.
 * `switch_deck` creation is idempotent — repeats return the same pending
 * request — so without this every repeat would open another tab.
 */
const deckSwitchAutoOpened = new Set<string>();

export function clearDeckSwitchAutoOpened(): void {
  deckSwitchAutoOpened.clear();
}

export type DeckSwitchFollowUpDeps = {
  opener?: typeof openDashboardInBrowser;
  env?: NodeJS.ProcessEnv;
  /** Override for tests; defaults to the process-wide dedupe set. */
  opened?: Set<string>;
};

/**
 * NOT-212: browser fallback for `switch_deck`. When host-native form
 * elicitation is unavailable the pending request would otherwise have no
 * discoverable approval path, so open the trusted approval page once per
 * request. Never touches the session or assignment — the active deck stays
 * unchanged while the request is pending. A failed open keeps the request
 * pending and reports the menubar inbox as the recovery path.
 */
export async function handleSwitchDeckToolResult(
  backendUrl: string,
  result: unknown,
  deps: DeckSwitchFollowUpDeps = {},
): Promise<{ opened: boolean; requestId?: string }> {
  const approval = readDeckSwitchApproval(result);
  if (!approval) {
    return { opened: false };
  }
  const opened = deps.opened ?? deckSwitchAutoOpened;
  if (opened.has(approval.requestId)) {
    return { opened: false, requestId: approval.requestId };
  }
  try {
    await openDeckSwitchApproval(backendUrl, result, deps.opener, deps.env);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(
      `[agent-deck] Could not open the deck-switch approval page for request ${approval.requestId} (${reason}). ` +
        `The request is still pending — approve it from the menubar Pending approvals inbox or run: agent-deck open --path "${approval.approvalPath}"`,
    );
    return { opened: false, requestId: approval.requestId };
  }
  opened.add(approval.requestId);
  return { opened: true, requestId: approval.requestId };
}

export async function runMcpLaunch(): Promise<number> {
  // NOT-236: a stale `agent-deck` copy earlier on PATH (e.g. Homebrew) can
  // silently run an old launcher against a current backend. Log one stderr
  // line naming the gap; never block launch on it.
  warnIfInvokerStale({
    invokerVersion: getAgentDeckVersion(),
    invokerPath: process.argv[1],
    currentVersion: readCurrentManagedVersion(),
  });

  const workspaceRoot = resolveWorkspaceOverride();
  const host = process.env.AGENT_DECK_HOST ?? '127.0.0.1';
  const mcpPort = Number(process.env.AGENT_DECK_MCP_PORT ?? '1110');
  const endpoint: McpEndpoint = { host, mcpPort };

  const plan = await resolveMcpLaunchPlan(workspaceRoot, endpoint);
  if (plan.unassigned) {
    console.error(NO_ASSIGNMENT_MESSAGE);
  }

  if (resolveBridgeKind() === 'builtin') {
    const bridge = new McpStdioHttpBridge({
      url: plan.mcpUrl,
      headers: parseLaunchHeaders(plan.headers),
      // An approved workspace-default switch (or `agent-deck use`) can rewrite
      // the folder assignment while we are connected. Re-reading it before a
      // replayed handshake is what keeps a restart from reconnecting to the
      // deck and server this process started on.
      resolveTarget: async () => {
        const current = await resolveMcpLaunchPlan(workspaceRoot, endpoint);
        return { url: current.mcpUrl, headers: parseLaunchHeaders(current.headers) };
      },
      stdin: process.stdin,
      stdout: process.stdout,
      onToolResult: async (toolName, result, { mcpUrl }) => {
        if (toolName === 'switch_deck') {
          const backendUrl = resolveApprovalBackendUrl(mcpUrl, endpoint);
          if (!backendUrl) {
            console.error(
              `[agent-deck] Approval page not opened: no known dashboard for ${mcpUrl}. ` +
                'Open the approval page from the menubar Pending approvals inbox on that server.',
            );
            return;
          }
          await handleSwitchDeckToolResult(backendUrl, result);
          return;
        }
        if (toolName !== 'request_admin_elevation') {
          return;
        }
        const backendUrl = resolveApprovalBackendUrl(mcpUrl, endpoint);
        if (!backendUrl) {
          console.error(
            `[agent-deck] Approval page not opened: no known dashboard for ${mcpUrl}. ` +
              'Open the approval URL from the tool result on that server\'s dashboard.',
          );
          return;
        }
        await openAdminElevationApproval(backendUrl, result);
      },
    });
    await bridge.run();
    return 0;
  }

  const headerArgs = plan.headers.flatMap((header) => ['--header', header]);
  const supergatewayArgs = [
    '-y',
    'supergateway',
    '--streamableHttp',
    plan.mcpUrl,
    ...headerArgs,
  ];

  return await new Promise<number>((resolve) => {
    const child = spawn('npx', supergatewayArgs, {
      stdio: 'inherit',
      cwd: workspaceRoot,
      env: {
        ...process.env,
        AGENT_DECK_WORKSPACE: workspaceRoot,
      },
    });

    child.on('exit', (code) => {
      resolve(code ?? 0);
    });
  });
}

async function main(): Promise<void> {
  const code = await runMcpLaunch();
  process.exit(code);
}

if (require.main === module) {
  main().catch((error) => {
    console.error('[agent-deck] MCP launcher failed:', error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
