import { z } from 'zod';
import fs from 'node:fs';
import path from 'node:path';
import { countDeckCards, formatDisplayLine, normalizeCorrelationId, OperatingInstructionsSchema, PatchOpSchema, type PlaybookPin } from '@agent-deck/shared';
import type { ElicitationResult, ElicitFormOptions } from './elicitation';
import {
  DeckSwitchApprovalCommitUnavailable,
  presentDeckSwitchApproval,
  submitDeckSwitchApprovalViaBackend,
} from './elicitation';
import {
  fetchDecksForAssignmentElicitation,
  presentDeckAssignmentApproval,
  submitDeckAssignmentApprovalViaBackend,
} from './deck-assignment-elicitation';
import { validateAssignmentWorkspace } from '../deck-assignment-validation';
import type { StubBindSyncResult } from '../playbooks/stub-sync';
import { readUseManifest } from '../playbooks/stub-sync';
import {
  resolveBindingActiveSource,
  resolveDeckBindingSource,
} from '../mcp-session-binding';
import { executeListCollection, executeManageDeckCard } from './deck-card-ops';
import { McpToolProfile, profileIncludes } from './profile';
import { SWITCH_BEFORE_BIND_MESSAGE, mcpPolicyError, mcpPolicyErrorWithMessage, requireMcpAdmin, requireMcpDashboard } from './policy';
import { BackendApiError, parseBackendErrorBody } from '../lib/backend-api-error';
import { unassignedDeckBinding, type UnassignedDefaultDeckIssue } from '../mcp-unassigned';
import {
  CREATE_DASHBOARD_ACCESS_URL_DESCRIPTION,
  CREATE_DASHBOARD_ACCESS_URL_TITLE,
  CREATE_DASHBOARD_ACCESS_URL_TOOL,
  handleCreateDashboardAccessUrl,
} from './dashboard-access';

/** A raw Zod shape, or a whole object schema (`.strict()` rejects unknown fields; NOT-539). */
export type McpToolInputSchema = Record<string, z.ZodTypeAny> | z.AnyZodObject;

type RegisterToolFn = (
  name: string,
  config: { title: string; description: string; inputSchema: McpToolInputSchema },
  handler: (...args: any[]) => Promise<any>,
) => void;

export type McpToolHost = {
  registerTool: RegisterToolFn;
  profile: McpToolProfile;
  /** NOT-50: explain-only session with no deck access. */
  unassigned?: boolean;
  getSessionId(): string;
  getMode(): 'normal' | 'agent-admin';
  refreshRuntimeSession(): Promise<{ mode: 'normal' | 'agent-admin'; deckId: string }>;
  getAgentHeaders(): Record<string, string>;
  getBoundDeckId(): Promise<string>;
  callBackendAPI(endpoint: string, init?: RequestInit): Promise<any>;
  fetchDeck(deckId: string): Promise<{ id: string; name: string }>;
  buildBindingPayload(sessionId: string): Promise<Record<string, unknown>>;
  registerLiveDisplay(sessionId: string): Promise<void>;
  syncWorkspaceOnBind(
    workspaceRoot: string,
    deck: { id: string; name: string },
  ): Promise<StubBindSyncResult | null>;
  sessionBinding: {
    getBinding(sessionId: string): {
      workspaceRoot?: string;
      deckId?: string;
      deckSource?: string;
      runtimeSessionId?: string;
      mode?: 'normal' | 'agent-admin';
    };
    setWorkspace(sessionId: string, workspaceRoot: string): void;
    setDeckId(sessionId: string, deckId: string): void;
    setTrustedSession(
      sessionId: string,
      input: {
        runtimeSessionId: string;
        deckId: string;
        workspaceRoot?: string;
        mode?: 'normal' | 'agent-admin';
      },
    ): void;
    isLaunchSession(sessionId: string): boolean;
    /** NOT-318: session authenticated through a remote bearer grant. */
    isGrantSession?(sessionId: string): boolean;
    isUnassigned?(sessionId: string): boolean;
    /** NOT-597: human-approved assignment session (promoted from unassigned). */
    isAssignmentSession?(sessionId: string): boolean;
    /** NOT-600: session bound from the user default deck. */
    isDefaultDeckSession?(sessionId: string): boolean;
    /** NOT-634: session sits on its approved session-scope switch deck. */
    hasApprovedSessionOverride?(sessionId: string): boolean;
    hasSessionDeckOverride(sessionId: string): boolean;
    /** NOT-537: pinned playbook version for this MCP session, if any. */
    getPlaybookPin?(sessionId: string): PlaybookPin | undefined;
    /** NOT-604: saved deckName of a folder assignment naming a deleted deck, if this unassigned session holds one. */
    getUnassignedMissingDeckName?(sessionId: string): string | undefined;
    /** NOT-606: why the user default deck did not apply, if this unassigned session holds one. */
    getUnassignedDefaultDeckIssue?(sessionId: string): UnassignedDefaultDeckIssue | undefined;
  };
  /**
   * NOT-597: best-effort promotion of an unassigned session whose
   * assignment was approved elsewhere (dashboard/menubar). Returns true
   * when the session is now bound. Absent in unit-test hosts that
   * predate assignment — those stay unassigned.
   */
  tryPromoteUnassignedSession?(sessionId: string): Promise<boolean>;
  badgeBySession: Map<string, string>;
  backendUrl: string;
  /**
   * NOT-213: host-native approval form. Absent when the MCP server has no
   * elicitation provider wired for this session — the tool then keeps the
   * established browser fallback. Present but reporting unsupported also
   * falls back.
   */
  elicitation?: {
    supportsFormElicitation(): boolean;
    elicitForm(
      input: {
        message: string;
        requestedSchema: Record<string, unknown>;
      },
      options?: ElicitFormOptions,
    ): Promise<ElicitationResult>;
    /**
     * NOT-638: switch_deck tool-call wait override (tests). Default
     * `DECK_SWITCH_ELICITATION_TIMEOUT_MS`.
     */
    toolCallWaitMs?: number;
    /**
     * NOT-638: switch_deck form lifetime override (tests). Default: time
     * left until the request's `expiresAt`, clamped to [wait, TTL].
     */
    formLifetimeMs?: number;
  };
  toolResult(data: unknown): { content: Array<{ type: 'text'; text: string }> };
  toolError(error: unknown): { content: Array<{ type: 'text'; text: string }> };
  /**
   * NOT-1428: agent-key (standing grant) store access for the admin-only
   * `issue_key` / `revoke_key` / `list_keys` tools. Absent on unit-test
   * hosts that predate the tools; production hosts resolve the shared
   * store the MCP bearer auth already uses.
   */
  getGrantStore?: () => import('../auth/client-grants').ClientGrantStore | null;
  /**
   * NOT-1428: append the same grant audit events the `/api/agent-grants`
   * owner API writes (`grant.created` / `grant.revoked`, actor `owner`,
   * target = grant id only — never a key value or label-bearing payload).
   */
  recordGrantAudit?: (event: 'grant.created' | 'grant.revoked', targetId: string) => void;
  /**
   * NOT-1428 repair: revoke every live runtime session bound to a grant,
   * mirroring `POST /api/agent-grants/:id/revoke`
   * (`trustedSessionStore.revokeRuntimeSessionsByGrant`) as the second
   * safety layer beside the MCP per-request revalidation. Returns the
   * number of sessions newly revoked; absent on unit-test hosts.
   */
  revokeRuntimeSessionsByGrant?: (grantId: string) => number;
};

const cardTypeSchema = z.enum(['service', 'credential', 'playbook']);

function assignmentFileExists(workspaceRoot: string): boolean {
  return fs.existsSync(path.join(workspaceRoot, '.agent-deck', 'use.json'));
}

function shouldSyncStubsOnBind(host: McpToolHost, sessionId: string, workspaceRoot: string): boolean {
  // Non-launch sessions (unit-test skip-header) always sync. Launch sessions sync only when the
  // folder has an assignment (IDE). Dealer worktrees without use.json skip stub sync (NOT-105 / NOT-108).
  if (!host.sessionBinding.isLaunchSession(sessionId)) {
    return true;
  }
  return assignmentFileExists(workspaceRoot);
}

function isOutOfScopeError(error: unknown): boolean {
  return error instanceof BackendApiError && error.errorCode === 'RESOURCE_OUT_OF_SCOPE';
}

/**
 * Resolve deck id/name for bootstrap bind.
 * Normal agents may only GET the bound deck; out-of-scope requires elevation,
 * then a retry of GET /api/decks/:id (agent-admin is allowed to read any deck).
 *
 * A session that already has a deck never gets the elevation path: reaching
 * another deck requires a human-approved switch_deck request (NOT-214).
 *
 * Launch sessions without an assignment file stay DECK_FIXED (NOT-108).
 */
