/**
 * Dashboard mount-prefix awareness for reverse-proxy deployments.
 *
 * The backend may be mounted under a path prefix (`AGENT_DECK_PUBLIC_URL`
 * like `https://host/app`), in which case access links mint under that
 * prefix (`https://host/app/?bootstrap=...`) and the browser location
 * carries it on every dashboard page. The proxy must mount the backend
 * (UI plus API) at the prefix with prefix-stripping, so the SPA runs its
 * routes and API calls relative to the detected mount.
 *
 * The mount is derived from `window.location.pathname` at runtime: the
 * prefix is whatever precedes a known dashboard route (or the trailing
 * slash of the mount root). Two inherent ambiguities are documented with
 * the resolver.
 */

/** Non-root dashboard routes, mirroring the `Switch` in App.tsx. */
export const DASHBOARD_ROUTE_PATHS: readonly string[] = [
  '/oauth/callback',
  '/playbook-patches',
  '/feedback-signals',
  '/grants',
  '/audit',
  '/admin/approve',
  '/deck-switch/approve',
  '/deck-assignment/approve',
  '/credential-run/approve',
  '/mcp-test',
];

/**
 * Mount prefix for a dashboard page path: `''` at the origin root, else
 * the prefix without trailing slash (`/app` for `/app/` or
 * `/app/deck-switch/approve`; nested mounts like `/a/b` work too).
 *
 * Ambiguities (no signal distinguishes these, so the resolver picks the
 * mount-preserving reading only where minted links need it):
 * - An unknown path with a trailing slash (`/unknown/`) reads as a mount
 *   root and renders home. Minted links always target `<prefix>/`, so the
 *   mount root must resolve; a typo with a trailing slash shares the
 *   shape.
 * - A mount root without the slash (`/app`) reads as an unknown route and
 *   renders NotFound — indistinguishable from a single-segment typo.
 *   Minted links always carry the trailing slash.
 */
export function resolveDashboardMountPrefix(pathname: string): string {
  if (!pathname.startsWith('/')) {
    return '';
  }
  const stripped = pathname.replace(/\/+$/, '') || '/';
  if (stripped === '/' || DASHBOARD_ROUTE_PATHS.includes(stripped)) {
    return '';
  }
  for (const route of DASHBOARD_ROUTE_PATHS) {
    if (stripped.endsWith(route)) {
      const prefix = stripped.slice(0, stripped.length - route.length);
      // Exact matches returned above, so the prefix is non-empty; the
      // route's leading slash guarantees a segment boundary.
      if (prefix.startsWith('/')) {
        return prefix;
      }
    }
  }
  // Mount root with trailing slash (`/app/`): the whole stripped path is
  // the mount. Without the slash there is no mount signal (see above).
  if (pathname.endsWith('/')) {
    return stripped;
  }
  return '';
}

/**
 * Prefix a backend API path with the current dashboard mount
 * (`/api/decks` → `/app/api/decks` under `/app`; unchanged at the root).
 * Only absolute `/api` paths are rewritten — relative paths, absolute
 * URLs, and non-API paths pass through untouched. `pathname` overrides
 * the current location (tests); otherwise `window.location` is read.
 */
export function withDashboardMountPrefix(path: string, pathname?: string): string {
  if (path !== '/api' && !path.startsWith('/api/')) {
    return path;
  }
  const here =
    pathname ?? (typeof window === 'undefined' ? '/' : window.location.pathname);
  return `${resolveDashboardMountPrefix(here)}${path}`;
}
