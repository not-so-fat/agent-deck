# Trusted session HTTP auth matrix (NOT-773)

This document maps **request principals** (set on `request.requestPrincipal` by the `onRequest` policy hook in `packages/backend/src/trusted-session/policy-hook.ts`) to route policies in `packages/backend/src/trusted-session/route-policy-registry.ts` and to secondary scope checks in route handlers.

In **hosted mode**, `registerHostedModeGuard` runs before the policy hook. It still requires a dashboard cookie for browser sessions, but a valid **admin-secret bearer** bypasses the ambient cookie gate (same as local mode) so bearer and cookie dashboard clients agree after `resolveRequestPrincipal`.

## Principals

| Principal `kind` | Resolved by | Typical transport |
| --- | --- | --- |
| `public` | `allowPublic` routes only | No auth |
| `dashboard` | Valid dashboard cookie **or** admin-secret bearer (`AGENT_DECK_ADMIN_SECRET`) | Browser cookie, operator CLI, MCP dashboard bootstrap |
| `agent` | `x-agent-deck-session-id` runtime session | MCP / launch session |
| `grant` | Bearer client grant on run routes | Legacy route authentication |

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
| `POST /api/decks` | `requireDeckAdmin` | 200 | 200 | 403 `ADMIN_REQUIRED` | 403 | 401 | 401 |
| `POST /api/decks` (agent-admin) | `requireDeckAdmin` | — | — | 200 | 200 when `mode=agent-admin` | — | — |

Wrong bearer (no cookie, no session, invalid secret) on `requireDashboard` routes: **401** `GRANT_REQUIRED` (invalid secret does not grant dashboard principal).

Legacy execution routes still authenticate callers. Authorized requests return HTTP 404 with `RUN_NOT_FOUND`. See [Delegation](./DELEGATION.md).

## Standing / elevation

The tables below use the same **transport credential** columns as the representative routes matrix. After the policy hook runs, admin-secret bearer and dashboard cookie both resolve to a `dashboard` **principal**; runtime/launch headers resolve to an `agent` principal. Do not read a bearer success cell as “agent session.”

| Route / action | Policy | Cookie dashboard | Bearer admin secret | Runtime session (bound) | Launch session |
| --- | --- | --- | --- | --- | --- |
| Deck create / admin mutations (`POST /api/decks`) | `requireDeckAdmin` | 200 | 200 | 403 `ADMIN_REQUIRED` | 403 `ADMIN_REQUIRED` |
| Deck create after elevation | `requireDeckAdmin` | — | — | 200 when `mode=agent-admin` | 200 when `mode=agent-admin` |
| Trusted writer routes (e.g. `POST /api/dashboard-auth/bootstrap/nonce`) | `requireTrustedWriter` | 403 `DASHBOARD_REQUIRED` | 200 | 403 `DASHBOARD_REQUIRED` | 403 `DASHBOARD_REQUIRED` |
| Elevation approval (`POST /api/trusted-session/admin/approve`) | `requireDashboard` + handler dual auth | 200 | 200 | 401 / 403 without dashboard credentials | 401 / 403 without dashboard credentials |

Admin elevation comes only from the admin secret (dashboard approval or standing admin). A session that connected with a key (a client grant, `adg_…`) is a normal session on the decks its key lists and is **refused elevation**: `POST /api/trusted-session/admin/request-elevation` answers 403 `ADMIN_REQUIRED` and creates no challenge row, and `POST /api/trusted-session/admin/approve` refuses (403 `ADMIN_REQUIRED`, burning the challenge) any pre-existing challenge whose session carries a key, so the session mode stays `normal`. `request_admin_elevation` called from a key session surfaces that same refusal. Sessions without a key are unchanged.

Forged `x-agent-deck-client: dashboard` without a dashboard principal: **403** `DASHBOARD_REQUIRED` (`auth-matrix.test.ts` §8).

MCP admin key tools (NOT-1428) are not HTTP routes: `issue_key`, `revoke_key`, and `list_keys` run inside the MCP server against the same grant store and write the same `grant.created` / `grant.revoked` audit events as `/api/agent-grants`, but they are gated by `requireMcpAdmin` (agent-admin mode) rather than the dashboard principal. A normal session and a session connected with a key both answer `ADMIN_REQUIRED` and change nothing; the HTTP `/api/agent-grants` routes above stay `requireDashboard` and unchanged.

NOT-1435: a key (client grant, `adg_…`) carries a **label and a deck list only** — no run capabilities. `POST /api/agent-grants` takes `label`, `defaultDeck`, `allowedDecks` and `expiresAt` only; a body carrying `runsEnabled` or `finalizationEnabled` answers 400 (`… is no longer supported`) and mints nothing, and neither the create answer nor `GET /api/agent-grants` contains either field. `PUT /api/agent-grants/:id/capabilities` is gone: it answers 404 and the route-policy registry has no row for it. The store toggles and the `grant.runs_enabled` / `grant.runs_disabled` / `grant.finalization_enabled` / `grant.finalization_disabled` audit events are removed with it; any retired columns in an existing database stay in place unread. The dashboard Grants page shows no run capability controls in hosted or local mode.

## Connection proof (NOT-1439)