async function resolveDeckForBind(
  host: McpToolHost,
  deckRef: string,
  workspaceRoot?: string,
): Promise<{ id: string; name: string } | ReturnType<typeof mcpPolicyError>> {
  try {
    return await host.fetchDeck(deckRef);
  } catch (error) {
    if (!isOutOfScopeError(error)) {
      throw error;
    }
    if (host.sessionBinding.getBinding(host.getSessionId()).deckId) {
      return mcpPolicyError('SWITCH_APPROVAL_REQUIRED');
    }
    if (host.sessionBinding.isLaunchSession(host.getSessionId())) {
      if (!workspaceRoot || !assignmentFileExists(workspaceRoot)) {
        return mcpPolicyError('DECK_FIXED');
      }
    }
    const denied = await requireMcpAdmin(host);
    if (denied) {
      return denied;
    }
    try {
      return await host.fetchDeck(deckRef);
    } catch (retryError) {
      // Elevation can expire between the check and the retry — keep ADMIN_REQUIRED.
      if (isOutOfScopeError(retryError)) {
        return mcpPolicyError('ADMIN_REQUIRED');
      }
      throw retryError;
    }
  }
}

export function registerMcpTools(host: McpToolHost): void {
  if (host.unassigned) {
    registerUnassignedTools(host);
    return;
  }
  registerRuntimeTools(host);
  if (profileIncludes(host.profile, 'editing')) {
    registerEditingTools(host);
  }
  if (profileIncludes(host.profile, 'legacy')) {
    registerLegacyTools(host);
  }
}

/**
 * NOT-50: only bootstrap reads, with the fix-it GRANT_REQUIRED body.
 * NOT-597: plus `request_deck_assignment` (human-approved binding) and
 * promotion-aware reads — after approval the same session returns the
 * bound deck without a reload.
 */
function registerUnassignedTools(host: McpToolHost): void {
  const { registerTool: r } = host;
  const grantRequired = async () => ({
    content: [{
      type: 'text',
      text: JSON.stringify(
        unassignedDeckBinding(
          host.sessionBinding.getUnassignedMissingDeckName?.(host.getSessionId()),
          host.sessionBinding.getUnassignedDefaultDeckIssue?.(host.getSessionId()),
        ),
        null,
        2,
      ),
    }],
    isError: true,
  });
  // Promotion-aware: a dashboard/menubar approval between calls binds
  // the same session, so re-check before answering GRANT_REQUIRED.
  const bindingOrPromoted = async () => {
    await tryPromoteUnassignedSession(host);
    if (isSessionUnassigned(host)) {
      return grantRequired();
    }
    return handleAssignedGetSessionBinding(host);
  };
  const contextOrPromoted = async (args?: { verbose?: boolean }) => {
    await tryPromoteUnassignedSession(host);
    if (isSessionUnassigned(host)) {
      return grantRequired();
    }
    return handleAssignedGetSessionContext(host, args?.verbose === true);
  };
  r('get_session_binding', {
    title: 'Get Session Binding',
    description:
      'Show workspace and effective deck for this MCP session (session override or env default).',
    inputSchema: {},
  }, bindingOrPromoted);
  // NOT-189: the one-call bootstrap is also available (as GRANT_REQUIRED)
  // on unassigned sessions so the opener needs no second tool to fail on.
  r('get_session_context', {
    title: 'Get Session Context',
    description:
      'One-call session bootstrap: workspace, effective deck, display_summary, compact service/credential inventories (service id/name/health/isConnected; credential id/label/envName — enough for list_service_tools/call_service_tool by ID), playbook summaries (no bodies), and operatingInstructions. Pass { "verbose": true } for the full authorized service/credential records (same as get_bound_deck), or call get_bound_deck later for integration configuration.',
    inputSchema: {
      verbose: z.boolean().optional().describe('Default false: compact service/credential allowlists. True: full authorized records, parity with get_bound_deck.'),
    },
  }, contextOrPromoted);

  r('request_deck_assignment', {
    title: 'Request Deck Assignment',
    description:
      'Request-only deck assignment for a folder with no deck: opens a pending human-approval request showing the full folder path. Takes no deck choice — the human picks the deck. Changes nothing until approval is committed elsewhere. After the human approves (session or workspace-default), call get_session_context once to load the new deck context — no MCP reconnect is needed. With workspace-default the folder is assigned on disk (.agent-deck/use.json plus the per-folder host entry) so later sessions start assigned; with session scope nothing is written.',
    inputSchema: {
      workspace: z.string().optional().describe('Absolute folder path to assign (required unless workspaceRoot is given). Shown in full to the approver.'),
      workspaceRoot: z.string().optional().describe('Alias of workspace for bind_workspace callers.'),
      reason: z.string().optional().describe('Optional free-text note shown to the approver.'),
    },
  }, async ({ workspace, workspaceRoot, reason }) => {
    try {
      const sessionId = host.getSessionId();
      // Already bound (e.g. a prior approval promoted this session):
      // assignment is a no-op, not a switch — use switch_deck to move.
      await tryPromoteUnassignedSession(host);
      if (!isSessionUnassigned(host)) {
        return host.toolError(
          new Error('Session is already assigned to a deck — call get_session_context to load it.'),
        );
      }
      const rawWorkspace = workspace ?? workspaceRoot;
      const validated = validateAssignmentWorkspace(rawWorkspace);
      if (!validated.ok) {
        // No approval opened, no write — the folder path never leaves
        // this error.
        return host.toolError(new Error(`Invalid workspace: ${validated.error}`));
      }
      const trimmedReason = typeof reason === 'string' ? reason.trim() : '';
      const result = await host.callBackendAPI('/api/trusted-session/deck-assignment', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mcpSessionId: sessionId,
          workspace: validated.workspaceRoot,
          ...(trimmedReason ? { reason: trimmedReason } : {}),
        }),
      });
      // Host-native form first (like switch_deck): the picker lists
      // decks server-side and never leaks them to the agent result.
      // Every other outcome returns the pending creation so the
      // browser/menubar path owns the approval.
      if (
        host.elicitation &&
        result &&
        typeof result === 'object' &&
        (result as { status?: unknown }).status === 'pending' &&
        typeof (result as { requestId?: unknown }).requestId === 'string'
      ) {
        const elicitation = host.elicitation;
        const creation = {
          ...(result as Record<string, unknown>),
          workspaceRoot: validated.workspaceRoot,
        };
        const decks = await fetchDecksForAssignmentElicitation({
          callBackendAPI: (endpoint, init) => host.callBackendAPI(endpoint, init),
        });
        if (decks && decks.length > 0) {
          const outcome = await presentDeckAssignmentApproval({
            creation,
            decks,
            supportsFormElicitation: () => elicitation.supportsFormElicitation(),
            elicitForm: (input) => elicitation.elicitForm(input),
            submitApproval: ({ requestId, deckId, decision }) =>
              submitDeckAssignmentApprovalViaBackend({
                callBackendAPI: (endpoint, init) => host.callBackendAPI(endpoint, init),
                requestId,
                deckId,
                decision,
              }),
          });
          if (outcome.handled === 'resolved') {
            // A consumed approval binds the same session: promote now
            // (via the same by-mcp poll the dashboard path uses) so the
            // next get_session_context returns the deck without reload.
            // A decline leaves the session unassigned with no writes.
            const payload = outcome.payload as { status?: unknown };
            if (payload?.status === 'consumed') {
              await tryPromoteUnassignedSession(host);
            }
            return host.toolResult(withDeckSwitchRefreshHint(outcome.payload));
          }
          return host.toolResult(outcome.payload);
        }
      }
      return host.toolResult(result);
    } catch (error) {
      return host.toolError(error);
    }
  });
}

type AuthorizedBoundDeck = {
  id?: string;
  name?: string;
  operatingInstructions?: unknown;
  services?: Array<{ type?: string; hostSkipped?: boolean }>;
  credentials?: unknown[];
  playbooks?: unknown[];
  [key: string]: unknown;
};

/**
 * NOT-1114: services this host skips (host-services.json) never reach a
 * session. The backend scope route already filters them; this pass keeps
 * the invariant at the MCP layer if a backend ever returns the flag.
 */
function withoutHostSkipped<T extends { hostSkipped?: boolean }>(
  services: T[] | undefined | null,
): T[] {
  return (services ?? []).filter((service) => !service.hostSkipped);
}

/**
 * NOT-375: the bound deck's exact operating instructions, represented
 * consistently everywhere MCP surfaces them. The store normalizes empty to
 * `''`; the MCP layer repeats that here so a missing or non-string value
 * from any backend shape still reads as `''` — never null, never omitted.
 */
function resolveOperatingInstructions(deck: AuthorizedBoundDeck | null | undefined): string {
  return typeof deck?.operatingInstructions === 'string' ? deck.operatingInstructions : '';
}

/**
 * `AGENT_DECK_DECK_SWITCH_APPROVAL=client`: the connecting client's own
 * permission prompt is the human approval for session-only deck switches.
 * Unset (default) keeps host elicitation, then browser/menubar approval.
 */
export function deckSwitchClientApprovalEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.AGENT_DECK_DECK_SWITCH_APPROVAL?.trim().toLowerCase() === 'client';
}

/**
 * NOT-375: one unambiguous post-approval refresh path. A consumed switch
 * commits the deck server-side, but the agent's cached context (services,
 * playbooks, operatingInstructions) still names the previous deck until it
 * re-reads. `get_session_context` is that single refresh — no MCP reconnect
 * is needed, and the previous deck's instructions stop applying immediately.
 * Pending, fallback, and declined outcomes leave the deck unchanged, so they
 * carry no refresh hint.
 */
