/**
 * Loopback-only bind guard for the standalone backend and MCP entrypoints
 * (NOT-1643 security review).
 *
 * Both processes default to 127.0.0.1. A non-loopback bind (wildcard, LAN,
 * or tailnet address) exposes the dashboard/API and the MCP endpoint beyond
 * the local trust boundary, so it is only allowed in hosted mode
 * (AGENT_DECK_HOSTED_MODE=1), where the hosted-mode guard requires
 * dashboard sign-in or an admin bearer on every non-public route and the
 * MCP service can require a bearer. Failing closed here keeps a stray
 * HOST=0.0.0.0 (common on PaaS images) from silently publishing an
 * unauthenticated listener when hosted mode was never enabled.
 */

const LOOPBACK_IPV4_PREFIX = '127.';

/** True for loopback bind hosts: localhost, ::1, and the 127.0.0.0/8 range. */
export function isLoopbackBindHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  if (normalized === 'localhost' || normalized === '::1' || normalized === '[::1]') {
    return true;
  }
  if (!normalized.startsWith(LOOPBACK_IPV4_PREFIX)) {
    return false;
  }
  const octets = normalized.split('.');
  return (
    octets.length === 4 &&
    octets.every((octet) => /^\d+$/.test(octet) && Number(octet) <= 255)
  );
}

export type BindHostDecision = { allowed: true } | { allowed: false; reason: string };

/**
 * Decide whether `host` may be bound given `env`. Non-loopback binds require
 * hosted mode (exactly AGENT_DECK_HOSTED_MODE=1, matching the hosted-mode
 * guard); every other configuration is refused before any listener opens.
 */
export function evaluateBindHost(
  host: string,
  env: NodeJS.ProcessEnv = process.env,
): BindHostDecision {
  if (isLoopbackBindHost(host)) {
    return { allowed: true };
  }
  if (env.AGENT_DECK_HOSTED_MODE === '1') {
    return { allowed: true };
  }
  return {
    allowed: false,
    reason:
      `refusing non-loopback bind host "${host}": Agent Deck listeners default to 127.0.0.1 ` +
      'because local mode has no network authentication. Either bind 127.0.0.1 or ' +
      'enable hosted mode (AGENT_DECK_HOSTED_MODE=1 with AGENT_DECK_PUBLIC_URL set to an ' +
      'HTTPS origin), which gates every non-public route behind dashboard sign-in.',
  };
}

/** Throwing form for entrypoints: call before listen(), never after. */
export function assertBindHostAllowed(
  host: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const decision = evaluateBindHost(host, env);
  if (!decision.allowed) {
    throw new Error(decision.reason);
  }
}
