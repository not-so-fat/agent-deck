import type { FastifyReply, FastifyRequest } from 'fastify';

import {
  AGENT_DECK_SESSION_HEADER,
  AGENT_DECK_STANDING_ADMIN_HEADER,
  type AgentSessionMode,
  type RuntimeSession,
  type TrustedSessionErrorCode,
  httpStatusForTrustedError,
  trustedSessionError,
} from '@agent-deck/shared';

import type { GrantPrincipal } from '../auth/client-grants';
import { parseBearerToken } from '../lib/http-auth';
import { parseDashboardCookie } from '../lib/dashboard-auth';
import { readAdminSecretFromEnvOrFile, verifyAdminSecret } from './admin-secret';
import type { TrustedSessionStore } from './store';

export type AuthPolicy =
  | 'allowPublic'
  | 'requireTrustedWriter'
  | 'requireAgentResource'
  | 'requireAgentOrDashboard'
  /** NOT-1313: dashboard, agent session, or a live bearer grant scoped to its default deck (skill/feedback only). */
  | 'requireAgentGrantOrDashboard'
  | 'requireDeckAdmin'
  | 'requireDashboard'
  /** Remote bearer grant with the explicit agent-run capability (NOT-480). */
  | 'requireRunGrant'
  /** Run grant, or the owner dashboard inspecting any run (NOT-481). */
  | 'requireRunGrantOrDashboard';

export type RequestPrincipal =
  | { kind: 'public' }
  | { kind: 'dashboard' }
  | {
      kind: 'agent';
      session: RuntimeSession;
      mode: AgentSessionMode;
      deckId: string;
    }
  /** Bearer grant on an agent-run route; deck scope is checked per run. */
  | { kind: 'grant'; grant: GrantPrincipal };

export class TrustedAuthError extends Error {
  constructor(
    public readonly code: TrustedSessionErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'TrustedAuthError';
  }
}

const GRANT_REQUIRED_MESSAGE = 'No deck selected for this connection';

export async function resolveDashboardPrincipal(
  request: FastifyRequest,
  store: TrustedSessionStore,
): Promise<RequestPrincipal | null> {
  const dashboardToken = parseDashboardCookie(request);
  if (dashboardToken && store.validateAndTouchDashboardSession(dashboardToken)) {
    return { kind: 'dashboard' };
  }

  const bearer = parseBearerToken(request);
  if (bearer) {
    const expected = await readAdminSecretFromEnvOrFile();
    if (expected && verifyAdminSecret(bearer, expected)) {
      return { kind: 'dashboard' };
    }
  }

  return null;
}

function resolveAgentFromSessionHeader(
  request: FastifyRequest,
  store: TrustedSessionStore,
): RuntimeSession | null {
  const sessionHeader = request.headers[AGENT_DECK_SESSION_HEADER];
  const sessionId = typeof sessionHeader === 'string' ? sessionHeader.trim() : '';
  if (!sessionId) {
    return null;
  }

  const row = store.getRuntimeSessionRow(sessionId);
  if (!row) {
    throw new TrustedAuthError('SESSION_INVALID', 'Runtime session absent or expired');
  }
  if (row.revoked_at) {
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

export async function resolveRequestPrincipal(
  request: FastifyRequest,
  store: TrustedSessionStore,
): Promise<RequestPrincipal> {
  const dashboard = await resolveDashboardPrincipal(request, store);
  if (dashboard) {
    return dashboard;
  }

  const sessionFromHeader = resolveAgentFromSessionHeader(request, store);
  if (sessionFromHeader) {
    return {
      kind: 'agent',
      session: sessionFromHeader,
      mode: sessionFromHeader.mode,
      deckId: sessionFromHeader.deckId,
    };
  }

  throw new TrustedAuthError('GRANT_REQUIRED', GRANT_REQUIRED_MESSAGE);
}

export async function requireTrustedWriterBearer(request: FastifyRequest): Promise<void> {
  const bearer = parseBearerToken(request);
  const expected = await readAdminSecretFromEnvOrFile();
  if (!bearer || !expected || !verifyAdminSecret(bearer, expected)) {
    throw new TrustedAuthError('DASHBOARD_REQUIRED', 'Trusted writer authentication required');
  }
}

/**
 * NOT-1439: whether the request presents the box's admin secret in the
 * `x-agent-deck-standing-admin` header (the same proof `/mcp` clients
 * send). Verified in constant time; never logged or echoed.
 */
export async function hasCorrectStandingAdminHeader(request: FastifyRequest): Promise<boolean> {
  const presented = request.headers[AGENT_DECK_STANDING_ADMIN_HEADER];
  const secret = typeof presented === 'string' ? presented : '';
  if (!secret) {
    return false;
  }
  const expected = await readAdminSecretFromEnvOrFile();
  return Boolean(expected && verifyAdminSecret(secret, expected));
}

export function enforcePolicy(policy: AuthPolicy, principal: RequestPrincipal): void {
  if (policy === 'allowPublic') {
    return;
  }

  if (policy === 'requireDashboard') {
    if (principal.kind !== 'dashboard') {
      throw new TrustedAuthError('DASHBOARD_REQUIRED', 'Dashboard authentication required');
    }
    return;
  }

  if (policy === 'requireAgentOrDashboard' || policy === 'requireAgentGrantOrDashboard') {
    if (principal.kind === 'dashboard' || principal.kind === 'agent') {
      return;
    }
    throw new TrustedAuthError('GRANT_REQUIRED', GRANT_REQUIRED_MESSAGE);
  }

  // Dashboard OR agent-admin (PRD §4: create deck is Yes for both).
  if (policy === 'requireDeckAdmin') {
    if (principal.kind === 'dashboard') {
      return;
    }
    if (principal.kind === 'agent' && principal.mode === 'agent-admin') {
      return;
    }
    if (principal.kind === 'agent') {
      throw new TrustedAuthError('ADMIN_REQUIRED', 'This needs an admin session. Connect with the admin secret.');
    }
    throw new TrustedAuthError('GRANT_REQUIRED', GRANT_REQUIRED_MESSAGE);
  }

  if (principal.kind !== 'agent') {
    throw new TrustedAuthError('GRANT_REQUIRED', GRANT_REQUIRED_MESSAGE);
  }
}

export function sendTrustedAuthError(reply: FastifyReply, error: TrustedAuthError): void {
  const body = trustedSessionError(error.code, error.message);
  reply.status(httpStatusForTrustedError(error.code)).send(body);
}

export function getAgentDeckId(principal: RequestPrincipal): string | null {
  if (principal.kind === 'agent') return principal.deckId;
  return null;
}

export function isDashboardPrincipal(principal: RequestPrincipal): boolean {
  return principal.kind === 'dashboard';
}

export function isAgentAdmin(principal: RequestPrincipal): boolean {
  return principal.kind === 'agent' && principal.mode === 'agent-admin';
}