function withDeckSwitchRefreshHint(payload: unknown): unknown {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return payload;
  }
  const record = payload as Record<string, unknown>;
  if (record.status !== 'consumed') {
    return payload;
  }
  return {
    ...record,
    refresh: {
      tool: 'get_session_context',
      when: 'Call get_session_context once before more task work to load the new deck context. No MCP reconnect is needed; the previous deck instructions stop applying immediately.',
    },
  };
}

/**
 * NOT-632: a client-approved switch is already active when the call returns;
 * say so in plain words and name the one next step.
 */
function withClientApprovalMessage(payload: unknown): unknown {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return payload;
  }
  const record = payload as Record<string, unknown>;
  if (record.status !== 'consumed') {
    return payload;
  }
  const deck = typeof record.deckName === 'string' ? `"${record.deckName}"` : 'the requested deck';
  return {
    ...record,
    approvedVia: 'client',
    message:
      `Switched: this session is now on ${deck} (This session only), approved through your client's permission prompt. ` +
      'The switch is active now. Call get_session_context next to load the new deck context.',
  };
}

/**
 * NOT-189: the single authorization path for session bootstrap.
 * Every bootstrap read resolves deck authority through GET /api/scope/deck,
 * so launch-deck errors (invalid/revoked deck, missing grant) surface here —
 * via host.toolError — before any deck data is serialized.
 */
async function loadAuthorizedBoundDeck(host: McpToolHost): Promise<AuthorizedBoundDeck> {
  return (await host.callBackendAPI('/api/scope/deck')) as AuthorizedBoundDeck;
}

/**
 * NOT-537: the pinned playbook version for this MCP session, if the launch
 * carried one. Absent for every session without the pin header — and for
 * test hosts that predate the binding — so unpinned behavior is untouched.
 */
function getSessionPlaybookPin(host: McpToolHost): PlaybookPin | undefined {
  return host.sessionBinding.getPlaybookPin?.(host.getSessionId());
}

type PinnedPlaybookVersion = {
  id: string;
  title: string;
  body: string;
  triggers: string[];
};

/**
 * NOT-537: rewrite the pinned playbook's summary entry to the stored
 * version's title and triggers, so discovery behaves as it did at that
 * version. The version is fetched only when the pinned id is actually on
 * the deck — otherwise there is nothing to rewrite and no fetch to fail.
 */
async function applyPlaybookPinToSummaries(
  host: McpToolHost,
  pin: PlaybookPin | undefined,
  playbooks: unknown,
): Promise<unknown> {
  if (!pin || !Array.isArray(playbooks)) {
    return playbooks;
  }
  const entries = playbooks as Array<Record<string, unknown>>;
  if (!entries.some((entry) => entry?.id === pin.playbookId)) {
    return playbooks;
  }
  const version = (await host.callBackendAPI(
    `/api/playbooks/${encodeURIComponent(pin.playbookId)}/versions/${encodeURIComponent(pin.versionId)}`,
  )) as PinnedPlaybookVersion;
  return entries.map((entry) =>
    entry?.id === pin.playbookId
      ? { ...entry, title: version.title, triggers: version.triggers }
      : entry,
  );
}

/**
 * Compact default bootstrap projection (positive allowlists): the opener
 * needs IDs for later `list_service_tools` / `call_service_tool` discovery,
 * not integration configuration (OAuth, local launch, keychain, headers).
 * Full records stay one explicit read away — `{ verbose: true }` here or
 * `get_bound_deck`. Keys are copied only when present on the authorized
 * record, so a future backend field can never leak into the default
 * response by addition.
 */
const COMPACT_SERVICE_KEYS = ['id', 'name', 'health', 'isConnected'] as const;
const COMPACT_CREDENTIAL_KEYS = ['id', 'label', 'envName'] as const;

function pickAllowlistedKeys(
  entry: unknown,
  keys: readonly string[],
): Record<string, unknown> {
  const source = (entry ?? {}) as Record<string, unknown>;
  const projected: Record<string, unknown> = {};
  for (const key of keys) {
    if (key in source) {
      projected[key] = source[key];
    }
  }
  return projected;
}

function toPlaybookSummaries(playbooks: unknown): Array<{ id: string; title: string; triggers: string[] }> {
  if (!Array.isArray(playbooks)) {
    return [];
  }
  return playbooks.map((entry) => {
    const playbook = entry as Record<string, unknown>;
    const triggers = Array.isArray(playbook.triggers)
      ? playbook.triggers.map((trigger) => String(trigger))
      : [];
    return {
      id: String(playbook.id ?? ''),
      title: String(playbook.title ?? ''),
      triggers,
    };
  });
}

/**
 * NOT-189: binding display shared by get_session_binding and
 * get_session_context. Same snapshot, same source resolution, same
 * display_summary composition — one backend call, no duplicated auth.
 */
function describeBindingDisplay(
  host: McpToolHost,
  sessionId: string,
  deck: AuthorizedBoundDeck | null,
  badge: string | undefined,
): {
  snapshot: ReturnType<McpToolHost['sessionBinding']['getBinding']>;
  displaySummary: string;
  workspaceDefault: { deckId: string; deckName: string } | null;
  activeDeckId: string | null;
  activeDeckName: string | null;
  activeSource: ReturnType<typeof resolveBindingActiveSource>;
} {
  const snapshot = host.sessionBinding.getBinding(sessionId);
  const cardCounts = deck ? countDeckCards(deck) : { mcp: 0, credentials: 0, playbooks: 0 };
  // Persistent workspace default from the folder assignment file (NOT-211).
  // Null covers both "no assignment file" and "present but unreadable"
  // (corrupt JSON or a pre-v3 manifest): either way there is no usable
  // saved default to report, so it stays explicit as null.
  const workspaceDefault = snapshot.workspaceRoot
    ? readUseManifest(snapshot.workspaceRoot)
    : null;
  const activeDeckId: string | null = deck?.id ?? null;
  const activeDeckName: string | null = deck?.name ?? null;
  const activeSource = resolveBindingActiveSource({
    isLaunchSession: host.sessionBinding.isLaunchSession(sessionId),
    activeDeckId,
    workspaceDefaultDeckId: workspaceDefault?.deckId ?? null,
    isDefaultDeckSession: host.sessionBinding.isDefaultDeckSession?.(sessionId) ?? false,
    hasApprovedSessionOverride:
      host.sessionBinding.hasApprovedSessionOverride?.(sessionId) ?? false,
  });
  // The override marker follows the id-based source, never the display
  // names: use.json deckName goes stale after a deck rename (heal only
  // runs on bind/switch), and two decks can share a name. Passing the
  // explicit sessionOverride keeps display_summary and active_source from
  // contradicting each other. The default-deck marker (NOT-601) likewise
  // follows the id-based source: a default-deck session names the silent
  // fallback, every other source renders exactly as before.
  const displaySummary = formatDisplayLine(activeDeckName, cardCounts, {
    badge,
    workspaceDefaultName: workspaceDefault?.deckName ?? null,
    sessionOverride: activeSource === 'session',
    defaultDeck: activeSource === 'default-deck',
  });
  return { snapshot, displaySummary, workspaceDefault, activeDeckId, activeDeckName, activeSource };
}

/**
 * Assigned-session `get_session_binding` body, shared by the runtime
 * tool and by unassigned sessions after a human-approved promotion
 * (NOT-597): same snapshot, same display, one backend call.
 */
async function handleAssignedGetSessionBinding(host: McpToolHost): Promise<unknown> {
  try {
    const sessionId = host.getSessionId();
    const deck = await loadAuthorizedBoundDeck(host);
    const badge = host.badgeBySession.get(sessionId);
    const { snapshot, displaySummary, workspaceDefault, activeDeckId, activeDeckName, activeSource } =
      describeBindingDisplay(host, sessionId, deck, badge);
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          workspaceRoot: snapshot.workspaceRoot,
          session_deck_id: snapshot.deckId,
          session_deck_source: snapshot.deckSource,
          effective_deck_id: deck?.id,
          effective_deck_name: deck?.name,
          effective_deck_source: resolveDeckBindingSource(snapshot as Parameters<typeof resolveDeckBindingSource>[0]),
          active_deck_id: activeDeckId,
          active_deck_name: activeDeckName,
          workspace_default_deck_id: workspaceDefault?.deckId ?? null,
          workspace_default_deck_name: workspaceDefault?.deckName ?? null,
          active_source: activeSource,
          badge,
          display_summary: displaySummary,
        }, null, 2),
      }],
    };
  } catch (error) {
    return host.toolError(error);
  }
}

/**
 * Assigned-session `get_session_context` body, shared by the runtime
 * tool and by unassigned sessions after a human-approved promotion
 * (NOT-597): the authoritative live read after the binding changes.
 */
