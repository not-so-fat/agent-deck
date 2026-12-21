import type { AuthPolicy } from './auth';

export type RoutePolicyRule = {
  methods: string[];
  /** Regex against pathname (no query). Use [^/]+ for :param segments. */
  pattern: RegExp;
  policy: AuthPolicy;
};

/**
 * Authoritative HTTP route → policy map (NOT-45 §6).
 * Every /api/* route and /health must match exactly one rule.
 */
export const HTTP_ROUTE_POLICIES: RoutePolicyRule[] = [
  // Public
  { methods: ['GET'], pattern: /^\/health$/, policy: 'allowPublic' },
  { methods: ['GET'], pattern: /^\/healthz$/, policy: 'allowPublic' },
  { methods: ['GET'], pattern: /^\/readyz$/, policy: 'allowPublic' },
  { methods: ['GET'], pattern: /^\/$/, policy: 'allowPublic' },
  { methods: ['GET'], pattern: /^\/api\/oauth\/callback$/, policy: 'allowPublic' },
  { methods: ['GET'], pattern: /^\/api\/oauth\/[^/]+\/callback$/, policy: 'allowPublic' },
  { methods: ['GET'], pattern: /^\/api\/services\/[^/]+\/icon$/, policy: 'allowPublic' },
  { methods: ['GET'], pattern: /^\/api\/credentials\/[^/]+\/icon$/, policy: 'allowPublic' },
  { methods: ['GET'], pattern: /^\/api\/scope\/display$/, policy: 'allowPublic' },
  { methods: ['GET'], pattern: /^\/api\/scope\/bindings$/, policy: 'allowPublic' },
  { methods: ['GET'], pattern: /^\/api\/trusted-session\/admin\/challenges$/, policy: 'allowPublic' },
  { methods: ['POST'], pattern: /^\/api\/trusted-session\/mcp\/connect-deck$/, policy: 'allowPublic' },
  { methods: ['POST'], pattern: /^\/api\/trusted-session\/mcp\/disconnect-deck$/, policy: 'allowPublic' },
  { methods: ['POST'], pattern: /^\/api\/dashboard-auth\/bootstrap\/session$/, policy: 'allowPublic' },
  { methods: ['POST'], pattern: /^\/api\/dashboard-auth\/sign-in$/, policy: 'allowPublic' },
  { methods: ['GET'], pattern: /^\/api\/launch\/decks$/, policy: 'allowPublic' },
  { methods: ['GET'], pattern: /^\/api\/launch\/decks\/[^/]+\/playbooks$/, policy: 'allowPublic' },
  // NOT-257: canonical MCP client connection endpoint (no secrets — host/port only).
  { methods: ['GET'], pattern: /^\/api\/mcp\/endpoint$/, policy: 'allowPublic' },

  // Trusted writer (admin secret bearer only — enforced in policy hook)
  { methods: ['POST'], pattern: /^\/api\/dashboard-auth\/bootstrap\/nonce$/, policy: 'requireTrustedWriter' },
  // NOT-750: operator run drain before a planned restart (host-only: the
  // route also refuses non-loopback peers).
  { methods: ['GET'], pattern: /^\/api\/agent-run-drain$/, policy: 'requireTrustedWriter' },
  { methods: ['POST'], pattern: /^\/api\/agent-run-drain$/, policy: 'requireTrustedWriter' },
  { methods: ['POST'], pattern: /^\/api\/agent-run-drain\/release$/, policy: 'requireTrustedWriter' },
  // NOT-768: wake-claim cleanup eligibility (host-only: the route also refuses non-loopback peers).
  { methods: ['POST'], pattern: /^\/api\/agent-run-wake-cleanup-eligibility$/, policy: 'requireTrustedWriter' },

  // Agent resource (runtime session)
  { methods: ['GET'], pattern: /^\/api\/trusted-session\/runtime-session$/, policy: 'requireAgentResource' },
  {
    methods: ['POST'],
    pattern: /^\/api\/trusted-session\/admin\/request-elevation$/,
    policy: 'requireAgentResource',
  },
  { methods: ['POST'], pattern: /^\/api\/trusted-session\/admin\/exit$/, policy: 'requireAgentResource' },
  { methods: ['POST'], pattern: /^\/api\/trusted-session\/bind-workspace$/, policy: 'requireAgentResource' },
  {
    methods: ['POST'],
    pattern: /^\/api\/trusted-session\/deck-switch$/,
    policy: 'requireAgentResource',
  },
  // NOT-212: static pending-inbox path must win over the :requestId
  // pattern below ("pending" would otherwise parse as a request id).
  {
    methods: ['GET'],
    pattern: /^\/api\/trusted-session\/deck-switch\/pending$/,
    policy: 'allowPublic',
  },
  {
    methods: ['GET'],
    pattern: /^\/api\/trusted-session\/deck-switch\/[^/]+$/,
    policy: 'requireAgentOrDashboard',
  },
  // Owner-approved credential runs: creation/execution on the session's
  // own deck; static inbox path wins over the :requestId pattern below.
  {
    methods: ['POST'],
    pattern: /^\/api\/trusted-session\/credential-run$/,
    policy: 'requireAgentResource',
  },
  {
    methods: ['GET'],
    pattern: /^\/api\/trusted-session\/credential-run\/pending$/,
    policy: 'allowPublic',
  },
  {
    methods: ['GET'],
    pattern: /^\/api\/trusted-session\/credential-run\/[^/]+$/,
    policy: 'requireAgentOrDashboard',
  },
  // NOT-597: static assignment paths must win over the :requestId
  // pattern below ("pending" would otherwise parse as a request id).
  // The MCP promotion poll (`by-mcp`) is loopback-public: the MCP
  // session id is unguessable and the poll binds nothing by itself.
  {
    methods: ['GET'],
    pattern: /^\/api\/trusted-session\/deck-assignment\/pending$/,
    policy: 'allowPublic',
  },
  {
    methods: ['GET'],
    pattern: /^\/api\/trusted-session\/deck-assignment\/by-mcp\/[^/]+$/,
    policy: 'allowPublic',
  },
  {
    methods: ['GET'],
    pattern: /^\/api\/trusted-session\/deck-assignment\/[^/]+$/,
    policy: 'requireAgentOrDashboard',
  },
  // NOT-539: MCP start_run / get_run / cancel_run on the session's own deck and launch workspace.
  { methods: ['POST'], pattern: /^\/api\/trusted-session\/agent-runs$/, policy: 'requireAgentResource' },
  { methods: ['GET'], pattern: /^\/api\/trusted-session\/agent-runs\/[^/]+$/, policy: 'requireAgentResource' },
  {
    methods: ['POST'],
    pattern: /^\/api\/trusted-session\/agent-runs\/[^/]+\/cancel$/,
    policy: 'requireAgentResource',
  },
  { methods: ['GET'], pattern: /^\/api\/scope\/deck$/, policy: 'requireAgentResource' },
  { methods: ['POST'], pattern: /^\/api\/scope\/live-display$/, policy: 'requireAgentResource' },
  { methods: ['DELETE'], pattern: /^\/api\/scope\/live-display\/[^/]+$/, policy: 'requireAgentResource' },
  {
    methods: ['POST'],
    pattern: /^\/api\/scope\/live-display\/[^/]+\/touch$/,
    policy: 'requireAgentResource',
  },
  { methods: ['POST'], pattern: /^\/api\/scope\/deck-workspace$/, policy: 'requireAgentResource' },

  // Deck admin (agent-admin mode)
  { methods: ['POST'], pattern: /^\/api\/decks$/, policy: 'requireDeckAdmin' },
  // NOT-703: collection reads are agent-admin-readable (PRD §4 "list safe
  // metadata across decks/cards") — dashboard-approved or standing — so
  // leaders can list the full collection. Credential rows carry no secret
  // values. Mutations below stay dashboard-only.
  { methods: ['GET'], pattern: /^\/api\/credentials\/collection$/, policy: 'requireDeckAdmin' },
  { methods: ['GET'], pattern: /^\/api\/playbooks\/collection$/, policy: 'requireDeckAdmin' },

  // Dashboard-only
  // NOT-600: user default deck (headerless-session fallback).
  { methods: ['GET'], pattern: /^\/api\/default-deck$/, policy: 'requireDashboard' },
  { methods: ['PUT'], pattern: /^\/api\/default-deck$/, policy: 'requireDashboard' },
  { methods: ['DELETE'], pattern: /^\/api\/default-deck$/, policy: 'requireDashboard' },
  { methods: ['GET'], pattern: /^\/api\/decks\/active$/, policy: 'requireDashboard' },
  { methods: ['PUT'], pattern: /^\/api\/decks\/[^/]+$/, policy: 'requireDashboard' },
  { methods: ['DELETE'], pattern: /^\/api\/decks\/[^/]+$/, policy: 'requireDashboard' },
  { methods: ['POST'], pattern: /^\/api\/decks\/[^/]+\/activate$/, policy: 'requireDashboard' },
  { methods: ['POST'], pattern: /^\/api\/services$/, policy: 'requireDashboard' },
  { methods: ['PUT'], pattern: /^\/api\/services\/[^/]+$/, policy: 'requireDashboard' },
  { methods: ['DELETE'], pattern: /^\/api\/services\/[^/]+$/, policy: 'requireDashboard' },
  { methods: ['POST'], pattern: /^\/api\/services\/[^/]+\/refresh-icon$/, policy: 'requireDashboard' },
  { methods: ['GET'], pattern: /^\/api\/services\/[^/]+\/health$/, policy: 'requireDashboard' },
  { methods: ['GET'], pattern: /^\/api\/credentials\/vault$/, policy: 'requireDashboard' },
  { methods: ['POST'], pattern: /^\/api\/credentials$/, policy: 'requireDashboard' },
  { methods: ['PUT'], pattern: /^\/api\/credentials\/[^/]+$/, policy: 'requireDashboard' },
  { methods: ['POST'], pattern: /^\/api\/credentials\/[^/]+\/rotate$/, policy: 'requireDashboard' },
  { methods: ['DELETE'], pattern: /^\/api\/credentials\/[^/]+$/, policy: 'requireDashboard' },
  { methods: ['GET'], pattern: /^\/api\/playbooks\/vault$/, policy: 'requireDashboard' },
  { methods: ['GET'], pattern: /^\/api\/playbooks\/dependents\/check$/, policy: 'requireDashboard' },
  { methods: ['GET'], pattern: /^\/api\/playbooks\/[^/]+\/events\/count$/, policy: 'requireDashboard' },
  { methods: ['POST'], pattern: /^\/api\/playbooks$/, policy: 'requireDashboard' },
  { methods: ['PUT'], pattern: /^\/api\/playbooks\/[^/]+$/, policy: 'requireDashboard' },
  { methods: ['DELETE'], pattern: /^\/api\/playbooks\/[^/]+$/, policy: 'requireDashboard' },
  { methods: ['PUT'], pattern: /^\/api\/services\/[^/]+\/tool-settings$/, policy: 'requireDashboard' },
  { methods: ['GET'], pattern: /^\/api\/playbook-patches$/, policy: 'requireDashboard' },
  { methods: ['GET'], pattern: /^\/api\/playbook-patches\/[^/]+\/preview$/, policy: 'requireDashboard' },
  { methods: ['POST'], pattern: /^\/api\/playbook-patches\/[^/]+\/accept$/, policy: 'requireDashboard' },
  { methods: ['POST'], pattern: /^\/api\/playbook-patches\/[^/]+\/reject$/, policy: 'requireDashboard' },
  { methods: ['GET'], pattern: /^\/api\/agent-grants$/, policy: 'requireDashboard' },
  { methods: ['GET'], pattern: /^\/api\/audit$/, policy: 'requireDashboard' },
  { methods: ['POST'], pattern: /^\/api\/agent-grants$/, policy: 'requireDashboard' },
  { methods: ['POST'], pattern: /^\/api\/agent-grants\/[^/]+\/revoke$/, policy: 'requireDashboard' },
  { methods: ['POST'], pattern: /^\/api\/agent-grants\/[^/]+\/renew$/, policy: 'requireDashboard' },
  { methods: ['PUT'], pattern: /^\/api\/agent-grants\/[^/]+\/capabilities$/, policy: 'requireDashboard' },
  { methods: ['GET'], pattern: /^\/api\/feedback-signals$/, policy: 'requireDashboard' },
  { methods: ['GET'], pattern: /^\/api\/feedback-signals\/count$/, policy: 'requireDashboard' },
  { methods: ['POST'], pattern: /^\/api\/feedback-signals\/discard$/, policy: 'requireDashboard' },
  { methods: ['POST'], pattern: /^\/api\/feedback-signals\/import$/, policy: 'requireDashboard' },
  { methods: ['GET'], pattern: /^\/api\/evaluation-scenarios$/, policy: 'requireDashboard' },
  { methods: ['POST'], pattern: /^\/api\/evaluation-scenarios$/, policy: 'requireDashboard' },
  { methods: ['GET'], pattern: /^\/api\/evaluation-scenarios\/[^/]+$/, policy: 'requireDashboard' },
  { methods: ['PUT'], pattern: /^\/api\/evaluation-scenarios\/[^/]+$/, policy: 'requireDashboard' },
  { methods: ['GET'], pattern: /^\/api\/collection\/warnings$/, policy: 'requireDashboard' },
  { methods: ['POST'], pattern: /^\/api\/export$/, policy: 'requireDashboard' },
  { methods: ['POST'], pattern: /^\/api\/import$/, policy: 'requireDashboard' },
  { methods: ['GET'], pattern: /^\/api\/oauth\/[^/]+\/discover$/, policy: 'requireDashboard' },
  { methods: ['GET'], pattern: /^\/api\/oauth\/[^/]+\/setup$/, policy: 'requireDashboard' },
  { methods: ['POST'], pattern: /^\/api\/oauth\/[^/]+\/connect$/, policy: 'requireDashboard' },
  { methods: ['POST'], pattern: /^\/api\/oauth\/[^/]+\/auto-setup$/, policy: 'requireDashboard' },
  { methods: ['GET'], pattern: /^\/api\/oauth\/[^/]+\/authorize$/, policy: 'requireDashboard' },
  { methods: ['POST'], pattern: /^\/api\/oauth\/[^/]+\/refresh$/, policy: 'requireDashboard' },
  { methods: ['GET'], pattern: /^\/api\/oauth\/[^/]+\/status$/, policy: 'requireDashboard' },
  { methods: ['POST'], pattern: /^\/api\/mcp\/discover$/, policy: 'requireDashboard' },
  { methods: ['POST'], pattern: /^\/api\/local-mcp\/import$/, policy: 'requireDashboard' },
  { methods: ['GET'], pattern: /^\/api\/local-mcp\/sample-config$/, policy: 'requireDashboard' },
  { methods: ['POST'], pattern: /^\/api\/local-mcp\/[^/]+\/start$/, policy: 'requireDashboard' },
  { methods: ['POST'], pattern: /^\/api\/local-mcp\/[^/]+\/stop$/, policy: 'requireDashboard' },
  { methods: ['GET'], pattern: /^\/api\/local-mcp\/[^/]+\/status$/, policy: 'requireDashboard' },
  { methods: ['GET'], pattern: /^\/api\/local-mcp\/list$/, policy: 'requireDashboard' },
  { methods: ['POST'], pattern: /^\/api\/trusted-session\/admin\/approve$/, policy: 'requireDashboard' },
  { methods: ['POST'], pattern: /^\/api\/trusted-session\/admin\/deny$/, policy: 'requireDashboard' },
  { methods: ['GET'], pattern: /^\/api\/dashboard-auth\/context$/, policy: 'requireDashboard' },
  { methods: ['POST'], pattern: /^\/api\/dashboard-auth\/logout$/, policy: 'requireDashboard' },
  { methods: ['POST'], pattern: /^\/api\/dashboard-auth\/revoke-all$/, policy: 'requireDashboard' },
  {
    methods: ['POST'],
    pattern: /^\/api\/trusted-session\/deck-switch\/[^/]+\/resolve$/,
    policy: 'requireDashboard',
  },
  {
    methods: ['POST'],
    pattern: /^\/api\/trusted-session\/credential-run\/[^/]+\/resolve$/,
    policy: 'requireDashboard',
  },
  // NOT-597: human-approved assignment for unassigned folders. Creation
  // is loopback-public (creation binds nothing); resolve is dashboard-only.
  {
    methods: ['POST'],
    pattern: /^\/api\/trusted-session\/deck-assignment$/,
    policy: 'allowPublic',
  },
  {
    methods: ['POST'],
    pattern: /^\/api\/trusted-session\/deck-assignment\/[^/]+\/resolve$/,
    policy: 'requireDashboard',
  },

  // NOT-480: agent runs — bearer grant with the explicit run capability only.
  // NOT-481: the owner dashboard may also discover, inspect, and cancel any run.
  { methods: ['POST'], pattern: /^\/api\/agent-runs$/, policy: 'requireRunGrant' },
  { methods: ['GET'], pattern: /^\/api\/agent-runs\/[^/]+$/, policy: 'requireRunGrantOrDashboard' },
  { methods: ['GET'], pattern: /^\/api\/agent-runs\/[^/]+\/events$/, policy: 'requireRunGrantOrDashboard' },
  { methods: ['POST'], pattern: /^\/api\/agent-runs\/[^/]+\/cancel$/, policy: 'requireRunGrantOrDashboard' },
  // NOT-486: changes and finalization belong to the creating grant only; the
  // route also requires `finalizationEnabled` to finalize.
  { methods: ['GET'], pattern: /^\/api\/agent-runs\/[^/]+\/changes$/, policy: 'requireRunGrant' },
  { methods: ['POST'], pattern: /^\/api\/agent-runs\/[^/]+\/finalize$/, policy: 'requireRunGrant' },

  // Agent or dashboard (dual-auth routes — handler branches on principal kind)
  { methods: ['GET'], pattern: /^\/api\/decks$/, policy: 'requireAgentOrDashboard' },
  { methods: ['GET'], pattern: /^\/api\/decks\/[^/]+$/, policy: 'requireAgentOrDashboard' },
  { methods: ['GET'], pattern: /^\/api\/decks\/[^/]+\/services$/, policy: 'requireAgentOrDashboard' },
  { methods: ['POST'], pattern: /^\/api\/decks\/[^/]+\/services$/, policy: 'requireAgentOrDashboard' },
  { methods: ['DELETE'], pattern: /^\/api\/decks\/[^/]+\/services$/, policy: 'requireAgentOrDashboard' },
  { methods: ['PUT'], pattern: /^\/api\/decks\/[^/]+\/services\/reorder$/, policy: 'requireAgentOrDashboard' },
  { methods: ['DELETE'], pattern: /^\/api\/decks\/[^/]+\/services\/clear$/, policy: 'requireAgentOrDashboard' },
  { methods: ['POST'], pattern: /^\/api\/decks\/[^/]+\/credentials$/, policy: 'requireAgentOrDashboard' },
  { methods: ['DELETE'], pattern: /^\/api\/decks\/[^/]+\/credentials$/, policy: 'requireAgentOrDashboard' },
  { methods: ['POST'], pattern: /^\/api\/decks\/[^/]+\/playbooks$/, policy: 'requireAgentOrDashboard' },
  { methods: ['DELETE'], pattern: /^\/api\/decks\/[^/]+\/playbooks$/, policy: 'requireAgentOrDashboard' },
  { methods: ['GET'], pattern: /^\/api\/services$/, policy: 'requireAgentOrDashboard' },
  { methods: ['GET'], pattern: /^\/api\/services\/[^/]+$/, policy: 'requireAgentOrDashboard' },
  { methods: ['GET'], pattern: /^\/api\/services\/[^/]+\/tools$/, policy: 'requireAgentOrDashboard' },
  { methods: ['POST'], pattern: /^\/api\/services\/[^/]+\/call$/, policy: 'requireAgentOrDashboard' },
  { methods: ['GET'], pattern: /^\/api\/credentials$/, policy: 'requireAgentOrDashboard' },
  { methods: ['GET'], pattern: /^\/api\/credentials\/[^/]+$/, policy: 'requireAgentOrDashboard' },
  { methods: ['GET'], pattern: /^\/api\/playbooks\/summaries$/, policy: 'requireAgentOrDashboard' },
  { methods: ['GET'], pattern: /^\/api\/playbooks$/, policy: 'requireAgentOrDashboard' },
  // NOT-1313: skill read and feedback capture also accept a live bearer
  // grant scoped to its default deck (the retained worker boundary).
  { methods: ['GET'], pattern: /^\/api\/playbooks\/[^/]+$/, policy: 'requireAgentGrantOrDashboard' },
  // NOT-537: one stored snapshot for a pinned MCP session (deck-scoped in the route).
  { methods: ['GET'], pattern: /^\/api\/playbooks\/[^/]+\/versions\/[^/]+$/, policy: 'requireAgentOrDashboard' },
  { methods: ['POST'], pattern: /^\/api\/playbook-patches$/, policy: 'requireAgentGrantOrDashboard' },
  // NOT-292: raw usage events for local pandas/Jupyter analysis.
  { methods: ['GET'], pattern: /^\/api\/usage\/events$/, policy: 'requireAgentOrDashboard' },
  // NOT-293: trailing-30-day card usage classification.
  { methods: ['GET'], pattern: /^\/api\/usage\/cards$/, policy: 'requireAgentOrDashboard' },
];

