import { FastifyInstance } from 'fastify';
import { ApiResponse } from '@agent-deck/shared';
import { clientScopeFailureResponse, requireDashboardClient } from '../lib/client-scope';
import { CollectionWarningsPayload } from '../services/collection-warning-service';

export async function registerCollectionRoutes(fastify: FastifyInstance) {
  fastify.get('/warnings', async (request, reply) => {
    try {
      requireDashboardClient(request);

      const [services, credentials, playbooks] = await Promise.all([
        fastify.db.getAllServices(),
        fastify.credentialManager.list(),
        fastify.db.getAllPlaybooks(),
      ]);

      const warnings = await fastify.collectionWarningService.summarize(
        services,
        credentials,
        playbooks,
      );

      return reply.send({ success: true, data: warnings } satisfies ApiResponse<CollectionWarningsPayload>);
    } catch (error) {
      const { status, body } = clientScopeFailureResponse(error);
      return reply.status(status).send(body);
    }
  });
}
