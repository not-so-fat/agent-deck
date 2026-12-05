import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import {
  DASHBOARD_SERVICE_INVALIDATION_COALESCE_MS,
  flushCoalescedDashboardServiceInvalidationForTests,
  invalidateDashboardServiceQueries,
  isOAuthCompleteMessage,
  OAUTH_COMPLETE_MESSAGE,
  scheduleCoalescedDashboardServiceInvalidation,
} from "./invalidate-dashboard-queries";

describe("invalidateDashboardServiceQueries", () => {
  it("invalidates services list and collection warnings", () => {
    const queryClient = new QueryClient();
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");

    invalidateDashboardServiceQueries(queryClient);

    expect(invalidate).toHaveBeenCalledWith({
      queryKey: ["/api/services"],
      exact: true,
    });
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: ["/api/collection/warnings"],
      exact: true,
    });
    expect(invalidate).toHaveBeenCalledTimes(2);
  });

  it("also invalidates a specific service when serviceId is provided", () => {
    const queryClient = new QueryClient();
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");

    invalidateDashboardServiceQueries(queryClient, "svc-1");

    expect(invalidate).toHaveBeenCalledWith({
      queryKey: ["/api/services", "svc-1"],
      exact: true,
    });
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: ["/api/services", "svc-1", "tools"],
      exact: true,
    });
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: ["/api/oauth", "svc-1", "status"],
      exact: true,
    });
    expect(invalidate).toHaveBeenCalledTimes(5);
  });
});

describe("scheduleCoalescedDashboardServiceInvalidation", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("coalesces a burst into one invalidation per affected query", () => {
    const queryClient = new QueryClient();
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");

    for (let i = 0; i < 20; i += 1) {
      scheduleCoalescedDashboardServiceInvalidation(queryClient, "svc-1");
    }

    expect(invalidate).not.toHaveBeenCalled();
    vi.advanceTimersByTime(DASHBOARD_SERVICE_INVALIDATION_COALESCE_MS);
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: ["/api/services"],
      exact: true,
    });
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: ["/api/collection/warnings"],
      exact: true,
    });
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: ["/api/services", "svc-1"],
      exact: true,
    });
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: ["/api/services", "svc-1", "tools"],
      exact: true,
    });
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: ["/api/oauth", "svc-1", "status"],
      exact: true,
    });
    expect(invalidate).toHaveBeenCalledTimes(5);
  });

  it("delivers a trailing refresh after the burst ends", () => {
    const queryClient = new QueryClient();
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");

    scheduleCoalescedDashboardServiceInvalidation(queryClient, "svc-a");
    vi.advanceTimersByTime(100);
    scheduleCoalescedDashboardServiceInvalidation(queryClient, "svc-b");
    vi.advanceTimersByTime(DASHBOARD_SERVICE_INVALIDATION_COALESCE_MS);

    expect(invalidate).toHaveBeenCalledWith({
      queryKey: ["/api/services", "svc-a"],
      exact: true,
    });
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: ["/api/services", "svc-b"],
      exact: true,
    });
    expect(invalidate).toHaveBeenCalledTimes(8);
  });

  it("flushCoalescedDashboardServiceInvalidationForTests runs pending work immediately", () => {
    const queryClient = new QueryClient();
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");

    scheduleCoalescedDashboardServiceInvalidation(queryClient, "svc-1");
    flushCoalescedDashboardServiceInvalidationForTests(queryClient);

    expect(invalidate).toHaveBeenCalledTimes(5);
  });

  it("refetches each overlapping active query at most once per coalesced flush", async () => {
    const serviceId = "svc-1";
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });

    const runs = {
      list: 0,
      detail: 0,
      tools: 0,
      warnings: 0,
    };

    const observers = [
      new QueryObserver(queryClient, {
        queryKey: ["/api/services"],
        queryFn: async () => {
          runs.list += 1;
          return { success: true, data: [] };
        },
      }),
      new QueryObserver(queryClient, {
        queryKey: ["/api/services", serviceId],
        queryFn: async () => {
          runs.detail += 1;
          return { success: true, data: { id: serviceId } };
        },
      }),
      new QueryObserver(queryClient, {
        queryKey: ["/api/services", serviceId, "tools"],
        queryFn: async () => {
          runs.tools += 1;
          return { success: true, data: [] };
        },
      }),
      new QueryObserver(queryClient, {
        queryKey: ["/api/collection/warnings"],
        queryFn: async () => {
          runs.warnings += 1;
          return { success: true, data: { total: 0 } };
        },
      }),
    ];

    const unsubscribes = observers.map((observer) => observer.subscribe(() => {}));
    await Promise.all(observers.map((observer) => observer.refetch()));

    const baseline = { ...runs };
    scheduleCoalescedDashboardServiceInvalidation(queryClient, serviceId);
    vi.advanceTimersByTime(DASHBOARD_SERVICE_INVALIDATION_COALESCE_MS);

    await vi.waitFor(() => {
      expect(runs.list - baseline.list).toBeGreaterThanOrEqual(1);
    });

    expect(runs.list - baseline.list).toBe(1);
    expect(runs.detail - baseline.detail).toBe(1);
    expect(runs.tools - baseline.tools).toBe(1);
    expect(runs.warnings - baseline.warnings).toBe(1);

    unsubscribes.forEach((unsubscribe) => unsubscribe());
  });
});

describe("isOAuthCompleteMessage", () => {
  it("accepts oauth complete messages", () => {
    expect(
      isOAuthCompleteMessage({ type: OAUTH_COMPLETE_MESSAGE, serviceId: "abc" }),
    ).toBe(true);
  });

  it("rejects other message shapes", () => {
    expect(isOAuthCompleteMessage({ type: "other" })).toBe(false);
    expect(isOAuthCompleteMessage(null)).toBe(false);
  });
});