export function shouldApplyHttpPolicy(pathname: string): boolean {
  if (pathname.startsWith('/api/ws/')) {
    return false;
  }
  return pathname === '/health' || pathname === '/healthz' || pathname === '/readyz' || pathname === '/' || pathname.startsWith('/api/');
}

export function resolveRoutePolicy(method: string, pathname: string): AuthPolicy | null {
  const upper = method.toUpperCase();
  for (const rule of HTTP_ROUTE_POLICIES) {
    if (rule.methods.includes(upper) && rule.pattern.test(pathname)) {
      return rule.policy;
    }
  }
  return null;
}

export type RegisteredRoute = { method: string; url: string };

export function findUnmatchedRoutes(routes: RegisteredRoute[]): RegisteredRoute[] {
  const unmatched: RegisteredRoute[] = [];
  for (const route of routes) {
    const methods = route.method.split(',').map((m) => m.trim().toUpperCase());
    if (methods.every((method) => method === 'HEAD')) {
      continue;
    }
    const pathname = route.url.split('?')[0];
    if (!shouldApplyHttpPolicy(pathname)) {
      continue;
    }
    const matched = methods
      .filter((method) => method !== 'HEAD')
      .some((method) => resolveRoutePolicy(method, pathname) !== null);
    if (!matched) {
      unmatched.push(route);
    }
  }
  return unmatched;
}
