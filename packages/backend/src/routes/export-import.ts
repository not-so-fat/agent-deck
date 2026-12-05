import { FastifyInstance } from 'fastify';
import {
  ApiResponse,
  ExportRequestSchema,
  ImportReport,
  type BundleV2,
} from '@agent-deck/shared';
import {
  ClientScopeError,
  DashboardOnlyError,
  clientScopeFailureResponse,
  requireDashboardClient,
} from '../lib/client-scope';
import {
  buildExportBundle,
  ExportBundleError,
  importBundle,
  ImportBundleError,
} from '../export-import';

function clientErrorResponse(error: unknown): { status: number; body: ApiResponse } {
  if (error instanceof ClientScopeError) {
    const { status, body } = clientScopeFailureResponse(error);
    return { status, body: body as ApiResponse };
  }
  if (error instanceof DashboardOnlyError) {
    return { status: 403, body: { success: false, error: error.message } };
  }
  if (error instanceof ExportBundleError) {
    const notFound = error.message.startsWith('Deck not found');
    return {
      status: notFound ? 404 : 400,
      body: { success: false, error: error.message },
    };
  }
  if (error instanceof ImportBundleError) {
    return { status: 400, body: { success: false, error: error.message } };
  }
  const { status, body } = clientScopeFailureResponse(error);
  return { status, body: body as ApiResponse };
}

export async function registerExportImportRoutes(fastify: FastifyInstance) {
  fastify.post('/export', async (request, reply) => {
    try {
      requireDashboardClient(request);
      const input = ExportRequestSchema.parse(request.body ?? {});
      const bundle = await buildExportBundle(fastify.db, input);
      return reply.send({ success: true, data: bundle } satisfies ApiResponse<BundleV2>);
    } catch (error) {
      const { status, body } = clientErrorResponse(error);
      return reply.status(status).send(body);
    }
  });

  fastify.post('/import', async (request, reply) => {
    try {
      requireDashboardClient(request);
      // importBundle owns the store flush: the bundle lands in SQLite only, and
      // files are the source of truth a reindex rebuilds from.
      const report = await importBundle(fastify.db, request.body, { syncStore: true });
      return reply.send({
        success: true,
        data: report,
      } satisfies ApiResponse<ImportReport>);
    } catch (error) {
      const { status, body } = clientErrorResponse(error);
      return reply.status(status).send(body);
    }
  });
}
