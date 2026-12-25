import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { AGENT_DECK_STANDING_ADMIN_HEADER } from '@agent-deck/shared';

import { authenticateRunGrant } from '../agent-run-api/auth';
import { parseBearerToken } from '../lib/http-auth';
import {
  LAUNCH_PROOF_REQUIRED_MESSAGE,
  enforcePolicy,
  requireTrustedWriterBearer,
  resolveDashboardPrincipal,
  resolveRequestPrincipal,
  sendTrustedAuthError,
  TrustedAuthError,
  type RequestPrincipal,
} from './auth';
import { readAdminSecretFromEnvOrFile, verifyAdminSecret } from './admin-secret';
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

/** True when a registered Fastify route pattern matches method + pathname. */
function hasRegisteredRoute(method: string, pathname: string): boolean {
  return registeredHttpRoutes.some((route) => {
    if (route.method !== method) {
      return false;
    }
    const pattern = route.url
      .split('/')
      .map((segment) =>
        segment.startsWith(':') ? '[^/]+' : segment === '*' ? '.*' : segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
      )
      .join('/');
    return new RegExp(`^${pattern}$`).test(pathname);
  });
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
      // NOT-1435: a path with no policy row and no registered route is
      // simply gone (e.g. the retired grant capabilities route). Answer
      // the 404 here instead of falling through: the raw path may be an
      // encoded variant (e.g. %61 for 'a') that matches no registered
      // pattern here but decodes to a real route in Fastify's router,
      // and falling through would run that handler unauthenticated.
      // A registered route that is missing its policy row stays
      // fail-closed with a 403.
      if (hasRegisteredRoute(request.method.toUpperCase(), pathname)) {
        return sendTrustedAuthError(
          reply,
          new TrustedAuthError('DASHBOARD_REQUIRED', `No authorization policy for ${request.method} ${pathname}`),
        );
      }
      return reply.status(404).send({ success: false, error: 'Not found' });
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

    if (policy === 'requireLaunchProof') {
      // NOT-1439: the admin secret (dashboard bearer/cookie, or the
      // standing-admin header) lists every deck; a key lists only its
      // decks (the launch handler filters). Neither proof gets the
      // uniform 401 GRANT_REQUIRED naming the fix.
      const owner = await resolveDashboardPrincipal(request, fastify.trustedSessionStore);
      if (owner) {
        request.requestPrincipal = owner;
        return;
      }
      const standing = request.headers[AGENT_DECK_STANDING_ADMIN_HEADER];
      const standingValue = typeof standing === 'string' ? standing : '';
      if (standingValue) {
        const expected = await readAdminSecretFromEnvOrFile();
        if (expected && verifyAdminSecret(standingValue, expected)) {
          request.requestPrincipal = { kind: 'dashboard' };
          return;
        }
      }
      const bearer = parseBearerToken(request);
      if (bearer) {
        const grant = fastify.grantStore?.authenticateToken(bearer) ?? null;
        if (grant) {
          request.requestPrincipal = { kind: 'grant', grant };
          return;
        }
      }
      return sendTrustedAuthError(
        reply,
        new TrustedAuthError('GRANT_REQUIRED', LAUNCH_PROOF_REQUIRED_MESSAGE),
      );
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
