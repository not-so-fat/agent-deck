import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { agentRunError } from '@agent-deck/shared';

/**
 * NOT-1313: Deck forwarding and local worker execution are retired.
 *
 * Fleet execution lives on Runner nodes (NOT-1312 enrollment); Deck no
 * longer forwards runs to a Runner or spawns local workers. It serves
 * scoped grants, skills (playbooks), and feedback only — the retained
 * worker-grant boundary (grant issuance, skill reads, feedback capture,
 * and the run-token worker listener) is unchanged.
 *
 * Every legacy execution endpoint answers a stable retired 404 here.
 * Registration performs no process launches, memory/isolation checks,
 * restart reconciliation, drain admission, or wake dispatch: the daemon
 * never constructs a run service at startup. Pre-existing run records
 * and logs under `$AGENT_DECK_HOME/runs/<runId>/` are left untouched on
 * disk (see docs/DELEGATION.md "Legacy run records"); no endpoint reads
 * them anymore. Rollback is reverting this retirement (restoring the
 * routes, service wiring, the exported agent-run execution library, and
 * MCP run tools together).
 *
 * `service` remains an accepted (ignored) legacy option so existing
 * registrations keep loading during the transition; production passes
 * nothing.
 */
export type AgentRunRoutesOptions = {
  /** Legacy run-service option, ignored since NOT-1313. */
  service?: unknown;
  [key: string]: unknown;
};

const RETIRED_MESSAGE =
  'Agent run execution was retired from Deck (NOT-1313); Deck serves grants, skills, and feedback only.';

function retired(_request: FastifyRequest, reply: FastifyReply) {
  return reply.status(404).send(agentRunError('RUN_NOT_FOUND', RETIRED_MESSAGE));
}

const RETIRED_ROUTES: Array<{ method: string; url: string }> = [
  { method: 'POST', url: '/agent-runs' },
  { method: 'GET', url: '/agent-runs/capabilities' },
  { method: 'GET', url: '/agent-runs/:runId' },
  { method: 'POST', url: '/agent-runs/:runId/cancel' },
  { method: 'GET', url: '/agent-runs/:runId/events' },
  { method: 'GET', url: '/agent-runs/:runId/changes' },
  { method: 'POST', url: '/agent-runs/:runId/finalize' },
  { method: 'GET', url: '/agent-run-drain' },
  { method: 'POST', url: '/agent-run-drain' },
  { method: 'POST', url: '/agent-run-drain/release' },
  { method: 'POST', url: '/agent-run-wake-cleanup-eligibility' },
  { method: 'POST', url: '/trusted-session/agent-runs' },
  { method: 'GET', url: '/trusted-session/agent-runs/:runId' },
  { method: 'POST', url: '/trusted-session/agent-runs/:runId/cancel' },
];

export async function registerAgentRunRoutes(fastify: FastifyInstance, _options: AgentRunRoutesOptions = {}) {
  for (const route of RETIRED_ROUTES) {
    fastify.route({
      method: route.method,
      url: route.url,
      exposeHeadRoute: false,
      handler: retired,
    });
  }
}
