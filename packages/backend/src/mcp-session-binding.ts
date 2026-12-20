import path from 'node:path';
import {
  AGENT_DECK_AGENT_CLIENT,
  AGENT_DECK_CLIENT_HEADER,
  AGENT_DECK_CORRELATION_HEADER,
  AGENT_DECK_SESSION_HEADER,
  AGENT_DECK_WORKER_PROFILE_HEADER,
  AGENT_DECK_WORKSPACE_HEADER,
  normalizeCorrelationId,
  normalizeHostSessionId,
  normalizePlaybookPin,
  type BindingActiveSource,
  type PlaybookPin,
} from '@agent-deck/shared';
import type { RunClient, RunToolsProfile } from './agent-run';
import type { ClientPrincipal } from './auth/client-grants';
import type { UnassignedDefaultDeckIssue } from './mcp-unassigned';

export type DeckBindingSource =
  | 'session_override'
  | 'env'
  | 'launch';

export type SessionBindingSnapshot = {
  workspaceRoot?: string;
  deckId?: string;
  runtimeSessionId?: string;
  mode?: 'normal' | 'agent-admin';
  deckSource?: DeckBindingSource;
  /**
   * Opaque run-correlation id (NOT-304). Observability metadata only —
   * reported in the snapshot and forwarded to the backend for usage
   * recording; never consulted for deck, workspace, mode, or auth.
   */
  correlationId?: string;
  /**
   * Pinned playbook version (NOT-537). Changes only what `get_playbook`
   * and the playbook summaries show for the pinned playbook id; never
   * consulted for deck, workspace, mode, or auth.
   */
  playbookPin?: PlaybookPin;
};

/** Remote-grant scope held per MCP session (NOT-318). */
export type GrantSessionScope = {
  grantId: string;
  label: string;
  /** NOT-1268/1284: 'runner' for scoped run grants, 'agent' for legacy grants. */
  grantKind?: string;
  defaultDeck: string;
  allowedDecks: string[];
  /** NOT-1268 runner binding; absent on legacy agent-grant sessions. */
  runId?: string;
  workspaceRoot?: string;
  profile?: RunToolsProfile;
  allowedTools?: string[] | null;
};

/**
 * NOT-669: worker identity bound to one MCP session. The session presented
 * the run's unguessable worker token, so it is that run's worker and every
 * MCP tool call is enforced against the run's effective profile.
 */
export type WorkerSessionIdentity = {
  runId: string;
  profile: RunToolsProfile;
  client: RunClient;
  /**
   * NOT-669 repair round 3: the run record's resolved meta.json path, as the
   * token lookup found it. Server-side denials are recorded here — never
   * reconstructed from the run id, which would miss custom-`--log` runs
   * whose records live outside the runs root.
   */
  metaPath: string;
};

/** NOT-959: deck + normalized workspace an explicit launch deck header bound. */
export type HeaderRebind = { deckId: string; workspaceRoot: string | undefined };

