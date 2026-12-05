# Trusted session HTTP auth matrix (NOT-773)

This document maps **request principals** (set on `request.requestPrincipal` by the `onRequest` policy hook in `packages/backend/src/trusted-session/policy-hook.ts`) to route policies in `packages/backend/src/trusted-session/route-policy-registry.ts` and to secondary scope checks in route handlers.

In **hosted mode**, `registerHostedModeGuard` runs before the policy hook. It still requires a dashboard cookie for browser sessions, but a valid **admin-secret bearer** bypasses the ambient cookie gate (same as local mode) so bearer and cookie dashboard clients agree after `resolveRequestPrincipal`.

## Principals

| Principal `kind` | Resolved by | Typical transport |
| --- | --- | --- |
| `public` | `allowPublic` routes only | No auth |
| `dashboard` | Valid dashboard cookie **or** admin-secret bearer (`AGENT_DECK_ADMIN_SECRET`) | Browser cookie, operator CLI, MCP dashboard bootstrap |
| `agent` | `x-agent-deck-session-id` runtime session | MCP / launch session |
| `grant` | Bearer client grant on run routes | Remote agent-run HTTP |

Scoped helpers (`packages/backend/src/lib/client-scope.ts`, `packages/backend/src/lib/route-policy.ts`) read **`request.requestPrincipal` first** (via `isDashboardAuthenticated`, which also accepts a validated dashboard cookie when the hook did not run, e.g. isolated route unit tests).

## HTTP status mapping

Auth outcomes use `trustedSessionError` + `httpStatusForTrustedError` (`packages/shared/src/schemas/trusted-session.ts`):

| Outcome | Codes (examples) | Status |
| --- | --- | --- |
| Missing / invalid authentication | `GRANT_REQUIRED`, `SESSION_INVALID`, `SESSION_REVOKED` | **401** |
| Authenticated but denied | `DASHBOARD_REQUIRED`, `ADMIN_REQUIRED`, `RESOURCE_OUT_OF_SCOPE` | **403** |
| Application fault | Unhandled handler error | **5xx** |

Route-level dashboard-only checks throw `ClientScopeError` / `DashboardOnlyError` with the same codes. `clientScopeFailureResponse` maps only `ClientScopeError`; other exceptions become **500**.

## Representative routes (acceptance matrix)

Statuses below assume the policy hook is registered (production server and `auth-matrix.test.ts`). Hosted mode adds the cookie gate unless bearer or agent-run exceptions apply (see CSRF section).

| Route | Policy | Cookie dashboard | Bearer admin secret | Runtime session (bound) | Launch session | Client grant bearer | No auth |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `GET /api/decks` | `requireAgentOrDashboard` | 200 | 200 | 200 (bound deck scope) | 200 (bound deck scope) | 401 | 401 |
| `GET /api/services` | `requireAgentOrDashboard` | 200 | 200 | 200 (bound / admin scope) | 200 | 401 | 401 |
| `GET /api/collection/warnings` | `requireDashboard` (+ handler `requireDashboardClient`) | 200 | 200 | 403 `DASHBOARD_REQUIRED` | 403 | 401 | 401 |
| `GET /api/agent-grants` | `requireDashboard` | 200 | 200 | 403 `DASHBOARD_REQUIRED` | 403 | 401 | 401 |
| `POST /api/agent-runs` | `requireRunGrant` | 401 `GRANT_REQUIRED` | 401 `GRANT_REQUIRED` | 401 `GRANT_REQUIRED` | 401 `GRANT_REQUIRED` | 200 (run-enabled grant) / 403 (MCP-only or wrong deck) | 401 |
| `GET /api/agent-runs/:id` | `requireRunGrantOrDashboard` | 200 | 200 | 401 `GRANT_REQUIRED` | 401 `GRANT_REQUIRED` | 200 (scoped to run) | 401 |
| `POST /api/decks` | `requireDeckAdmin` | 200 | 200 | 403 `ADMIN_REQUIRED` | 403 | 401 | 401 |
| `POST /api/decks` (agent-admin) | `requireDeckAdmin` | — | — | 200 | 200 when `mode=agent-admin` | — | — |

Wrong bearer (no cookie, no session, invalid secret) on `requireDashboard` routes: **401** `GRANT_REQUIRED` (invalid secret does not grant dashboard principal).

**Agent-run policies:** `requireRunGrant` never calls `resolveRequestPrincipal`; non–run-grant credentials (cookie, admin-secret bearer, runtime/launch session headers) all fail in `authenticateRunGrant` with **401** `GRANT_REQUIRED`. `requireRunGrantOrDashboard` tries `resolveDashboardPrincipal` first (cookie or admin-secret bearer → **200** on GET), then the same grant path for everyone else.

## Standing / elevation

The tables below use the same **transport credential** columns as the representative routes matrix. After the policy hook runs, admin-secret bearer and dashboard cookie both resolve to a `dashboard` **principal**; runtime/launch headers resolve to an `agent` principal. Do not read a bearer success cell as “agent session.”

