import { FastifyRequest } from 'fastify';
import {
  AGENT_DECK_AGENT_CLIENT,
  AGENT_DECK_CLIENT_HEADER,
  Deck,
  Service,
  httpStatusForTrustedError,
  trustedSessionError,
  type TrustedSessionErrorCode,
} from '@agent-deck/shared';
import { stripAuthorizationHeader } from '../export-import/sanitize-for-export';
import { isDashboardAuthenticated } from './dashboard-auth';

export type ClientScope = 'dashboard' | 'agent';

/** Remove secrets from service payloads returned to agent clients. */
export function sanitizeServiceForAgent(service: Service): Service {
  return {
    ...service,
    oauthClientSecret: undefined,
    oauthAccessToken: undefined,
    oauthRefreshToken: undefined,
    oauthState: undefined,
    // Same secret-header classifier as the vault split + git store — one source of truth.
    headers: stripAuthorizationHeader(service.headers),
    localEnv: undefined,
  };
}

export function sanitizeDeckForAgent(deck: Deck): Deck {
  return {
    ...deck,
    services: deck.services?.map(sanitizeServiceForAgent) ?? [],
  };
}

/** Dashboard vs agent data shaping — uses {@link isDashboardAuthenticated} (policy-hook principal + cookie fallback). */
export function getClientScope(request: FastifyRequest): ClientScope {
  return isDashboardAuthenticated(request) ? 'dashboard' : 'agent';
}

export function isDashboardClient(request: FastifyRequest): boolean {
  return isDashboardAuthenticated(request);
}

export class ClientScopeError extends Error {
  constructor(
    public readonly code: TrustedSessionErrorCode,
    message?: string,
  ) {
    super(message ?? clientScopeErrorMessage(code));
    this.name = 'ClientScopeError';
  }
}

export class DashboardOnlyError extends ClientScopeError {
  constructor(message = 'This operation requires the Agent Deck dashboard client') {
    super('DASHBOARD_REQUIRED', message);
    this.name = 'DashboardOnlyError';
  }
}

function clientScopeErrorMessage(code: TrustedSessionErrorCode): string {
  switch (code) {
    case 'DASHBOARD_REQUIRED':
      return 'This operation requires the Agent Deck dashboard client';
    case 'GRANT_REQUIRED':
      return 'Dashboard authentication required';
    default:
      return 'Client scope denied';
  }
}

export function requireDashboardClient(request: FastifyRequest): void {
  if (isDashboardClient(request)) {
    return;
  }

  const principal = request.requestPrincipal;
  if (!principal || principal.kind === 'public') {
    throw new ClientScopeError('GRANT_REQUIRED');
  }
  throw new DashboardOnlyError();
}

export function requireAgentClient(request: FastifyRequest): void {
  const value = request.headers[AGENT_DECK_CLIENT_HEADER];
  if (typeof value !== 'string' || value.toLowerCase() !== AGENT_DECK_AGENT_CLIENT) {
    throw new AgentClientOnlyError();
  }
}

export class AgentClientOnlyError extends Error {
  constructor(message = 'This operation requires an Agent Deck agent client') {
    super(message);
    this.name = 'AgentClientOnlyError';
  }
}

export function clientScopeFailureResponse(error: unknown): {
  status: number;
  body: ReturnType<typeof trustedSessionError> | { success: false; error: string };
} {
  if (error instanceof ClientScopeError) {
    return {
      status: httpStatusForTrustedError(error.code),
      body: trustedSessionError(error.code, error.message),
    };
  }

  const message = error instanceof Error ? error.message : 'Internal server error';
  return { status: 500, body: { success: false, error: message } };
}

/** Agent clients only see deck-scoped cards for decks other than the bound deck. */
export function applyDeckScope(
  deck: Deck,
  scope: ClientScope,
  visibleDeckId?: string,
): Deck {
  if (scope === 'dashboard') {
    return deck;
  }
  const sanitized = sanitizeDeckForAgent(deck);
  if (visibleDeckId && deck.id === visibleDeckId) {
    return sanitized;
  }
  return { ...sanitized, credentials: [], playbooks: [] };
}

/** @deprecated Use applyDeckScope */
export function applyDeckCredentialScope(
  deck: Deck,
  scope: ClientScope,
  visibleDeckId?: string,
): Deck {
  return applyDeckScope(deck, scope, visibleDeckId);
}