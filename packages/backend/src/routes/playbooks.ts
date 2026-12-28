import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  AGENT_DECK_CORRELATION_HEADER,
  AGENT_DECK_SESSION_HEADER,
  ApiResponse,
  DashboardRegisterPlaybookSchema,
  DashboardUpdatePlaybookSchema,
  normalizeCorrelationId,
  OpenPlaybookPatchSummary,
  Playbook,
  PlaybookSummary,
  PlaybookVersion,
  PlaybookWithDependencies,
  trustedSessionError,
} from '@agent-deck/shared';
import { ZodError, z } from 'zod';
import {
  DashboardOnlyError,
  isDashboardClient,
  requireDashboardClient,
} from '../lib/client-scope';
import {
  requireAgentAdmin,
  RoutePolicyError,
  sendRoutePolicyError,
} from '../lib/route-policy';
import { AgentDeckContextError, resolveAgentDeckId } from '../lib/agent-deck-context';
import {
  boundDeckScopeResponse,
  requirePlaybookOnBoundDeck,
} from '../lib/bound-deck-scope';
import { playbookEventSource } from './playbook-patches';
import {
  buildSkillExportFromDb,
  importSkillIntoDeck,
  SkillParseError,
} from '../playbooks/skill-interop';

const SkillImportRequestSchema = z.object({
  /** Parent folder name of the skill folder being imported (must match frontmatter `name`). */
  folderName: z.string().min(1).optional(),
  /** Raw `SKILL.md` contents. */
  markdown: z.string().min(1).optional(),
  /** Folder-shaped alternative: `{ "SKILL.md": "..." }` (only SKILL.md is imported). */
  files: z.record(z.string()).optional(),
  deckId: z.string().uuid().optional(),
  preserveDeckState: z.boolean().optional(),
});

interface PlaybookIdRequest {
  Params: { id: string };
}

function dashboardOnlyResponse(error: unknown): { status: number; body: ApiResponse } {
  const message =
    error instanceof DashboardOnlyError
      ? error.message
      : error instanceof Error
        ? error.message
        : 'Unknown error';

  return {
    status: error instanceof DashboardOnlyError ? 403 : 400,
    body: { success: false, error: message },
  };
}

function formatPlaybookMutationError(error: unknown): string {
  if (error instanceof ZodError) {
    return error.issues.map((issue) => issue.message).join('; ');
  }
  return error instanceof Error ? error.message : 'Unknown error';
}

async function sendPlaybookWithOpenPatches(
  fastify: FastifyInstance,
  request: FastifyRequest,
  reply: FastifyReply,
  playbook: PlaybookWithDependencies,
) {
  // Only agent/IDE fetches count as playbook use — dashboard detail
  // inspection must not emit a usage event. The raw session header is
  // passed through; only its one-way hash is stored. The correlation
  // header is observability metadata only and never affects this fetch.
  if (!isDashboardClient(request)) {
    try {
      const deckId = await resolveAgentDeckId(request, fastify.db).catch(() => null);
      const sessionHeader = request.headers[AGENT_DECK_SESSION_HEADER];
      const correlationHeader = request.headers[AGENT_DECK_CORRELATION_HEADER];
      await fastify.db.recordCardUsageEvent({
        cardType: 'playbook',
        cardId: playbook.id,
        deckId,
        action: 'fetch',
        success: true,
        source: playbookEventSource(request),
        sessionId: typeof sessionHeader === 'string' ? sessionHeader : null,
        correlationId:
          typeof correlationHeader === 'string'
            ? normalizeCorrelationId(correlationHeader)
            : null,
      });
    } catch (error) {
      fastify.log.warn({ err: error }, 'card usage event recording failed');
    }
  }
  const openPatches = await fastify.patchManager.listOpenPatchSummaries(playbook.id);
  return reply.send({
    success: true,
    data: { ...playbook, openPatches },
  } satisfies ApiResponse<
    PlaybookWithDependencies & { openPatches: OpenPlaybookPatchSummary[] }
  >);
}