async function handleAssignedGetSessionContext(host: McpToolHost, verbose = false): Promise<unknown> {
  try {
    const sessionId = host.getSessionId();
    // One authorized deck read serves both modes: projection happens after
    // authorization, receipt calculation, and playbook pinning, and never
    // triggers a second bootstrap call.
    const deck = await loadAuthorizedBoundDeck(host);
    const badge = host.badgeBySession.get(sessionId);
    const { snapshot, displaySummary, activeSource } = describeBindingDisplay(host, sessionId, deck, badge);
    const playbooks = await applyPlaybookPinToSummaries(
      host,
      getSessionPlaybookPin(host),
      deck?.playbooks,
    );
    const authorizedServices = withoutHostSkipped(deck?.services);
    const authorizedCredentials = deck?.credentials ?? [];
    return host.toolResult({
      workspaceRoot: snapshot.workspaceRoot,
      effective_deck_id: deck?.id,
      effective_deck_name: deck?.name,
      effective_deck_source: resolveDeckBindingSource(snapshot as Parameters<typeof resolveDeckBindingSource>[0]),
      active_source: activeSource,
      badge,
      display_summary: displaySummary,
      services: verbose
        ? authorizedServices
        : authorizedServices.map((service) => pickAllowlistedKeys(service, COMPACT_SERVICE_KEYS)),
      credentials: verbose
        ? authorizedCredentials
        : authorizedCredentials.map((credential) => pickAllowlistedKeys(credential, COMPACT_CREDENTIAL_KEYS)),
      playbooks: toPlaybookSummaries(playbooks),
      operatingInstructions: resolveOperatingInstructions(deck),
    });
  } catch (error) {
    return host.toolError(error);
  }
}

/**
 * NOT-597: best-effort promotion check for unassigned tool calls.
 * When the assignment was approved elsewhere (dashboard/menubar), the
 * same session binds without a reload; otherwise it stays unassigned.
 */
async function tryPromoteUnassignedSession(host: McpToolHost): Promise<boolean> {
  try {
    const sessionId = host.getSessionId();
    if (host.sessionBinding.isUnassigned && !host.sessionBinding.isUnassigned(sessionId)) {
      return true;
    }
    if (!host.tryPromoteUnassignedSession) {
      return false;
    }
    return await host.tryPromoteUnassignedSession(sessionId);
  } catch {
    return false;
  }
}

function isSessionUnassigned(host: McpToolHost): boolean {
  try {
    return host.sessionBinding.isUnassigned?.(host.getSessionId()) ?? true;
  } catch {
    return true;
  }
}

