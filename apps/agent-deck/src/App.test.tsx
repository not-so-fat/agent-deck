import { render, screen } from "@testing-library/react";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { describe, expect, it, vi } from "vitest";

import { DashboardRouter } from "@/App";

// Routing — not the home page's data layer — is under test, so Home is a
// stub marker. The route table itself is the real one from App.tsx.
vi.mock("@/pages/home", () => ({
  default: () => <div>Dashboard home</div>,
}));

/**
 * Router-level guard for `create_dashboard_access_url` links: the tool
 * mints `origin + /?bootstrap=...`, and this proves that shape renders the
 * dashboard while a preserved proxy prefix (`/app/...`) renders NotFound
 * (and would burn the one-time nonce in the bootstrap effect). If the
 * dashboard ever gains prefix-aware routing, update the tool and this test
 * together.
 */
function renderAt(path: string) {
  const { hook } = memoryLocation({ path });
  return render(
    <Router hook={hook}>
      <DashboardRouter />
    </Router>,
  );
}

describe("DashboardRouter access-link paths", () => {
  it("renders the dashboard home at the minted access-link path", () => {
    // Plain matchers only: jest-dom assertions do not typecheck in this
    // project (see any sibling *.test.tsx under tsc). getByText throws
    // when the route misses, which is the assertion.
    renderAt("/?bootstrap=opaque-test-nonce");
    expect(screen.getByText("Dashboard home")).toBeTruthy();
    expect(screen.queryByText("404 Page Not Found")).toBeNull();
  });

  it("renders NotFound for a preserved proxy prefix, which must never be minted", () => {
    renderAt("/app/?bootstrap=opaque-test-nonce");
    expect(screen.getByText("404 Page Not Found")).toBeTruthy();
    expect(screen.queryByText("Dashboard home")).toBeNull();
  });
});