/** Per-MCP-session workspace + trusted runtime session. */
export class McpSessionBindingStore {
  private workspaceBySession = new Map<string, string>();
  private deckIdBySession = new Map<string, string>();
  private runtimeSessionByMcp = new Map<string, string>();
  private modeByMcp = new Map<string, 'normal' | 'agent-admin'>();
  /**
   * Opaque run-correlation id per MCP session (NOT-304). Adopt-once: the
   * first valid value seen at launch sticks for the session lifetime, so a
   * later header change can never move usage attribution or authority.
   */
  private correlationByMcp = new Map<string, string>();
  /**
   * Host-side session id per MCP session (NOT-513). Adopt-once like the
   * correlation id: the first valid value seen sticks for the session
   * lifetime. Display-routing metadata only — never consulted for deck,
   * workspace, mode, or auth.
   */
  private hostSessionByMcp = new Map<string, string>();
  /**
   * Pinned playbook version per MCP session (NOT-537). Adopt-once like
   * the correlation id: the first valid `<playbookId>=<versionId>` value
   * sticks for the session lifetime. Lives only in this memory store —
   * nothing is persisted, so a restart drops every pin.
   */
  private pinByMcp = new Map<string, PlaybookPin>();
  /**
   * Launch-bound execution workspace per MCP session (NOT-539): the host
   * folder the launcher named (workspace header or host env) when it
   * authenticated a launch session. Adopt-once and never moved by
   * `bind_workspace`, so the agent cannot choose where `start_run` executes.
   * `null` records a launch that named no workspace (frozen absence).
   */
  private executionWorkspaceByMcp = new Map<string, string | null>();
  /** MCP session ids authenticated via launch-selected deck (NOT-105). */
  private launchByMcp = new Set<string>();
  /** MCP session ids authenticated via remote bearer grant (NOT-318). */
  private grantByMcp = new Map<string, GrantSessionScope>();
  /** MCP sessions with no deck header — explain-only, no deck access (NOT-50). */
  private unassignedByMcp = new Set<string>();
  /**
   * Launch sessions whose deck came from the folder assignment instead of
   * the deck header (NOT-562). A subset of `launchByMcp`: the only
   * difference is follow-up auth, which re-validates through the same
   * launch refresh without requiring a deck header the pure-MCP host
   * never sends.
   */
  private useManifestByMcp = new Set<string>();
  /**
   * NOT-597: sessions bound by human-approved deck assignment (from an
   * unassigned session, without a launch deck header). Follow-up auth
   * refreshes the runtime lease without requiring a deck header the
   * headerless host never sends — like a use-manifest session, but
   * session-held rather than file-held (session scope writes nothing).
   */
  private assignmentByMcp = new Set<string>();
  /**
   * NOT-600: launch sessions whose deck came from the user default deck
   * (`$AGENT_DECK_HOME/default-deck.json`) instead of the deck header or
   * the folder assignment. A subset of `launchByMcp`: like a use-manifest
   * session, follow-up auth re-validates through the launch refresh
   * without requiring a deck header the headerless host never sends.
   */
  private defaultDeckByMcp = new Set<string>();
  /**
   * NOT-604: saved `deckName` from a folder assignment that named a deleted
   * deck, held per unassigned session so the explain-only reply can name
   * the missing deck. Set only after the bind fails with no usable
   * default; cleared on any bind, promotion, or session teardown.
   */
  private missingDeckNameByMcp = new Map<string, string>();
  /**
   * NOT-606: why the user default deck did not apply to an unassigned
   * session (saved deck deleted, or `default-deck.json` unreadable), held
   * per unassigned session so the explain-only reply can name it. Set only
   * after `markUnassigned`; cleared on any bind, promotion, or teardown.
   */
  private defaultDeckIssueByMcp = new Map<string, UnassignedDefaultDeckIssue>();
  /**
   * NOT-634: launch sessions bound by recovering an approved session deck
   * for a pre-restart MCP session id. Like a use-manifest session, follow-up
   * auth re-validates through the launch refresh without a deck header.
   */
  private sessionOverrideRecoveryByMcp = new Set<string>();
  /**
   * NOT-634: sessions currently on their approved "This session only" deck
   * (from the backend runtime-session refresh, or set at recovery). Drives
   * `active_source: "session"`; never consulted for deck, mode, or auth.
   */
  private approvedSessionOverrideByMcp = new Set<string>();
  /**
   * NOT-669: worker identity per MCP session. Adopt-once like the
   * correlation id: the first verified identity sticks for the session
   * lifetime, so it can never be dropped by omitting the header, replaced
   * by another token, or bypassed by reconnecting — a reconnect mints a
   * fresh session that must present its own valid token.
   */
  private workerByMcp = new Map<string, WorkerSessionIdentity>();
  /**
   * NOT-959: the deck (and workspace) an explicit launch deck header bound
   * this session to. Only these sessions can be rebuilt from their own
   * request headers after an idle expiry, so only they may take the short
   * unpulsed idle TTL — and only while the live binding still equals it.
   */
  private headerRebindByMcp = new Map<string, HeaderRebind>();
  private readonly defaultWorkspace?: string;
  private readonly defaultDeckId?: string;