| Route / action | Policy | Cookie dashboard | Bearer admin secret | Runtime session (bound) | Launch session |
| --- | --- | --- | --- | --- | --- |
| Deck create / admin mutations (`POST /api/decks`) | `requireDeckAdmin` | 200 | 200 | 403 `ADMIN_REQUIRED` | 403 `ADMIN_REQUIRED` |
| Deck create after elevation | `requireDeckAdmin` | — | — | 200 when `mode=agent-admin` | 200 when `mode=agent-admin` |
| Trusted writer routes (e.g. `POST /api/agent-run-drain`) | `requireTrustedWriter` | 403 `DASHBOARD_REQUIRED` | 200 | 403 `DASHBOARD_REQUIRED` | 403 `DASHBOARD_REQUIRED` |
| Elevation approval (`POST /api/trusted-session/admin/approve`) | `requireDashboard` + handler dual auth | 200 | 200 | 401 / 403 without dashboard credentials | 401 / 403 without dashboard credentials |

Forged `x-agent-deck-client: dashboard` without a dashboard principal: **403** `DASHBOARD_REQUIRED` (`auth-matrix.test.ts` §8).

## CSRF and hosted same-origin

| Control | Applies to | Behavior | Tests |
| --- | --- | --- | --- |
| Dashboard cookie `SameSite=Lax` (hosted sign-in) | Browser cookie transport | Limits cross-site cookie submission on mutations | `hosted-mode.test.ts` — bootstrap cookie attributes |
| Hosted `hasSameOrigin` on state-changing requests | Valid **cookie** session only | **403** when `Origin` / `Sec-Fetch-Site` is not the configured public origin | `hosted-mode.test.ts` — cross-site mutation rejected |
| Admin-secret bearer | Operator / automation | **No** same-origin gate in hosted guard (non-ambient credential); policy hook resolves `dashboard` principal | `hosted-mode.test.ts` — NOT-773 bearer parity; `auth-matrix.test.ts` — bearer columns |
| Agent-run grant bearer | Remote runs | Cookie and same-origin gates skipped; rate limits per socket | `hosted-mode.test.ts` / `agent-runs.test.ts` — NOT-480 |

`POST /api/trusted-session/admin/approve` is `requireDashboard`. The handler additionally accepts **either** a valid admin-secret bearer **or** a dashboard cookie (`routes/trusted-session.ts`) so browser approval remains cookie-based while automation can use bearer. The policy hook already resolves bearer to `dashboard` principal; the handler check is independent of `client-scope` helpers.

## Automated tests

| Matrix row | Test file / case |
| --- | --- |
| Cookie vs bearer dashboard on decks/services | `auth-matrix.test.ts` — `NOT-773` — cookie and bearer agree |
| Cookie vs bearer on warnings and grants | `auth-matrix.test.ts` — `NOT-773` — grants + warnings success/failure |
| Hosted bearer bypasses cookie gate | `hosted-mode.test.ts` — NOT-773 hosted bearer |
| Grants / warnings auth failures (401/403) | `auth-matrix.test.ts` — `NOT-773` |
| Collection warnings internal fault → 5xx | `client-scope.test.ts` — `clientScopeFailureResponse`; `auth-matrix.test.ts` — decks 5xx |
| Principal-aware client scope | `client-scope.test.ts` — NOT-773 |
| Policy registry enumeration | `route-policy-registry.test.ts` |
| `POST /api/agent-runs` non-grant credentials → 401 | `agent-runs.test.ts` — `agent run authorization (NOT-480)` — dashboard cookie and admin-secret bearer start, bound runtime and launch session start, missing/malformed grant cases |
| `GET /api/agent-runs/:id` dashboard inspect vs session without grant | `agent-runs.test.ts` — same describe — dashboard cookie and admin-secret bearer GET 200, bound runtime and launch session GET 401 |
| `POST /api/agent-runs` grant capability / deck scope → 403 | `agent-runs.test.ts` — `mcp-only`, `wrong-deck` cases |
| Agent-run grant principal (hosted) | `agent-runs.test.ts` — `agent runs in hosted mode (NOT-480)` |
| Trusted writer deny non–admin-secret | `agent-runs.test.ts` — `denies every caller that is not the host operator` |
| Elevation approve cookie path | `auth-matrix.test.ts` — `elevation request → dashboard approve → deck creation succeeds` |
| Elevation approve without dashboard | `trusted-session.launch.test.ts` — `approval fails explicitly without a dashboard session` |
| Launch scoped deck access | `auth-matrix.test.ts` — launch session / out-of-scope deck |
| §8 elevation / forged-header cells | `auth-matrix.test.ts` (existing describe) |
| Hosted cross-site cookie mutation | `hosted-mode.test.ts` — cross-site rejection |

## Implementation map

- Hook + principal resolution: `packages/backend/src/trusted-session/auth.ts`, `policy-hook.ts`
- Hosted cookie / bearer gate: `packages/backend/src/auth/hosted-mode.ts`
- Dashboard detection for handlers: `packages/backend/src/lib/dashboard-auth.ts`, `client-scope.ts`
- Deck / agent context: `packages/backend/src/lib/agent-deck-context.ts`, `bound-deck-scope.ts`