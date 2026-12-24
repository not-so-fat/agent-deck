import type { FastifyInstance } from 'fastify';

import type { ClientGrantStore } from '../auth/client-grants';
import { resolveDeckRef } from '../lib/deck-resolve';

/**
 * NOT-318: owner-only per-agent remote grant issuance.
 *
 * All routes are dashboard-authenticated (see the route-policy
 * registry): the owner's dashboard cookie or admin-secret bearer. Remote
 * agent tokens can never mint grants.
 *
 * The bearer secret exists in exactly one response: the create response,
 * shown once. List/revoke responses carry ids and labels only — never the
 * secret, never the verifier, never an Authorization value.
 *
 * NOT-1393: per-run runner grants and their renew/revoke-mint lifecycle
 * are retired. This API issues standing agent grants only; a create
 * request presenting retired per-run scope (`runId`, `workspaceRoot`,
 * `profile`, `submitter`, `allowedTools`, `repository`, or `issuer`)
 * fails closed with 400 and mints nothing, and the old renew endpoint
 * answers a stable retired 404. Deck provides playbooks, services,
 * credentials, and feedback; Runner owns execution.
 *
 * NOT-1435: a key is a label and a deck list only. The retired run
 * capability fields (`runsEnabled`, `finalizationEnabled`) fail issuance
 * closed with 400, and the old capabilities endpoint is gone (404, no
 * route-policy row).
 */

type CreateGrantBody = {
  label?: string;
  defaultDeck?: string;
  allowedDecks?: string[];
  /**
   * NOT-1435: retired run capabilities. A key is a label and a deck list
   * only; presenting either field fails issuance closed (400) — they are
   * never silently ignored into a standing grant.
   */
  runsEnabled?: unknown;
  finalizationEnabled?: unknown;
  expiresAt?: string | null;
  /**
   * NOT-1393 retired per-run runner-grant scope. Any of these fields
   * present fails issuance closed (400) — they are never silently
   * ignored into a standing grant.
   */
  runId?: string;
  workspaceRoot?: string;
  profile?: string;
  submitter?: string;
  allowedTools?: string[];
  repository?: unknown;
  issuer?: unknown;
};

/** True when a create body presents any retired per-run runner-grant field. */
function presentsRetiredRunnerScope(body: CreateGrantBody | undefined): boolean {
  if (!body) {
    return false;
  }
  return (
    body.runId !== undefined ||
    body.workspaceRoot !== undefined ||
    body.profile !== undefined ||
    body.submitter !== undefined ||
    body.allowedTools !== undefined ||
    (body.repository !== undefined && body.repository !== null) ||
    (body.issuer !== undefined && body.issuer !== null && String(body.issuer).trim() !== '')
  );
}

