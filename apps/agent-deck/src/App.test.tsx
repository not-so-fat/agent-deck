import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DashboardRouter } from "@/App";

// Routing — not the pages' data layers — is under test, so routed pages
// are stub markers. The route table itself is the real one from App.tsx.
vi.mock("@/pages/home", () => ({
  default: () => <div>Dashboard home</div>,
}));
vi.mock("@/pages/deck-switch-approve", () => ({
  default: () => <div>Deck switch approval</div>,
}));

/**
 * Router-level guard for `create_dashboard_access_url` links: the tool
 * mints `<mount>/?bootstrap=...` (empty mount at the origin root), and the
 * mount-aware router must render the dashboard at that path — root or
 * prefixed — instead of burning the one-time nonce on NotFound. Unknown
 * routes still render NotFound. The router owns its wouter `Router`, so
 * these render against the real jsdom location (no memory-location wrap).
 */
function renderAt(path: string, base?: string) {
  window.history.replaceState({}, "", path);
  return render(base === undefined ? <DashboardRouter /> : <DashboardRouter base={base} />);
}

describe("DashboardRouter access-link paths", () => {
  afterEach(() => {
    window.history.replaceState({}, "", "/");
  });

  it("renders the dashboard home at the minted root access-link path", () => {
    // Plain matchers only: jest-dom assertions do not typecheck in this
    // project (see any sibling *.test.tsx under tsc). getByText throws
    // when the route misses, which is the assertion.
    renderAt("/?bootstrap=opaque-test-nonce");
    expect(screen.getByText("Dashboard home")).toBeTruthy();
    expect(screen.queryByText("404 Page Not Found")).toBeNull();
  });

  it("renders the dashboard home at a minted prefixed access-link path", () => {
    renderAt("/app/?bootstrap=opaque-test-nonce");
    expect(screen.getByText("Dashboard home")).toBeTruthy();
    expect(screen.queryByText("404 Page Not Found")).toBeNull();
  });

  it("routes approval pages under the detected mount", () => {
    renderAt("/app/deck-switch/approve?request=r&session=s");
    expect(screen.getByText("Deck switch approval")).toBeTruthy();
    expect(screen.queryByText("404 Page Not Found")).toBeNull();
  });

  it("renders NotFound for unknown routes", () => {
    renderAt("/no-such-route");
    expect(screen.getByText("404 Page Not Found")).toBeTruthy();
    expect(screen.queryByText("Dashboard home")).toBeNull();
  });

  it("honors an explicit base override over auto-detection", () => {
    // Auto-detection would read `/a` as the mount and render home; the
    // explicit empty base keeps the full path, which matches no route.
    renderAt("/a/", "");
    expect(screen.getByText("404 Page Not Found")).toBeTruthy();
  });
});
