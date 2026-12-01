import { randomBytes } from 'node:crypto';
import path from 'node:path';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  DeckSwitchResolveBodySchema,
  type RuntimeSession,
  countDeckCards,
} from '@agent-deck/shared';
import {
  AGENT_DECK_DASHBOARD_COOKIE,
  AGENT_DECK_SESSION_HEADER,
  AGENT_DECK_WORKER_PROFILE_HEADER,
  AGENT_DECK_WORKSPACE_HEADER,
  CREDENTIAL_RUN_TIMEOUT_SEC_DEFAULT,
  CredentialRunResolveBodySchema,
  DASHBOARD_NONCE_TTL_MS,
  DASHBOARD_COOKIE_MAX_AGE_MS,
  RunWithCredentialsRequestSchema,
  validateCredentialRunEnvAlias,
} from '@agent-deck/shared';

import { resolveDeckRef } from '../lib/deck-resolve';
import type { ClientGrantStore } from '../auth/client-grants';
import { refreshLiveDisplayAfterDeckSwitch } from '../scope/display';
import type { LiveDisplayRegistry } from '../scope/live-display-registry';
import { parseBearerToken } from '../lib/http-auth';
import {
  credentialRunApprovalPath,
  credentialRunApprovalUrl,
  credentialRunPendingMessage,
  deckSwitchApprovalPath,
  deckSwitchApprovalUrl,
  deckSwitchPendingMessage,
} from '../lib/deck-switch-approval-url';
import { executeCredentialRun, resolveCredentialRunCwd } from '../credential-runs/executor';
import {
  requireTrustedWriterBearer,
  sendTrustedAuthError,
  TrustedAuthError,
} from '../trusted-session/auth';
import { isDashboardAuthenticated, parseDashboardCookie } from '../lib/dashboard-auth';
import { canonicalCredentialRunBinding, type TrustedSessionStore } from '../trusted-session/store';
import { readAdminSecretFromEnvOrFile, verifyAdminSecret } from '../trusted-session/admin-secret';
import type { OwnerAuthProvider } from '../auth/owner-auth';
import { auditDeckTarget, type AuditActor } from '../audit/store';
import {
  HOSTED_DASHBOARD_ABSOLUTE_MS,
  HOSTED_DASHBOARD_IDLE_MS,
} from '../auth/hosted-mode';

const GRANT_REQUIRED_MESSAGE = 'No deck selected for this connection';

/** Caller must own the runtime session (session header matches body id). */
function requireRuntimeSessionOwnership(request: FastifyRequest, runtimeSessionId: string): void {
  const header = request.headers[AGENT_DECK_SESSION_HEADER];
  const sessionHeader = typeof header === 'string' ? header.trim() : '';
  if (!sessionHeader || sessionHeader !== runtimeSessionId.trim()) {
    throw new TrustedAuthError('GRANT_REQUIRED', 'Runtime session ownership required');
  }
}

function resolveRuntimeSessionFromHeader(
  request: FastifyRequest,
  store: TrustedSessionStore,
): RuntimeSession {
  const sessionHeader = request.headers[AGENT_DECK_SESSION_HEADER];
  const sessionId = typeof sessionHeader === 'string' ? sessionHeader.trim() : '';
  if (!sessionId) {
    throw new TrustedAuthError('GRANT_REQUIRED', GRANT_REQUIRED_MESSAGE);
  }
  const row = store.getRuntimeSessionRow(sessionId);
  if (!row || row.revoked_at) {
    throw new TrustedAuthError('SESSION_REVOKED', 'Session was revoked');
  }
  if (Date.parse(row.expires_at) <= Date.now()) {
    throw new TrustedAuthError('SESSION_INVALID', 'Runtime session absent or expired');
  }
  const session = store.touchRuntimeSession(sessionId);
  if (!session) {
    throw new TrustedAuthError('SESSION_INVALID', 'Runtime session absent or expired');
  }
  return session;
}

/**
 * NOT-318: grant-allowlist gate shared by the deck-switch creation,
 * approval-commit, and bind-workspace deck-change paths.
 *
 * No grant on the session (loopback launcher, tests without a grant
 * store) means unconstrained — exactly today's behavior. A session bound
 * to a live grant may only name decks inside the grant allowlist; a
 * missing, revoked, or expired grant fails closed with GRANT_REQUIRED.
 * The helper never throws for unconstrained sessions.
 */
function grantStoreOf(fastify: FastifyInstance): ClientGrantStore | null {
  return (fastify as unknown as { grantStore?: ClientGrantStore }).grantStore ?? null;
}

function requireGrantDeckScope(
  fastify: FastifyInstance,
  runtimeSessionId: string,
  deckId: string,
): void {
  const grants = grantStoreOf(fastify);
  if (!grants) {
    return;
  }
  const row = fastify.trustedSessionStore.getRuntimeSessionRow(runtimeSessionId);
  const grantId = row?.grant_id;
  if (!grantId) {
    return;
  }
  const grant = grants.getGrant(grantId);
  if (!grant || grant.revokedAt || (grant.expiresAt && Date.parse(grant.expiresAt) <= Date.now())) {
    throw new TrustedAuthError('GRANT_REQUIRED', 'Grant expired or revoked');
  }
  if (!grant.allowedDecks.includes(deckId)) {
    fastify.auditStore?.append({
      actor: grantId as AuditActor,
      event: 'deck.selection_denied',
      targetId: auditDeckTarget(deckId),
      outcome: 'denied',
      reasonCode: 'resource_out_of_scope',
    });
    throw new TrustedAuthError(
      'RESOURCE_OUT_OF_SCOPE',
      "Deck is outside this grant's allowed decks",
    );
  }
}

/**
 * Duplicate target-env detection for one credential-run call. Every listed
 * credential lands under exactly one child env name (its explicit alias
 * targets, else its own envName); when two *different* ids map to the same
 * name the request is ambiguous — default assignment would resolve
 * first-wins and silently drop a secret — so it must be rejected before any
 * approval is opened or consumed. The same id listed twice is harmless (one
 * resolution) and ignored. Reads credential metadata only, never secrets.
 */
async function findDuplicateCredentialRunTarget(
  getCredential: (id: string) => Promise<{ envName: string } | null>,
  credentialIds: string[],
  env?: Record<string, string>,
): Promise<string | null> {
  const seen = new Map<string, string>();
  for (const [target, id] of Object.entries(env ?? {})) {
    seen.set(target, id);
  }
  const aliased = new Set(Object.values(env ?? {}));
  const processed = new Set<string>();
  for (const id of credentialIds) {
    if (processed.has(id)) {
      continue;
    }
    processed.add(id);
    if (aliased.has(id)) {
      continue;
    }
    const credential = await getCredential(id);
    if (!credential) {
      continue;
    }
    const prior = seen.get(credential.envName);
    if (prior !== undefined && prior !== id) {
      return credential.envName;
    }
    seen.set(credential.envName, id);
  }
  return null;
}