export async function registerAgentGrantRoutes(fastify: FastifyInstance) {
  const grants = grantStoreOf(fastify);

  fastify.get('/agent-grants', async (_request, reply) => {
    return reply.send({ success: true, data: grants.listGrants() });
  });

  fastify.post<{ Body: CreateGrantBody }>('/agent-grants', async (request, reply) => {
    const { label, defaultDeck, allowedDecks, expiresAt } = request.body ?? {};

    if (!label?.trim()) {
      return reply.status(400).send({ success: false, error: 'label required' });
    }
    if (!defaultDeck?.trim()) {
      return reply.status(400).send({ success: false, error: 'defaultDeck required' });
    }
    if (presentsRetiredRunnerScope(request.body)) {
      return reply.status(400).send({
        success: false,
        error:
          'per-run runner grants are retired (NOT-1393); create a standing agent grant instead',
      });
    }
    // NOT-1435: run capabilities were removed from keys. Presenting either
    // retired field is a 400 naming it, and mints nothing.
    for (const field of ['runsEnabled', 'finalizationEnabled'] as const) {
      if (request.body?.[field] !== undefined) {
        return reply.status(400).send({
          success: false,
          error: `${field} is no longer supported: a key is a label and a deck list only`,
        });
      }
    }

    const resolvedDefault = await resolveDeckRef(fastify.db, defaultDeck.trim());
    if (!resolvedDefault) {
      return reply.status(404).send({ success: false, error: 'defaultDeck not found' });
    }

    const resolvedAllowed: string[] = [];
    for (const ref of allowedDecks ?? []) {
      if (typeof ref !== 'string' || !ref.trim()) {
        return reply.status(400).send({ success: false, error: 'allowedDecks must be deck ids or names' });
      }
      const deck = await resolveDeckRef(fastify.db, ref.trim());
      if (!deck) {
        return reply.status(404).send({ success: false, error: `allowed deck not found: ${ref.trim()}` });
      }
      resolvedAllowed.push(deck.id);
    }

    if (expiresAt !== undefined && expiresAt !== null) {
      if (typeof expiresAt !== 'string' || !Number.isFinite(Date.parse(expiresAt))) {
        return reply.status(400).send({ success: false, error: 'expiresAt must be an ISO timestamp' });
      }
      if (Date.parse(expiresAt) <= Date.now()) {
        return reply.status(400).send({ success: false, error: 'expiresAt must be in the future' });
      }
    }

    const issued = grants.issueGrant({
      label: label.trim(),
      defaultDeck: resolvedDefault.id,
      allowedDecks: resolvedAllowed.length > 0 ? resolvedAllowed : [resolvedDefault.id],
      ...(expiresAt ? { expiresAt } : {}),
    });

    fastify.auditStore?.append({
      actor: 'owner',
      event: 'grant.created',
      targetId: issued.grant.id,
      outcome: 'succeeded',
      reasonCode: null,
    });

    // Log the issuance by id/label only — the bearer value is never logged.
    fastify.log.info(
      { grantId: issued.grant.id },
      'agent grant issued',
    );

    return reply.header('Cache-Control', 'no-store').status(201).send({
      success: true,
      data: {
        grant: issued.grant,
        token: issued.token,
      },
    });
  });

  fastify.post<{ Params: { id: string } }>('/agent-grants/:id/revoke', async (request, reply) => {
    const id = request.params.id?.trim();
    if (!id) {
      return reply.status(400).send({ success: false, error: 'id required' });
    }
    const existing = grants.getGrant(id);
    if (!existing) {
      return reply.status(404).send({ success: false, error: 'Grant not found' });
    }
    grants.revokeGrant(id);
    // Fail closed immediately: established runtime sessions bound to this
    // grant end now (the MCP per-request revalidation is the second layer).
    const sessionsRevoked = fastify.trustedSessionStore.revokeRuntimeSessionsByGrant(id);

    if (!existing.revokedAt) {
      fastify.auditStore?.append({
        actor: 'owner',
        event: 'grant.revoked',
        targetId: id,
        outcome: 'succeeded',
        reasonCode: null,
      });
    }

    fastify.log.info({ grantId: id, sessionsRevoked }, 'agent grant revoked');

    return reply.send({ success: true, data: { revoked: true, sessionsRevoked } });
  });

  // NOT-1393: per-run grant renewal is retired with per-run grants
  // themselves. The endpoint stays registered only to answer a stable
  // retired 404 (mirroring the retired execution endpoints in
  // routes/agent-runs.ts) instead of falling through to generic
  // not-found/auth handling; it mints and rotates nothing.
  fastify.post<{ Params: { id: string } }>('/agent-grants/:id/renew', async (_request, reply) => {
    return reply.status(404).send({
      success: false,
      error: 'per-run runner grant renewal was retired (NOT-1393); standing agent grants are not renewable',
    });
  });
}

function grantStoreOf(fastify: FastifyInstance): ClientGrantStore {
  const store = (fastify as unknown as { grantStore?: ClientGrantStore }).grantStore;
  if (!store) {
    throw new Error('Internal: grant store not registered');
  }
  return store;
}

declare module 'fastify' {
  interface FastifyInstance {
    grantStore: ClientGrantStore;
  }
}
