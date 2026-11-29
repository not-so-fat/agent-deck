# MCP dashboard access links: `create_dashboard_access_url`

**Audience:** Agent Deck owners and agents on local MCP deployments
**Status:** Shipped (default off — see Trust prerequisites)
**Related:** [SETUP.md](./SETUP.md) (environment), [AGENT_HARNESS.md](./AGENT_HARNESS.md) (agent control plane)

When the owner asks an agent for Agent Deck dashboard access, the agent
calls `create_dashboard_access_url` and hands back a ready-to-open URL —
no CLI, no source inspection. The link signs the owner into the existing
dashboard exactly once through the established bootstrap flow and expires
after two minutes.

## The tool

No-argument call, available on every assigned-session profile
(`runtime`, `standard`, `legacy`):

```json
{ "name": "create_dashboard_access_url", "arguments": {} }
```

An eligible call returns the absolute URL, an explicit one-time
indicator, the existing bootstrap expiry, and handling instructions
(shown redacted — the real `url` carries the opaque single-use nonce):

```json
{
  "url": "https://deck.example.test/?bootstrap=<redacted-opaque-nonce>",
  "oneTime": true,
  "expiresInMs": 120000,
  "instructions": "Open this URL promptly in the owner's browser: it signs the dashboard in exactly once and expires in 2 minutes. Treat the link as a credential until it is used — do not share, log, or store it. If it expires or was already used, call create_dashboard_access_url again for a fresh link."
}
```

The response never contains the admin secret or the dashboard cookie.
`tools/list` describes when to use the tool; the description names the
owner-asked trigger, the no-argument shape, and the trust prerequisites
below.

## Trust prerequisites

Redemption creates a dashboard session, so minting is owner-level
access. Both of these must hold at call time:

1. **The single-owner opt-in is on.** Set
   `AGENT_DECK_MCP_DASHBOARD_ACCESS=1` on the MCP server (default off;
   exactly `1` or `true` — case-insensitive, surrounding whitespace
   ignored — enables minting, and any other value, including unset,
   denies every call). Enable it only on a single-owner
   local MCP deployment where every local bearer-free session is
   owner-equivalent. Never enable it on shared, multi-user, or hosted
   deployments. Restart the MCP server after changing it.
2. **The calling session is an eligible local session**: bound (has a
   runtime session), assigned, and neither a remote-grant nor a worker
   session.
3. **The session's runtime lease is live at call time.** The handler
   re-validates the lease against the backend before minting, so an
   expired or revoked lease cannot mint even though the MCP binding
   still names it (assignment-session follow-ups swallow refresh
   failures at the transport layer, which is why the tool checks
   again). A stale session must reconnect — or have its assignment
   re-approved — and call again.

Denied in all cases — including direct `tools/call` attempts even where
the tool is hidden from `tools/list`:

- Hosted deployments (`AGENT_DECK_HOSTED_MODE=1` or
  `AGENT_DECK_MCP_REQUIRE_BEARER=1`). The hosted owner sign-in page is
  unchanged and stays the hosted path.
- Remote-grant sessions, even with a valid bearer and even with an
  agent-admin lease.
- Worker sessions (`readonly` and `edit`): the tool is in both
  profiles' deny sets, so the worker enforcement gate answers
  `PROFILE_DENIED` before the handler runs.
- Unassigned sessions (the tool is not registered there at all) and
  sessions with no runtime binding.

A deck binding, an agent-admin deck lease, a loopback peer address
behind a proxy, or a remote MCP bearer is each insufficient by itself —
none of them proves the caller is the owner. Minting reuses the
existing trusted-writer-protected issuance
(`POST /api/dashboard-auth/bootstrap/nonce`, same nonce store and TTL)
and the atomic redemption route; the admin secret stays server-side and
never appears in logs or error details.

## Configured origin

The browser destination resolves from trusted server configuration
only — never from caller input or inbound Host/forwarded headers:

