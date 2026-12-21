import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { authenticateRunGrant } from '../agent-run-api/auth';
import type { GrantPrincipal } from '../auth/client-grants';
import { parseBearerToken } from '../lib/http-auth';
import {
  enforcePolicy,
  requireTrustedWriterBearer,
  resolveDashboardPrincipal,
  resolveRequestPrincipal,
  sendTrustedAuthError,
  TrustedAuthError,
  type RequestPrincipal,
} from './auth';
import {
  findUnmatchedRoutes,
  resolveRoutePolicy,
  shouldApplyHttpPolicy,
  type RegisteredRoute,
} from './route-policy-registry';

declare module 'fastify' {
  interface FastifyRequest {
    requestPrincipal?: RequestPrincipal;
  }
}

export const registeredHttpRoutes: RegisteredRoute[] = [];

/**
 * NOT-1313: the MCP tool each grant-authenticated HTTP route stands in
 * for. A grant carrying an explicit `allowedTools` allowlist (scoped
 * runner grants) may only use a route whose tool it lists; legacy grants
 * with no allowlist keep the full retained skill/feedback surface.
 */
function grantAllowsRoute(grant: GrantPrincipal, method: string, pathname: string): boolean {
  if (!grant.allowedTools || grant.allowedTools.length === 0) {
    return true;
  }
  const tool =
    method === 'POST' && pathname === '/api/playbook-patches'
      ? 'propose_playbook_patch'
      : method === 'GET' && /^\/api\/playbooks\/[^/]+$/.test(pathname)
        ? 'get_playbook'
        : null;
  return tool !== null && grant.allowedTools.includes(tool);
}

export function registerHttpPolicyHook(fastify: FastifyInstance): void {
  registeredHttpRoutes.length = 0;

  fastify.addHook('onRoute', (routeOptions) => {
    const methods = Array.isArray(routeOptions.method)
      ? routeOptions.method
      : [routeOptions.method];
    for (const method of methods) {
      registeredHttpRoutes.push({
        method: String(method).toUpperCase(),
        url: routeOptions.url,
      });
    }
  });

  fastify.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
    const pathname = request.url.split('?')[0];
    if (!shouldApplyHttpPolicy(pathname)) {
      return;
    }
    if (request.method === 'HEAD') {
      return;
    }

    const policy = resolveRoutePolicy(request.method, pathname);
    if (!policy) {
      return sendTrustedAuthError(
        reply,
        new TrustedAuthError('DASHBOARD_REQUIRED', `No authorization policy for ${request.method} ${pathname}`),
      );
    }

    if (policy === 'allowPublic') {
      request.requestPrincipal = { kind: 'public' };
      return;
    }

    if (policy === 'requireTrustedWriter') {
      try {
        await requireTrustedWriterBearer(request);
        request.requestPrincipal = { kind: 'dashboard' };
      } catch (error) {
        if (error instanceof TrustedAuthError) {
          return sendTrustedAuthError(reply, error);
        }
        throw error;
      }
      return;
    }

    if (policy === 'requireAgentGrantOrDashboard') {
      const owner = await resolveDashboardPrincipal(request, fastify.trustedSessionStore);
      if (owner) {
        request.requestPrincipal = owner;
        return;
      }
      const bearer = parseBearerToken(request);
      if (bearer) {
        // A presented bearer must authenticate as a live grant — invalid
        // or revoked tokens are rejected here with no fallback to the
        // session header, matching the MCP grant listener.
        const grant = fastify.grantStore?.authenticateToken(bearer) ?? null;
        if (!grant) {
          return sendTrustedAuthError(
            reply,
            new TrustedAuthError('GRANT_REQUIRED', 'A valid agent grant bearer token is required'),
          );
        }
        if (!grantAllowsRoute(grant, request.method, pathname)) {
          return sendTrustedAuthError(
            reply,
            new TrustedAuthError('RESOURCE_OUT_OF_SCOPE', 'Grant does not allow this tool'),
          );
        }
        request.requestPrincipal = { kind: 'grant', grant };
        return;
      }
      // No bearer: fall through to agent-session resolution below.
    }

    if (policy === 'requireRunGrantOrDashboard') {
      const owner = await resolveDashboardPrincipal(request, fastify.trustedSessionStore);
      if (owner) {
        request.requestPrincipal = owner;
        return;
      }
    }

    if (policy === 'requireRunGrant' || policy === 'requireRunGrantOrDashboard') {
      const grant = authenticateRunGrant(request, fastify);
      if (grant instanceof TrustedAuthError) {
        return sendTrustedAuthError(reply, grant);
      }
      request.requestPrincipal = { kind: 'grant', grant };
      return;
    }

    try {
      const principal = await resolveRequestPrincipal(request, fastify.trustedSessionStore);
      enforcePolicy(policy, principal);
      request.requestPrincipal = principal;
    } catch (error) {
      if (error instanceof TrustedAuthError) {
        return sendTrustedAuthError(reply, error);
      }
      throw error;
    }
  });
}

export function assertAllRoutesHavePolicies(routes: RegisteredRoute[] = registeredHttpRoutes): void {
  const unmatched = findUnmatchedRoutes(routes);
  if (unmatched.length > 0) {
    const lines = unmatched.map((route) => `${route.method} ${route.url}`).join('\n');
    throw new Error(`HTTP routes missing authorization policy:\n${lines}`);
  }
}
