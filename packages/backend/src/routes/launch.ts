import type { FastifyInstance } from 'fastify';

import { trustedSessionError } from '@agent-deck/shared';

import { invalidDeckIdPathSegment } from '../lib/invalid-deck-id-path-segment';

/**
 * Launch metadata for orchestrators (NOT-105, NOT-1439).
 *
 * Proof is required (policy `requireLaunchProof`, enforced in the policy
 * hook): the admin secret lists every deck, a key lists only its decks,
 * and neither gets the uniform 401. No credentials are embedded in the
 * listing itself.
 */
export async function registerLaunchRoutes(fastify: FastifyInstance) {
  fastify.get('/decks', async (request, reply) => {
    const decks = await fastify.db.getAllDecks();
    const principal = request.requestPrincipal;
    const visible =
      principal?.kind === 'grant'
        ? decks.filter(
            (deck) =>
              principal.grant.allowedDecks.includes(deck.id) ||
              principal.grant.defaultDeck === deck.id,
          )
        : decks;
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
      if (!(await fastify.db.hasDeck(deckId))) {
        return reply.status(404).send({ success: false, error: 'Deck not found' });
      }
      const principal = request.requestPrincipal;
      if (
        principal?.kind === 'grant' &&
        !principal.grant.allowedDecks.includes(deckId) &&
        principal.grant.defaultDeck !== deckId
      ) {
        return reply
          .status(403)
          .send(trustedSessionError('RESOURCE_OUT_OF_SCOPE', 'Deck is outside this key\u2019s decks'));
      }
      const playbooks = await fastify.playbookManager.listSummariesForDeck(deckId);
      return reply.send({ success: true, data: playbooks });
    },
  );
}