1. A valid `AGENT_DECK_PUBLIC_URL`. An invalid value is skipped, never
   trusted.
2. Else the configured `AGENT_DECK_DASHBOARD_URL`. A set-but-unusable
   value fails closed with a clear tool error instead of handing the
   owner a localhost URL that cannot work where the operator intended.
3. Else the actual local dashboard origin: the bundled UI's
   `HOST:PORT` (wildcard binds mapped to loopback, IPv6 literals
   bracketed), or the dev-server origin when no UI is bundled.

A configured proxy mount prefix is preserved:
`AGENT_DECK_PUBLIC_URL=https://deck.example.test/app` mints
`https://deck.example.test/app/?bootstrap=...`. Dropping it would hand
the owner a link that is unrouted or belongs to another application.
The dashboard SPA is mount-aware — its router strips the detected
prefix before matching and its API calls (bootstrap exchange, queries,
mutations, MCP endpoint lookup, live-updates socket) run relative to
the mount — so the link opens where the proxy actually serves the
dashboard. Asset loading is mount-safe too: the production build emits
relative asset URLs (`vite.config.ts` `base: './'`) and a synchronous
head-first inline script in `index.html` detects the mount from the
page path and prepends `<base href="<mount>/">` before any asset tag is
parsed, so the entry bundle, stylesheet, and icons resolve under the
mount even on nested routes served by the SPA fallback (for example
`/app/admin/approve` on a direct reload). At the origin root the base
is `/` and behavior is unchanged; API calls and router navigation use
absolute mount-prefixed paths and the history API, so `<base>` affects
neither. The proxy must mount the backend (UI plus API) at that
prefix with prefix-stripping (for example `location /app/ {
proxy_pass http://backend/; }`). Query strings and fragments on the
configured URL are dropped; only the mount path is kept.

A caller-supplied URL argument or header cannot change the destination:
the tool takes no arguments and the resolver reads only the server
environment.

## Safe handling

- The URL is sensitive until redemption: hand it to the owner promptly
  (paste the link into chat), and do not share, log, store, or persist
  it anywhere else.
- It is single-use and expires after two minutes (`expiresInMs`).
  Opening it establishes one dashboard session; replay and expiry are
  rejected by the existing redemption route.
- If the link expires or was already used, call
  `create_dashboard_access_url` again for a fresh link — never reuse or
  edit an old one.

## Failure modes

Every failure answers a clear tool error carrying no secret, cookie,
nonce, or URL: opt-in off, hosted deployment, ineligible session,
expired-or-revoked runtime lease, unusable origin configuration,
missing server minting credential, or a refused/empty issuance from
the backend.

## Implementation

Tool: `packages/backend/src/mcp-tools/dashboard-access.ts`, registered
in `packages/backend/src/mcp-tools/register.ts`, denied in both worker
profiles in `packages/backend/src/agent-run/profiles.ts`. Mount
awareness: `apps/agent-deck/src/lib/dashboard-mount.ts` (prefix
detection plus API prefixing), wired into `App.tsx` (router base),
`queryClient.ts`, `dashboard-bootstrap.ts`, `mcp-endpoint.ts`, and
`use-websocket.ts`. Tests: `dashboard-access.test.ts` (resolution,
eligibility, handler), `dashboard-access.client.test.ts` (real SDK
client pair plus redemption and endpoint protection),
`dashboard-access.http.test.ts` (real MCP sessions over TCP in CI),
`apps/agent-deck/src/App.test.tsx` (router-level proof that the minted
root and prefixed paths open the dashboard),
`apps/agent-deck/src/lib/dashboard-mount.test.ts` (prefix detection
and API prefixing),
`apps/agent-deck/src/lib/dashboard-asset-base.build.test.ts`
(built-app proof: relative asset URLs, shipped mount-resolver parity,
and prefix-only proxy simulation for mount-root, nested-route, and
origin-root pages).
