import type { FastifyInstance } from 'fastify';

import { invalidDeckIdPathSegment } from '../lib/invalid-deck-id-path-segment';
import {
  sendTrustedAuthError,
  TrustedAuthError,
  type RequestPrincipal,
} from '../trusted-session/auth';

/**
 * NOT-1439: launch metadata requires proof. The policy hook resolves the
 * admin secret (Bearer or standing-admin header) to a dashboard
 * principal, a key (`adg_…`) to a grant principal, and a runtime session
 * to an agent principal; the handler scopes by that principal — admin
 * lists every deck, a key only its decks, a session only its deck.
 * Neither proof never reaches this handler (uniform 401 in the hook).
 */
function allowedDeckIds(principal: RequestPrincipal | undefined): string[] | null {
  if (principal?.kind === 'dashboard') {
    return null;
  }
  if (principal?.kind === 'grant') {
    return principal.grant.allowedDecks;
  }
  if (principal?.kind === 'agent') {
    return [principal.deckId];
  }
  return [];
}

export async function registerLaunchRoutes(fastify: FastifyInstance) {
  fastify.get('/decks', async (request, reply) => {
    const allowed = allowedDeckIds(request.requestPrincipal);
    const decks = await fastify.db.getAllDecks();
    const visible = allowed === null ? decks : decks.filter((deck) => allowed.includes(deck.id));
    return reply.send({
      success: true,
      data: {
        decks: visible.map((deck) => ({ id: deck.id, name: deck.name })),
      },
    });
  });

  fastify.get<{ Params: { deckId: string } }>(
    '/decks/:deckId/playbooks',
    async (request, reply) => {
      const { deckId } = request.params;
      if (invalidDeckIdPathSegment(deckId)) {
        return reply.status(400).send({
          success: false,
          error: 'deckId must be a single path segment',
        });
      }
      const allowed = allowedDeckIds(request.requestPrincipal);
      if (allowed !== null && !allowed.includes(deckId)) {
        return sendTrustedAuthError(
          reply,
          new TrustedAuthError('RESOURCE_OUT_OF_SCOPE', 'Deck is outside this connection\'s decks'),
        );
      }
      if (!(await fastify.db.hasDeck(deckId))) {
        return reply.status(404).send({ success: false, error: 'Deck not found' });
      }
      const playbooks = await fastify.playbookManager.listSummariesForDeck(deckId);
      return reply.send({ success: true, data: playbooks });
    },
  );
}
