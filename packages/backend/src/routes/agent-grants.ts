import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { resolveAgentDeckHome } from '@agent-deck/shared';

import { readRunMeta, runPaths } from '../agent-run/records';
import type { ClientGrantStore, RunnerGrantProfile } from '../auth/client-grants';
import type { GitHubRepositoryTokenService, RepositoryTokenResult } from '../auth/github-repository-token';
import {
  DEFAULT_DISPATCHER_ID,
  JOB_GRANT_DISPATCHER_HEADER,
  JOB_GRANT_OWNER_ISSUER,
  RUNNER_GRANT_KIND,
  RUNNER_GRANT_PROFILES,
  isValidJobGrantIdentity,
  normalizeJobGrantRepositoryScope,
  runnerGrantAllowedDecks,
  type JobGrantRepositoryRequest,
  type JobGrantRepositoryScope,
} from '../auth/job-grant-contract';
import { parseBearerToken } from '../lib/http-auth';
import { resolveDeckRef } from '../lib/deck-resolve';
import { readAdminSecretFromEnvOrFile, verifyAdminSecret } from '../trusted-session/admin-secret';

/**
 * NOT-318: owner-only per-agent remote grant issuance.
 *
 * All three routes are dashboard-authenticated (see the route-policy
 * registry): the owner's dashboard cookie or admin-secret bearer. Remote
 * agent tokens can never mint grants.
 *
 * The bearer secret exists in exactly one response: the create response,
 * shown once. List/revoke responses carry ids and labels only — never the
 * secret, never the verifier, never an Authorization value.
 */

type CreateGrantBody = {
  label?: string;
  defaultDeck?: string;
  allowedDecks?: string[];
  /** Explicit agent-run capability (NOT-480); omitted = MCP-only. */
  runsEnabled?: boolean;
  /** Explicit run-finalization capability (NOT-486); omitted = cannot finalize. */
  finalizationEnabled?: boolean;
  expiresAt?: string | null;
  /**
   * NOT-1268 runner scope. Presenting any of these fields makes the grant a
   * scoped runner grant bound to one run/workspace/profile for five
   * minutes; all four are then required (fail closed, never unscoped).
   */
  runId?: string;
  workspaceRoot?: string;
  profile?: string;
  submitter?: string;
  /** Explicit per-grant tool allowlist (runner grants only). */
  allowedTools?: string[];
  /**
   * NOT-1289 optional repository request (runner grants only):
   * `{ owner, repo, operation?, installationId, extensionVersion? }`.
   * Presenting it makes issuance mint a scoped GitHub App installation
   * token first — a mint denial issues no grant at all.
   */
  repository?: unknown;
  /**
   * NOT-1267 v1: issuer is never request data. Supplying it is rejected —
   * the issuer is derived from the caller's authenticated credential
   * (`resolveRunnerIssuer`), so no dashboard caller can claim another
   * dispatcher's identity (or renew under one) by naming it in the body.
   */
  issuer?: unknown;
};

/**
 * NOT-1267 v1: derive the runner-grant issuer from the authenticated
 * caller, never from request data. This route is dashboard-gated (owner
 * cookie or admin-secret bearer — see the route-policy registry); the two
 * credentials mint different issuers:
 * - admin-secret bearer = the local trusted-writer dispatcher. Its
 *   identity is the `x-agent-deck-dispatcher-id` header when slug-valid,
 *   else `local-dispatcher`. The header is only honored because the
 *   bearer was verified against the box admin secret first.
 * - anything else that reached this dashboard-gated handler authenticated
 *   as the owner (dashboard cookie) and issues as `owner`.
 */
export async function resolveRunnerIssuer(request: FastifyRequest): Promise<string> {
  const bearer = parseBearerToken(request);
  if (bearer) {
    const expected = await readAdminSecretFromEnvOrFile();
    if (expected && verifyAdminSecret(bearer, expected)) {
      const header = request.headers[JOB_GRANT_DISPATCHER_HEADER];
      const named = typeof header === 'string' ? header.trim() : '';
      return isValidJobGrantIdentity(named) ? named : DEFAULT_DISPATCHER_ID;
    }
  }
  return JOB_GRANT_OWNER_ISSUER;
}