export async function registerPlaybookRoutes(fastify: FastifyInstance) {
  // NOT-703: full playbook collection for the dashboard plus agent-admin
  // sessions (dashboard-approved or standing), so leaders can read every
  // deck's playbooks. Mutations below stay dashboard-only.
  fastify.get('/collection', async (request, reply) => {
    try {
      if (!isDashboardClient(request)) {
        requireAgentAdmin(request);
      }
      const playbooks = await fastify.playbookManager.list();
      return reply.send({ success: true, data: playbooks } satisfies ApiResponse<Playbook[]>);
    } catch (error) {
      if (error instanceof RoutePolicyError) {
        return sendRoutePolicyError(reply, error);
      }
      return reply.status(500).send({
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      } satisfies ApiResponse);
    }
  });

  fastify.get('/vault', async (request, reply) => {
    try {
      requireDashboardClient(request);
      const playbooks = await fastify.playbookManager.list();
      return reply.send({ success: true, data: playbooks } satisfies ApiResponse<Playbook[]>);
    } catch (error) {
      const { status, body } = dashboardOnlyResponse(error);
      return reply.status(status).send(body);
    }
  });

  fastify.get('/summaries', async (request, reply) => {
    try {
      const deckId = await resolveAgentDeckId(request, fastify.db);
      const playbooks = await fastify.playbookManager.listSummariesForDeck(deckId);
      return reply.send({ success: true, data: playbooks } satisfies ApiResponse<PlaybookSummary[]>);
    } catch (error) {
      const status = error instanceof AgentDeckContextError ? 400 : 500;
      return reply.status(status).send({
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      } satisfies ApiResponse);
    }
  });

  fastify.get<{ Querystring: { credentialId?: string; serviceId?: string } }>(
    '/dependents/check',
    async (request, reply) => {
      try {
        requireDashboardClient(request);
        const { credentialId, serviceId } = request.query;
        if (!credentialId && !serviceId) {
          return reply.status(400).send({
            success: false,
            error: 'credentialId or serviceId query parameter is required',
          } satisfies ApiResponse);
        }

        const dependents = credentialId
          ? await fastify.playbookManager.getDependentsForCredential(credentialId)
          : await fastify.playbookManager.getDependentsForService(serviceId!);

        return reply.send({ success: true, data: dependents } satisfies ApiResponse);
      } catch (error) {
        const { status, body } = dashboardOnlyResponse(error);
        return reply.status(status).send(body);
      }
    },
  );

  fastify.get('/', async (request, reply) => {
    try {
      const deckId = await resolveAgentDeckId(request, fastify.db);
      const playbooks = await fastify.playbookManager.listForDeck(deckId);
      return reply.send({ success: true, data: playbooks } satisfies ApiResponse<Playbook[]>);
    } catch (error) {
      const status = error instanceof AgentDeckContextError ? 400 : 500;
      return reply.status(status).send({
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      } satisfies ApiResponse);
    }
  });

  fastify.get<PlaybookIdRequest>('/:id', async (request, reply) => {
    try {
      if (isDashboardClient(request)) {
        const playbook = await fastify.playbookManager.getWithDependencies(request.params.id);
        if (!playbook) {
          return reply.status(404).send({
            success: false,
            error: 'Playbook not found',
          } satisfies ApiResponse);
        }
        return sendPlaybookWithOpenPatches(fastify, request, reply, playbook);
      }

      await requirePlaybookOnBoundDeck(request, fastify.db, request.params.id);
      const playbook = await fastify.playbookManager.getWithDependencies(request.params.id);
      if (!playbook) {
        return reply.status(404).send({
          success: false,
          error: 'Playbook not found',
        } satisfies ApiResponse);
      }

      return sendPlaybookWithOpenPatches(fastify, request, reply, playbook);
    } catch (error) {
      const scoped = boundDeckScopeResponse(error);
      if (scoped.error_code) {
        return reply.status(scoped.status).send(trustedSessionError(scoped.error_code, scoped.message));
      }
      return reply.status(scoped.status).send({
        success: false,
        error: scoped.message,
      } satisfies ApiResponse);
    }
  });

  fastify.get<{ Params: { id: string; versionId: string } }>(
    '/:id/versions/:versionId',
    async (request, reply) => {
      try {
        // NOT-537: one stored snapshot for a pinned MCP session. Agent reads
        // stay scoped to the bound deck; the dashboard may read any version.
        if (!isDashboardClient(request)) {
          await requirePlaybookOnBoundDeck(request, fastify.db, request.params.id);
        }
        const version = await fastify.db.getPlaybookVersion(request.params.versionId);
        if (!version) {
          return reply.status(404).send({
            success: false,
            error: 'Playbook version not found',
          } satisfies ApiResponse);
        }
        if (version.playbookId !== request.params.id) {
          return reply.status(400).send({
            success: false,
            error: `Playbook version ${request.params.versionId} belongs to ${version.playbookId}, not ${request.params.id}`,
          } satisfies ApiResponse);
        }
        return reply.send({ success: true, data: version } satisfies ApiResponse<PlaybookVersion>);
      } catch (error) {
        const scoped = boundDeckScopeResponse(error);
        if (scoped.error_code) {
          return reply.status(scoped.status).send(trustedSessionError(scoped.error_code, scoped.message));
        }
        return reply.status(scoped.status).send({
          success: false,
          error: scoped.message,
        } satisfies ApiResponse);
      }
    },
  );

  // Explicit Agent Skill folder import (NOT-1648): the client reads a folder
  // containing SKILL.md (see `findSkillFiles` in playbooks/skill-interop) and
  // posts its contents here for review as a new playbook. Dashboard-only,
  // like playbook creation; Deck owns the resulting edits/versions/patches.
  fastify.post('/skill-import', async (request, reply) => {
    try {
      requireDashboardClient(request);
      const input = SkillImportRequestSchema.parse(request.body ?? {});
      const markdown = input.markdown ?? input.files?.['SKILL.md'];
      if (!markdown) {
        return reply.status(400).send({
          success: false,
          error: 'Provide `markdown` (SKILL.md contents) or `files["SKILL.md"]`',
        } satisfies ApiResponse);
      }
      const imported = await importSkillIntoDeck(
        { db: fastify.db, playbookManager: fastify.playbookManager },
        markdown,
        {
          folderName: input.folderName,
          deckId: input.deckId,
          preserveDeckState: input.preserveDeckState,
        },
      );
      return reply.status(201).send({
        success: true,
        data: {
          playbook: imported.playbook,
          folderName: imported.folderName,
          name: imported.name,
          versionsRestored: imported.versionsRestored,
          patchesRestored: imported.patchesRestored,
        },
      } satisfies ApiResponse);
    } catch (error) {
      if (error instanceof DashboardOnlyError) {
        const { status, body } = dashboardOnlyResponse(error);
        return reply.status(status).send(body);
      }
      if (error instanceof SkillParseError) {
        return reply.status(400).send({ success: false, error: error.message } satisfies ApiResponse);
      }
      return reply.status(400).send({
        success: false,
        error: formatPlaybookMutationError(error),
      } satisfies ApiResponse);
    }
  });

  // Explicit Agent Skill folder export (NOT-1648): returns the folder name +
  // SKILL.md contents to write unchanged (`<folderName>/SKILL.md`) for use in
  // Claude Code and Codex. Agent reads stay scoped to the bound deck.
  fastify.get<{ Params: { id: string } }>('/:id/skill-export', async (request, reply) => {
    try {
      if (!isDashboardClient(request)) {
        await requirePlaybookOnBoundDeck(request, fastify.db, request.params.id);
      }
      const playbook = await fastify.playbookManager.get(request.params.id);
      if (!playbook) {
        return reply.status(404).send({
          success: false,
          error: 'Playbook not found',
        } satisfies ApiResponse);
      }
      const exported = await buildSkillExportFromDb(fastify.db, request.params.id);
      return reply.send({
        success: true,
        data: {
          folderName: exported.folderName,
          name: exported.name,
          frontmatter: exported.frontmatter,
          markdown: exported.markdown,
          files: { 'SKILL.md': exported.markdown },
        },
      } satisfies ApiResponse);
    } catch (error) {
      const scoped = boundDeckScopeResponse(error);
      if (scoped.error_code) {
        return reply.status(scoped.status).send(trustedSessionError(scoped.error_code, scoped.message));
      }
      return reply.status(scoped.status).send({
        success: false,
        error: scoped.message,
      } satisfies ApiResponse);
    }
  });

  fastify.post('/', async (request, reply) => {
    try {
      requireDashboardClient(request);
      const input = DashboardRegisterPlaybookSchema.parse(request.body);
      const { autoDetectDependencies, ...createInput } = input;
      const playbook = await fastify.playbookManager.createWithDependencies({
        ...createInput,
        addToBoundDeck: false,
        autoDetectDependencies,
      });
      return reply
        .status(201)
        .send({ success: true, data: playbook } satisfies ApiResponse<PlaybookWithDependencies>);
    } catch (error) {
      if (error instanceof DashboardOnlyError) {
        const { status, body } = dashboardOnlyResponse(error);
        return reply.status(status).send(body);
      }
      return reply.status(400).send({
        success: false,
        error: formatPlaybookMutationError(error),
      } satisfies ApiResponse);
    }
  });

  fastify.put<PlaybookIdRequest>('/:id', async (request, reply) => {
    try {
      requireDashboardClient(request);
      const input = DashboardUpdatePlaybookSchema.parse(request.body);
      const playbook = await fastify.playbookManager.updateWithDependencies(
        request.params.id,
        input,
      );
      if (!playbook) {
        return reply.status(404).send({ success: false, error: 'Playbook not found' } satisfies ApiResponse);
      }
      await fastify.patchManager.snapshotVersion(playbook, null, 'user');
      return reply.send({ success: true, data: playbook } satisfies ApiResponse<PlaybookWithDependencies>);
    } catch (error) {
      if (error instanceof DashboardOnlyError) {
        const { status, body } = dashboardOnlyResponse(error);
        return reply.status(status).send(body);
      }
      return reply.status(400).send({
        success: false,
        error: formatPlaybookMutationError(error),
      } satisfies ApiResponse);
    }
  });

  fastify.get<{ Params: { id: string } }>('/:id/events/count', async (request, reply) => {
    try {
      requireDashboardClient(request);
      const count = await fastify.db.countSuccessfulPlaybookFetches(request.params.id);
      return reply.send({ success: true, data: count } satisfies ApiResponse<number>);
    } catch (error) {
      return reply.status(403).send({
        success: false,
        error: error instanceof Error ? error.message : 'Forbidden',
      } satisfies ApiResponse);
    }
  });

  fastify.delete<PlaybookIdRequest>('/:id', async (request, reply) => {
    try {
      requireDashboardClient(request);

      const deleted = await fastify.playbookManager.delete(request.params.id);
      if (!deleted) {
        return reply.status(404).send({ success: false, error: 'Playbook not found' } satisfies ApiResponse);
      }
      return reply.send({ success: true, message: 'Playbook deleted successfully' } satisfies ApiResponse);
    } catch (error) {
      if (error instanceof DashboardOnlyError) {
        const { status, body } = dashboardOnlyResponse(error);
        return reply.status(status).send(body);
      }
      return reply.status(500).send({
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      } satisfies ApiResponse);
    }
  });
}