export async function registerTrustedSessionRoutes(fastify: FastifyInstance) {
  const store = fastify.trustedSessionStore;

  fastify.get('/runtime-session', async (request, reply) => {
    try {
      const sessionHeader = request.headers[AGENT_DECK_SESSION_HEADER];
      const sessionId = typeof sessionHeader === 'string' ? sessionHeader.trim() : '';
      if (!sessionId) {
        throw new TrustedAuthError('GRANT_REQUIRED', GRANT_REQUIRED_MESSAGE);
      }

      const row = store.getRuntimeSessionRow(sessionId);
      if (!row || row.revoked_at) {
        throw new TrustedAuthError('SESSION_REVOKED', 'Session was revoked');
      }
      if (Date.parse(row.expires_at) <= Date.now()) {
        throw new TrustedAuthError('SESSION_INVALID', 'Runtime session absent or expired');
      }

      const session = store.touchRuntimeSession(sessionId);
      if (!session) {
        throw new TrustedAuthError('SESSION_INVALID', 'Runtime session absent or expired');
      }

      const deck = await fastify.db.getDeck(session.deckId);

      return reply.send({
        success: true,
        data: {
          sessionId: session.sessionId,
          deckId: session.deckId,
          deckName: deck?.name,
          mode: session.mode,
          expiresAt: session.expiresAt,
          adminExpiresAt: session.adminExpiresAt,
          // NOT-634: the session sits on its approved "This session only" deck.
          sessionOverride: store.isRuntimeSessionOnSessionDeckOverride(session.sessionId),
        },
      });
    } catch (error) {
      if (error instanceof TrustedAuthError) {
        return sendTrustedAuthError(reply, error);
      }
      throw error;
    }
  });

  fastify.post<{ Body: { workspaceRoot: string; deckId: string; updateAssignment?: boolean } }>(
    '/bind-workspace',
    async (request, reply) => {
      try {
        const { workspaceRoot, deckId, updateAssignment } = request.body;
        if (!workspaceRoot?.trim() || !deckId?.trim()) {
          return reply.status(400).send({ success: false, error: 'workspaceRoot and deckId required' });
        }

        const session = resolveRuntimeSessionFromHeader(request, store);

        // Launch session: deck fixed at connect unless elevated assignment update.
        if (deckId !== session.deckId) {
          if (updateAssignment !== true) {
            const row = store.getRuntimeSessionRow(session.sessionId);
            fastify.auditStore?.append({
              actor: (row?.grant_id ?? 'local-launch') as AuditActor,
              event: 'deck.selection_denied',
              targetId: auditDeckTarget(deckId),
              outcome: 'denied',
              reasonCode: 'deck_fixed',
            });
            throw new TrustedAuthError(
              'DECK_FIXED',
              "This connection's deck was set when it was launched and cannot be changed by the agent",
            );
          }
          // NOT-703: standing deck-admin never bypasses switch approval —
          // deck changes still go through human-approved switch_deck.
          if (store.isSessionStandingAdmin(session.sessionId)) {
            const row = store.getRuntimeSessionRow(session.sessionId);
            fastify.auditStore?.append({
              actor: (row?.grant_id ?? 'local-launch') as AuditActor,
              event: 'deck.selection_denied',
              targetId: auditDeckTarget(deckId),
              outcome: 'denied',
              reasonCode: 'standing_admin',
            });
            throw new TrustedAuthError(
              'DECK_FIXED',
              "This connection's deck was set when it was launched and cannot be changed by the agent",
            );
          }
          if (session.mode !== 'agent-admin') {
            const row = store.getRuntimeSessionRow(session.sessionId);
            fastify.auditStore?.append({
              actor: (row?.grant_id ?? 'local-launch') as AuditActor,
              event: 'deck.selection_denied',
              targetId: auditDeckTarget(deckId),
              outcome: 'denied',
              reasonCode: 'admin_required',
            });
            throw new TrustedAuthError('ADMIN_REQUIRED', 'Deck-admin elevation is required');
          }
          // NOT-318: even an elevated grant session cannot leave its allowlist.
          requireGrantDeckScope(fastify, session.sessionId, deckId);
          const updated = store.setRuntimeSessionDeck(session.sessionId, deckId);
          if (!updated) {
            throw new TrustedAuthError('SESSION_INVALID', 'Runtime session absent or expired');
          }
          const newDeck = await fastify.db.getDeck(updated.deckId);
          if (!newDeck) {
            return reply.status(404).send({ success: false, error: 'Deck not found' });
          }
          return reply.send({
            success: true,
            data: {
              deckId: updated.deckId,
              deckName: newDeck.name,
              mode: updated.mode,
              assignmentUpdated: true,
            },
          });
        }
        const deck = await fastify.db.getDeck(deckId);
        if (!deck) {
          return reply.status(404).send({ success: false, error: 'Deck not found' });
        }
        return reply.send({
          success: true,
          data: {
            deckId: session.deckId,
            deckName: deck.name,
            mode: session.mode,
            deckFixed: true,
          },
        });
      } catch (error) {
        if (error instanceof TrustedAuthError) {
          return sendTrustedAuthError(reply, error);
        }
        throw error;
      }
    },
  );

  fastify.get('/admin/challenges', async (_request, reply) => {
    const pending = store.listPendingAdminChallenges();
    const data = await Promise.all(
      pending.map(async (row) => {
        const deck = await fastify.db.getDeck(row.deckId);
        const approvalPath = `/admin/approve?challenge=${encodeURIComponent(row.challengeId)}&session=${encodeURIComponent(row.runtimeSessionId)}`;
        return {
          challengeId: row.challengeId,
          runtimeSessionId: row.runtimeSessionId,
          deckId: row.deckId,
          deckName: deck?.name,
          expiresAt: row.expiresAt,
          approvalPath,
        };
      }),
    );
    return reply.send({ success: true, data });
  });

  // NOT-212: menubar approval inbox. Lists every pending deck-switch
  // request with display-safe labels and a secret-free approval path, so a
  // missed auto-open tab stays recoverable. Lazy expiry in the store means
  // resolved/expired requests drop out on refresh. Mirrors the allowPublic
  // admin/challenges endpoint the menubar already polls.
  fastify.get('/deck-switch/pending', async (_request, reply) => {
    const pending = store.listPendingDeckSwitchRequests();
    const data = await Promise.all(
      pending.map(async (record) => {
        const current = await fastify.db.getDeck(record.currentDeckId);
        const requested = await fastify.db.getDeck(record.requestedDeckId);
        const approvalPath = deckSwitchApprovalPath(record.requestId, record.runtimeSessionId);
        // NOT-632: absolute link alongside the relative path the menubar
        // already opens, so a remote reader can use it directly.
        const approvalUrl = deckSwitchApprovalUrl(record.requestId, record.runtimeSessionId);
        return {
          requestId: record.requestId,
          runtimeSessionId: record.runtimeSessionId,
          status: record.status,
          createdAt: record.createdAt,
          expiresAt: record.expiresAt,
          ...(current ? { currentDeckName: current.name } : {}),
          ...(requested ? { requestedDeckName: requested.name } : {}),
          approvalPath,
          approvalUrl,
          message: deckSwitchPendingMessage(approvalUrl),
        };
      }),
    );
    return reply.send({ success: true, data });
  });

  fastify.post<{ Body: { runtimeSessionId: string } }>(
    '/admin/request-elevation',
    async (request, reply) => {
      try {
        const { runtimeSessionId } = request.body;
        if (!runtimeSessionId?.trim()) {
          return reply.status(400).send({ success: false, error: 'runtimeSessionId required' });
        }

        requireRuntimeSessionOwnership(request, runtimeSessionId);

        const row = store.getRuntimeSessionRow(runtimeSessionId);
        if (!row || row.revoked_at) {
          throw new TrustedAuthError('SESSION_INVALID', 'Runtime session absent or expired');
        }

        const challenge = store.createAdminChallenge(runtimeSessionId);
        fastify.auditStore?.append({
          actor: (row.grant_id ?? 'local-launch') as AuditActor,
          event: 'elevation.requested',
          targetId: runtimeSessionId,
          outcome: 'succeeded',
          reasonCode: null,
        });
        const approvalUrl = `/admin/approve?challenge=${encodeURIComponent(challenge.id)}&session=${encodeURIComponent(runtimeSessionId)}`;

        return reply.send({
          success: true,
          data: {
            challengeId: challenge.id,
            runtimeSessionId,
            expiresAt: challenge.expires_at,
            approvalUrl,
          },
        });
      } catch (error) {
        if (error instanceof TrustedAuthError) {
          return sendTrustedAuthError(reply, error);
        }
        throw error;
      }
    },
  );

  fastify.post<{ Body: { challengeId: string; runtimeSessionId: string } }>(
    '/admin/approve',
    async (request, reply) => {
      try {
        const bearer = parseBearerToken(request);
        const expected = await readAdminSecretFromEnvOrFile();
        if (!bearer || !expected || !verifyAdminSecret(bearer, expected)) {
          if (!isDashboardAuthenticated(request)) {
            throw new TrustedAuthError('DASHBOARD_REQUIRED', 'Dashboard authentication required');
          }
        }

        const { challengeId, runtimeSessionId } = request.body;
        const consumed = store.consumeAdminChallenge(challengeId, runtimeSessionId);
        if (!consumed) {
          throw new TrustedAuthError('ADMIN_CHALLENGE_EXPIRED', 'Approval challenge expired or was already consumed');
        }

        const elevated = store.elevateSessionToAdmin(runtimeSessionId);
        if (!elevated) {
          throw new TrustedAuthError('SESSION_INVALID', 'Runtime session absent or expired');
        }

        fastify.auditStore?.append({
          actor: 'owner',
          event: 'elevation.approved',
          targetId: runtimeSessionId,
          outcome: 'succeeded',
          reasonCode: null,
        });

        return reply.send({ success: true, data: { session: elevated } });
      } catch (error) {
        if (error instanceof TrustedAuthError) {
          return sendTrustedAuthError(reply, error);
        }
        throw error;
      }
    },
  );

  fastify.post<{ Body: { challengeId: string; runtimeSessionId: string } }>(
    '/admin/deny',
    async (request, reply) => {
      try {
        const { challengeId, runtimeSessionId } = request.body ?? {};
        if (!challengeId?.trim() || !runtimeSessionId?.trim()) {
          return reply.status(400).send({
            success: false,
            error: 'challengeId and runtimeSessionId required',
          });
        }
        const consumed = store.consumeAdminChallenge(challengeId, runtimeSessionId);
        if (!consumed) {
          throw new TrustedAuthError(
            'ADMIN_CHALLENGE_EXPIRED',
            'Approval challenge expired or was already consumed',
          );
        }
        fastify.auditStore?.append({
          actor: 'owner',
          event: 'elevation.denied',
          targetId: runtimeSessionId,
          outcome: 'denied',
          reasonCode: 'owner_denied',
        });
        return reply.send({ success: true, data: { denied: true } });
      } catch (error) {
        if (error instanceof TrustedAuthError) {
          return sendTrustedAuthError(reply, error);
        }
        throw error;
      }
    },
  );

  fastify.post<{ Body: { runtimeSessionId: string } }>(
    '/admin/exit',
    async (request, reply) => {
      try {
        const { runtimeSessionId } = request.body;
        if (!runtimeSessionId?.trim()) {
          return reply.status(400).send({ success: false, error: 'runtimeSessionId required' });
        }

        requireRuntimeSessionOwnership(request, runtimeSessionId);

        const downgraded = store.downgradeSessionToNormal(runtimeSessionId);
        if (!downgraded) {
          return reply.status(404).send({ success: false, error: 'Session not found' });
        }

        return reply.send({ success: true, data: { session: downgraded } });
      } catch (error) {
        if (error instanceof TrustedAuthError) {
          return sendTrustedAuthError(reply, error);
        }
        throw error;
      }
    },
  );

  fastify.post<{
    Body: {
      deckId?: string;
      mcpSessionId?: string;
      grantId?: string;
      executionWorkspace?: string;
      /**
       * NOT-634: the pre-restart MCP session id the client presented. When
       * it (or its recovery lineage) carries an approved session deck, that
       * deck wins over `deckId`. Only a lineage owned by the same principal
       * (same grant, or bearer-free for bearer-free) is recovered or aliased
       * (fresh id → origin) so the next restart recovers it too.
       */
      recoverFromMcpSessionId?: string;
      /**
       * NOT-703: the box's admin secret, forwarded by the MCP server only
       * when the launch request carried `x-agent-deck-standing-admin` with
       * no run token and no grant principal. Verified against the admin
       * secret; never logged, never echoed in any response or error.
       */
      standingAdminSecret?: string;
    };
  }>(
    '/mcp/connect-deck',
    async (request, reply) => {
      try {
        const mcpId = request.body.mcpSessionId?.trim();
        // NOT-318: owning-grant link for bearer-grant sessions. Verified
        // grant-side by the MCP bearer gate before this call; stored here
        // so deck-switch creation/approval can enforce the same allowlist.
        // Loopback launcher calls omit it and stay unconstrained.
        const grantId = request.body.grantId?.trim() || undefined;
        const recoverFrom = request.body.recoverFromMcpSessionId?.trim() || undefined;

        // NOT-634: an approved session deck is restored only to the same
        // principal that approved it — a bearer-free caller never inherits
        // a grant session's deck (and vice versa). The runtime authority
        // below is always freshly created in normal mode.
        const recovering = Boolean(recoverFrom && mcpId && recoverFrom !== mcpId);
        // The presented lineage must belong to this caller's principal for
        // both override recovery and aliasing — otherwise a caller could
        // attach its fresh id to another principal's lineage and later
        // overwrite that lineage's approved deck.
        const lineagePrincipal = recovering
          ? store.findSessionDeckLineagePrincipal(recoverFrom!)
          : undefined;
        const lineageIsOwn =
          lineagePrincipal !== undefined && (lineagePrincipal.grantId ?? undefined) === grantId;
        const override = recovering && lineageIsOwn ? store.findSessionDeckOverride(recoverFrom!) : null;
        const applicableOverride =
          override && (override.grantId ?? undefined) === grantId ? override : null;
        if (applicableOverride && grantId) {
          // Recovery never bypasses the grant's *current* state: a revoked or
          // expired grant fails closed, and a deck since removed from the
          // allowlist is refused (no silent fallback to another deck).
          const grants = grantStoreOf(fastify);
          const grant = grants?.getGrant(grantId) ?? null;
          if (
            !grants ||
            !grant ||
            grant.revokedAt ||
            (grant.expiresAt && Date.parse(grant.expiresAt) <= Date.now())
          ) {
            throw new TrustedAuthError('GRANT_REQUIRED', 'Grant expired or revoked');
          }
          if (!grant.allowedDecks.includes(applicableOverride.deckId)) {
            throw new TrustedAuthError(
              'RESOURCE_OUT_OF_SCOPE',
              "Deck is outside this grant's allowed decks",
            );
          }
        }
        if (applicableOverride) {
          const overrideDeck = await fastify.db.getDeck(applicableOverride.deckId);
          if (!overrideDeck) {
            return reply.status(409).send({
              success: false,
              error_code: 'SESSION_DECK_MISSING',
              deckId: applicableOverride.deckId,
              error:
                `The deck this MCP session switched to (${applicableOverride.deckId}) no longer exists. ` +
                'The session is not moved to another deck automatically; start a new client session ' +
                '(without the previous session id) to bind from the deck header, folder pin, or default deck.',
            });
          }
        }

        const deckId = applicableOverride?.deckId ?? request.body.deckId?.trim();
        if (!deckId) {
          if (recoverFrom) {
            return reply.status(404).send({
              success: false,
              error_code: 'NO_SESSION_OVERRIDE',
              error: 'No approved session deck for this MCP session',
            });
          }
          return reply.status(400).send({ success: false, error: 'deckId required' });
        }

        const deck = await fastify.db.getDeck(deckId);
        if (!deck) {
          return reply.status(404).send({ success: false, error: 'Deck not found' });
        }
        // NOT-539: the launcher's host workspace becomes the session's
        // immutable execution workspace. Only a fresh launch row captures it;
        // grant sessions never carry one, and a reused row keeps its own.
        const rawWorkspace = request.body.executionWorkspace;
        const executionWorkspace =
          !grantId && typeof rawWorkspace === 'string' && path.isAbsolute(rawWorkspace.trim())
            ? path.resolve(rawWorkspace.trim())
            : undefined;
        let session;
        if (mcpId) {
          const historical = store.findLatestRuntimeSessionByMcpSessionId(mcpId);
          if (historical && historical.deckId !== deckId) {
            throw new TrustedAuthError('GRANT_REQUIRED', 'Deck does not own this MCP session');
          }
          session = store.findActiveLaunchSessionForMcp(mcpId, deckId);
        }
        if (!session) {
          session = store.createRuntimeSession({
            deckId,
            mcpSessionId: mcpId,
            ...(grantId ? { grantId } : {}),
            ...(executionWorkspace ? { executionWorkspace } : {}),
          });
        }
        // NOT-703: a launch session proving the box's admin secret gets
        // standing deck-admin for its lifetime. Grant sessions never qualify
        // (the field is ignored for them), and a wrong, empty, or missing
        // secret is not an error — the session simply stays `normal`. The
        // value is verified in constant time and never logged or echoed.
        const standingCandidate =
          !grantId && typeof request.body.standingAdminSecret === 'string'
            ? request.body.standingAdminSecret
            : '';
        if (standingCandidate) {
          const expected = await readAdminSecretFromEnvOrFile();
          if (expected && verifyAdminSecret(standingCandidate, expected)) {
            const standing = store.markSessionStandingAdmin(session.sessionId);
            if (standing) {
              session = standing;
            }
          }
        }
        if (recovering && lineageIsOwn) {
          store.recordSessionDeckOverrideAlias(mcpId!, recoverFrom!);
        }

        return reply.send({
          success: true,
          data: {
            sessionId: session.sessionId,
            deckId: session.deckId,
            deckName: deck.name,
            mode: session.mode,
            expiresAt: session.expiresAt,
            ...(recoverFrom ? { sessionOverride: applicableOverride !== null } : {}),
          },
        });
      } catch (error) {
        if (error instanceof TrustedAuthError) {
          return sendTrustedAuthError(reply, error);
        }
        throw error;
      }
    },
  );

  fastify.post<{ Body: { target?: string } }>(
    '/deck-switch',
    async (request, reply) => {
      try {
        const session = resolveRuntimeSessionFromHeader(request, store);

        const target = request.body?.target?.trim();
        if (!target) {
          return reply.status(400).send({ success: false, error: 'target required' });
        }

        // NOT-209: request-only creation. The target is resolved server-side
        // by id or exact name; unknown/ambiguous refs fail with no deck
        // contents and no binding change. This endpoint never mutates the
        // session or workspace-default binding — approval commits later via
        // the dashboard-only resolve route (NOT-207).
        //
        // The request body carries only the target. The workspace stored on
        // the request — the future write target of a workspace-default
        // approval — comes solely from the bound-workspace header the MCP
        // server sets from its server-side session binding. A body-supplied
        // path is never trusted, so no caller can smuggle an arbitrary
        // directory into a human approval.
        const requested = await resolveDeckRef(fastify.db, target);
        if (!requested) {
          return reply.status(404).send({ success: false, error: 'Deck not found' });
        }

        // NOT-318: a grant session cannot even request a deck outside
        // its allowlist — the binding stays untouched.
        requireGrantDeckScope(fastify, session.sessionId, requested.id);

        const current = await fastify.db.getDeck(session.deckId);
        if (requested.id === session.deckId) {
          return reply.send({
            success: true,
            data: {
              status: 'already_on_deck',
              currentDeckId: session.deckId,
              ...(current ? { currentDeckName: current.name } : {}),
            },
          });
        }

        const workspaceHeader = request.headers[AGENT_DECK_WORKSPACE_HEADER];
        const workspaceRoot =
          (Array.isArray(workspaceHeader) ? workspaceHeader[0] : workspaceHeader)?.trim() ||
          undefined;
        const row = store.getRuntimeSessionRow(session.sessionId);
        const record = store.createDeckSwitchRequest({
          runtimeSessionId: session.sessionId,
          ...(row?.mcp_session_id ? { mcpSessionId: row.mcp_session_id } : {}),
          currentDeckId: session.deckId,
          requestedDeckId: requested.id,
          ...(workspaceRoot ? { workspaceRoot } : {}),
        });

        // NOT-632: an absolute link to the browser approval page, so a human
        // who cannot see the host form (or dismissed it) can still decide.
        // The page itself requires dashboard sign-in; the link carries no
        // credential.
        const approvalUrl = deckSwitchApprovalUrl(record.requestId, session.sessionId);
        return reply.send({
          success: true,
          data: {
            requestId: record.requestId,
            status: record.status,
            createdAt: record.createdAt,
            expiresAt: record.expiresAt,
            currentDeckId: session.deckId,
            ...(current ? { currentDeckName: current.name } : {}),
            requestedDeckId: requested.id,
            requestedDeckName: requested.name,
            approvalUrl,
            message:
              `Switch to "${requested.name}" is pending human approval; the active deck ` +
              `("${current?.name ?? session.deckId}") is unchanged. The human can approve or decline it at ` +
              `${approvalUrl} or from the menubar pending-requests inbox.`,
            presentation: {
              kind: 'deck_switch_request',
              title: `Switch deck to "${requested.name}"?`,
              body: `Agent requested a switch from "${current?.name ?? session.deckId}" to "${requested.name}". The active deck is unchanged; a human decision is still required.`,
              status: record.status,
              expiresAt: record.expiresAt,
              channels: ['host-elicitation', 'browser'],
            },
          },
        });
      } catch (error) {
        if (error instanceof TrustedAuthError) {
          return sendTrustedAuthError(reply, error);
        }
        throw error;
      }
    },
  );

  fastify.get<{ Params: { requestId: string } }>(
    '/deck-switch/:requestId',
    async (request, reply) => {
      try {
        const requestId = request.params.requestId?.trim();
        if (!requestId) {
          return reply.status(400).send({ success: false, error: 'requestId required' });
        }

        // NOT-207: opaque request inspection. Lazy expiry marks a past-TTL
        // request expired on read; bindings are never touched here.
        const record = store.getDeckSwitchRequest(requestId);
        if (!record) {
          return reply.status(404).send({ success: false, error: 'Deck-switch request not found' });
        }

        const principal = request.requestPrincipal;
        if (principal?.kind === 'agent' && principal.session.sessionId !== record.runtimeSessionId) {
          throw new TrustedAuthError(
            'RESOURCE_OUT_OF_SCOPE',
            'Deck-switch request belongs to a different session',
          );
        }

        // NOT-632: while the request is still pending, every reader gets the
        // absolute approval link (and a message naming it). Resolved or
        // expired requests carry none — there is nothing left to approve.
        const pendingLink =
          record.status === 'pending'
            ? (() => {
                const approvalUrl = deckSwitchApprovalUrl(record.requestId, record.runtimeSessionId);
                return { approvalUrl, message: deckSwitchPendingMessage(approvalUrl) };
              })()
            : {};

        if (principal?.kind !== 'dashboard') {
          return reply.send({
            success: true,
            data: {
              requestId: record.requestId,
              status: record.status,
              createdAt: record.createdAt,
              expiresAt: record.expiresAt,
              ...pendingLink,
            },
          });
        }

        const currentDeck = await fastify.db.getDeck(record.currentDeckId);
        const requestedDeck = await fastify.db.getDeck(record.requestedDeckId);
        return reply.send({
          success: true,
          data: {
            requestId: record.requestId,
            status: record.status,
            createdAt: record.createdAt,
            expiresAt: record.expiresAt,
            resolvedAt: record.resolvedAt,
            runtimeSessionId: record.runtimeSessionId,
            currentDeckId: record.currentDeckId,
            ...(currentDeck ? { currentDeckName: currentDeck.name } : {}),
            requestedDeckId: record.requestedDeckId,
            ...(requestedDeck ? { requestedDeckName: requestedDeck.name } : {}),
            ...(record.workspaceRoot ? { workspaceRoot: record.workspaceRoot } : {}),
            ...pendingLink,
          },
        });
      } catch (error) {
        if (error instanceof TrustedAuthError) {
          return sendTrustedAuthError(reply, error);
        }
        throw error;
      }
    },
  );

  fastify.post<{ Params: { requestId: string } }>(
    '/deck-switch/:requestId/resolve',
    async (request, reply) => {
      try {
        const requestId = request.params.requestId?.trim();
        if (!requestId) {
          return reply.status(400).send({ success: false, error: 'requestId required' });
        }

        // Exactly three decisions exist; anything else is a 400.
        const parsed = DeckSwitchResolveBodySchema.safeParse(request.body);
        if (!parsed.success) {
          return reply.status(400).send({
            success: false,
            error: parsed.error.issues.map((issue) => issue.message).join('; '),
          });
        }
        const { runtimeSessionId, decision, approvedVia } = parsed.data;

        // NOT-207: approval is the only commit point. Session rebind and
        // workspace-default assignment commit atomically inside the store;
        // every other outcome leaves both bindings unchanged.
        // Ownership check: the dashboard principal is intentionally not tied
        // to a runtime session (dashboard-only route per the policy registry),
        // so belonging is established by matching the body-supplied
        // runtimeSessionId against the request's owner. The request's
        // workspace is not compared; the stored workspaceRoot travels with
        // the request itself.
        //
        // NOT-318: approval never widens a grant. The allowlist is
        // re-checked at commit time (it may have narrowed since creation),
        // and a dead grant fails the approval closed.
        const grants = grantStoreOf(fastify);
        const sessionRow = store.getRuntimeSessionRow(runtimeSessionId.trim());
        const grantId = sessionRow?.grant_id ?? null;
        // NOT-632: a client-approved commit (AGENT_DECK_DECK_SWITCH_APPROVAL=
        // client) is only ever "This session only" for a local, bearer-less
        // session. Workspace-default writes and grant sessions keep the
        // human approval surfaces, whatever the caller claims.
        if (approvedVia === 'client') {
          if (decision !== 'session') {
            return reply.status(400).send({
              success: false,
              error: 'Client approval only commits a session-scope deck switch',
            });
          }
          if (!sessionRow || grantId) {
            throw new TrustedAuthError(
              'RESOURCE_OUT_OF_SCOPE',
              'Client approval is only available to local sessions',
            );
          }
        }
        const grant = grantId && grants ? grants.getGrant(grantId) : null;
        if (grantId && grants) {
          if (
            !grant ||
            grant.revokedAt ||
            (grant.expiresAt && Date.parse(grant.expiresAt) <= Date.now())
          ) {
            throw new TrustedAuthError('GRANT_REQUIRED', 'Grant expired or revoked');
          }
        }
        const result = store.applyDeckSwitchResolution(
          requestId,
          runtimeSessionId.trim(),
          decision,
          grant
            ? { isDeckAllowed: (deckId) => grant.allowedDecks.includes(deckId) }
            : undefined,
        );

        switch (result.outcome) {
          case 'not-found':
            return reply.status(404).send({ success: false, error: 'Deck-switch request not found' });
          case 'unauthorized':
            throw new TrustedAuthError(
              'RESOURCE_OUT_OF_SCOPE',
              'Deck-switch request belongs to a different session',
            );
          case 'expired':
            throw new TrustedAuthError('DECK_SWITCH_EXPIRED', 'Deck-switch request expired');
          case 'already-resolved':
            return reply.status(409).send({
              success: false,
              error: `Deck-switch request already resolved (status=${result.request.status})`,
              error_code: 'DECK_SWITCH_CONSUMED',
              status: result.request.status,
            });
          case 'target-missing':
            return reply.status(404).send({ success: false, error: 'Deck not found' });
          case 'out-of-scope':
            throw new TrustedAuthError(
              'RESOURCE_OUT_OF_SCOPE',
              "Deck is outside this grant's allowed decks",
            );
          case 'session-invalid':
            throw new TrustedAuthError('SESSION_INVALID', 'Runtime session absent or expired');
          case 'workspace-required':
            return reply.status(400).send({
              success: false,
              error: 'workspace-default requires a workspaceRoot on the request',
            });
          case 'assignment-failed':
            return reply.status(500).send({
              success: false,
              error: `Workspace assignment write failed: ${result.error}`,
            });
          case 'declined':
            return reply.send({
              success: true,
              data: { requestId, decision, status: 'declined' },
            });
          case 'resolved': {
            const deck = await fastify.db.getDeck(result.request.requestedDeckId);
            if (approvedVia === 'client') {
              // The MCP client's permission prompt was the human approval.
              fastify.auditStore?.append({
                actor: 'local-launch',
                event: 'deck_switch.approved',
                targetId: auditDeckTarget(result.request.requestedDeckId),
                outcome: 'succeeded',
                reasonCode: 'client_approved',
              });
              fastify.log.info(
                {
                  requestId,
                  runtimeSessionId: result.request.runtimeSessionId,
                  deckId: result.request.requestedDeckId,
                  approvedVia: 'client',
                },
                'deck switch committed as This session only: client-approved (AGENT_DECK_DECK_SWITCH_APPROVAL=client)',
              );
            }
            // NOT-233: the commit rebound the runtime session, but the
            // live-display entry the statusline reads still names the prior
            // deck. Refresh it to the newly-active deck (both session and
            // workspace-default decisions rebind the session) so the next
            // statusline render names it. Session-scope commits still leave
            // use.json untouched — only the in-memory live entry moves.
            const liveRegistry = fastify.liveDisplayRegistry as
              | LiveDisplayRegistry
              | undefined;
            if (deck && liveRegistry) {
              refreshLiveDisplayAfterDeckSwitch(liveRegistry, {
                mcpSessionId: result.request.mcpSessionId,
                deckId: deck.id,
                deckName: deck.name,
                cardCounts: countDeckCards(deck),
                ...(result.request.workspaceRoot
                  ? { workspaceRoot: result.request.workspaceRoot }
                  : {}),
                updatedAt: new Date().toISOString(),
              });
            }
            return reply.send({
              success: true,
              data: {
                requestId,
                decision,
                status: 'consumed',
                deckId: result.request.requestedDeckId,
                ...(deck ? { deckName: deck.name } : {}),
                ...(result.workspaceRoot ? { workspaceRoot: result.workspaceRoot } : {}),
                ...(approvedVia === 'client' ? { approvedVia } : {}),
              },
            });
          }
        }
      } catch (error) {
        if (error instanceof TrustedAuthError) {
          return sendTrustedAuthError(reply, error);
        }
        throw error;
      }
    },
  );

  // Owner-approved credential runs (`run_with_credentials` MCP tool).
  // Request-only creation plus execute-on-identical-retry: the deck comes
  // from the runtime session (never the body), and secrets resolve only
  // after a live approval for the exact binding is single-use consumed.
  // Worker-profile callers are denied before anything else. Mirrors the
  // deck-switch approval shape: pending request → dashboard resolve (or
  // host elicitation / client approval driven by the MCP tool) → an
  // identical retry executes.
  fastify.post('/credential-run', async (request, reply) => {
    try {
      const workerHeader = request.headers[AGENT_DECK_WORKER_PROFILE_HEADER];
      const workerValue = (Array.isArray(workerHeader) ? workerHeader[0] : workerHeader)?.trim();
      if (workerValue) {
        fastify.auditStore?.append({
          actor: 'local-launch',
          event: 'credential_run.denied',
          targetId: 'worker-profile-call',
          outcome: 'denied',
          reasonCode: 'profile_denied',
        });
        return reply.status(403).send({
          success: false,
          error: `run_with_credentials is not allowed for worker profile "${workerValue}"`,
          error_code: 'PROFILE_DENIED',
        });
      }

      const parsed = RunWithCredentialsRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({
          success: false,
          error: parsed.error.issues.map((issue) => issue.message).join('; '),
        });
      }
      const input = parsed.data;
      const aliasError = validateCredentialRunEnvAlias(input);
      if (aliasError) {
        return reply.status(400).send({ success: false, error: aliasError });
      }
      const session = resolveRuntimeSessionFromHeader(request, store);
      const row = store.getRuntimeSessionRow(session.sessionId);
      const actor = (row?.grant_id ?? 'local-launch') as AuditActor;

      const workspaceHeader = request.headers[AGENT_DECK_WORKSPACE_HEADER];
      const workspaceRoot = (
        Array.isArray(workspaceHeader) ? workspaceHeader[0] : workspaceHeader
      )?.trim();
      if (!workspaceRoot || !path.isAbsolute(workspaceRoot)) {
        return reply.status(400).send({ success: false, error: 'session has no bound workspace' });
      }
      let cwd: string;
      try {
        cwd = resolveCredentialRunCwd(input.cwd, workspaceRoot);
      } catch (error) {
        return reply.status(400).send({
          success: false,
          error: error instanceof Error ? error.message : 'invalid cwd',
        });
      }

      // Deck membership before anything that could resolve secrets.
      const assertOnDeck = async (): Promise<void> => {
        try {
          await fastify.credentialManager.assertCredentialsOnDeck(session.deckId, input.credentials);
        } catch (error) {
          fastify.auditStore?.append({
            actor,
            event: 'credential_run.denied',
            targetId: auditDeckTarget(session.deckId),
            outcome: 'denied',
            reasonCode: 'resource_out_of_scope',
          });
          throw new TrustedAuthError(
            'RESOURCE_OUT_OF_SCOPE',
            error instanceof Error ? error.message : 'Credential is not on this deck',
          );
        }
      };
      await assertOnDeck();

      const duplicateTarget = await findDuplicateCredentialRunTarget(
        (id) => fastify.db.getCredential(id),
        input.credentials,
        input.env,
      );
      if (duplicateTarget) {
        return reply.status(400).send({
          success: false,
          error:
            `credentials map to the same child env name "${duplicateTarget}"; ` +
            `give each a distinct env alias`,
        });
      }

      const binding = canonicalCredentialRunBinding({
        argv: input.argv,
        credentials: input.credentials,
        ...(input.env ? { env: input.env } : {}),
        cwd,
      });
      const timeoutSec = input.timeoutSec ?? CREDENTIAL_RUN_TIMEOUT_SEC_DEFAULT;

      const approved = store.findApprovedCredentialRunRequest({
        runtimeSessionId: session.sessionId,
        deckId: session.deckId,
        binding,
      });
      if (approved) {
        const consumed = store.consumeCredentialRunRequest(approved.requestId);
        if (consumed) {
          // Binding matched by construction; re-check deck membership
          // immediately before resolving secrets. Every step after the
          // single-use consume lands a terminal outcome on the row plus a
          // finished audit event — a vault miss or a deck move after
          // approval must never leave a consumed row unfinished.
          let secrets: Record<string, string>;
          try {
            await assertOnDeck();
            const resolved = await fastify.credentialManager.resolveSecrets(input.credentials);
            // Explicit aliases win; listed credentials without an alias keep
            // their own envName. Duplicate targets were rejected above, so
            // each name is written exactly once.
            secrets = {};
            for (const [target, id] of Object.entries(input.env ?? {})) {
              secrets[target] = resolved.get(id)!.secret;
            }
            const aliased = new Set(Object.values(input.env ?? {}));
            for (const [id, { envName, secret }] of resolved) {
              if (!aliased.has(id) && !(envName in secrets)) {
                secrets[envName] = secret;
              }
            }
          } catch (error) {
            store.recordCredentialRunOutcome(consumed.requestId, {
              exitCode: null,
              timedOut: false,
            });
            if (error instanceof TrustedAuthError) {
              fastify.auditStore?.append({
                actor,
                event: 'credential_run.finished',
                targetId: consumed.requestId,
                outcome: 'denied',
                reasonCode: 'resource_out_of_scope',
              });
              throw error;
            }
            fastify.auditStore?.append({
              actor,
              event: 'credential_run.finished',
              targetId: consumed.requestId,
              outcome: 'failed',
              reasonCode: 'run_error',
            });
            return reply.status(500).send({
              success: false,
              error: error instanceof Error ? error.message : 'credential run failed',
            });
          }
          let result;
          try {
            result = await executeCredentialRun({ argv: input.argv, cwd, timeoutSec, secrets });
          } catch (error) {
            // Persist the failure outcome on the consumed row (never secrets).
            store.recordCredentialRunOutcome(consumed.requestId, { exitCode: null, timedOut: false });
            fastify.auditStore?.append({
              actor,
              event: 'credential_run.finished',
              targetId: consumed.requestId,
              outcome: 'failed',
              reasonCode: 'run_error',
            });
            return reply.status(500).send({
              success: false,
              error: error instanceof Error ? error.message : 'credential run failed',
            });
          }
          // Persist the outcome (exit code, timeout, finish time) on the
          // consumed row — the durable audit trail beside the audit event.
          store.recordCredentialRunOutcome(consumed.requestId, {
            exitCode: result.exitCode,
            timedOut: result.timedOut,
          });
          fastify.auditStore?.append({
            actor,
            event: 'credential_run.finished',
            targetId: consumed.requestId,
            outcome: 'succeeded',
            reasonCode: null,
          });
          // Metadata only: argv[0] plus counts — argv may carry sensitive
          // arguments and secret values never reach logs.
          fastify.log.info(
            {
              requestId: consumed.requestId,
              runtimeSessionId: session.sessionId,
              deckId: session.deckId,
              credentialIds: input.credentials,
              program: input.argv[0],
              argvCount: input.argv.length,
              exitCode: result.exitCode,
              timedOut: result.timedOut,
            },
            'credential run executed',
          );
          return reply.send({
            success: true,
            data: {
              requestId: consumed.requestId,
              status: 'executed',
              exitCode: result.exitCode,
              timedOut: result.timedOut,
              stdout: result.stdout,
              stdoutTruncated: result.stdoutTruncated,
              stderr: result.stderr,
              stderrTruncated: result.stderrTruncated,
            },
          });
        }
        // Lost the single-use race (or it expired mid-call): fall through
        // to a fresh pending request needing new approval.
      }

      const record = store.createCredentialRunRequest({
        runtimeSessionId: session.sessionId,
        ...(row?.mcp_session_id ? { mcpSessionId: row.mcp_session_id } : {}),
        deckId: session.deckId,
        binding,
        timeoutSec,
      });
      fastify.auditStore?.append({
        actor,
        event: 'credential_run.requested',
        targetId: record.requestId,
        outcome: 'succeeded',
        reasonCode: null,
      });
      const approvalUrl = credentialRunApprovalUrl(record.requestId, session.sessionId);
      return reply.send({
        success: true,
        data: {
          requestId: record.requestId,
          status: record.status,
          createdAt: record.createdAt,
          expiresAt: record.expiresAt,
          approvalUrl,
          message: credentialRunPendingMessage(approvalUrl, record.requestId),
          presentation: {
            kind: 'credential_run_request',
            title: `Run "${input.argv[0]}" with deck credentials?`,
            body:
              `Agent requested a daemon-side run of "${input.argv[0]}" ` +
              `(${input.argv.length} argument${input.argv.length === 1 ? '' : 's'}) with ` +
              `${input.credentials.length} deck credential${input.credentials.length === 1 ? '' : 's'}. ` +
              'Nothing has executed; secrets resolve only after a human approves this exact command.',
            status: record.status,
            expiresAt: record.expiresAt,
            channels: ['host-elicitation', 'browser'],
          },
        },
      });
    } catch (error) {
      if (error instanceof TrustedAuthError) {
        return sendTrustedAuthError(reply, error);
      }
      throw error;
    }
  });

  // Menubar approval inbox for credential runs. Mirrors the deck-switch
  // pending endpoint; the owner-trusted surface shows the full binding.
  fastify.get('/credential-run/pending', async (_request, reply) => {
    const pending = store.listPendingCredentialRunRequests();
    const data = await Promise.all(
      pending.map(async (record) => {
        const deck = await fastify.db.getDeck(record.deckId);
        const approvalPath = credentialRunApprovalPath(record.requestId, record.runtimeSessionId);
        const approvalUrl = credentialRunApprovalUrl(record.requestId, record.runtimeSessionId);
        return {
          requestId: record.requestId,
          runtimeSessionId: record.runtimeSessionId,
          status: record.status,
          createdAt: record.createdAt,
          expiresAt: record.expiresAt,
          deckId: record.deckId,
          ...(deck ? { deckName: deck.name } : {}),
          argv: record.binding.argv,
          credentialIds: record.binding.credentials,
          ...(record.binding.env ? { env: record.binding.env } : {}),
          ...(record.binding.cwd ? { cwd: record.binding.cwd } : {}),
          timeoutSec: record.timeoutSec,
          approvalPath,
          approvalUrl,
          message: credentialRunPendingMessage(approvalUrl, record.requestId),
        };
      }),
    );
    return reply.send({ success: true, data });
  });

  fastify.get<{ Params: { requestId: string } }>(
    '/credential-run/:requestId',
    async (request, reply) => {
      try {
        const requestId = request.params.requestId?.trim();
        if (!requestId) {
          return reply.status(400).send({ success: false, error: 'requestId required' });
        }

        const record = store.getCredentialRunRequest(requestId);
        if (!record) {
          return reply.status(404).send({ success: false, error: 'Credential-run request not found' });
        }

        const principal = request.requestPrincipal;
        if (principal?.kind === 'agent' && principal.session.sessionId !== record.runtimeSessionId) {
          throw new TrustedAuthError(
            'RESOURCE_OUT_OF_SCOPE',
            'Credential-run request belongs to a different session',
          );
        }

        const pendingLink =
          record.status === 'pending'
            ? (() => {
                const approvalUrl = credentialRunApprovalUrl(record.requestId, record.runtimeSessionId);
                return { approvalUrl, message: credentialRunPendingMessage(approvalUrl, record.requestId) };
              })()
            : {};

        if (principal?.kind !== 'dashboard') {
          return reply.send({
            success: true,
            data: {
              requestId: record.requestId,
              status: record.status,
              createdAt: record.createdAt,
              expiresAt: record.expiresAt,
              ...pendingLink,
            },
          });
        }

        const deck = await fastify.db.getDeck(record.deckId);
        return reply.send({
          success: true,
          data: {
            requestId: record.requestId,
            status: record.status,
            createdAt: record.createdAt,
            expiresAt: record.expiresAt,
            resolvedAt: record.resolvedAt,
            runtimeSessionId: record.runtimeSessionId,
            deckId: record.deckId,
            ...(deck ? { deckName: deck.name } : {}),
            argv: record.binding.argv,
            credentialIds: record.binding.credentials,
            ...(record.binding.env ? { env: record.binding.env } : {}),
            ...(record.binding.cwd ? { cwd: record.binding.cwd } : {}),
            timeoutSec: record.timeoutSec,
            exitCode: record.exitCode,
            timedOut: record.timedOut,
            finishedAt: record.finishedAt,
            ...pendingLink,
          },
        });
      } catch (error) {
        if (error instanceof TrustedAuthError) {
          return sendTrustedAuthError(reply, error);
        }
        throw error;
      }
    },
  );

  fastify.post<{ Params: { requestId: string } }>(
    '/credential-run/:requestId/resolve',
    async (request, reply) => {
      try {
        const requestId = request.params.requestId?.trim();
        if (!requestId) {
          return reply.status(400).send({ success: false, error: 'requestId required' });
        }

        const parsed = CredentialRunResolveBodySchema.safeParse(request.body);
        if (!parsed.success) {
          return reply.status(400).send({
            success: false,
            error: parsed.error.issues.map((issue) => issue.message).join('; '),
          });
        }
        const { runtimeSessionId, decision, approvedVia } = parsed.data;

        // Ownership is established by matching the body-supplied
        // runtimeSessionId against the request's owner (dashboard-only
        // route, like deck-switch resolve).
        const sessionRow = store.getRuntimeSessionRow(runtimeSessionId.trim());
        const grantId = sessionRow?.grant_id ?? null;
        // A client-approved commit is only ever an approval for a local,
        // bearer-less session. Grant sessions keep the human approval
        // surfaces, whatever the caller claims.
        if (approvedVia === 'client') {
          if (decision !== 'approve') {
            return reply.status(400).send({
              success: false,
              error: 'Client approval only approves a credential run',
            });
          }
          if (!sessionRow || grantId) {
            throw new TrustedAuthError(
              'RESOURCE_OUT_OF_SCOPE',
              'Client approval is only available to local sessions',
            );
          }
        }
        const result = store.resolveCredentialRunRequest(
          requestId,
          runtimeSessionId.trim(),
          decision,
        );

        switch (result.outcome) {
          case 'not-found':
            return reply.status(404).send({ success: false, error: 'Credential-run request not found' });
          case 'unauthorized':
            throw new TrustedAuthError(
              'RESOURCE_OUT_OF_SCOPE',
              'Credential-run request belongs to a different session',
            );
          case 'expired':
            throw new TrustedAuthError('CREDENTIAL_RUN_EXPIRED', 'Credential-run request expired');
          case 'already-resolved':
            return reply.status(409).send({
              success: false,
              error: `Credential-run request already resolved (status=${result.request.status})`,
              error_code: 'CREDENTIAL_RUN_CONSUMED',
              status: result.request.status,
            });
          case 'declined':
            fastify.auditStore?.append({
              actor: 'owner',
              event: 'credential_run.denied',
              targetId: requestId,
              outcome: 'denied',
              reasonCode: 'owner_denied',
            });
            return reply.send({
              success: true,
              data: { requestId, decision, status: 'declined' },
            });
          case 'approved': {
            fastify.auditStore?.append({
              actor: 'owner',
              event: 'credential_run.approved',
              targetId: requestId,
              outcome: 'succeeded',
              reasonCode: approvedVia === 'client' ? 'client_approved' : null,
            });
            if (approvedVia === 'client') {
              fastify.log.info(
                {
                  requestId,
                  runtimeSessionId: result.request.runtimeSessionId,
                  deckId: result.request.deckId,
                  approvedVia: 'client',
                },
                'credential run approved via client permission prompt (AGENT_DECK_DECK_SWITCH_APPROVAL=client)',
              );
            }
            return reply.send({
              success: true,
              data: {
                requestId,
                decision,
                status: 'approved',
                ...(approvedVia === 'client' ? { approvedVia } : {}),
              },
            });
          }
        }
      } catch (error) {
        if (error instanceof TrustedAuthError) {
          return sendTrustedAuthError(reply, error);
        }
        throw error;
      }
    },
  );

  // NOT-597: human-approved assignment for unassigned (headerless)
  // folders. Creation is request-only and binds nothing; the deck is
  // chosen by the human at resolve time. The folder path comes from the
  // agent's `workspace` argument, is validated here, and is displayed in
  // full to the approver — it is only trusted after approval.
  fastify.post<{ Body: { mcpSessionId?: string; workspace?: string; workspaceRoot?: string; reason?: string } }>(
    '/deck-assignment',
    async (request, reply) => {
      try {
        const { validateAssignmentWorkspace } = await import('../deck-assignment-validation');
        const mcpSessionId = request.body?.mcpSessionId?.trim();
        if (!mcpSessionId) {
          return reply.status(400).send({ success: false, error: 'mcpSessionId required' });
        }
        const rawWorkspace = request.body?.workspaceRoot ?? request.body?.workspace;
        const validated = validateAssignmentWorkspace(rawWorkspace);
        if (!validated.ok) {
          return reply.status(400).send({ success: false, error: validated.error });
        }
        const reason = typeof request.body?.reason === 'string' ? request.body.reason.trim() : '';
        const record = store.createDeckAssignmentRequest({
          mcpSessionId,
          workspaceRoot: validated.workspaceRoot,
          ...(reason ? { reason } : {}),
        });
        return reply.send({
          success: true,
          data: {
            requestId: record.requestId,
            status: record.status,
            createdAt: record.createdAt,
            expiresAt: record.expiresAt,
            workspaceRoot: validated.workspaceRoot,
            presentation: {
              kind: 'deck_assignment_request',
              title: 'Assign a deck to this folder?',
              body:
                `Agent requested a deck assignment for folder "${validated.workspaceRoot}". ` +
                `No deck is assigned yet; a human must pick the deck. The session stays unassigned until approval.`,
              status: record.status,
              expiresAt: record.expiresAt,
              channels: ['host-elicitation', 'browser'],
            },
          },
        });
      } catch (error) {
        if (error instanceof TrustedAuthError) {
          return sendTrustedAuthError(reply, error);
        }
        throw error;
      }
    },
  );

  // NOT-597: menubar/dashboard pending inbox for assignment requests.
  // Mirrors the deck-switch pending endpoint: display-safe labels plus
  // the full folder path (the human verifies it) and a secret-free
  // approval path.
  fastify.get('/deck-assignment/pending', async (_request, reply) => {
    const pending = store.listPendingDeckAssignmentRequests();
    const data = pending.map((record) => {
      const approvalPath = `/deck-assignment/approve?request=${encodeURIComponent(record.requestId)}`;
      return {
        requestId: record.requestId,
        mcpSessionId: record.mcpSessionId,
        workspaceRoot: record.workspaceRoot,
        ...(record.reason ? { reason: record.reason } : {}),
        status: record.status,
        createdAt: record.createdAt,
        expiresAt: record.expiresAt,
        approvalPath,
      };
    });
    return reply.send({ success: true, data });
  });

  // NOT-597: MCP promotion poll. The MCP server calls this after a
  // dashboard approval to bind the same session without a reload.
  // Returns the consumed assignment (with runtime session + deck) or
  // 404 when nothing is consumed for the session.
  fastify.get<{ Params: { mcpSessionId: string } }>(
    '/deck-assignment/by-mcp/:mcpSessionId',
    async (request, reply) => {
      const mcpSessionId = request.params.mcpSessionId?.trim();
      if (!mcpSessionId) {
        return reply.status(400).send({ success: false, error: 'mcpSessionId required' });
      }
      const record = store.getConsumedDeckAssignmentByMcp(mcpSessionId);
      if (!record || !record.runtimeSessionId || !record.deckId) {
        return reply.status(404).send({ success: false, error: 'No consumed assignment for session' });
      }
      const deck = await fastify.db.getDeck(record.deckId);
      return reply.send({
        success: true,
        data: {
          requestId: record.requestId,
          status: record.status,
          mcpSessionId: record.mcpSessionId,
          workspaceRoot: record.workspaceRoot,
          runtimeSessionId: record.runtimeSessionId,
          deckId: record.deckId,
          ...(deck ? { deckName: deck.name } : {}),
          ...(record.decision ? { decision: record.decision } : {}),
        },
      });
    },
  );

  fastify.get<{ Params: { requestId: string } }>(
    '/deck-assignment/:requestId',
    async (request, reply) => {
      try {
        const requestId = request.params.requestId?.trim();
        if (!requestId) {
          return reply.status(400).send({ success: false, error: 'requestId required' });
        }
        const record = store.getDeckAssignmentRequest(requestId);
        if (!record) {
          return reply.status(404).send({ success: false, error: 'Deck-assignment request not found' });
        }
        const principal = request.requestPrincipal;
        if (principal?.kind !== 'dashboard') {
          // Agent view: lifecycle only, no folder path beyond what the
          // agent supplied and no deck (the human picks it).
          return reply.send({
            success: true,
            data: {
              requestId: record.requestId,
              status: record.status,
              createdAt: record.createdAt,
              expiresAt: record.expiresAt,
            },
          });
        }
        const deck = record.deckId ? await fastify.db.getDeck(record.deckId) : null;
        return reply.send({
          success: true,
          data: {
            requestId: record.requestId,
            status: record.status,
            createdAt: record.createdAt,
            expiresAt: record.expiresAt,
            resolvedAt: record.resolvedAt,
            mcpSessionId: record.mcpSessionId,
            workspaceRoot: record.workspaceRoot,
            ...(record.reason ? { reason: record.reason } : {}),
            ...(record.runtimeSessionId ? { runtimeSessionId: record.runtimeSessionId } : {}),
            ...(record.deckId ? { deckId: record.deckId } : {}),
            ...(deck ? { deckName: deck.name } : {}),
            ...(record.decision ? { decision: record.decision } : {}),
          },
        });
      } catch (error) {
        if (error instanceof TrustedAuthError) {
          return sendTrustedAuthError(reply, error);
        }
        throw error;
      }
    },
  );

  fastify.post<{ Params: { requestId: string } }>(
    '/deck-assignment/:requestId/resolve',
    async (request, reply) => {
      try {
        const requestId = request.params.requestId?.trim();
        if (!requestId) {
          return reply.status(400).send({ success: false, error: 'requestId required' });
        }
        const body = (request.body ?? {}) as { deckId?: unknown; decision?: unknown };
        const decision = typeof body.decision === 'string' ? body.decision.trim() : '';
        if (decision !== 'session' && decision !== 'workspace-default' && decision !== 'decline') {
          return reply.status(400).send({
            success: false,
            error: 'decision must be one of: session, workspace-default, decline',
          });
        }
        const deckId = typeof body.deckId === 'string' ? body.deckId.trim() : '';
        if (decision !== 'decline' && !deckId) {
          return reply.status(400).send({ success: false, error: 'deckId required' });
        }
        if (decision !== 'decline') {
          const target = await fastify.db.getDeck(deckId);
          if (!target) {
            return reply.status(404).send({ success: false, error: 'Deck not found' });
          }
        }
        const { validateAssignmentWorkspace } = await import('../deck-assignment-validation');
        const result = store.applyDeckAssignmentResolution(
          requestId,
          decision === 'decline' ? { decision } : { deckId, decision },
          {
            validateWorkspace: (workspaceRoot) => {
              const validated = validateAssignmentWorkspace(workspaceRoot);
              return validated.ok ? { ok: true } : { ok: false, error: validated.error };
            },
          },
        );
        switch (result.outcome) {
          case 'not-found':
            return reply.status(404).send({ success: false, error: 'Deck-assignment request not found' });
          case 'expired':
            throw new TrustedAuthError('DECK_SWITCH_EXPIRED', 'Deck-assignment request expired');
          case 'already-resolved':
            return reply.status(409).send({
              success: false,
              error: `Deck-assignment request already resolved (status=${result.request.status})`,
              error_code: 'DECK_SWITCH_CONSUMED',
              status: result.request.status,
            });
          case 'target-missing':
            return reply.status(404).send({ success: false, error: 'Deck not found' });
          case 'workspace-invalid':
            return reply.status(400).send({ success: false, error: result.error });
          case 'assignment-failed':
            return reply.status(500).send({
              success: false,
              error: `Workspace assignment write failed: ${result.error}`,
            });
          case 'declined':
            return reply.send({
              success: true,
              data: { requestId, decision, status: 'declined' },
            });
          case 'resolved': {
            const deck = await fastify.db.getDeck(result.deckId);
            const liveRegistry = fastify.liveDisplayRegistry as LiveDisplayRegistry | undefined;
            if (deck && liveRegistry && result.request.mcpSessionId) {
              // The commit created the runtime session; upsert the live
              // entry so the statusline names the new deck without reload.
              // Session scope still leaves use.json untouched — only the
              // in-memory live entry moves.
              try {
                liveRegistry.upsert({
                  mcpSessionId: result.request.mcpSessionId,
                  workspaceRoot: result.workspaceRoot,
                  deckId: deck.id,
                  deckName: deck.name,
                  source: 'session_override',
                  cardCounts: countDeckCards(deck),
                  updatedAt: new Date().toISOString(),
                });
              } catch {
                // Best effort; the binding is already committed.
              }
            }
            return reply.send({
              success: true,
              data: {
                requestId,
                decision: result.decision,
                status: 'consumed',
                deckId: result.deckId,
                ...(deck ? { deckName: deck.name } : {}),
                workspaceRoot: result.workspaceRoot,
                runtimeSessionId: result.runtimeSessionId,
                mcpSessionId: result.request.mcpSessionId,
              },
            });
          }
        }
      } catch (error) {
        if (error instanceof TrustedAuthError) {
          return sendTrustedAuthError(reply, error);
        }
        throw error;
      }
    },
  );

  fastify.post<{ Body: { mcpSessionId: string } }>(
    '/mcp/disconnect-deck',
    async (request, reply) => {
      try {
        const mcpSessionId = request.body.mcpSessionId?.trim();
        if (!mcpSessionId) {
          return reply.status(400).send({ success: false, error: 'mcpSessionId required' });
        }

        const session = store.findActiveRuntimeSessionByMcpSessionId(mcpSessionId);
        if (session) {
          store.revokeRuntimeSession(session.sessionId);
        }

        return reply.send({ success: true, data: { revoked: Boolean(session) } });
      } catch (error) {
        if (error instanceof TrustedAuthError) {
          return sendTrustedAuthError(reply, error);
        }
        throw error;
      }
    },
  );
}