  constructor(env: { workspace?: string; deckId?: string } = {}) {
    this.defaultWorkspace = env.workspace?.trim() || undefined;
    this.defaultDeckId = env.deckId?.trim() || undefined;
  }

  setTrustedSession(
    mcpSessionId: string,
    input: {
      runtimeSessionId: string;
      deckId: string;
      workspaceRoot?: string;
      mode?: 'normal' | 'agent-admin';
    },
  ): void {
    // Do NOT clear launchByMcp — bind_workspace re-calls setTrustedSession.
    this.runtimeSessionByMcp.set(mcpSessionId, input.runtimeSessionId);
    this.deckIdBySession.set(mcpSessionId, input.deckId);
    this.modeByMcp.set(mcpSessionId, input.mode ?? 'normal');
    if (input.workspaceRoot) {
      this.workspaceBySession.set(mcpSessionId, path.resolve(input.workspaceRoot.trim()));
    }
  }

  setLaunchSession(
    mcpSessionId: string,
    input: {
      runtimeSessionId: string;
      deckId: string;
      workspaceRoot?: string;
      mode?: 'normal' | 'agent-admin';
    },
  ): void {
    this.unassignedByMcp.delete(mcpSessionId);
    this.missingDeckNameByMcp.delete(mcpSessionId);
    this.defaultDeckIssueByMcp.delete(mcpSessionId);
    this.setTrustedSession(mcpSessionId, input);
    this.launchByMcp.add(mcpSessionId);
  }

  isLaunchSession(mcpSessionId: string): boolean {
    return this.launchByMcp.has(mcpSessionId);
  }

  /**
   * NOT-562: record that a launch session's deck came from the folder
   * assignment (`.agent-deck/use.json`) rather than the deck header. Called
   * only after the bind succeeds, so the marker implies `launchByMcp`.
   */
  markUseManifestSession(mcpSessionId: string): void {
    this.useManifestByMcp.add(mcpSessionId);
  }

  isUseManifestSession(mcpSessionId: string): boolean {
    return this.useManifestByMcp.has(mcpSessionId);
  }

  /**
   * NOT-600: record that a launch session's deck came from the user
   * default deck rather than the deck header or folder assignment. Called
   * only after the bind succeeds, so the marker implies `launchByMcp`.
   */
  markDefaultDeckSession(mcpSessionId: string): void {
    this.defaultDeckByMcp.add(mcpSessionId);
  }

  isDefaultDeckSession(mcpSessionId: string): boolean {
    return this.defaultDeckByMcp.has(mcpSessionId);
  }

  /**
   * NOT-634: record that a launch session was bound by recovering the
   * approved session deck of a pre-restart MCP session id. Called only
   * after the bind succeeds, so the marker implies `launchByMcp`.
   */
  markSessionOverrideRecovery(mcpSessionId: string): void {
    this.sessionOverrideRecoveryByMcp.add(mcpSessionId);
    this.approvedSessionOverrideByMcp.add(mcpSessionId);
  }

  isSessionOverrideRecovery(mcpSessionId: string): boolean {
    return this.sessionOverrideRecoveryByMcp.has(mcpSessionId);
  }

  /** NOT-634: track whether the session sits on its approved session deck. */
  setApprovedSessionOverride(mcpSessionId: string, active: boolean): void {
    if (active) {
      this.approvedSessionOverrideByMcp.add(mcpSessionId);
    } else {
      this.approvedSessionOverrideByMcp.delete(mcpSessionId);
    }
  }

  hasApprovedSessionOverride(mcpSessionId: string): boolean {
    return this.approvedSessionOverrideByMcp.has(mcpSessionId);
  }