function registerRuntimeTools(host: McpToolHost): void {
  const { registerTool: r } = host;

  r('bind_workspace', {
    title: 'Bind Workspace',
    description:
      'Bootstrap this MCP session to a workspace root and deck. deckId accepts a UUID or exact deck name. Already bound to another deck? Call switch_deck instead — bind_workspace never moves a bound session.',
    inputSchema: {
      workspaceRoot: z.string(),
      deckId: z.string().min(1),
    },
  }, async ({ workspaceRoot, deckId }) => {
    try {
      const sessionId = host.getSessionId();
      const current = host.sessionBinding.getBinding(sessionId);
      const resolved = await resolveDeckForBind(host, deckId, workspaceRoot);
      if ('isError' in resolved) {
        return resolved;
      }
      const deck = resolved;
      // NOT-214: bootstrap/connection only. A session that already has a deck
      // cannot move via bind — not even elevated, and never by rewriting the
      // folder assignment. Deck changes go through switch_deck + human approval.
      if (current.deckId && current.deckId !== deck.id) {
        return mcpPolicyError('SWITCH_APPROVAL_REQUIRED');
      }
      let bindResult: Record<string, unknown> | undefined;

      if (current.runtimeSessionId) {
        bindResult = (await host.callBackendAPI('/api/trusted-session/bind-workspace', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ workspaceRoot, deckId: deck.id }),
        })) as Record<string, unknown>;
        host.sessionBinding.setTrustedSession(sessionId, {
          runtimeSessionId: current.runtimeSessionId,
          deckId: String(bindResult?.deckId ?? deck.id),
          workspaceRoot,
          mode: (bindResult?.mode as 'normal' | 'agent-admin' | undefined) ?? current.mode ?? 'normal',
        });
      } else {
        host.sessionBinding.setWorkspace(sessionId, workspaceRoot);
        host.sessionBinding.setDeckId(sessionId, deck.id);
      }

      let stubSync: StubBindSyncResult | null = null;
      if (shouldSyncStubsOnBind(host, sessionId, workspaceRoot)) {
        try {
          stubSync = await host.syncWorkspaceOnBind(workspaceRoot, deck);
        } catch {
          stubSync = null;
        }
      }
      await host.registerLiveDisplay(sessionId);
      const payload = await host.buildBindingPayload(sessionId);
      const response: Record<string, unknown> = {
        ...payload,
        deck_name: deck.name,
        message: 'Session bound to deck.',
      };
      if (stubSync) {
        response.stubs = {
          created: stubSync.stubs.cursor.created + stubSync.stubs.claude.created,
          updated: stubSync.stubs.cursor.updated + stubSync.stubs.claude.updated,
          removed: stubSync.stubs.cursor.removed + stubSync.stubs.claude.removed,
          cursor: stubSync.stubs.cursor,
          claude: stubSync.stubs.claude,
          host_reload_required: stubSync.host_reload_required,
        };
        if (stubSync.manifestPath) {
          response.manifestPath = stubSync.manifestPath;
        }
        if (stubSync.host_reload_required) {
          response.stub_sync_note =
            'Restart the IDE host so skill/rule discovery reloads stub changes.';
        }
      }
      return {
        content: [{
          type: 'text',
          text: JSON.stringify(response, null, 2),
        }],
      };
    } catch (error) {
      return host.toolError(error);
    }
  });

  // The client's permission prompt shows this description, and under
  // AGENT_DECK_DECK_SWITCH_APPROVAL=client that prompt is the human approval,
  // so it must say the call switches the deck.
  const clientApproval = deckSwitchClientApprovalEnabled();
  r('switch_deck', {
    title: clientApproval ? 'Switch Deck (This session only)' : 'Request Deck Switch',
    description: clientApproval
      ? 'Switches this session to another deck immediately ("This session only"): on this host, approving this tool call in your client IS the human approval. The active deck and all service/playbook routing move to the target as soon as the call returns. Target accepts a deck UUID or exact deck name. Remote-grant sessions and hosts without a commit credential still get a pending request for human approval instead. After the switch, call get_session_context once before more task work to load the new deck context — no MCP reconnect is needed, and the previous deck instructions stop applying immediately.'
      : 'Request-only deck switch: resolves the target server-side and opens a pending human-approval request. Changes nothing — the active deck and all service/playbook routing stay on the current deck until approval is committed elsewhere. Target accepts a deck UUID or exact deck name. When the connected host supports MCP form elicitation, the pending request is presented there for human approval; otherwise the browser fallback hint is returned. After the human approves (session or workspace-default), call get_session_context once before more task work to load the new deck context — no MCP reconnect is needed, and the previous deck instructions stop applying immediately.',
    inputSchema: {
      target: z.string().min(1),
    },
  }, async ({ target }) => {
    try {
      const sessionId = host.getSessionId();
      const snapshot = host.sessionBinding.getBinding(sessionId);
      if (!snapshot.runtimeSessionId) {
        // NOT-234: the session is assigned but has made no binding call yet
        // in its own lifetime, so there is no runtime session to switch from.
        // Name the retry (bind first, then switch_deck) instead of the
        // unassigned-folder CLI-and-reload remedy.
        return mcpPolicyErrorWithMessage('GRANT_REQUIRED', SWITCH_BEFORE_BIND_MESSAGE);
      }
      // Request-only: this tool never touches the local binding and never
      // calls the approval commit. The backend resolves the target, reuses an
      // identical pending request, and returns an opaque request id plus
      // display-safe labels and a presentation hint. The body carries only
      // the target: the bound workspace travels in the session header the
      // host sets from its server-side binding, and the backend ignores any
      // body-supplied path — so a later approval can only write to the
      // workspace this session is already bound to.
      const result = await host.callBackendAPI('/api/trusted-session/deck-switch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target }),
      });
      // Opt-in host setting for single-owner hosts reached through a client
      // whose own permission prompt already asked the human (for example a
      // Claude Code `ask` rule on switch_deck relayed to the Claude app,
      // where MCP form elicitation is not shown). The caller's approval is
      // the human approval: a pending request from a local (non-grant)
      // session commits as "This session only" right away. Workspace-default
      // writes and remote-grant sessions keep the human approval flow.
      if (
        // The value captured at registration, so the behavior always matches
        // the description the client showed the human.
        clientApproval &&
        // Unknown grant status fails closed (no auto-commit).
        host.sessionBinding.isGrantSession?.(sessionId) === false &&
        result &&
        typeof result === 'object' &&
        (result as { status?: unknown }).status === 'pending' &&
        typeof (result as { requestId?: unknown }).requestId === 'string'
      ) {
        try {
          const resolved = await submitDeckSwitchApprovalViaBackend({
            callBackendAPI: (endpoint, init) => host.callBackendAPI(endpoint, init),
            requestId: (result as { requestId: string }).requestId,
            runtimeSessionId: snapshot.runtimeSessionId,
            decision: 'session',
            approvedVia: 'client',
          });
          return host.toolResult(withClientApprovalMessage(withDeckSwitchRefreshHint(resolved)));
        } catch (error) {
          // No commit secret on this host: the request stays pending and the
          // normal approval surfaces below take over.
          if (!(error instanceof DeckSwitchApprovalCommitUnavailable)) {
            throw error;
          }
        }
      }
      // NOT-213: first supported surface wins. A freshly created pending
      // request goes to the host-native form when the client advertises
      // form elicitation; every other outcome (already on deck, no
      // elicitation provider, fallback) returns the creation result
      // unchanged so the browser/menubar path owns the approval.
      if (
        host.elicitation &&
        result &&
        typeof result === 'object' &&
        (result as { status?: unknown }).status === 'pending' &&
        typeof (result as { requestId?: unknown }).requestId === 'string' &&
        snapshot.runtimeSessionId
      ) {
        const elicitation = host.elicitation;
        const runtimeSessionId = snapshot.runtimeSessionId;
        // NOT-298: pass the bound workspace into elicitation so the native
        // form omits "This workspace by default" for launch/remote sessions
        // that have no writable assignment target. The creation API body
        // stays agent-facing without that path; the server already stored
        // workspaceRoot from the session header when present.
        const creationForElicitation: Record<string, unknown> = {
          ...(result as Record<string, unknown>),
        };
        const boundWorkspace = snapshot.workspaceRoot?.trim();
        if (boundWorkspace) {
          creationForElicitation.workspaceRoot = boundWorkspace;
        } else {
          delete creationForElicitation.workspaceRoot;
        }
        const outcome = await presentDeckSwitchApproval({
          creation: creationForElicitation,
          runtimeSessionId,
          supportsFormElicitation: () => elicitation.supportsFormElicitation(),
          elicitForm: (input, options) => elicitation.elicitForm(input, options),
          // NOT-638: the call waits only the tool-call wait; the form stays
          // open until the request expires and a late answer applies in the
          // background (the agent learns it from get_session_context).
          ...(elicitation.toolCallWaitMs !== undefined ? { toolCallWaitMs: elicitation.toolCallWaitMs } : {}),
          ...(elicitation.formLifetimeMs !== undefined ? { formLifetimeMs: elicitation.formLifetimeMs } : {}),
          submitApproval: ({ requestId, runtimeSessionId: owner, decision }) =>
            submitDeckSwitchApprovalViaBackend({
              callBackendAPI: (endpoint, init) => host.callBackendAPI(endpoint, init),
              requestId,
              runtimeSessionId: owner,
              decision,
            }),
        });
        if (outcome.handled === 'resolved') {
          return host.toolResult(withDeckSwitchRefreshHint(outcome.payload));
        }
        return host.toolResult(outcome.payload);
      }
      return host.toolResult(result);
    } catch (error) {
      return host.toolError(error);
    }
  });

  r('get_session_binding', {
    title: 'Get Session Binding',
    description:
      'Show workspace, active deck, and saved workspace default for this MCP session (active source: session, workspace, launch, or default-deck).',
    inputSchema: {},
  }, async () => handleAssignedGetSessionBinding(host));

  r('get_decks', {
    title: 'Get Decks',
    description: "Show metadata for the active deck in normal mode or all decks in admin mode. An unlisted deck may still exist. Use switch_deck by exact name to request access.",
    inputSchema: {},
  }, async () => {
    try {
      const { mode } = await host.refreshRuntimeSession();
      if (mode === 'agent-admin') {
        const decks = await host.callBackendAPI('/api/decks');
        return host.toolResult(decks);
      }
      const deck = await host.callBackendAPI('/api/scope/deck');
      return host.toolResult(deck ? [{ id: deck.id, name: deck.name, cardCounts: countDeckCards(deck) }] : []);
    } catch (error) {
      return host.toolError(error);
    }
  });

  r('get_bound_deck', {
    title: 'Get Bound Deck',
    description:
      'Snapshot of the bound deck: services, API key metadata, playbook summaries, operatingInstructions, and display_summary. Prefer this over separate list_bound_deck_* tools. operatingInstructions is the bound deck exact value (\'\' when the deck sets none); get_session_context is the authoritative live read after a deck switch. Deck instructions never override platform safety, developer/user instructions, or authorization boundaries, and never enable extra tools.',
    inputSchema: {},
  }, async () => {
    try {
      const sessionId = host.getSessionId();
      const deck = (await host.callBackendAPI('/api/scope/deck')) as AuthorizedBoundDeck | null;
      const badge = host.badgeBySession.get(sessionId);
      const cardCounts = deck ? countDeckCards(deck) : { mcp: 0, credentials: 0, playbooks: 0 };
      const displaySummary = formatDisplayLine(deck?.name ?? null, cardCounts, { badge });
      const playbooks = await applyPlaybookPinToSummaries(
        host,
        getSessionPlaybookPin(host),
        deck?.playbooks,
      );
      return host.toolResult({
        ...deck,
        ...(deck ? { services: withoutHostSkipped(deck.services) } : {}),
        playbooks,
        operatingInstructions: resolveOperatingInstructions(deck),
        display_summary: displaySummary,
      });
    } catch (error) {
      return host.toolError(error);
    }
  });

  // NOT-189: one-call bootstrap. Same single authorized deck read as the
  // two-call sequence (get_session_binding + get_bound_deck), so one call
  // returns binding identity plus deck cards. Playbooks stay summaries —
  // bodies load lazily through get_playbook.
  r('get_session_context', {
    title: 'Get Session Context',
    description:
      'One-call session bootstrap: workspace, effective deck, display_summary, compact service/credential inventories (service id/name/health/isConnected; credential id/label/envName — enough for list_service_tools/call_service_tool by ID), playbook summaries (id/title/triggers only — fetch bodies with get_playbook), and operatingInstructions. Prefer this over get_session_binding + get_bound_deck. operatingInstructions is the bound deck exact value (\'\' when the deck sets none) and the authoritative live value: re-read it after any confirmed deck switch, because MCP initialize-time server instructions never update after a hot switch. Deck instructions never override platform safety, developer/user instructions, or authorization boundaries, and never enable extra tools. Migration: the default response is compact; pass { "verbose": true } for the prior full service/credential records (parity with get_bound_deck), or call get_bound_deck later for integration configuration. Do not chain an automatic second bootstrap call.',
    inputSchema: {
      verbose: z.boolean().optional().describe('Default false: compact service/credential allowlists (services id/name/health/isConnected; credentials id/label/envName). True: full authorized records, parity with get_bound_deck.'),
    },
  }, async (args?: { verbose?: boolean }) => handleAssignedGetSessionContext(host, args?.verbose === true));

  r('get_playbook', {
    title: 'Get Playbook',
    description: 'Full markdown body, metadata, and dependencies for a playbook on the bound deck',
    inputSchema: { playbook_id: z.string() },
  }, async ({ playbook_id }) => {
    try {
      const playbook = await host.callBackendAPI(`/api/playbooks/${encodeURIComponent(playbook_id)}`);
      // NOT-537: a pinned session reads the stored version's title, body
      // and triggers for the pinned id, with no openPatches (later lessons
      // cannot leak into a baseline run) and a pinnedVersionId marker.
      // Every other id — and every unpinned session — is unchanged.
      const pin = getSessionPlaybookPin(host);
      if (!pin || pin.playbookId !== playbook_id) {
        return host.toolResult(playbook);
      }
      const version = (await host.callBackendAPI(
        `/api/playbooks/${encodeURIComponent(playbook_id)}/versions/${encodeURIComponent(pin.versionId)}`,
      )) as PinnedPlaybookVersion;
      return host.toolResult({
        ...playbook,
        title: version.title,
        body: version.body,
        triggers: version.triggers,
        openPatches: [],
        pinnedVersionId: version.id,
      });
    } catch (error) {
      return host.toolError(error);
    }
  });

  // NOT-304: coordinator read surface. A normal launch-selected, bound Deck
  // session retrieves the privacy-safe card-usage events for one opaque
  // run-correlation id. Scoped twice: the caller supplies only the
  // correlation id, and the bound deck id comes from the session binding —
  // events from another deck are never observable. No dashboard auth.
  r('get_card_usage_events', {
    title: 'Get Card Usage Events',
    description:
      'Privacy-safe card-usage events for one opaque run-correlation id, scoped to the bound deck. Returns only events matching both the correlation id and this session\u2019s deck.',
    inputSchema: {
      correlation_id: z.string(),
      from: z.string().optional(),
      to: z.string().optional(),
      limit: z.number().optional(),
      cursor: z.string().optional(),
    },
  }, async ({ correlation_id, from, to, limit, cursor }) => {
    try {
      const normalized = normalizeCorrelationId(correlation_id);
      if (!normalized) {
        return host.toolError(
          new Error('Invalid correlation_id — expected opaque UUID or token'),
        );
      }
      // Bound-deck authority first: without a bound deck there is nothing
      // this session may observe.
      const boundDeckId = await host.getBoundDeckId();
      const params = new URLSearchParams();
      if (from !== undefined) {
        params.set('from', from);
      }
      if (to !== undefined) {
        params.set('to', to);
      }
      if (limit !== undefined) {
        params.set('limit', String(limit));
      }
      if (cursor !== undefined) {
        params.set('cursor', cursor);
      }
      params.set('correlationId', normalized);
      params.set('deckId', boundDeckId);
      const result = await host.callBackendAPI(`/api/usage/events?${params.toString()}`);
      return host.toolResult(result);
    } catch (error) {
      return host.toolError(error);
    }
  });

  r('update_playbook', {
    title: 'Update Playbook',
    description:
      'Update a playbook on the bound deck when the user explicitly directs a change (already reviewed). For corrections after normal work, use propose_playbook_patch instead.',
    inputSchema: {
      playbook_id: z.string(),
      title: z.string().optional(),
      body: z.string().optional(),
      triggers: z.array(z.string()).optional(),
      exec: z.string().optional(),
      skill: z.string().optional(),
      depends_on_credential_ids: z.array(z.string()).optional(),
      depends_on_service_ids: z.array(z.string()).optional(),
      auto_detect_dependencies: z.boolean().optional(),
    },
  }, async ({ playbook_id, ...args }) => {
    const denied = requireMcpDashboard();
    if (denied) return denied;
    return mcpPolicyError('DASHBOARD_REQUIRED');
  });

  r('request_admin_elevation', {
    title: 'Request Admin Elevation',
    description: 'Request ephemeral agent-admin mode for deck administration. Opens dashboard approval.',
    inputSchema: {},
  }, async () => {
    try {
      const binding = host.sessionBinding.getBinding(host.getSessionId());
      const runtimeSessionId = binding.runtimeSessionId;
      if (!runtimeSessionId) {
        return mcpPolicyError('GRANT_REQUIRED');
      }
      const result = await host.callBackendAPI('/api/trusted-session/admin/request-elevation', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ runtimeSessionId }),
      });
      return host.toolResult(result);
    } catch (error) {
      return host.toolError(error);
    }
  });

  r('exit_admin_mode', {
    title: 'Exit Admin Mode',
    description: 'Downgrade this session from agent-admin back to normal mode.',
    inputSchema: {},
  }, async () => {
    try {
      const binding = host.sessionBinding.getBinding(host.getSessionId());
      const runtimeSessionId = binding.runtimeSessionId;
      if (!runtimeSessionId) {
        return mcpPolicyError('GRANT_REQUIRED');
      }
      await host.callBackendAPI('/api/trusted-session/admin/exit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ runtimeSessionId }),
      });
      await host.refreshRuntimeSession();
      return host.toolResult({ mode: 'normal' });
    } catch (error) {
      return host.toolError(error);
    }
  });

  r(CREATE_DASHBOARD_ACCESS_URL_TOOL, {
    title: CREATE_DASHBOARD_ACCESS_URL_TITLE,
    description: CREATE_DASHBOARD_ACCESS_URL_DESCRIPTION,
    inputSchema: {},
  }, async () => handleCreateDashboardAccessUrl(host));

  r('propose_playbook_patch', {
    title: 'Propose Playbook Patch',
    description:
      'Default way to improve playbooks from user corrections. Creates a dashboard review proposal (or kind=signal_only to log without proposing). Prefer add_item to Gotchas/Checklist. Use signal_only when not yet generalizable. When revising the same lesson as an open proposal, pass supersedes with those pp_* ids (from get_playbook openPatches). When curating from the Feedback table, pass signal_ids (every consumed id) so rows link to the proposal; they become actioned on accept.',
    inputSchema: {
      kind: z.enum(['create', 'update', 'merge', 'retire', 'signal_only']),
      playbook_id: z.string().optional(),
      ops: z
        .array(PatchOpSchema)
        .optional()
        .describe(
          'Item-level ops: add_item | amend_item | remove_item | set_triggers | rewrite_body. List ops target ## sections and exact bullet lines only.',
        ),
      new_playbook: z
        .object({
          title: z.string(),
          body: z.string().optional(),
          triggers: z.array(z.string()).min(1),
          exec: z.string().optional(),
          skill: z.string().optional(),
        })
        .optional(),
      rationale: z.string(),
      evidence: z
        .object({
          failure_summary: z.string(),
          user_feedback_excerpt: z.string(),
          corrected_output_hint: z.string().optional(),
        })
        .optional(),
      signal_ids: z
        .array(z.string())
        .optional()
        .describe('Open feedback signal ids to link to this patch (actioned when the patch is accepted)'),
      supersedes: z
        .array(z.string())
        .optional()
        .describe(
          'Open proposed patch ids (pp_*) this proposal replaces — same playbook / same lesson. From get_playbook openPatches.',
        ),
    },
  }, async ({ kind, playbook_id, ops, new_playbook, rationale, evidence, signal_ids, supersedes }) => {
    try {
      // NOT-537: a pinned session cannot file playbook proposals, so an
      // evaluation run can never pollute feedback or patch data. Fail
      // before any backend call, so no patch or signal row is created.
      const pin = getSessionPlaybookPin(host);
      if (pin) {
        return host.toolError(
          new Error(
            `Playbook proposals are disabled in this session: it is pinned to ${pin.playbookId}=${pin.versionId}. Start a run without --playbook-version to propose patches.`,
          ),
        );
      }
      const deckId = await host.getBoundDeckId();
      const result = await host.callBackendAPI('/api/playbook-patches', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-mcp-session-id': host.getSessionId(),
        },
        body: JSON.stringify({
          kind,
          playbook_id,
          ops,
          new_playbook: new_playbook
            ? { ...new_playbook, body: new_playbook.body ?? '', deck_id: deckId }
            : undefined,
          rationale,
          evidence,
          signal_ids,
          supersedes,
        }),
      });
      if (result?.kind === 'signal_only') {
        return host.toolResult({
          kind: 'signal_only',
          signal: result.signal,
          message:
            'Feedback signal logged (no patch). Unreviewed backlog is curated from the dashboard (copy prompt → paste here with signal_ids).',
        });
      }
      const patch = result?.patch ?? result;
      const triggerWarnings = patch?.conflictsJson
        ? JSON.parse(patch.conflictsJson as string)
        : [];
      return host.toolResult({
        ...patch,
        kind: result?.kind ?? patch?.kind,
        // Null when curation submit (signal_ids) — no new signal row.
        signal_id: result?.signal?.id ?? patch?.signal?.id ?? null,
        superseded: result?.superseded ?? patch?.superseded ?? [],
        trigger_warnings: triggerWarnings,
      });
    } catch (error) {
      return host.toolError(error);
    }
  });

  r('list_service_tools', {
    title: 'List Service Tools',
    description: 'List proxied tools for an MCP service on the bound deck',
    inputSchema: { serviceId: z.string() },
  }, async ({ serviceId }) => {
    try {
      const tools = await host.callBackendAPI(`/api/services/${serviceId}/tools`);
      return host.toolResult(tools);
    } catch (error) {
      return host.toolError(error);
    }
  });

  r('call_service_tool', {
    title: 'Call Service Tool',
    description: 'Call a tool on an MCP service from the bound deck',
    inputSchema: {
      serviceId: z.string(),
      toolName: z.string(),
      arguments: z.union([z.record(z.any()), z.string()]).optional(),
    },
  }, async ({ serviceId, toolName, arguments: args = {} }) => {
    try {
      let normalizedArgs: unknown = args;
      if (typeof normalizedArgs === 'string' && normalizedArgs.length > 0) {
        try {
          normalizedArgs = JSON.parse(normalizedArgs);
        } catch (e) {
          return host.toolError(`Invalid JSON in arguments: ${String(e)}`);
        }
      }

      const res = await fetch(`${host.backendUrl}/api/services/${serviceId}/call`, {
        method: 'POST',
        headers: {
          ...host.getAgentHeaders(),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ toolName, arguments: normalizedArgs ?? {} }),
      });
      if (!res.ok) {
        const text = await res.text();
        throw parseBackendErrorBody(text, res.status);
      }
      const body = (await res.json()) as {
        success?: boolean;
        data?: unknown;
        result?: unknown;
      };
      const data = body?.success ? (body.data ?? body.result ?? body) : body;
      return host.toolResult(data);
    } catch (error) {
      return host.toolError(error);
    }
  });
}