export async function registerDashboardAuthRoutes(fastify: FastifyInstance) {
  const store = fastify.trustedSessionStore;

  const hostedCookie = (token: string, maxAgeSeconds: number) =>
    `${AGENT_DECK_DASHBOARD_COOKIE}=${encodeURIComponent(token)}; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}`;

  // Authenticated dashboard capability discovery. The Grants navigation and
  // page use this rather than inferring deployment mode from the browser URL.
  fastify.get('/context', async (_request, reply) => {
    return reply.send({
      success: true,
      data: { hosted: process.env.AGENT_DECK_HOSTED_MODE === '1' },
    });
  });

  fastify.post<{
    Body: { owner?: unknown; credential?: unknown; bootstrapSecret?: unknown };
  }>('/sign-in', async (request, reply) => {
    if (process.env.AGENT_DECK_HOSTED_MODE !== '1') {
      return reply.status(404).send({ success: false, error: 'Not found' });
    }

    const owner = typeof request.body?.owner === 'string' ? request.body.owner : '';
    const credential =
      typeof request.body?.credential === 'string' ? request.body.credential : '';
    const bootstrapSecret =
      typeof request.body?.bootstrapSecret === 'string' ? request.body.bootstrapSecret : '';
    let authenticated = await fastify.ownerAuthProvider.authenticate({ owner, credential });
    if (!authenticated && bootstrapSecret) {
      await fastify.ownerAuthProvider.bootstrap({ owner, credential, bootstrapSecret });
      authenticated = await fastify.ownerAuthProvider.authenticate({ owner, credential });
    }
    if (!authenticated) {
      fastify.auditStore?.append({
        actor: 'owner',
        event: 'owner.sign_in_failed',
        targetId: 'owner',
        outcome: 'denied',
        reasonCode: 'invalid_credentials',
      });
      return reply.status(401).send({ success: false, error: 'Invalid owner credentials' });
    }

    const token = store.createDashboardSession({
      idleMs: HOSTED_DASHBOARD_IDLE_MS,
      absoluteMs: HOSTED_DASHBOARD_ABSOLUTE_MS,
    });
    reply.header(
      'Set-Cookie',
      hostedCookie(token, Math.floor(HOSTED_DASHBOARD_ABSOLUTE_MS / 1000)),
    );
    fastify.auditStore?.append({
      actor: 'owner',
      event: 'owner.sign_in_succeeded',
      targetId: 'owner',
      outcome: 'succeeded',
      reasonCode: null,
    });
    return reply.send({ success: true, data: { authenticated: true } });
  });

  fastify.post('/logout', async (request, reply) => {
    if (process.env.AGENT_DECK_HOSTED_MODE !== '1') {
      return reply.status(404).send({ success: false, error: 'Not found' });
    }
    const token = parseDashboardCookie(request);
    if (token) {
      store.revokeDashboardSession(token);
    }
    reply.header('Set-Cookie', hostedCookie('', 0));
    return reply.send({ success: true, data: { authenticated: false } });
  });

  fastify.post('/revoke-all', async (_request, reply) => {
    if (process.env.AGENT_DECK_HOSTED_MODE !== '1') {
      return reply.status(404).send({ success: false, error: 'Not found' });
    }
    store.revokeAllDashboardSessions();
    reply.header('Set-Cookie', hostedCookie('', 0));
    return reply.send({ success: true, data: { authenticated: false } });
  });

  fastify.post('/bootstrap/nonce', async (request, reply) => {
    try {
      await requireTrustedWriterBearer(request);

      const nonce = randomBytes(24).toString('base64url');
      const expiresAt = new Date(Date.now() + DASHBOARD_NONCE_TTL_MS).toISOString();
      store.createDashboardNonce(nonce, expiresAt);

      return reply.send({ success: true, data: { nonce, expiresInMs: DASHBOARD_NONCE_TTL_MS } });
    } catch (error) {
      if (error instanceof TrustedAuthError) {
        return sendTrustedAuthError(reply, error);
      }
      throw error;
    }
  });

  fastify.post<{ Body: { nonce: string } }>('/bootstrap/session', async (request, reply) => {
    const { nonce } = request.body;
    if (!store.consumeDashboardNonce(nonce)) {
      return reply.status(410).send({ success: false, error: 'Bootstrap nonce expired or invalid' });
    }

    const token = store.createDashboardSession();
    // Secure omitted intentionally — dashboard is localhost-http in v1.
    reply.header(
      'Set-Cookie',
      `${AGENT_DECK_DASHBOARD_COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(DASHBOARD_COOKIE_MAX_AGE_MS / 1000)}`,
    );

    return reply.send({ success: true, data: { authenticated: true } });
  });
}

declare module 'fastify' {
  interface FastifyInstance {
    trustedSessionStore: TrustedSessionStore;
    ownerAuthProvider: OwnerAuthProvider;
  }
}
