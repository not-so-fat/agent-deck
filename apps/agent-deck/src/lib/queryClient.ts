import { QueryClient, QueryFunction } from "@tanstack/react-query";
import { withDashboardMountPrefix } from "./dashboard-mount";

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly errorCode?: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export function isDashboardAuthError(error: unknown): boolean {
  return error instanceof ApiError &&
    (error.errorCode === "GRANT_REQUIRED" || error.errorCode === "DASHBOARD_REQUIRED");
}

export async function throwIfResNotOk(res: Response) {
  if (res.ok) return;

  let message = res.statusText;
  let errorCode: string | undefined;

  try {
    const text = await res.text();
    try {
      const data = JSON.parse(text);
      message = data.error || data.message || message;
      errorCode = typeof data.error_code === "string" ? data.error_code : undefined;
    } catch {
      if (text.trim()) message = `${res.status}: ${text}`;
    }
  } catch (err) {
    console.warn("Response body parsing failed:", err);
  }

  throw new ApiError(message, res.status, errorCode);
}

export async function apiRequest(
  method: string,
  url: string,
  data?: unknown | undefined,
): Promise<Response> {
  const res = await fetch(withDashboardMountPrefix(url), {
    method,
    credentials: "include",
    headers: {
      ...(data ? { "Content-Type": "application/json" } : {}),
    },
    body: data ? JSON.stringify(data) : undefined,
  });

  await throwIfResNotOk(res);
  return res;
}

type UnauthorizedBehavior = "returnNull" | "throw";
export const getQueryFn: <T>(options: {
  on401: UnauthorizedBehavior;
}) => QueryFunction<T> =
  ({ on401: unauthorizedBehavior }) =>
  async ({ queryKey }) => {
    const url = queryKey.join("/") as string;

    const res = await fetch(withDashboardMountPrefix(url), { credentials: "include" });

    if (unauthorizedBehavior === "returnNull" && res.status === 401) {
      return null;
    }

    await throwIfResNotOk(res);
    return await res.json();
  };

/** Collection list queries on the dashboard home (services, vault, warnings). */
export const DASHBOARD_COLLECTION_STALE_MS = 30_000;

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      queryFn: getQueryFn({ on401: "throw" }),
      refetchInterval: false,
      refetchOnWindowFocus: true,
      staleTime: 0,
      gcTime: 10 * 60 * 1000,
      retry: false,
    },
    mutations: {
      retry: false,
    },
  },
});
