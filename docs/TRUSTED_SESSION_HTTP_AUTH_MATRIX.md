# Trusted session HTTP auth matrix (NOT-773)

This document maps **request principals** (set on `request.requestPrincipal` by the `onRequest` policy hook in `packages/backend/src/trusted-session/policy-hook.ts`) to route policies in `packages/backend/src/trusted-session/route-policy-registry.ts` and to secondary scope checks in route handlers.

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

Route-level dashboard-only checks throw `ClientScopeError` / `DashboardOnlyError` with the same codes.

## Representative routes (acceptance matrix)

Statuses below assume the policy hook is registered (production server and `auth-matrix.test.ts`).

| Route | Policy | Cookie dashboard | Bearer admin secret | Runtime session | No auth |
| --- | --- | --- | --- | --- | --- |
| `GET /api/decks` | `requireAgentOrDashboard` | 200 | 200 | 200 (bound deck scope) | 401 |
| `GET /api/services` | `requireAgentOrDashboard` | 200 | 200 | 200 (bound / admin scope) | 401 |
| `GET /api/collection/warnings` | `requireDashboard` | 200 | 200 | 403 `DASHBOARD_REQUIRED` | 401 |
| `GET /api/agent-grants` | `requireDashboard` | 200 | 200 | 403 `DASHBOARD_REQUIRED` | 401 |

Wrong bearer (no cookie, no session) on `requireDashboard` routes: **401** `GRANT_REQUIRED` (invalid secret does not grant dashboard principal).

## CSRF / dual-auth endpoints

`POST /api/trusted-session/admin/approve` is `requireDashboard`. The handler additionally accepts **either** a valid admin-secret bearer **or** a dashboard cookie (`routes/trusted-session.ts`) so browser approval remains cookie-based while automation can use bearer. The policy hook already resolves bearer to `dashboard` principal; the handler check is independent of `client-scope` helpers.

## Automated tests

| Matrix row | Test file |
| --- | --- |
| Cookie vs bearer dashboard on decks/services | `packages/backend/src/trusted-session/auth-matrix.test.ts` — `NOT-773` |
| Grants / warnings auth failures | same |
| Principal-aware client scope | `packages/backend/src/lib/client-scope.test.ts` |
| Policy registry enumeration | `packages/backend/src/trusted-session/route-policy-registry.test.ts` |
| §8 elevation / forged-header cells | `packages/backend/src/trusted-session/auth-matrix.test.ts` (existing describe) |

## Implementation map

- Hook + principal resolution: `packages/backend/src/trusted-session/auth.ts`, `policy-hook.ts`
- Dashboard detection for handlers: `packages/backend/src/lib/dashboard-auth.ts`, `client-scope.ts`
- Deck / agent context: `packages/backend/src/lib/agent-deck-context.ts`, `bound-deck-scope.ts`