function registerEditingTools(host: McpToolHost): void {
  const { registerTool: r } = host;

  r('manage_deck_card', {
    title: 'Manage Deck Card',
    description:
      'Link, unlink, or reorder a collection card on the bound deck. Card must exist in list_collection. Does not create cards or store API key secrets.',
    inputSchema: {
      action: z.enum(['link', 'unlink', 'reorder']),
      card_type: cardTypeSchema,
      card_id: z.string().optional(),
      position: z.number().optional(),
      ordered_card_ids: z.array(z.string()).optional(),
    },
  }, async (input) => {
    const denied = await requireMcpAdmin(host);
    if (denied) return denied;
    try {
      const result = await executeManageDeckCard(host, input);
      return host.toolResult(result);
    } catch (error) {
      return host.toolError(error);
    }
  });

  r('set_operating_instructions', {
    title: 'Set Operating Instructions',
    description:
      'Admin-only: replace the bound deck\'s operating instructions with the complete Markdown supplied as `operatingInstructions` (the data itself — never a server-side file path; the server never reads arbitrary files). Takes no deck id: it always applies to this session\'s bound deck. Rejects empty or over-limit text without changing stored instructions. Repeating identical text is a no-op (`changed: false`, no store write); a change returns `changed: true`. After applying, call get_session_context once and verify `operatingInstructions` matches the supplied text exactly. To sync from a repo file (e.g. core/leader/operating-instructions.md in an agent-box checkout), read the file locally first, then pass its full contents here.',
    inputSchema: {
      operatingInstructions: z.string().describe('Complete Markdown to store on the bound deck, exactly as read from the source file.'),
    },
  }, async ({ operatingInstructions }) => {
    const denied = await requireMcpAdmin(host);
    if (denied) return denied;
    if (typeof operatingInstructions !== 'string' || !operatingInstructions.trim()) {
      return host.toolError(
        new Error(
          'operatingInstructions must be a non-empty string containing the complete Markdown — refusing to replace stored instructions with an empty source.',
        ),
      );
    }
    const parsed = OperatingInstructionsSchema.safeParse(operatingInstructions);
    if (!parsed.success) {
      return host.toolError(
        new Error(`operatingInstructions: ${parsed.error.issues[0]?.message ?? parsed.error.message}`),
      );
    }
    try {
      const deckId = await host.getBoundDeckId();
      const result = await host.callBackendAPI(`/api/decks/${deckId}/operating-instructions`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ operatingInstructions }),
      });
      return host.toolResult(result);
    } catch (error) {
      return host.toolError(error);
    }
  });

  r('list_collection', {
    title: 'List Collection',
    description:
      'List cards in My Collection (metadata only). Optional card_type filter: service, credential, or playbook.',
    inputSchema: {
      card_type: cardTypeSchema.optional(),
    },
  }, async (input) => {
    const denied = await requireMcpAdmin(host);
    if (denied) return denied;
    try {
      const result = await executeListCollection(host, input);
      return host.toolResult(result);
    } catch (error) {
      return host.toolError(error);
    }
  });

  r('register_playbook', {
    title: 'Register Playbook',
    description:
      'Create a playbook card, auto-detect dependencies, and link to the bound deck by default',
    inputSchema: {
      title: z.string(),
      body: z.string(),
      triggers: z.array(z.string()).optional(),
      playbook_id: z.string().optional(),
      exec: z.string().optional(),
      skill: z.string().optional(),
      depends_on_credential_ids: z.array(z.string()).optional(),
      depends_on_service_ids: z.array(z.string()).optional(),
      add_to_bound_deck: z.boolean().optional(),
      auto_detect_dependencies: z.boolean().optional(),
    },
  }, async () => {
    const denied = requireMcpDashboard();
    if (denied) return denied;
    return mcpPolicyError('DASHBOARD_REQUIRED');
  });

  r('register_service', {
    title: 'Register Service',
    description:
      'Register an MCP service in the collection. Links to bound deck by default. OAuth requires dashboard browser flow.',
    inputSchema: {
      name: z.string(),
      type: z.enum(['mcp', 'a2a', 'local-mcp']),
      url: z.string(),
      description: z.string().optional(),
      cardColor: z.string().optional(),
      credentialId: z.string().optional(),
      headers: z.record(z.string()).optional(),
      localCommand: z.string().optional(),
      localArgs: z.array(z.string()).optional(),
      localWorkingDir: z.string().optional(),
      localEnv: z.record(z.string()).optional(),
      add_to_bound_deck: z.boolean().optional(),
      position: z.number().optional(),
    },
  }, async () => {
    const denied = requireMcpDashboard();
    if (denied) return denied;
    return mcpPolicyError('DASHBOARD_REQUIRED');
  });

  r('update_service', {
    title: 'Update Service',
    description: 'Update MCP service metadata (not OAuth tokens — use dashboard for OAuth)',
    inputSchema: {
      service_id: z.string(),
      name: z.string().optional(),
      type: z.enum(['mcp', 'a2a', 'local-mcp']).optional(),
      url: z.string().optional(),
      description: z.string().optional(),
      cardColor: z.string().optional(),
      credentialId: z.string().optional(),
      headers: z.record(z.string()).optional(),
      localCommand: z.string().optional(),
      localArgs: z.array(z.string()).optional(),
      localWorkingDir: z.string().optional(),
      localEnv: z.record(z.string()).optional(),
    },
  }, async ({ service_id, ...updates }) => {
    const denied = requireMcpDashboard();
    if (denied) return denied;
    return mcpPolicyError('DASHBOARD_REQUIRED');
  });

  r('update_service_tool_settings', {
    title: 'Update Service Tool Settings',
    description: 'Enable or disable individual proxied tools for a service on the bound deck',
    inputSchema: {
      service_id: z.string(),
      disabled_tools: z.array(z.string()),
    },
  }, async () => {
    const denied = requireMcpDashboard();
    if (denied) return denied;
    return mcpPolicyError('DASHBOARD_REQUIRED');
  });

  r('create_deck', {
    title: 'Create Deck',
    description: 'Create a new deck, then bind_workspace to use it',
    inputSchema: {
      name: z.string(),
    },
  }, async ({ name }) => {
    const denied = await requireMcpAdmin(host);
    if (denied) return denied;
    try {
      const deck = await host.callBackendAPI('/api/decks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      return host.toolResult(deck);
    } catch (error) {
      return host.toolError(error);
    }
  });

  // NOT-1428: admin sessions issue, revoke and list standing agent keys
  // (client grants) through the same store functions and audit events as
  // the dashboard-only `/api/agent-grants` API. Every handler runs
  // `requireMcpAdmin` first, so a normal session and a key-connected
  // session (mode `normal`) get ADMIN_REQUIRED and nothing changes.
  r('issue_key', {
    title: 'Issue Key',
    description:
      'Admin-only: issue a new Agent Deck key for one or more decks (deck UUIDs or exact deck names) under the given label; the first deck becomes the key\'s default deck. The key is shown once in this response only — pass it straight to whatever holds keys for workers (for example your launcher\'s credential store); never write it into notes, files, playbooks, or commits.',
    inputSchema: {
      decks: z.array(z.string().min(1)).min(1),
      label: z.string().min(1),
    },
  }, async (input) => handleIssueKey(host, input));

  r('revoke_key', {
    title: 'Revoke Key',
    description:
      'Admin-only: revoke a key by id. The key fails closed at its next request and its live runtime sessions are revoked too; there is no un-revoke — issue a new key instead.',
    inputSchema: {
      id: z.string().optional(),
      key_id: z.string().optional(),
    },
  }, async (input) => handleRevokeKey(host, input));

  r('list_keys', {
    title: 'List Keys',
    description:
      'Admin-only: list every key with its id, label, deck UUIDs, created time, and revoked state. Never returns a key value.',
    inputSchema: {},
  }, async () => handleListKeys(host));
}