/** True when the caller tried to supply the (derived-only) issuer in the body. */
function bodySuppliesIssuer(value: unknown): boolean {
  return value !== undefined && value !== null && String(value).trim() !== '';
}

/** The NOT-1289 repository-token service when server wiring provided one. */
function repositoryTokenServiceOf(fastify: FastifyInstance): GitHubRepositoryTokenService | null {
  return (fastify as unknown as { repositoryTokenService?: GitHubRepositoryTokenService })
    .repositoryTokenService ?? null;
}

/**
 * NOT-1289: answer a repository-token mint denial. The response and the
 * audit row carry only the fixed reason code and the target id — never
 * signing material, a provider token, or a grant bearer. Unavailable
 * signing material is a server configuration failure (503); every
 * scope/approval denial is 403. Callers mint before persisting or
 * rotating anything, so a denial here changes no grant state.
 */
function denyRepositoryMint(
  fastify: FastifyInstance,
  reply: FastifyReply,
  mint: Extract<RepositoryTokenResult, { ok: false }>,
  targetId: string,
): FastifyReply {
  fastify.auditStore?.append({
    actor: 'owner',
    event: 'grant.repository_token_denied',
    targetId,
    outcome: 'denied',
    reasonCode: 'repository_token_denied',
  });
  const status = mint.reason === 'signing_material_unavailable' ? 503 : 403;
  return reply
    .status(status)
    .send({ success: false, error: `repository credential denied (${mint.reason})` });
}

/**
 * NOT-1267 v1 submitter check: the submitter is asserted by the
 * authenticated dispatcher, and slug-validated. When `runId` names a
 * local run record whose submitting session is recorded, the asserted
 * submitter must agree with that record — a dispatcher cannot bind a
 * local run to a different submitter. Runner grants independent of
 * local runs have no record; there the authenticated dispatcher's
 * assertion (admin-secret or owner credential) is the authority.
 */
function submitterAgreesWithRunRecord(runId: string, submitter: string): boolean {
  try {
    const { metaPath } = runPaths(resolveAgentDeckHome(), runId);
    const read = readRunMeta(metaPath);
    if (!read.ok) {
      return true;
    }
    const recorded = read.meta.startedBySessionId?.trim();
    return !recorded || recorded === submitter;
  } catch {
    return true;
  }
}