A connection proves itself one of two ways: the **admin secret** (`x-agent-deck-standing-admin` header on `/mcp`, or an admin-secret Bearer on HTTP routes) makes an admin session, and a **key** (client grant, `adg_…`) makes a normal session on the decks the key lists. A connection showing **neither** is refused. On `/mcp` initialize the refusal is the uniform bad-key 401 envelope (`WWW-Authenticate: Bearer`, `GRANT_REQUIRED` code) with the message naming the fix — connect with the admin secret (run `agent-deck setup`) or with a key — and no session is created, in every deck-resolution path (named deck, folder pin, default deck, or no deck at all; the explain-only unassigned session is reachable only with the admin secret). A key plus the admin secret is a key session; the secret is ignored. `AGENT_DECK_MCP_REQUIRE_BEARER=1` still refuses a secret-only connection even with the admin secret.

| Route | Policy | Admin secret | Key (`adg_…`) | Neither |
| --- | --- | --- | --- | --- |
| `/mcp` initialize (not an HTTP policy route; enforced in `mcp-server.ts`) | — | 200, standing `agent-admin` session | 200, normal session on the key's decks (403 outside them) | 401 uniform envelope, no session |
| `/mcp` follow-up on a live session (NOT-1440; enforced in `mcp-server.ts`) | — | 200 when the request carries the **current** admin secret; missing/wrong/replaced secret → 401 uniform envelope and the session is closed (`DELETE` always passes — it only ends the session) | 200 when the bearer still resolves to the session's grant (grant revalidation, unchanged) | 401 uniform envelope (bearer-free follow-up without the current secret), session closed |
| `POST /api/trusted-session/mcp/connect-deck` | `requireTrustedWriter` | 200 (creates the session; body `standingAdminSecret` marks standing admin on bearer-free binds) | via `/mcp` only (the MCP server sends the box secret it read itself) | 403 `DASHBOARD_REQUIRED`, no session created — with or without a body `grantId` |
| `GET /api/launch/decks` | `requireAgentGrantOrDashboard` | 200, every deck | 200, only the key's decks | 401 `GRANT_REQUIRED` |
| `GET /api/launch/decks/:id/playbooks` | `requireAgentGrantOrDashboard` | 200 | 200 on the key's decks, 403 `RESOURCE_OUT_OF_SCOPE` elsewhere | 401 `GRANT_REQUIRED` |

Session recovery from a stale session id follows the same rule: a bearer-free recovery requires the correct admin secret — even when no deck would resolve (the NOT-101 404, which echoes the session id plus instance metadata, is only for proved callers whose session cannot be recovered) — and a key recovery recovers only its own grant's deck. The admin secret **is** re-checked on every later request of a live bearer-free (admin) session (NOT-1440) — including a session with no deck yet, since an unassigned session could only be opened with the secret and the check runs before any late assignment promotion: a follow-up with the header missing, wrong, or carrying a secret replaced in the `admin-secret` file gets the uniform 401 envelope and the session is closed, so replacing the secret ends live admin sessions at their next request and the client re-initializes with the new secret; the check is local (mtime-cached file read) and adds no backend round trip. Key sessions keep their per-request grant revalidation and are unaffected by a secret replacement. On the launch routes a presented key resolves before the standing-admin header, so a key plus the admin secret lists only the key's decks there too.

## CSRF and hosted same-origin

| Control | Applies to | Behavior | Tests |
| --- | --- | --- | --- |
| Dashboard cookie `SameSite=Lax` (hosted sign-in) | Browser cookie transport | Limits cross-site cookie submission on mutations | `hosted-mode.test.ts` — bootstrap cookie attributes |
| Hosted `hasSameOrigin` on state-changing requests | Valid **cookie** session only | **403** when `Origin` / `Sec-Fetch-Site` is not the configured public origin | `hosted-mode.test.ts` — cross-site mutation rejected |
| Admin-secret bearer | Operator / automation | **No** same-origin gate in hosted guard (non-ambient credential); policy hook resolves `dashboard` principal | `hosted-mode.test.ts` — NOT-773 bearer parity; `auth-matrix.test.ts` — bearer columns |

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
| Connection proof (NOT-1439): `/mcp` table, connect-deck policy, launch proof | `standing-admin.http.test.ts` — `NOT-1439: connection proof table`; `trusted-session.launch.test.ts` — `NOT-1439: connect-deck without the admin secret…`; `route-policy-registry.test.ts` — `NOT-1439`; `launch.test.ts` — `NOT-1439` cases |
| Per-request admin-secret re-check (NOT-1440): replaced/missing/wrong secret on follow-ups, key sessions unaffected | `standing-admin.http.test.ts` — `NOT-1440:` cases |
| Legacy execution routes | `agent-runs.test.ts` covers the retirement response and authorization boundaries. |
| Elevation approve cookie path | `auth-matrix.test.ts` — `elevation request → dashboard approve → deck creation succeeds` |
| Elevation approve without dashboard | `trusted-session.launch.test.ts` — `approval fails explicitly without a dashboard session` |
| Key (grant) session refused elevation at request and at approve | `trusted-session.grant-scope.test.ts` — NOT-1430 |
| Launch scoped deck access | `auth-matrix.test.ts` — launch session / out-of-scope deck |
| §8 elevation / forged-header cells | `auth-matrix.test.ts` (existing describe) |
| Hosted cross-site cookie mutation | `hosted-mode.test.ts` — cross-site rejection |

## Implementation map

- Hook + principal resolution: `packages/backend/src/trusted-session/auth.ts`, `policy-hook.ts`
- Hosted cookie / bearer gate: `packages/backend/src/auth/hosted-mode.ts`
- Dashboard detection for handlers: `packages/backend/src/lib/dashboard-auth.ts`, `client-scope.ts`
- Deck / agent context: `packages/backend/src/lib/agent-deck-context.ts`, `bound-deck-scope.ts`