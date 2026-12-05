import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { focusManager } from "@tanstack/react-query";
import type { Deck } from "@agent-deck/shared";

import Home from "@/pages/home";
import { DASHBOARD_COLLECTION_STALE_MS, getQueryFn } from "@/lib/queryClient";

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toasts: [], toast: vi.fn(), dismiss: vi.fn() }),
}));

const DECK_ID = "11111111-1111-4111-8111-111111111111";

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function emptyCollectionEndpoints(url: string, method: string): Response | null {
  if (url === "/api/credentials/vault" && method === "GET") {
    return jsonResponse({ success: true, data: [] });
  }
  if (url === "/api/playbooks/vault" && method === "GET") {
    return jsonResponse({ success: true, data: [] });
  }
  if (url === "/api/collection/warnings" && method === "GET") {
    return jsonResponse({
      success: true,
      data: {
        total: 0,
        byKind: {},
        services: {},
        credentials: {},
        playbooks: {},
      },
    });
  }
  if (url === "/api/usage/cards" && method === "GET") {
    return jsonResponse({ success: true, data: { cards: [] } });
  }
  if (url === "/api/playbook-patches?status=proposed" && method === "GET") {
    return jsonResponse({ success: true, data: [] });
  }
  if (url === "/api/feedback-signals/count?available=1" && method === "GET") {
    return jsonResponse({ success: true, data: { open: 0 } });
  }
  if (url === "/api/dashboard-auth/context" && method === "GET") {
    return jsonResponse({ success: true, data: { hosted: false } });
  }
  if (url === "/api/scope/bindings" && method === "GET") {
    return jsonResponse({ success: true, data: [] });
  }
  return null;
}

function makeClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { queryFn: getQueryFn({ on401: "throw" }), retry: false },
      mutations: { retry: false },
    },
  });
}

describe("Home deck controls during collection load (NOT-764)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("renders deck controls while GET /api/services is still pending", async () => {
    let resolveServices: ((value: Response) => void) | undefined;
    const servicesPending = new Promise<Response>((resolve) => {
      resolveServices = resolve;
    });

    const decks: Deck[] = [
      {
        id: DECK_ID,
        name: "Alpha",
        isActive: true,
        operatingInstructions: "",
        services: [],
        credentials: [],
        playbooks: [],
        createdAt: "2026-10-01T00:00:00.000Z",
        updatedAt: "2026-10-01T00:00:00.000Z",
      },
    ];

    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/api/decks" && method === "GET") {
        return jsonResponse({ success: true, data: decks });
      }
      if (url === "/api/services" && method === "GET") {
        return servicesPending;
      }
      const collection = emptyCollectionEndpoints(url, method);
      if (collection) {
        return collection;
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    });

    render(
      <QueryClientProvider client={makeClient()}>
        <Home />
      </QueryClientProvider>,
    );

    expect(await screen.findByTestId("deck-management-panel")).toBeTruthy();
    expect(screen.queryByText("Loading AgentDeck...")).toBeNull();
    fireEvent.click(screen.getByTestId(`deck-item-${DECK_ID}`));
    expect(screen.getByTestId("top-bar")).toBeTruthy();

    resolveServices?.(jsonResponse({ success: true, data: [] }));
    await waitFor(() => {
      expect(screen.queryByText("Loading AgentDeck...")).toBeNull();
    });
  });

  it("does not refetch fresh collection data on focus within staleTime", async () => {
    const fetchCounts = {
      services: 0,
      warnings: 0,
    };

    const decks: Deck[] = [
      {
        id: DECK_ID,
        name: "Alpha",
        isActive: true,
        operatingInstructions: "",
        services: [],
        credentials: [],
        playbooks: [],
        createdAt: "2026-10-01T00:00:00.000Z",
        updatedAt: "2026-10-01T00:00:00.000Z",
      },
    ];

    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/api/decks" && method === "GET") {
        return jsonResponse({ success: true, data: decks });
      }
      if (url === "/api/services" && method === "GET") {
        fetchCounts.services += 1;
        return jsonResponse({ success: true, data: [] });
      }
      if (url === "/api/collection/warnings" && method === "GET") {
        fetchCounts.warnings += 1;
        return jsonResponse({
          success: true,
          data: {
            total: 0,
            byKind: {},
            services: {},
            credentials: {},
            playbooks: {},
          },
        });
      }
      const collection = emptyCollectionEndpoints(url, method);
      if (collection) {
        return collection;
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    });

    render(
      <QueryClientProvider client={makeClient()}>
        <Home />
      </QueryClientProvider>,
    );

    await screen.findByTestId("deck-management-panel");
    await waitFor(() => {
      expect(fetchCounts.services).toBeGreaterThanOrEqual(1);
      expect(fetchCounts.warnings).toBeGreaterThanOrEqual(1);
    });

    const servicesBefore = fetchCounts.services;
    const warningsBefore = fetchCounts.warnings;

    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });

    expect(fetchCounts.services).toBe(servicesBefore);
    expect(fetchCounts.warnings).toBe(warningsBefore);
    expect(DASHBOARD_COLLECTION_STALE_MS).toBe(30_000);
  });

  it("shows collection services error instead of empty state when services fail", async () => {
    const decks: Deck[] = [
      {
        id: DECK_ID,
        name: "Alpha",
        isActive: true,
        operatingInstructions: "",
        services: [],
        credentials: [],
        playbooks: [],
        createdAt: "2026-10-01T00:00:00.000Z",
        updatedAt: "2026-10-01T00:00:00.000Z",
      },
    ];

    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/api/decks" && method === "GET") {
        return jsonResponse({ success: true, data: decks });
      }
      if (url === "/api/services" && method === "GET") {
        return new Response(JSON.stringify({ error: "Services unavailable" }), {
          status: 503,
          headers: { "Content-Type": "application/json" },
        });
      }
      const collection = emptyCollectionEndpoints(url, method);
      if (collection) {
        return collection;
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    });

    render(
      <QueryClientProvider client={makeClient()}>
        <Home />
      </QueryClientProvider>,
    );

    expect(await screen.findByTestId("deck-management-panel")).toBeTruthy();
    expect(await screen.findByTestId("collection-services-error")).toBeTruthy();
    expect(screen.queryByText("No cards yet")).toBeNull();
    expect(screen.getByTestId("button-retry-services")).toBeTruthy();
  });
});