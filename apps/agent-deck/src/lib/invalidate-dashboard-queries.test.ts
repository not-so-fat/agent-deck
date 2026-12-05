import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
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

    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["/api/services"] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["/api/collection/warnings"] });
    expect(invalidate).toHaveBeenCalledTimes(2);
  });

  it("also invalidates a specific service when serviceId is provided", () => {
    const queryClient = new QueryClient();
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");

    invalidateDashboardServiceQueries(queryClient, "svc-1");

    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["/api/services", "svc-1"] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["/api/services", "svc-1", "tools"] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["/api/oauth", "svc-1", "status"] });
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
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["/api/services"] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["/api/collection/warnings"] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["/api/services", "svc-1"] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["/api/services", "svc-1", "tools"] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["/api/oauth", "svc-1", "status"] });
    expect(invalidate).toHaveBeenCalledTimes(5);
  });

  it("delivers a trailing refresh after the burst ends", () => {
    const queryClient = new QueryClient();
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");

    scheduleCoalescedDashboardServiceInvalidation(queryClient, "svc-a");
    vi.advanceTimersByTime(100);
    scheduleCoalescedDashboardServiceInvalidation(queryClient, "svc-b");
    vi.advanceTimersByTime(DASHBOARD_SERVICE_INVALIDATION_COALESCE_MS);

    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["/api/services", "svc-a"] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["/api/services", "svc-b"] });
    expect(invalidate).toHaveBeenCalledTimes(8);
  });

  it("flushCoalescedDashboardServiceInvalidationForTests runs pending work immediately", () => {
    const queryClient = new QueryClient();
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");

    scheduleCoalescedDashboardServiceInvalidation(queryClient, "svc-1");
    flushCoalescedDashboardServiceInvalidationForTests(queryClient);

    expect(invalidate).toHaveBeenCalledTimes(5);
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
