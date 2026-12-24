# Worker MCP HTTP contract (tailnet, port 2211)

The consumer contract between Agent Deck (producer) and agent-runner remote
nodes (consumer) for reading deck skills over HTTP when no local Deck CLI
can run. It reuses the existing scoped worker MCP listener and streamable
HTTP MCP implementation — there is no second MCP stack, and normal local
Deck behavior (owner loopback MCP, dashboard, approval flows) is unchanged.

> This document describes operator opt-in configuration only. Enabling the
> listener in Agent Deck does not change any live Tailscale ACL, firewall,
> or service: allowing tailnet peers to reach TCP 2211 is the operator's
> own ACL/firewall decision on the VPS.

## Opt-in configuration

The worker listener is **disabled by default**. It starts only when the
MCP server process is given an explicit tailnet bind address:

| Variable | Meaning |
|----------|---------|
| `AGENT_DECK_MCP_WORKER_HOST` | **Required to enable.** A tailnet address only: `100.64.0.0/10` (Tailscale CGNAT IPv4), `fd7a:115c:a1e0::/48` (Tailscale ULA IPv6, brackets optional), or a `*.ts.net` MagicDNS name. Unset, blank, loopback, wildcard (`0.0.0.0`, `*`, `::`), LAN, public, or any other DNS name leaves the listener off. |
| `AGENT_DECK_MCP_WORKER_PORT` | Optional port override. Default **`2211`**. Invalid values leave the listener off. |

Example (VPS tailnet address on the published port):

```bash
export AGENT_DECK_MCP_WORKER_HOST=100.64.1.2   # the VPS tailnet IPv4; 2211 is the default port
agent-deck start --daemon --force       # restart the MCP server so the listener binds
```

Fail-closed behavior at startup and bind time:

- A non-tailnet host or an invalid port never falls back to a wildcard,
  loopback, or LAN bind — the worker surface simply does not exist, and
  the owner loopback keeps serving.
- A worker-mode server constructed directly with a non-tailnet host
  refuses to listen (`start()` rejects before opening any socket).
- If the configured tailnet address cannot be bound (not assigned to a
  local interface, port already in use), startup logs the failure loudly
  and the worker surface stays absent. There is no retry on another
  address or port.

## Endpoint

Streamable HTTP MCP, mounted at one path on the tailnet address:

| Method | URL | Purpose |
|--------|-----|---------|
| `POST` | `http://<vps-tailnet-ip>:2211/mcp` | `initialize`, `tools/list`, `tools/call` |
| `GET` | `http://<vps-tailnet-ip>:2211/mcp` | Server→client stream for the session |
| `DELETE` | `http://<vps-tailnet-ip>:2211/mcp` | Close the session |
| `GET` | `http://<vps-tailnet-ip>:2211/health` | Unauthenticated liveness: `{status, listener:"worker", liveSessions, …}` — it does not disclose the backend/dashboard origin |

That is the entire worker surface. The dashboard, the backend control
API, and `/backend-status` are **not** served on this port (they answer
404), and no admin tools are advertised or callable (below).

## Authorization

Every `/mcp` request must carry the run's scoped bearer:

```http
Authorization: Bearer <per-run runner-grant token>
```

Rules the consumer must follow:

- **Header only.** The token never belongs in the URL, query string, or
  JSON body, and the listener ignores URL-carried credentials (a request
  with `?token=…` and no header is unauthenticated). Tokens are never
  logged or echoed by the listener.
- **Per-run scope.** Each token is minted for exactly one run, one deck,
  one workspace, and one worker profile (`readonly` or `edit`) — the
  v1 job-grant contract (`packages/backend/src/auth/job-grant-contract.ts`,
  fixture `job-grant-v1.fixture.json`). It can initialize a session and
  read only that deck's skills (playbooks via `get_playbook`) and other
  in-profile tools.
- **Lifetime: five minutes** per issuance or renewal
  (`RUNNER_GRANT_TTL_MS = 300000`). Renewal rotates the secret: the new
  bearer appears in the renewal response only, and the previous bearer
  stops working immediately. An expired token cannot be renewed — a new
  grant must be issued.
- **Session binding.** `initialize` answers with an `mcp-session-id`
  response header; send it, with the same bearer, on every follow-up
  request. A follow-up bearing a *different* run's token is rejected
  (401) — credentials are not interchangeable across sessions. That
  other valid bearer may still `initialize` a fresh session of its own
  (scoped to its own grant); it is rejected only when presented against
  this run's existing session.