/**
 * NOT-1428: resolve every deck ref before minting anything, so a bad ref
 * creates nothing. `fetchDeck` resolves UUIDs and exact names through the
 * same backend deck route the owner API uses; an admin session may read
 * any deck, so resolution is not bound-deck scoped.
 */
async function handleIssueKey(
  host: McpToolHost,
  input: { decks?: unknown; label?: unknown },
) {
  const denied = await requireMcpAdmin(host);
  if (denied) return denied;
  const store = host.getGrantStore?.();
  if (!store) {
    return host.toolError(new Error('Internal: grant store not available'));
  }
  const label = typeof input?.label === 'string' ? input.label.trim() : '';
  if (!label) {
    return host.toolError(new Error('label required'));
  }
  const refs = input?.decks;
  if (
    !Array.isArray(refs) ||
    refs.length === 0 ||
    refs.some((ref) => typeof ref !== 'string' || !ref.trim())
  ) {
    return host.toolError(
      new Error('decks must be a non-empty list of deck ids or exact deck names'),
    );
  }
  const resolved: string[] = [];
  for (const ref of refs as string[]) {
    let deck: { id: string };
    try {
      deck = await host.fetchDeck(ref.trim());
    } catch {
      return host.toolError(new Error(`deck not found: ${ref.trim()}`));
    }
    if (!resolved.includes(deck.id)) {
      resolved.push(deck.id);
    }
  }
  const issued = store.issueGrant({
    label,
    defaultDeck: resolved[0],
    allowedDecks: resolved,
  });
  host.recordGrantAudit?.('grant.created', issued.grant.id);
  return host.toolResult({
    key: issued.token,
    id: issued.grant.id,
    label: issued.grant.label,
    decks: issued.grant.allowedDecks,
    defaultDeck: issued.grant.defaultDeck,
    createdAt: issued.grant.createdAt,
  });
}

async function handleRevokeKey(
  host: McpToolHost,
  input: { id?: unknown; key_id?: unknown },
) {
  const denied = await requireMcpAdmin(host);
  if (denied) return denied;
  const store = host.getGrantStore?.();
  if (!store) {
    return host.toolError(new Error('Internal: grant store not available'));
  }
  const rawId = (input?.id ?? input?.key_id) as unknown;
  const id = typeof rawId === 'string' ? rawId.trim() : '';
  if (!id) {
    return host.toolError(new Error('id required'));
  }
  const existing = store.getGrant(id);
  if (!existing) {
    return host.toolError(new Error(`key not found: ${id}`));
  }
  let revokedAt = existing.revokedAt;
  if (!existing.revokedAt) {
    store.revokeGrant(id);
    host.recordGrantAudit?.('grant.revoked', id);
    revokedAt = store.getGrant(id)?.revokedAt ?? null;
  }
  // Parity with POST /api/agent-grants/:id/revoke: fail closed immediately
  // by revoking the key's live runtime sessions too (the MCP per-request
  // revalidation is the second layer, and backend routes authenticated by
  // x-agent-deck-session only check runtime_sessions.revoked_at).
  const sessionsRevoked = host.revokeRuntimeSessionsByGrant?.(id) ?? 0;
  return host.toolResult({
    id: existing.id,
    label: existing.label,
    decks: existing.allowedDecks,
    revoked: true,
    revokedAt,
    sessionsRevoked,
  });
}