export async function registerAgentGrantRoutes(fastify: FastifyInstance) {
  const grants = grantStoreOf(fastify);

  fastify.get('/agent-grants', async (_request, reply) => {
    return reply.send({ success: true, data: grants.listGrants() });
  });

  fastify.post<{ Body: CreateGrantBody }>('/agent-grants', async (request, reply) => {
    const { label, defaultDeck, allowedDecks, runsEnabled, finalizationEnabled, expiresAt } = request.body ?? {};
    const { runId, workspaceRoot, profile, submitter, allowedTools } = request.body ?? {};
    const repositoryRequest = request.body?.repository;
    const wantsRunner =
      runId !== undefined ||
      workspaceRoot !== undefined ||
      profile !== undefined ||
      submitter !== undefined ||
      // NOT-1289: a repository request is runner scope too — presenting
      // one without the runner binding fails closed below instead of
      // being silently ignored by legacy issuance.
      (repositoryRequest !== undefined && repositoryRequest !== null);

    if (!label?.trim()) {
      return reply.status(400).send({ success: false, error: 'label required' });
    }
    if (!defaultDeck?.trim()) {
      return reply.status(400).send({ success: false, error: 'defaultDeck required' });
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

    if (runsEnabled !== undefined && typeof runsEnabled !== 'boolean') {
      return reply.status(400).send({ success: false, error: 'runsEnabled must be a boolean' });
    }
    if (finalizationEnabled !== undefined && typeof finalizationEnabled !== 'boolean') {
      return reply.status(400).send({ success: false, error: 'finalizationEnabled must be a boolean' });
    }

    if (expiresAt !== undefined && expiresAt !== null) {
      if (typeof expiresAt !== 'string' || !Number.isFinite(Date.parse(expiresAt))) {
        return reply.status(400).send({ success: false, error: 'expiresAt must be an ISO timestamp' });
      }
      if (Date.parse(expiresAt) <= Date.now()) {
        return reply.status(400).send({ success: false, error: 'expiresAt must be in the future' });
      }
    }

    // NOT-1268: a scoped runner grant binds run + workspace + an
    // owner-approved profile. The deck was resolved above (owner-approved
    // deck); the profile must be one of the two worker profiles, and the
    // submitter/dispatcher binding is required — partial scope fails
    // closed instead of minting an unscoped grant.
    if (wantsRunner) {
      // NOT-1267 v1: the issuer comes from the caller's authenticated
      // credential (admin-secret dispatcher or owner dashboard). A body
      // `issuer` is spoofable request data and is refused outright.
      if (bodySuppliesIssuer(request.body?.issuer)) {
        return reply
          .status(400)
          .send({ success: false, error: 'issuer is derived from the authenticated dispatcher and must not be supplied' });
      }
      if (!runId?.trim()) {
        return reply.status(400).send({ success: false, error: 'runId required for a runner grant' });
      }
      if (!workspaceRoot?.trim()) {
        return reply.status(400).send({ success: false, error: 'workspaceRoot required for a runner grant' });
      }
      if (!submitter?.trim()) {
        return reply.status(400).send({ success: false, error: 'submitter required for a runner grant' });
      }
      if (!isValidJobGrantIdentity(submitter)) {
        return reply.status(400).send({ success: false, error: 'submitter must be a dispatcher identity slug' });
      }
      if (!submitterAgreesWithRunRecord(runId.trim(), submitter.trim())) {
        return reply.status(403).send({ success: false, error: 'submitter does not match the run record' });
      }
      if (!profile || !(RUNNER_GRANT_PROFILES as readonly string[]).includes(profile)) {
        return reply.status(400).send({ success: false, error: 'profile must be readonly or edit' });
      }
      if (expiresAt !== undefined && expiresAt !== null) {
        return reply.status(400).send({ success: false, error: 'runner grants use the fixed five-minute TTL' });
      }
      // A scoped runner grant is never a general run grant: enabling runs
      // or finalization at issuance would let its bearer supply its own
      // run/cwd/profile on /api/agent-runs, bypassing this binding.
      if (runsEnabled === true || finalizationEnabled === true) {
        return reply
          .status(400)
          .send({ success: false, error: 'runner grants cannot be enabled for agent runs or finalization' });
      }
      // NOT-1267 single-deck binding: JobGrantScope carries one deckId, so
      // the resolved allowlist must be exactly the default deck. Extra
      // decks are rejected here (400) rather than persisted and later
      // honored at MCP auth; the store enforces the same invariant.
      const runnerAllowedDecks = runnerGrantAllowedDecks(resolvedDefault.id, resolvedAllowed);
      if (!runnerAllowedDecks) {
        return reply
          .status(400)
          .send({ success: false, error: 'runner grants are bound to a single deck: allowedDecks must contain only the default deck' });
      }
      if (allowedTools !== undefined && (!Array.isArray(allowedTools) || allowedTools.some((tool) => typeof tool !== 'string'))) {
        return reply.status(400).send({ success: false, error: 'allowedTools must be an array of tool names' });
      }

      // NOT-1289: optional repository extension. The request is
      // normalized against the bound profile (push requires edit,
      // unknown extension versions and malformed fields fail closed),
      // then the installation token is minted BEFORE the grant is
      // persisted — a mint denial issues no grant and returns no
      // credential of either kind. This dashboard-authenticated
      // issuance is the approval act for the named repository.
      let repositoryScope: JobGrantRepositoryScope | null = null;
      let repositoryMint: Extract<RepositoryTokenResult, { ok: true }> | null = null;
      if (repositoryRequest !== undefined && repositoryRequest !== null) {
        if (typeof repositoryRequest !== 'object' || Array.isArray(repositoryRequest)) {
          return reply
            .status(400)
            .send({ success: false, error: 'repository must be an object with owner, repo, operation and installationId' });
        }
        const normalized = normalizeJobGrantRepositoryScope(
          repositoryRequest as JobGrantRepositoryRequest,
          profile as RunnerGrantProfile,
        );
        if (!normalized.ok) {
          return reply.status(400).send({
            success: false,
            error:
              normalized.reason === 'push_requires_edit'
                ? 'repository push requires the edit profile'
                : normalized.reason === 'unsupported_extension_version'
                  ? 'unsupported repository extension version'
                  : 'repository owner, repo, operation and installationId are invalid',
          });
        }
        repositoryScope = normalized.scope;
        const mintService = repositoryTokenServiceOf(fastify);
        if (!mintService) {
          return denyRepositoryMint(
            fastify,
            reply,
            { ok: false, reason: 'signing_material_unavailable' },
            runId.trim(),
          );
        }
        const mint = await mintService.mintForScope({
          scope: repositoryScope,
          profile: profile as RunnerGrantProfile,
          requested: repositoryScope,
        });
        if (!mint.ok) {
          return denyRepositoryMint(fastify, reply, mint, runId.trim());
        }
        repositoryMint = mint;
      }

      const issuer = await resolveRunnerIssuer(request);
      const issuedRunner = grants.issueRunnerGrant({
        label: label.trim(),
        defaultDeck: resolvedDefault.id,
        allowedDecks: runnerAllowedDecks,
        runId: runId.trim(),
        workspaceRoot: workspaceRoot.trim(),
        profile: profile as RunnerGrantProfile,
        submitter: submitter.trim(),
        issuer,
        ...(allowedTools ? { allowedTools } : {}),
        ...(repositoryScope ? { repository: repositoryScope } : {}),
      });
      // NOT-1289: the token was minted before the grant existed; retain
      // it under the new grant id (in the configured secret store, so
      // the reference survives a restart) so a later revoke can
      // invalidate the issued credential at GitHub, not just block new
      // mints. Renewal mints retain under the existing id directly.
      if (repositoryMint) {
        const mintService = repositoryTokenServiceOf(fastify);
        const retained =
          (await mintService?.rememberIssuedToken(
            issuedRunner.grant.id,
            repositoryMint.token,
            repositoryMint.expiresAt,
          )) ?? false;
        if (!retained) {
          // The revocable reference could not be retained (registry
          // write failure, or a superseded credential could not be
          // revoked): the minted token must not be handed out. Revoke
          // the just-issued grant locally and invalidate the
          // credential at the provider, then deny — no bearer and no
          // repository token leave this handler.
          grants.revokeGrant(issuedRunner.grant.id);
          await mintService?.revokeForGrant(issuedRunner.grant.id);
          return denyRepositoryMint(
            fastify,
            reply,
            { ok: false, reason: 'provider_denied' },
            issuedRunner.grant.id,
          );
        }
      }

      fastify.auditStore?.append({
        actor: 'owner',
        event: 'grant.created',
        targetId: issuedRunner.grant.id,
        outcome: 'succeeded',
        reasonCode: null,
      });
      fastify.log.info({ grantId: issuedRunner.grant.id }, 'runner grant issued');

      return reply.header('Cache-Control', 'no-store').status(201).send({
        success: true,
        data: {
          grant: issuedRunner.grant,
          token: issuedRunner.token,
          // NOT-1289: the installation token rides this one no-store
          // issuance response only — never on the grant row, logged, or
          // audited; its sole retained copy is the secret-store entry
          // that lets a later revoke invalidate it at GitHub.
          ...(repositoryMint
            ? {
                repositoryToken: {
                  token: repositoryMint.token,
                  expiresAt: repositoryMint.expiresAt,
                  repositoryId: repositoryMint.repositoryId,
                  permissions: repositoryMint.permissions,
                },
              }
            : {}),
        },
      });
    }

    const issued = grants.issueGrant({
      label: label.trim(),
      defaultDeck: resolvedDefault.id,
      allowedDecks: resolvedAllowed.length > 0 ? resolvedAllowed : [resolvedDefault.id],
      runsEnabled: runsEnabled === true,
      finalizationEnabled: finalizationEnabled === true,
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

  // NOT-480: the owner opts one grant into (or out of) agent runs. NOT-486:
  // the same route toggles run finalization, a separate capability; a body
  // may set either or both, and an omitted field is unchanged. Deck
  // allowlists are unchanged and still constrain every run.
  fastify.put<{ Params: { id: string }; Body: { runsEnabled?: unknown; finalizationEnabled?: unknown } }>(
    '/agent-grants/:id/capabilities',
    async (request, reply) => {
      const id = request.params.id?.trim();
      const runsEnabled = request.body?.runsEnabled;
      const finalizationEnabled = request.body?.finalizationEnabled;
      if (runsEnabled === undefined && finalizationEnabled === undefined) {
        return reply.status(400).send({ success: false, error: 'runsEnabled must be a boolean' });
      }
      if (runsEnabled !== undefined && typeof runsEnabled !== 'boolean') {
        return reply.status(400).send({ success: false, error: 'runsEnabled must be a boolean' });
      }
      if (finalizationEnabled !== undefined && typeof finalizationEnabled !== 'boolean') {
        return reply.status(400).send({ success: false, error: 'finalizationEnabled must be a boolean' });
      }
      const existing = grants.getGrant(id);
      if (!existing) {
        return reply.status(404).send({ success: false, error: 'Grant not found' });
      }
      if (existing.revokedAt) {
        return reply.status(409).send({ success: false, error: 'Grant is revoked' });
      }
      // NOT-1268: a scoped runner grant can never gain run/finalization
      // authority through this legacy endpoint — enabling either flag
      // would let its bearer present on /api/agent-runs with a
      // caller-supplied run/cwd/profile, bypassing the bound scope.
      // Reject every capability mutation for runner grants (the store
      // refuses to enable a runner grant as defense in depth).
      if (existing.grantKind === RUNNER_GRANT_KIND) {
        return reply.status(409).send({ success: false, error: 'Runner grants cannot change run capabilities' });
      }
      if (typeof runsEnabled === 'boolean') {
        if (!grants.setRunsEnabled(id, runsEnabled)) {
          return reply.status(409).send({ success: false, error: 'Grant is revoked' });
        }
        if (existing.runsEnabled !== runsEnabled) {
          fastify.auditStore?.append({
            actor: 'owner',
            event: runsEnabled ? 'grant.runs_enabled' : 'grant.runs_disabled',
            targetId: id,
            outcome: 'succeeded',
            reasonCode: null,
          });
        }
      }
      if (typeof finalizationEnabled === 'boolean') {
        if (!grants.setFinalizationEnabled(id, finalizationEnabled)) {
          return reply.status(409).send({ success: false, error: 'Grant is revoked' });
        }
        if (existing.finalizationEnabled !== finalizationEnabled) {
          fastify.auditStore?.append({
            actor: 'owner',
            event: finalizationEnabled ? 'grant.finalization_enabled' : 'grant.finalization_disabled',
            targetId: id,
            outcome: 'succeeded',
            reasonCode: null,
          });
        }
      }
      return reply.send({ success: true, data: grants.getGrant(id) });
    },
  );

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
    // NOT-1289: revoking the local grant alone leaves the issued GitHub
    // installation token valid at the provider until its expiry, so a
    // job holding it could keep repository access after revocation.
    // Invalidate that credential too (`DELETE /installation/token` via
    // the service's secret-store-backed registry, so this also works
    // after a process restart); the outcome is reported as a boolean
    // only — never the token. A provider failure keeps the registry
    // entry so a repeated revoke can retry, and reports false.
    const repositoryRevoked =
      (await repositoryTokenServiceOf(fastify)?.revokeForGrant(id)) ?? false;

    if (!existing.revokedAt) {
      fastify.auditStore?.append({
        actor: 'owner',
        event: 'grant.revoked',
        targetId: id,
        outcome: 'succeeded',
        reasonCode: null,
      });
    }

    fastify.log.info({ grantId: id, sessionsRevoked, repositoryRevoked }, 'agent grant revoked');

    return reply.send({ success: true, data: { revoked: true, sessionsRevoked, repositoryRevoked } });
  });

  // NOT-1267 v1/NOT-1268: issuer renewal. Only the grant's issuer may
  // renew, and the issuer is the caller's authenticated identity —
  // derived by `resolveRunnerIssuer` from its credential (admin-secret
  // dispatcher header or owner dashboard), never from the request body.
  // A body `issuer` is refused outright, so no dashboard caller can claim
  // the stored issuer string. Renewal is runner-only: legacy agent grants
  // keep their lifetime semantics and are refused without rotation. A
  // wrong issuer, a revoked grant, or an already-expired grant is
  // rejected without minting anything. A successful renewal rotates the
  // secret — the new token appears in this response only, and the
  // previous bearer stops working immediately.
  fastify.post<{ Params: { id: string }; Body: { issuer?: unknown } }>(
    '/agent-grants/:id/renew',
    async (request, reply) => {
      const id = request.params.id?.trim();
      if (!id) {
        return reply.status(400).send({ success: false, error: 'id required' });
      }
      if (bodySuppliesIssuer(request.body?.issuer)) {
        return reply
          .status(400)
          .send({ success: false, error: 'issuer is derived from the authenticated dispatcher and must not be supplied' });
      }
      const presentedIssuer = await resolveRunnerIssuer(request);
      // NOT-1289: a grant carrying a repository scope re-mints its
      // installation token on renewal, respecting the provider expiry
      // (an already-expired provider token denies). The mint runs
      // before rotation so a denial leaves the current bearer and
      // expiry untouched; grants that would fail renewal anyway
      // (unknown, legacy, wrong issuer, revoked, expired) skip the
      // mint and keep the canonical renewal denial mapping below.
      let renewedRepositoryMint: Extract<RepositoryTokenResult, { ok: true }> | null = null;
      const existingForMint = grants.getGrant(id);
      if (
        existingForMint?.repositoryScope &&
        existingForMint.grantKind === RUNNER_GRANT_KIND &&
        existingForMint.issuer === presentedIssuer &&
        !existingForMint.revokedAt &&
        !(existingForMint.expiresAt && Date.parse(existingForMint.expiresAt) <= Date.now())
      ) {
        const mintService = repositoryTokenServiceOf(fastify);
        if (!mintService) {
          return denyRepositoryMint(
            fastify,
            reply,
            { ok: false, reason: 'signing_material_unavailable' },
            id,
          );
        }
        const mint = await mintService.mintForGrant(existingForMint);
        if (!mint.ok) {
          return denyRepositoryMint(fastify, reply, mint, id);
        }
        renewedRepositoryMint = mint;
      }
      const renewed = grants.renewGrant(id, presentedIssuer);
      if (!renewed.ok) {
        if (renewedRepositoryMint) {
          // A revoke (or expiry) landed while the provider mint was
          // in flight: the minted credential was retained under this
          // grant id by the mint, but the rotation will not happen,
          // so it must not stay live at the provider. Invalidate it —
          // revokeForGrant keeps a retryable reference if the
          // provider call itself fails.
          await repositoryTokenServiceOf(fastify)?.revokeForGrant(id);
        }
        if (renewed.reason === 'unknown') {
          return reply.status(404).send({ success: false, error: 'Grant not found' });
        }
        if (renewed.reason === 'not_runner') {
          return reply.status(409).send({ success: false, error: 'Only runner grants can be renewed' });
        }
        if (renewed.reason === 'wrong_issuer') {
          return reply.status(403).send({ success: false, error: 'Only the issuer may renew this grant' });
        }
        if (renewed.reason === 'revoked') {
          return reply.status(409).send({ success: false, error: 'Grant is revoked' });
        }
        return reply.status(409).send({ success: false, error: 'Grant is expired' });
      }

      fastify.auditStore?.append({
        actor: 'owner',
        event: 'grant.renewed',
        targetId: id,
        outcome: 'succeeded',
        reasonCode: null,
      });
      // Log the renewal by id + authenticated issuer only — never the bearer.
      fastify.log.info({ grantId: id, issuer: presentedIssuer }, 'agent grant renewed');

      return reply.header('Cache-Control', 'no-store').send({
        success: true,
        data: {
          grant: renewed.grant,
          token: renewed.token,
          ...(renewedRepositoryMint
            ? {
                repositoryToken: {
                  token: renewedRepositoryMint.token,
                  expiresAt: renewedRepositoryMint.expiresAt,
                  repositoryId: renewedRepositoryMint.repositoryId,
                  permissions: renewedRepositoryMint.permissions,
                },
              }
            : {}),
        },
      });
    },
  );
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
    /**
     * NOT-1289 repository-token minting service. Decorated by server
     * startup; absent in minimal embeddings, where repository requests
     * deny as signing-material-unavailable (fail closed, no fallback).
     */
    repositoryTokenService: GitHubRepositoryTokenService;
  }
}
