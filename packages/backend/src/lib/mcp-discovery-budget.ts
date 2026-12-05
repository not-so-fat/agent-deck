/** Wall-clock budget for MCP + OAuth discovery fetches (NOT-762). */
export const MCP_DISCOVERY_BUDGET_MS = 3_000;

/** Distinct from a definitive "OAuth not required" result (`required: false` with no error). */
export const MCP_DISCOVERY_TIMEOUT_ERROR = 'MCP discovery timed out';

/** Parent cancellation + optional upstream abort, capped by {@link MCP_DISCOVERY_BUDGET_MS}. */
export function beginMcpDiscovery(parent?: AbortSignal): AbortSignal {
  const budget = AbortSignal.timeout(MCP_DISCOVERY_BUDGET_MS);
  if (!parent) return budget;
  if (parent.aborted) return parent;
  return AbortSignal.any([parent, budget]);
}

export function discoveryTimedOut(signal: AbortSignal): boolean {
  if (!signal.aborted) return false;
  const reason = signal.reason;
  if (reason && typeof reason === 'object' && 'name' in reason && reason.name === 'TimeoutError') {
    return true;
  }
  return reason instanceof Error && /timed out/i.test(reason.message);
}

export function discoveryTimeoutResult(): { required: false; error: typeof MCP_DISCOVERY_TIMEOUT_ERROR } {
  return { required: false, error: MCP_DISCOVERY_TIMEOUT_ERROR };
}