- **Scope headers are checked, never trusted.** `x-agent-deck-deck-id`
  and `x-agent-deck-workspace`, when sent, must match the grant; a
  wrong deck answers 403 and is **never** downgraded to the grant's
  default deck, the folder pin, or the user's default deck. With no
  deck header the session binds to the grant's own deck — that is the
  grant scope, not a fallback.
- A standing-admin header is rejected even alongside a valid bearer. Only a scoped Runner grant authorizes worker access.

### Error responses

All credential failures share one byte-identical envelope — no oracle
distinguishes missing, malformed, forged, expired, revoked, or
legacy-grant presentations, nor an other-run bearer presented on an
existing session:

| Case | Response |
|------|----------|
| Missing / forged / expired / revoked bearer (initialize or follow-up) | `401`, `WWW-Authenticate: Bearer`, body `{"jsonrpc":"2.0","error":{"code":-32001,"message":"GRANT_REQUIRED"},"id":null}` |
| Another run's valid bearer on a follow-up to an existing session (`mcp-session-id` of a different run) | `401`, same envelope as above — credentials are not interchangeable across sessions |
| Another run's valid bearer on a fresh `initialize` (no session id) | `200` with a fresh `mcp-session-id`: the new session is scoped to *that* bearer's grant. Initialize alone does not reject a merely other-run token, and this creates no access to the other run's session or data |
| Deck or workspace outside the grant scope | `403`, body `{"jsonrpc":"2.0","error":{"code":-32001,"message":"RESOURCE_OUT_OF_SCOPE"},"id":null}` |
| Unknown launch deck on the owner MCP launch endpoint (`x-agent-deck-deck-id` naming no deck; NOT-1411) | `404`, no `WWW-Authenticate` challenge, body `{"jsonrpc":"2.0","error":{"code":-32001,"message":"LAUNCH_DECK_INVALID: Deck not found"},"id":null}` — consumers must not start OAuth on this answer. On this worker listener a deck header outside the grant scope still answers `403` above. Resolve names to UUIDs with `agent-deck worker-decks <deck> --json` (prints `[{id, name}]` including the deck itself). |
| Tool outside the grant profile/allowlist (e.g. credential or admin tools) | `403` before the call reaches any handler; error message contains `PROFILE_DENIED`. Denied tools are also absent from `tools/list`. |
| Unknown or stale `mcp-session-id` | `404`. Stale ids are never resurrected from headers on this surface; initialize a fresh session. |
| Any non-MCP path (`/`, `/api/…`, `/backend-status`) | `404` |

## Revocation

Revocation is an owner-side backend operation (dashboard/grants API on
the loopback backend — never exposed on port 2211):

```http
POST /api/agent-grants/<grant-id>/revoke
```

Revoking ends the grant's live runtime sessions immediately and fails
its bearer closed on the next MCP request (`401 GRANT_REQUIRED`). There
is no un-revoke; issue a new grant for a new run. Expiry (five minutes)
has the same effect without an explicit revoke.

## Consumer fixture

`docs/examples/worker-mcp/requests.fixture.json` is the sanitized,
copy-ready request fixture (initialize → tools/list → get_playbook) with
`<vps-tailnet-ip>` and `<per-run runner-grant token>` placeholders and no
real credential material. The producer-side fixture test
(`packages/backend/src/mcp-server.worker-tailnet.http.test.ts`) drives
exactly those request shapes against a real socket at TCP 2211 — bound
to the host's local tailnet address when one exists, and otherwise to a
loopback surrogate after asserting the server requested the explicit
tailnet bind — plus the refusal cases below:

- config: disabled by default; wildcard/public/LAN/loopback/DNS hosts and
  invalid ports resolve to *off*; explicit tailnet IP resolves to
  `{host, port: 2211}`;
- bind: reachable only on the tailnet address (loopback refused);
  non-tailnet `start()` and unbindable addresses fail closed;
- auth: valid bearer initializes and reads the assigned playbook;
  missing/forged/revoked/expired/URL-carried/wrong-deck credentials
  fail before tool access, as does another run's bearer presented on
  this run's existing session (that bearer may initialize a fresh
  session scoped to its own grant only); admin tools are neither
  advertised nor callable; the bearer never appears in responses or logs.