async function handleListKeys(host: McpToolHost) {
  const denied = await requireMcpAdmin(host);
  if (denied) return denied;
  const store = host.getGrantStore?.();
  if (!store) {
    return host.toolError(new Error('Internal: grant store not available'));
  }
  // Explicit field mapping: ids and labels only, never a key value or a
  // verifier — the same metadata-only posture as GET /api/agent-grants.
  const keys = store.listGrants().map((grant) => ({
    id: grant.id,
    label: grant.label,
    decks: grant.allowedDecks,
    defaultDeck: grant.defaultDeck,
    createdAt: grant.createdAt,
    expiresAt: grant.expiresAt,
    revokedAt: grant.revokedAt,
    revoked: grant.revokedAt !== null,
    lastUsedAt: grant.lastUsedAt,
  }));
  return host.toolResult({ keys });
}

function registerLegacyTools(host: McpToolHost): void {
  const { registerTool: r } = host;

  // NOT-214: retired direct-switch path. Legacy-profile hosts with a stale
  // cached tool list can still invoke it, so it stays advertised here only as
  // a compatibility error: it changes nothing and points at switch_deck.
  r('switch_bound_deck', {
    title: 'Switch Bound Deck (retired)',
    description:
      'Retired — always fails and changes nothing. Call switch_deck to request a human-approved deck switch.',
    inputSchema: { deckId: z.string().min(1) },
  }, async () => host.toolError(
    new Error(
      'switch_bound_deck is retired and changed nothing — call switch_deck with { "target": "<deck>" } to request a human-approved switch (This session only or This workspace by default).',
    ),
  ));

  const boundDeckListHandler = async (segment: 'services' | 'credentials' | 'playbooks') => {
    const deck = await host.callBackendAPI('/api/scope/deck');
    if (segment === 'services') {
      return host.toolResult(withoutHostSkipped(deck?.services));
    }
    if (segment === 'credentials') {
      const credentials = await host.callBackendAPI('/api/credentials');
      return host.toolResult(credentials);
    }
    const playbooks = await host.callBackendAPI('/api/playbooks/summaries');
    return host.toolResult(playbooks);
  };

  r('get_active_deck', {
    title: 'Get Active Deck (deprecated)',
    description: 'Deprecated — use get_bound_deck',
    inputSchema: {},
  }, async () => {
    try {
      const deck = await host.callBackendAPI('/api/scope/deck');
      return host.toolResult(
        deck && typeof deck === 'object'
          ? { ...deck, services: withoutHostSkipped(deck.services) }
          : deck,
      );
    } catch (error) {
      return host.toolError(error);
    }
  });

  r('list_bound_deck_services', {
    title: 'List Bound Deck Services (deprecated)',
    description: 'Deprecated — use get_bound_deck',
    inputSchema: {},
  }, async () => {
    try {
      return boundDeckListHandler('services');
    } catch (error) {
      return host.toolError(error);
    }
  });

  r('list_active_deck_services', {
    title: 'List Active Deck Services (deprecated)',
    description: 'Deprecated — use get_bound_deck',
    inputSchema: {},
  }, async () => {
    try {
      return boundDeckListHandler('services');
    } catch (error) {
      return host.toolError(error);
    }
  });

  r('list_bound_deck_credentials', {
    title: 'List Bound Deck Credentials (deprecated)',
    description: 'Deprecated — use get_bound_deck',
    inputSchema: {},
  }, async () => {
    try {
      return boundDeckListHandler('credentials');
    } catch (error) {
      return host.toolError(error);
    }
  });

  r('list_active_deck_credentials', {
    title: 'List Active Deck Credentials (deprecated)',
    description: 'Deprecated — use get_bound_deck',
    inputSchema: {},
  }, async () => {
    try {
      return boundDeckListHandler('credentials');
    } catch (error) {
      return host.toolError(error);
    }
  });

  r('list_playbooks', {
    title: 'List Playbooks (deprecated)',
    description: 'Deprecated — use get_bound_deck for summaries or get_playbook for full body',
    inputSchema: {},
  }, async () => {
    try {
      return boundDeckListHandler('playbooks');
    } catch (error) {
      return host.toolError(error);
    }
  });

  r('list_collection_services', {
    title: 'List Collection Services (deprecated)',
    description: 'Deprecated — use list_collection',
    inputSchema: {},
  }, async () => {
    try {
      const services = await host.callBackendAPI('/api/services');
      return host.toolResult(services);
    } catch (error) {
      return host.toolError(error);
    }
  });

  r('list_collection_credentials', {
    title: 'List Collection Credentials (deprecated)',
    description: 'Deprecated — use list_collection',
    inputSchema: {},
  }, async () => {
    try {
      const credentials = await host.callBackendAPI('/api/credentials/collection');
      return host.toolResult(credentials);
    } catch (error) {
      return host.toolError(error);
    }
  });

  r('list_collection_playbooks', {
    title: 'List Collection Playbooks (deprecated)',
    description: 'Deprecated — use list_collection',
    inputSchema: {},
  }, async () => {
    try {
      const playbooks = await host.callBackendAPI('/api/playbooks/collection');
      return host.toolResult(playbooks);
    } catch (error) {
      return host.toolError(error);
    }
  });

  const legacyLink = (
    name: string,
    title: string,
    cardType: 'service' | 'credential' | 'playbook',
    idField: 'service_id' | 'credential_id' | 'playbook_id',
  ) => {
    r(name, {
      title,
      description: 'Deprecated — use manage_deck_card',
      inputSchema: {
        [idField]: z.string(),
        position: z.number().optional(),
      },
    }, async (args: Record<string, unknown>) => {
      try {
        const result = await executeManageDeckCard(host, {
          action: 'link',
          card_type: cardType,
          card_id: String(args[idField]),
          position: args.position as number | undefined,
        });
        return host.toolResult({ ...result, [idField]: args[idField] });
      } catch (error) {
        return host.toolError(error);
      }
    });
  };

  const legacyUnlink = (
    name: string,
    title: string,
    cardType: 'service' | 'credential' | 'playbook',
    idField: 'service_id' | 'credential_id' | 'playbook_id',
  ) => {
    r(name, {
      title,
      description: 'Deprecated — use manage_deck_card',
      inputSchema: { [idField]: z.string() },
    }, async (args: Record<string, unknown>) => {
      try {
        const result = await executeManageDeckCard(host, {
          action: 'unlink',
          card_type: cardType,
          card_id: String(args[idField]),
        });
        return host.toolResult({ ...result, [idField]: args[idField] });
      } catch (error) {
        return host.toolError(error);
      }
    });
  };

  legacyLink('add_service_to_bound_deck', 'Add Service To Bound Deck (deprecated)', 'service', 'service_id');
  legacyUnlink('remove_service_from_bound_deck', 'Remove Service From Bound Deck (deprecated)', 'service', 'service_id');
  legacyLink('add_credential_to_bound_deck', 'Add Credential To Bound Deck (deprecated)', 'credential', 'credential_id');
  legacyUnlink('remove_credential_from_bound_deck', 'Remove Credential From Bound Deck (deprecated)', 'credential', 'credential_id');
  legacyLink('add_playbook_to_bound_deck', 'Add Playbook To Bound Deck (deprecated)', 'playbook', 'playbook_id');
  legacyUnlink('remove_playbook_from_bound_deck', 'Remove Playbook From Bound Deck (deprecated)', 'playbook', 'playbook_id');
}

export function listToolNamesForProfile(profile: McpToolProfile): string[] {
  const names: string[] = [];
  const collector: RegisterToolFn = (name) => {
    names.push(name);
  };
  const stubHost = {
    registerTool: collector,
    profile,
    getSessionId: () => 'stub',
    getMode: () => 'normal' as const,
    refreshRuntimeSession: async () => ({ mode: 'normal' as const, deckId: 'deck' }),
    getAgentHeaders: () => ({}),
    getBoundDeckId: async () => 'deck',
    callBackendAPI: async () => ({}),
    fetchDeck: async () => ({ id: 'deck', name: 'stub' }),
    buildBindingPayload: async () => ({}),
    registerLiveDisplay: async () => {},
    syncWorkspaceOnBind: async () => null,
    sessionBinding: {
      getBinding: () => ({}),
      setWorkspace: () => {},
      setDeckId: () => {},
      setTrustedSession: () => {},
      isLaunchSession: () => false,
      hasSessionDeckOverride: () => false,
    },
    badgeBySession: new Map(),
    backendUrl: 'http://127.0.0.1:1',
    toolResult: (data: unknown) => ({ content: [{ type: 'text' as const, text: String(data) }] }),
    toolError: (error: unknown) => ({ content: [{ type: 'text' as const, text: String(error) }] }),
  };
  registerMcpTools(stubHost);
  return names;
}