  /**
   * Freeze the launch-bound execution workspace (NOT-539). Only launch
   * sessions — not remote-grant or unassigned ones — carry one. The first
   * call decides for the session lifetime, recording absence as firmly as a
   * path: a session launched without workspace metadata never acquires one.
   * Returns the stored value.
   */
  freezeExecutionWorkspace(mcpSessionId: string, workspaceRoot: string | undefined): string | undefined {
    if (this.executionWorkspaceByMcp.has(mcpSessionId)) {
      return this.executionWorkspaceByMcp.get(mcpSessionId) ?? undefined;
    }
    if (!this.launchByMcp.has(mcpSessionId) || this.grantByMcp.has(mcpSessionId)) {
      return undefined;
    }
    const trimmed = workspaceRoot?.trim();
    const resolved = trimmed && path.isAbsolute(trimmed) ? path.resolve(trimmed) : null;
    this.executionWorkspaceByMcp.set(mcpSessionId, resolved);
    return resolved ?? undefined;
  }

  getExecutionWorkspace(mcpSessionId: string): string | undefined {
    return this.executionWorkspaceByMcp.get(mcpSessionId) ?? undefined;
  }

  /**
   * NOT-318: bind an MCP session to an authenticated remote grant. The
   * grant scope travels with the session so every follow-up revalidates
   * against the same allowlist; the deck header can never widen it.
   */
  setGrantSession(
    mcpSessionId: string,
    input: {
      grantId: string;
      label: string;
      grantKind?: string | null;
      defaultDeck: string;
      allowedDecks: string[];
      runtimeSessionId: string;
      deckId: string;
      workspaceRoot?: string;
      mode?: 'normal' | 'agent-admin';
      /** NOT-1268 runner binding (runner grants only). */
      runId?: string | null;
      profile?: RunToolsProfile | null;
      allowedTools?: string[] | null;
    },
  ): void {
    this.unassignedByMcp.delete(mcpSessionId);
    this.missingDeckNameByMcp.delete(mcpSessionId);
    this.defaultDeckIssueByMcp.delete(mcpSessionId);
    this.setTrustedSession(mcpSessionId, input);
    this.grantByMcp.set(mcpSessionId, {
      grantId: input.grantId,
      label: input.label,
      ...(input.grantKind ? { grantKind: input.grantKind } : {}),
      defaultDeck: input.defaultDeck,
      allowedDecks: [...input.allowedDecks],
      ...(input.runId ? { runId: input.runId } : {}),
      ...(input.runId && input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
      ...(input.profile ? { profile: input.profile } : {}),
      ...(input.allowedTools ? { allowedTools: [...input.allowedTools] } : {}),
    });
  }

  isGrantSession(mcpSessionId: string): boolean {
    return this.grantByMcp.has(mcpSessionId);
  }

  getGrantScope(mcpSessionId: string): GrantSessionScope | undefined {
    const scope = this.grantByMcp.get(mcpSessionId);
    return scope
      ? {
          ...scope,
          allowedDecks: [...scope.allowedDecks],
          ...(scope.allowedTools ? { allowedTools: [...scope.allowedTools] } : {}),
        }
      : undefined;
  }

  /**
   * NOT-318: the unified authorization principal. Loopback launcher
   * sessions resolve to `local` (unconstrained); remote bearer sessions
   * resolve to their grant (constrained by the allowlist). Both flow
   * through the same deck-scope check downstream.
   */
  resolveClientPrincipal(mcpSessionId: string): ClientPrincipal {
    const scope = this.grantByMcp.get(mcpSessionId);
    if (scope) {
      return {
        kind: 'grant',
        grantId: scope.grantId,
        grantKind: scope.grantKind ?? 'agent',
        label: scope.label,
        defaultDeck: scope.defaultDeck,
        allowedDecks: [...scope.allowedDecks],
        runId: scope.runId ?? null,
        workspaceRoot: scope.workspaceRoot ?? null,
        profile: scope.profile ?? null,
        allowedTools: scope.allowedTools ? [...scope.allowedTools] : null,
      };
    }
    return { kind: 'local' };
  }

  markUnassigned(mcpSessionId: string): void {
    this.launchByMcp.delete(mcpSessionId);
    this.runtimeSessionByMcp.delete(mcpSessionId);
    this.deckIdBySession.delete(mcpSessionId);
    this.modeByMcp.delete(mcpSessionId);
    this.correlationByMcp.delete(mcpSessionId);
    this.pinByMcp.delete(mcpSessionId);
    this.workerByMcp.delete(mcpSessionId);
    this.executionWorkspaceByMcp.delete(mcpSessionId);
    this.assignmentByMcp.delete(mcpSessionId);
    this.missingDeckNameByMcp.delete(mcpSessionId);
    this.defaultDeckIssueByMcp.delete(mcpSessionId);
    this.sessionOverrideRecoveryByMcp.delete(mcpSessionId);
    this.approvedSessionOverrideByMcp.delete(mcpSessionId);
    this.unassignedByMcp.add(mcpSessionId);
  }

  /**
   * NOT-604: record the saved `deckName` of a folder assignment that named
   * a deleted deck, so the explain-only reply can name it. Called only
   * after `markUnassigned`, when no usable default deck bound the session.
   * Blank names are dropped, never stored.
   */
  setUnassignedMissingDeckName(mcpSessionId: string, deckName: string | undefined): void {
    const trimmed = deckName?.trim();
    if (!trimmed) {
      this.missingDeckNameByMcp.delete(mcpSessionId);
      return;
    }
    this.missingDeckNameByMcp.set(mcpSessionId, trimmed);
  }

  getUnassignedMissingDeckName(mcpSessionId: string): string | undefined {
    return this.missingDeckNameByMcp.get(mcpSessionId);
  }

  /**
   * NOT-606: record why the user default deck did not apply to an
   * unassigned session, so the explain-only reply can name it. Called only
   * after `markUnassigned`. An undefined issue clears any previous one.
   */
  setUnassignedDefaultDeckIssue(
    mcpSessionId: string,
    issue: UnassignedDefaultDeckIssue | undefined,
  ): void {
    if (!issue) {
      this.defaultDeckIssueByMcp.delete(mcpSessionId);
      return;
    }
    this.defaultDeckIssueByMcp.set(mcpSessionId, issue);
  }

  getUnassignedDefaultDeckIssue(mcpSessionId: string): UnassignedDefaultDeckIssue | undefined {
    return this.defaultDeckIssueByMcp.get(mcpSessionId);
  }

  /**
   * NOT-597: promote an unassigned session to a human-approved assignment.
   * Clears the unassigned flag (a late deck header must still never
   * promote — only this approval path does) and records the trusted
   * binding. Marks the session as an assignment session so follow-up
   * auth refreshes without a deck header.
   */
  promoteUnassignedToAssignment(
    mcpSessionId: string,
    input: {
      runtimeSessionId: string;
      deckId: string;
      workspaceRoot: string;
      mode?: 'normal' | 'agent-admin';
    },
  ): void {
    this.unassignedByMcp.delete(mcpSessionId);
    this.missingDeckNameByMcp.delete(mcpSessionId);
    this.defaultDeckIssueByMcp.delete(mcpSessionId);
    this.setTrustedSession(mcpSessionId, input);
    this.assignmentByMcp.add(mcpSessionId);
  }

  isAssignmentSession(mcpSessionId: string): boolean {
    return this.assignmentByMcp.has(mcpSessionId);
  }

  /**
   * Adopt the session's run-correlation id (NOT-304). First valid value
   * wins; later values — valid or not — are ignored so correlation can
   * never steer an established session. Invalid input is dropped, never
   * coerced. Returns the stored value (or undefined when nothing stuck).
   */
  setCorrelationId(mcpSessionId: string, raw: unknown): string | undefined {
    const existing = this.correlationByMcp.get(mcpSessionId);
    if (existing) {
      return existing;
    }
    const normalized = normalizeCorrelationId(raw);
    if (normalized) {
      this.correlationByMcp.set(mcpSessionId, normalized);
      return normalized;
    }
    return undefined;
  }

  getCorrelationId(mcpSessionId: string): string | undefined {
    return this.correlationByMcp.get(mcpSessionId);
  }

  /**
   * Adopt the session's host-side session id (NOT-513). First valid value
   * wins; later values — valid or not — are ignored, and invalid input is
   * dropped, never coerced. Returns the stored value (or undefined when
   * nothing stuck).
   */
  setHostSessionId(mcpSessionId: string, raw: unknown): string | undefined {
    const existing = this.hostSessionByMcp.get(mcpSessionId);
    if (existing) {
      return existing;
    }
    const normalized = normalizeHostSessionId(raw);
    if (normalized) {
      this.hostSessionByMcp.set(mcpSessionId, normalized);
      return normalized;
    }
    return undefined;
  }

  getHostSessionId(mcpSessionId: string): string | undefined {
    return this.hostSessionByMcp.get(mcpSessionId);
  }

  /**
   * Adopt the session's pinned playbook version (NOT-537). First valid
   * value wins; later values — valid or not — are ignored so a pin can
   * never steer an established session. Invalid input is dropped, never
   * coerced. Returns the stored value (or undefined when nothing stuck).
   */
  setPlaybookPin(mcpSessionId: string, raw: unknown): PlaybookPin | undefined {
    const existing = this.pinByMcp.get(mcpSessionId);
    if (existing) {
      return existing;
    }
    const normalized = normalizePlaybookPin(raw);
    if (normalized) {
      this.pinByMcp.set(mcpSessionId, normalized);
      return normalized;
    }
    return undefined;
  }

  getPlaybookPin(mcpSessionId: string): PlaybookPin | undefined {
    return this.pinByMcp.get(mcpSessionId);
  }

  /**
   * NOT-669: adopt a verified worker identity. First identity wins; later
   * calls — same or different — are ignored so the identity bound at
   * session start can never be dropped or replaced. Returns the stored
   * identity.
   */
  setWorkerSession(mcpSessionId: string, identity: WorkerSessionIdentity): WorkerSessionIdentity {
    const existing = this.workerByMcp.get(mcpSessionId);
    if (existing) {
      return existing;
    }
    const stored = { ...identity };
    this.workerByMcp.set(mcpSessionId, stored);
    return stored;
  }

  /** NOT-669: the worker identity bound to this session, if it is a worker session. */
  getWorkerSession(mcpSessionId: string): WorkerSessionIdentity | undefined {
    const identity = this.workerByMcp.get(mcpSessionId);
    return identity ? { ...identity } : undefined;
  }

  /**
   * NOT-959: snapshot the binding a launch just established from an explicit
   * deck header (callers never use this for a folder pin, user default,
   * grant, or recovered session deck). Recorded from the live binding, so it
   * is exactly what the same headers rebuild. Returns the snapshot, or
   * `undefined` when the session is not a bound launch session.
   */
  captureHeaderRebind(mcpSessionId: string): HeaderRebind | undefined {
    const deckId = this.deckIdBySession.get(mcpSessionId);
    if (!deckId || !this.launchByMcp.has(mcpSessionId)) {
      return undefined;
    }
    const record = { deckId, workspaceRoot: this.workspaceBySession.get(mcpSessionId) };
    this.headerRebindByMcp.set(mcpSessionId, record);
    return { ...record };
  }

  /**
   * NOT-959: the header binding a later request with the same headers would
   * rebuild — returned only while the live binding still equals it (no
   * session-only switch, no `bind_workspace` to another folder, no approved
   * session deck, normal mode, not a grant or unassigned session).
   * `undefined` means the session's binding cannot be re-established from
   * headers, so it must never take the short idle TTL.
   */
  getMatchingHeaderRebind(mcpSessionId: string): HeaderRebind | undefined {
    const record = this.headerRebindByMcp.get(mcpSessionId);
    if (!record) {
      return undefined;
    }
    if (
      !this.launchByMcp.has(mcpSessionId) ||
      this.grantByMcp.has(mcpSessionId) ||
      this.unassignedByMcp.has(mcpSessionId) ||
      this.useManifestByMcp.has(mcpSessionId) ||
      this.defaultDeckByMcp.has(mcpSessionId) ||
      this.sessionOverrideRecoveryByMcp.has(mcpSessionId) ||
      this.approvedSessionOverrideByMcp.has(mcpSessionId)
    ) {
      return undefined;
    }
    if ((this.modeByMcp.get(mcpSessionId) ?? 'normal') !== 'normal') {
      return undefined;
    }
    if (this.deckIdBySession.get(mcpSessionId) !== record.deckId) {
      return undefined;
    }
    if (this.workspaceBySession.get(mcpSessionId) !== record.workspaceRoot) {
      return undefined;
    }
    return { ...record };
  }

  isUnassigned(mcpSessionId: string): boolean {
    return this.unassignedByMcp.has(mcpSessionId);
  }

  setWorkspace(sessionId: string, workspaceRoot: string): void {
    this.workspaceBySession.set(sessionId, path.resolve(workspaceRoot.trim()));
  }

  setDeckId(sessionId: string, deckId: string): void {
    this.deckIdBySession.set(sessionId, deckId);
  }

  clearDeckId(sessionId: string): void {
    this.deckIdBySession.delete(sessionId);
  }

  clearSession(sessionId: string): void {
    this.workspaceBySession.delete(sessionId);
    this.deckIdBySession.delete(sessionId);
    this.runtimeSessionByMcp.delete(sessionId);
    this.modeByMcp.delete(sessionId);
    this.correlationByMcp.delete(sessionId);
    this.hostSessionByMcp.delete(sessionId);
    this.pinByMcp.delete(sessionId);
    this.workerByMcp.delete(sessionId);
    this.executionWorkspaceByMcp.delete(sessionId);
    this.launchByMcp.delete(sessionId);
    this.grantByMcp.delete(sessionId);
    this.unassignedByMcp.delete(sessionId);
    this.useManifestByMcp.delete(sessionId);
    this.assignmentByMcp.delete(sessionId);
    this.defaultDeckByMcp.delete(sessionId);
    this.missingDeckNameByMcp.delete(sessionId);
    this.defaultDeckIssueByMcp.delete(sessionId);
    this.sessionOverrideRecoveryByMcp.delete(sessionId);
    this.approvedSessionOverrideByMcp.delete(sessionId);
    this.headerRebindByMcp.delete(sessionId);
  }

  getWorkspace(sessionId: string): string | undefined {
    return this.workspaceBySession.get(sessionId) ?? this.defaultWorkspace;
  }

  getDeckOverride(sessionId: string): string | undefined {
    return this.deckIdBySession.get(sessionId) ?? this.defaultDeckId;
  }

  getRuntimeSessionId(sessionId: string): string | undefined {
    return this.runtimeSessionByMcp.get(sessionId);
  }

  setSessionMode(mcpSessionId: string, mode: 'normal' | 'agent-admin'): void {
    if (this.modeByMcp.has(mcpSessionId)) {
      this.modeByMcp.set(mcpSessionId, mode);
    }
  }

  getMode(sessionId: string): 'normal' | 'agent-admin' | undefined {
    return this.modeByMcp.get(sessionId);
  }

  hasSessionDeckOverride(sessionId: string): boolean {
    return this.deckIdBySession.has(sessionId);
  }

  getBinding(sessionId: string): SessionBindingSnapshot {
    const sessionDeck = this.deckIdBySession.get(sessionId);
    const deckId = sessionDeck ?? this.defaultDeckId;
    const runtimeSessionId = this.runtimeSessionByMcp.get(sessionId);
    const isLaunch = this.launchByMcp.has(sessionId);
    return {
      workspaceRoot: this.getWorkspace(sessionId),
      deckId,
      runtimeSessionId,
      correlationId: this.correlationByMcp.get(sessionId),
      playbookPin: this.pinByMcp.get(sessionId),
      mode: this.modeByMcp.get(sessionId),
      // Every authenticated MCP session is a launch session (NOT-105/108).
      // Non-launch paths are env defaults or explicit session overrides (tests / skip-header).
      deckSource: isLaunch
        ? 'launch'
        : sessionDeck
          ? 'session_override'
          : this.defaultDeckId
            ? 'env'
            : undefined,
    };
  }

  getAgentHeaders(sessionId: string): Record<string, string> {
    const headers: Record<string, string> = {
      [AGENT_DECK_CLIENT_HEADER]: AGENT_DECK_AGENT_CLIENT,
      Accept: 'application/json',
    };

    const workspace = this.getWorkspace(sessionId);
    if (workspace) {
      headers[AGENT_DECK_WORKSPACE_HEADER] = workspace;
    }

    const runtimeSessionId = this.getRuntimeSessionId(sessionId);
    if (runtimeSessionId) {
      headers[AGENT_DECK_SESSION_HEADER] = runtimeSessionId;
    }

    // Forward the opaque correlation id so backend usage recording can
    // attribute events to this launch. It carries no authority — the
    // backend never reads it for deck, workspace, mode, or auth.
    const correlationId = this.getCorrelationId(sessionId);
    if (correlationId) {
      headers[AGENT_DECK_CORRELATION_HEADER] = correlationId;
    }

    // Worker identity marker for daemon-side execution routes
    // (`run_with_credentials`): derived from the server-side worker session,
    // never from agent input. Leaders (no worker session) send no marker.
    const worker = this.getWorkerSession(sessionId);
    if (worker && (worker.profile === 'readonly' || worker.profile === 'edit')) {
      headers[AGENT_DECK_WORKER_PROFILE_HEADER] = worker.profile;
    }

    return headers;
  }
}

/**
 * Resolve the NOT-211 active source reported by `get_session_binding` (and
 * `get_session_context`).
 *
 * The saved workspace default (`.agent-deck/use.json` assignment) wins the
 * comparison, and the comparison is by deck id — never by display name, which
 * goes stale after a rename: when a default exists, the source is `session`
 * only if the active deck id differs from it, otherwise `workspace`, so an
 * active deck that equals the default never implies an override. A
 * launch-selected deck with no assignment file reports `launch` with the
 * missing default left explicit. A session bound from the user default deck
 * (NOT-600) reports `default-deck`. Without any saved default, a bound active
 * deck is session-held (`session`).
 *
 * NOT-634: a session on its approved "This session only" deck reports
 * `session` — even when it first bound from the user default deck, and
 * after a restart recovered that deck, and even when the approved deck
 * happens to equal the workspace pin (the session approval is the source).
 */
export function resolveBindingActiveSource(input: {
  isLaunchSession: boolean;
  activeDeckId?: string | null;
  workspaceDefaultDeckId?: string | null;
  /** NOT-600: the session bound from `$AGENT_DECK_HOME/default-deck.json`. */
  isDefaultDeckSession?: boolean;
  /** NOT-634: the session sits on its approved session-scope switch deck. */
  hasApprovedSessionOverride?: boolean;
}): BindingActiveSource {
  if (input.hasApprovedSessionOverride && input.activeDeckId) {
    return 'session';
  }
  if (input.isDefaultDeckSession) {
    return 'default-deck';
  }
  if (input.workspaceDefaultDeckId) {
    if (input.activeDeckId && input.activeDeckId !== input.workspaceDefaultDeckId) {
      return 'session';
    }
    return 'workspace';
  }
  if (input.isLaunchSession) {
    return 'launch';
  }
  return input.activeDeckId ? 'session' : 'workspace';
}

export function resolveDeckBindingSource(binding: SessionBindingSnapshot): DeckBindingSource {
  if (binding.deckSource === 'launch') {
    return 'launch';
  }
  return binding.deckSource === 'env' ? 'env' : 'session_override';
}
