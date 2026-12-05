import type { QueryClient } from "@tanstack/react-query";

export const DASHBOARD_SERVICE_INVALIDATION_COALESCE_MS = 250;

function invalidateServiceQueryKeys(
  queryClient: QueryClient,
  serviceIds: Iterable<string>,
) {
  // Prefix matching would re-hit detail/tools queries when the list key
  // invalidates — request exact keys so one coalesced flush is one refetch each.
  queryClient.invalidateQueries({ queryKey: ["/api/services"], exact: true });
  queryClient.invalidateQueries({ queryKey: ["/api/collection/warnings"], exact: true });

  for (const serviceId of serviceIds) {
    queryClient.invalidateQueries({ queryKey: ["/api/services", serviceId], exact: true });
    queryClient.invalidateQueries({
      queryKey: ["/api/services", serviceId, "tools"],
      exact: true,
    });
    // NOT-655: the details modal reads the same server auth state as the
    // face badge, so a post-callback service update clears both at once.
    queryClient.invalidateQueries({ queryKey: ["/api/oauth", serviceId, "status"], exact: true });
  }
}

/** Refresh dashboard cards after a service changes (OAuth, health, etc.). */
export function invalidateDashboardServiceQueries(
  queryClient: QueryClient,
  serviceId?: string,
) {
  invalidateServiceQueryKeys(
    queryClient,
    serviceId ? [serviceId] : [],
  );
}

interface CoalesceState {
  serviceIds: Set<string>;
  timer: ReturnType<typeof setTimeout> | null;
}

const coalesceStateByClient = new WeakMap<QueryClient, CoalesceState>();

function getCoalesceState(queryClient: QueryClient): CoalesceState {
  let state = coalesceStateByClient.get(queryClient);
  if (!state) {
    state = { serviceIds: new Set(), timer: null };
    coalesceStateByClient.set(queryClient, state);
  }
  return state;
}

/** Trailing coalesce for WebSocket service_update bursts (one flush per window). */
export function scheduleCoalescedDashboardServiceInvalidation(
  queryClient: QueryClient,
  serviceId?: string,
) {
  const state = getCoalesceState(queryClient);
  if (serviceId) {
    state.serviceIds.add(serviceId);
  }

  if (state.timer) {
    clearTimeout(state.timer);
  }

  state.timer = setTimeout(() => {
    const serviceIds = [...state.serviceIds];
    state.serviceIds.clear();
    state.timer = null;
    invalidateServiceQueryKeys(queryClient, serviceIds);
  }, DASHBOARD_SERVICE_INVALIDATION_COALESCE_MS);
}

/** Test-only: flush pending coalesced invalidations and clear timers. */
export function flushCoalescedDashboardServiceInvalidationForTests(
  queryClient: QueryClient,
) {
  const state = coalesceStateByClient.get(queryClient);
  if (!state?.timer) {
    return;
  }
  clearTimeout(state.timer);
  const serviceIds = [...state.serviceIds];
  state.serviceIds.clear();
  state.timer = null;
  invalidateServiceQueryKeys(queryClient, serviceIds);
}

export const OAUTH_COMPLETE_MESSAGE = "agent-deck:oauth-complete" as const;

export interface OAuthCompleteMessage {
  type: typeof OAUTH_COMPLETE_MESSAGE;
  serviceId?: string;
}

export function isOAuthCompleteMessage(data: unknown): data is OAuthCompleteMessage {
  return (
    typeof data === "object" &&
    data !== null &&
    (data as OAuthCompleteMessage).type === OAUTH_COMPLETE_MESSAGE
  );
}