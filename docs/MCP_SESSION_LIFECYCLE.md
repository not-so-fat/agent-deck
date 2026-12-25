# MCP session lifecycle (NOT-191)

How Agent Deck tracks an MCP session from handshake to teardown, and which
timer owns each half. Two clocks, two jobs — never mix them:

- **Live-display lease (30 min)** — owns *visibility*: `/api/scope/bindings`,
  the menubar count, and the status line. Lives in the backend
  `LiveDisplayRegistry` (NOT-309).
- **Transport idle TTL (24 h)** — owns *retention* of the in-memory MCP
  transport session. Lives in `AgentDeckMCPServer`.

The four native HTTP clients connect directly. The bridge behavior below applies
to Claude Desktop and legacy launcher entries.

## Standing-admin connections (NOT-1427)

Entries written by `agent-deck setup --client codex|claude|cursor|muse` and `agent-deck use <deck>` present the box's admin secret in the `x-agent-deck-standing-admin` header, so the owner's own sessions are standing-admin sessions for their whole lifetime (standing `agent-admin` mode, no elevation request, no lease lapse — see `standing-admin.http.test.ts`). Claude Code's global entry obtains the header at connect time through a `headersHelper` that reads the admin-secret file; literal-header entries (the other clients, and every per-folder entry) hold the secret in a mode-600 config file. Since NOT-1439 a bearer-free connection must prove that secret: an initialize showing neither a key nor the correct admin secret is refused with the uniform 401 (bad-key envelope, message naming the fix — run `agent-deck setup` or connect with a key) and no session is created, whether it names a deck, resolves one from the folder pin or the default deck, or names nothing (the explain-only unassigned session is reachable only with the admin secret). A key makes a normal session on its decks only, and a key plus the secret is still a key session. Recovery from a stale session id follows the same rule for a bearer-free caller: without the correct admin secret it gets the uniform 401 even when no deck would resolve (proved callers keep the NOT-101 404 below when recovery cannot rebind). The secret is re-checked on every later request of a live bearer-free (admin) session (NOT-1440): a follow-up showing a missing, wrong, or replaced secret gets the same uniform 401 and the session is closed, so the client must re-initialize with the current secret (a `DELETE`, which only ends the session, is the only exemption). Sessions with no deck yet are checked too — an unassigned session could only be opened with the secret, and the check runs before any late assignment promotion, so no follow-up gains deck access on a stale or missing secret. Key sessions are re-checked against their key instead and are unaffected by an admin-secret replacement. `AGENT_DECK_MCP_REQUIRE_BEARER=1` keeps its meaning: a secret-only connection is still refused there. Per-folder literal writes inside a git work tree are git-guarded: untracked managed configs (`.mcp.json`, `.cursor/mcp.json`, `.codex/config.toml`) are added to `.git/info/exclude` before the secret lands so `git add -A` cannot publish it, and an already-tracked config refuses the literal — the headerless entry is written instead with a warning naming the file (untrack it with `git rm --cached <file>`, then re-run `use`/project setup). The guard fails closed: if git cannot prove the file untracked (for example `git ls-files` fails on a corrupt index), if the exclude pattern cannot be added and verified in `.git/info/exclude`, if the repository cannot be resolved at all (a `.git` marker is present but `git rev-parse` fails), or if `git check-ignore` does not prove the file actually ignored (a `.gitignore` negation outranks `.git/info/exclude`), the literal is refused the same way.

Replacing the admin secret: replace the `admin-secret` file in the Agent Deck home (the same file `agent-deck setup` reads; there is no rotation command). Every live admin (bearer-free) session ends at its next request: that request — still carrying the old secret — gets the uniform 401 and the session is closed, so a later request on the same session id is not served; the client re-initializes with the new secret. Key sessions are unaffected and keep serving on their decks. Then, for clients to present the new secret: reload MCP for Claude Code global entries (the helper re-reads the file). For literal entries, re-run `agent-deck setup --client <client>` (and `agent-deck use <deck>` in pinned folders) to rewrite the header, then reload MCP. `agent-deck status`/`doctor` report per client whether the entry presents the header, without the value.

## Steady state

A heartbeat-capable bridge (`x-agent-deck-bridge-liveness: 1` on every
request) sends an internal MCP `ping` every 5 minutes (jittered, backed off
on failure). The ping consumes its reply inside the bridge — the host never
sees it — and the server counts it as client activity, refreshing both the
transport TTL and the display lease. Legacy clients send no marker and keep
the server-owned 5-minute keep-alive touch instead; those touches never
extend the transport TTL.

## Clean shutdown

The following sequence describes stdio bridge shutdown. Native HTTP clients
can send MCP `DELETE` directly.

1. Host closes stdin → the bridge drains in-flight host requests (bounded).
2. On a full drain it sends one bounded best-effort HTTP `DELETE` with the
   session id, then aborts the SSE stream. A failed delete never hangs or
   fails the shutdown; a timed-out drain sends no delete at all.
3. The server `DELETE` runs the unified cleanup: transport/server entry,
   trusted runtime session (revoking nothing reusable — the grant row stays
   valid), session binding + grant association, badge, live-touch timestamp,
   transport activity, and live-display registration.

A `DELETE` that arrives while a host request is in flight is deferred (HTTP
200, close pending) and runs when the last request lands or the next sweep
finds the session idle. A session is never expired or deleted under running
work.

## Abandoned sessions

Crash, force-quit, or lost process: no more client traffic. The display
entry goes stale within the 30-minute lease and disappears from bindings and
the status line; the transport is swept at most 24 hours after its last
activity (60-second sweep cadence). An expired session returns HTTP 404 with
`mcp-session-status: expired` to a proved caller (key or admin secret) and the
client can initialize again; a bearer-free caller without the correct admin
secret gets the uniform 401 instead (NOT-1439). For details
of the local server-side recovery exception and bridge behavior after a daemon
restart, see [MCP launcher migration](./MCP_LAUNCH_MIGRATION.md#session-recovery-after-daemon-restart-not-569).

## Shutdown and mass expiry

Sweep and server shutdown share one unregister semaphore (8 concurrent
live-display unregisters). Batch failures collapse into a single
`attempted/succeeded/failed` summary line — never one stack trace per
session. `stop()` runs the same unified cleanup per session before
releasing the MCP port.
