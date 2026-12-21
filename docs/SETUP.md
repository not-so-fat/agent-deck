# Agent Deck — Setup Guide

Canonical install and environment reference. For OAuth / hosting / Slack confusion, start with **[OAUTH_AND_HOSTING.md](./OAUTH_AND_HOSTING.md)**.

**Delegating a task to another session:** Deck execution delegation is retired (NOT-1313): `start_run`, `get_run`, and `cancel_run` are removed, so agents hand work to the fleet placement flow their launcher provides. Deck serves scoped grants, skills (playbooks), and feedback only; moving your own session stays a human-approved `switch_deck`. The caller's shell is not the Agent Deck host, so an agent or coding sandbox never runs the Agent Deck CLI, calls host loopback ports, or installs a second copy to delegate. The host CLI run command is exceptional legacy operator tooling: a human operator uses it in a terminal on the Agent Deck host itself, for installation checks, diagnostics, and recovery. See [DELEGATION.md](./DELEGATION.md) for legacy records, rollback, and per-client resume and trust behavior.

## Prerequisites

- **Git**
- **npm** (comes with Node)
- **Node.js 24** (typical OS default) or **Node 22+** — see below

## Node.js version policy

| | |
|--|--|
| **Default (use this)** | **Node 24.x** — recommended by this repository’s `.nvmrc` |
| **Minimum supported** | Node **22** (`engines` in all packages). Agent Deck 2.6.0 dropped Node 20. |
| **Also supported** | Node 22 or later, with a matching `better-sqlite3` build |
| **Optional nvm hint** | `.nvmrc` → `24` (only if you use nvm; **not** a downgrade to 22) |

We upgraded `better-sqlite3` (v12+) so current Node releases work with prebuilds. **Node 24 is what we develop and test against first** and the minimum version remains Node 22.

### Check your version

```bash
node -v
```

- `v24.x.x` — expected default; no action needed
- `v22.x.x` — supported; run `npm install` on that version
- Anything below 22 (including Node 20) — upgrade Node

### nvm users (optional)

If you use nvm and want the repo’s suggested version:

```bash
cd agent_deck
nvm install    # reads .nvmrc → 24
nvm use
node -v
```

If you already have Node 24 from the OS, **you do not need nvm or `.nvmrc`**.

### Native module mismatch

`better-sqlite3` is compiled for the Node version active during `npm install`. If you switch Node major versions, tests and the backend can fail with `NODE_MODULE_VERSION … was compiled against a different Node.js version`.

**Automatic:** `npm install` and `npm run test` run `scripts/rebuild-native.mjs` to recompile `better-sqlite3` for the current Node.

**Manual fix:**

```bash
npm rebuild better-sqlite3
# or: rm -rf node_modules && npm install
```

### Production / hosted backend

Use **Node 24** (`node:24-alpine` or current LTS on your host). Node 22 remains valid if your infra pins it — run the same install/rebuild on that runtime. Node 20 is not supported.

---

## Quick start (from source)

```bash
git clone https://github.com/not-so-fat/agent_deck.git
cd agent_deck
node -v    # v24.x recommended
npm install
npm run build
npm run dev:all
```

| Service | URL |
|---------|-----|
| Dashboard (dev) | http://localhost:3000 |
| Backend API | http://localhost:8000 |
| MCP | http://127.0.0.1:3001/mcp |

```bash
curl http://127.0.0.1:8000/health
curl http://127.0.0.1:3001/backend-status
```

### Dev setup (unpublished CLI — menubar, badges)

Global `npm i -g @agent-deck/cli` tracks **published** npm only. Before release, use the monorepo CLI:

```bash
npm run build          # once
npm link -w @agent-deck/cli   # optional: `agent-deck` on PATH → local build

# With dev:all running (backend :8000, MCP :3001):
npm run setup:dev -- --client cursor --start
npm run setup:dev -- --client claude
npm run setup:dev -- --client codex
npm run setup:dev -- --client muse
```

On **macOS**, `setup` now **defaults to menubar** (SwiftBar plugin + status line where supported + MCP + harness):

- Interactive terminal: tries `brew install --cask swiftbar` when SwiftBar is missing
- Sets SwiftBar’s plugin folder via `defaults write` (no manual Preferences step)
- Opt out: `--no-menubar`
- CI / scripts: `--no-menubar` or `AGENT_DECK_SETUP_NO_BREW=1`

Menubar-only refresh: `npm run setup:dev -- --menubar`

## Quick start (npm / end users)

```bash
# Recommended: managed install (auto-updates; existing ~/.agent-deck data kept)
curl -fsSL https://raw.githubusercontent.com/not-so-fat/agent_deck/main/scripts/install.sh | bash
export PATH="$HOME/.local/bin:$PATH"
agent-deck setup --client cursor --start
agent-deck setup --client codex
agent-deck setup --client muse

# One-shot without curl:
# npx @agent-deck/cli@latest install && npx @agent-deck/cli@latest setup --client cursor --start
# Dashboard → agent-deck start (opens securely) or agent-deck open
# Dev repo uses :8000 / :3000
```

See [PUBLISHING.md](./PUBLISHING.md) and [README](../README.md). Design: [managed CLI auto-upgrade](./superpowers/specs/2026-07-30-managed-cli-auto-upgrade-design.md).

Upgrading an older install? Codex, Claude Code, Cursor, and Muse now connect over pure MCP; `agent-deck upgrade` rewrites any legacy `mcp-launch` entries automatically, and `agent-deck upgrade --scan <projects dir>` also migrates each assigned folder's `.cursor/mcp.json`. For the user-level Cursor entry, run `agent-deck setup --client cursor`. A legacy Cursor entry (`command: agent-deck`) fails to start when Cursor is launched from the Dock, because it gets a minimal `PATH`; migrating fixes that. `agent-deck doctor` shows the Cursor state under `Host connections`. Details: [mcp-launch migration](./MCP_LAUNCH_MIGRATION.md).

### IDE deck indicator (optional)

MCP alone does **not** show the bound deck in Cursor IDE Agent chat. Terminal status line (Claude Code / Cursor CLI footer) is installed by default via `setup` — see [Distribution](./PUBLISHING.md#distribution-what-users-install). Muse has no Agent Deck status line.

### Muse (pure MCP + global skills + project AGENTS.md)

```bash
agent-deck setup --client muse                 # once: global headerless HTTP fallback + native bootstrap skills
agent-deck setup --client muse --scope project # optional: same headed HTTP .mcp.json entry as `use`, plus the root AGENTS.md merge
agent-deck use my-deck                         # optional per-folder override only: folder assignment in .agent-deck/use.json plus the headered HTTP .mcp.json entry Muse accepts
agent-deck use my-deck --client muse         # same headed HTTP .mcp.json entry; also warns outside a git repo or on a legacy user entry
```

Muse connects over pure MCP (streamable HTTP) with no `agent-deck` executable lookup: global `setup` writes one **global headerless fallback** entry (`http://127.0.0.1:1110/mcp`, no headers) into the user settings (`$XDG_CONFIG_HOME/muse/settings.json`, fallback `~/.config/muse/settings.json`), so every folder connects through it; sessions with no folder pin bind to the user's default deck, and only a session with no usable default deck lands in the explain-only unassigned session. If your user settings still carry Agent Deck's own legacy `mcp-launch` entry, setup replaces it with the fallback automatically; a custom entry is left untouched. `agent-deck use <deck> --client muse` writes the same headed HTTP entry into the same `.mcp.json` Claude uses — identical shape, so the two clients no longer overwrite each other — replacing a legacy launcher shape on sight; it warns, without failing, when the folder is not a git repository (the project file would not load) or when the user settings still hold the legacy launcher entry (re-run `agent-deck setup --client muse`). Legacy note: folders assigned by an older `use --client muse` (or older project-scope setup) may still hold a legacy `mcp-launch` project entry, which Muse rejects against the HTTP user entry (`invalid_transport_combination`) — `agent-deck upgrade` converts it (to the headed HTTP entry when the folder has an assignment, otherwise removed so the global fallback applies), or re-run `agent-deck use <deck>` (plain or `--client muse`) there, then reload MCP.

Global skills live under `$XDG_CONFIG_HOME/muse/skills/agent-deck-*/SKILL.md` (fallback `~/.config/muse/skills/`). After setup, trust the folder and **start a new Muse process** (restart Muse) so the entry loads; project `AGENTS.md` loads only after workspace trust. Verify with `/mcp` (`agent-deck` should appear). First turn: the agent calls `get_session_context` once and shows exactly one verbatim `display_summary` line. There is no Muse status line or plugin install — do not expect a terminal footer.

## Ports

Two installs can run on the same machine without clashing:

| Mode | Backend | MCP | Dashboard |
|------|---------|-----|-----------|
| **Dev repo** (`npm run dev:all`) | 8000 | 3001 | http://localhost:3000 |
| **CLI / npx** (`agent-deck start`) | **1111** | **1110** | open via `start` / `agent-deck open` (listens on 127.0.0.1:1111) |

Override CLI ports: `AGENT_DECK_PORT`, `AGENT_DECK_MCP_PORT`.

Port conflicts: `agent-deck status` · `agent-deck start --force`.

OAuth redirect URI follows the backend you use (e.g. dev → `http://127.0.0.1:8000/api/oauth/callback`, npx → `http://127.0.0.1:1111/api/oauth/callback`).

**Data directories:** production `agent-deck start` uses `~/.agent-deck/`. Monorepo dev (`npm run dev:all`) uses `~/.agent-deck/dev/` so decks and OAuth credentials do not mix with production.

### File store & git sync

Collection cards and deck layouts are mirrored as files under the data home (`manifest.json`, `playbooks/`, `services/`, `credentials/`, `decks/`). SQLite is a rebuildable cache — do not commit `agent_deck.db`. Layout and format: [STORE_FORMAT.md](./STORE_FORMAT.md).

**Agent Deck never runs git.** To sync across machines, initialize a git repo in your data home (or a subtree), ignore `*.db` and other local artifacts, commit the file tree, push/pull yourself, then run `agent-deck reindex` (or restart the backend). Keychain secrets and OAuth tokens stay on each machine.

One-shot `.agent-deck.json` export/import remains for sharing a layout without git — see [PRD_EXPORT_IMPORT.md](./PRD_EXPORT_IMPORT.md).

### Secrets & OAuth storage

Sensitive values use the same **OS secret store** as API keys (macOS Keychain by default, encrypted file vault for hosted mode, or a file store in development). **SQLite holds metadata only** — not plaintext secrets.

| What | Keychain account | SQLite (metadata) |
|------|------------------|-------------------|
| API key value | `cred_*` (per credential) | label, scheme, `env_name`, tags |
| OAuth **client secret** | `oauth-client-secret:{serviceId}` | Client ID, auth/token URLs, scope |
| OAuth **access + refresh tokens** | `oauth-tokens:{serviceId}` (JSON bundle) | `oauth_token_expires_at`, `oauth_has_token` |

**Migration:** older installs that stored client secrets or tokens in SQLite migrate automatically on first read (connect, MCP call, or token refresh). Legacy `Authorization` headers duplicated in `services.headers` are stripped after migration.

**API responses:** the dashboard sees `oauthHasToken` (boolean), not the bearer string. Collection warnings and OAuth status use that flag plus expiry.

**Performance:** Keychain reads are typically **sub‑millisecond to a few ms** on macOS — negligible next to MCP network calls (tens–hundreds of ms). Tokens are resolved when opening an MCP connection (cached for that session); refresh hits Keychain only when a token expires. You should not notice this in normal use. See [ARCHITECTURE.md — Secret storage](./ARCHITECTURE.md#secret-storage) for implementation detail.

### Running commands with deck credentials (`run_with_credentials`)

A leader agent that needs a real secret in a child process (for example `hf jobs run … --secrets HF_TOKEN`) calls the `run_with_credentials` MCP tool instead of reading the credential: the daemon resolves the secrets from its own vault, spawns `argv` directly with no shell, and returns the output with every secret value (raw, base64, and URL-encoded) replaced by `[REDACTED]`. The agent never sees the values. Each listed credential must sit on the session's deck; `env` optionally renames targets (`{"HF_TOKEN":"cred_huggingface"}`, otherwise each credential keeps its own `envName`); `cwd` must stay inside the session workspace.

Every call needs a fresh owner approval through the same flow as `switch_deck`: the client's permission prompt on hosts that opt into client approval, else the host approval form, else a pending request approved in the dashboard. Approvals are single-use, expire after 10 minutes, and bind the exact argv, env aliases, cwd, credential ids, deck, and session — after a dashboard approval the leader retries with identical input to execute. Headless `start_run` workers (readonly and edit) are denied the tool; only interactive leaders may call it.

**Known limitation:** the daemon and agents currently share one Linux user, so there is no OS-level isolation between the daemon's vault and a process the agent runs — a leader that can already run arbitrary host commands could read daemon memory or files outside this tool's sandbox. Host/user isolation is tracked separately (NOT-674).

Legacy reference:

| Port | Service |
|------|---------|
| 3000 | Vite frontend (**dev only**, `npm run dev:all`) |
| 8000 | Backend API (**dev repo**) |
| 3001 | MCP server (**dev repo**) |
| 1111 | Backend + bundled UI (**npx / CLI**) |
| 1110 | MCP server (**npx / CLI**) |

```bash
agent-deck status
agent-deck stop
agent-deck start --daemon          # background (recommended)
agent-deck start --daemon --force  # restart
```

**Daemon mode:** `agent-deck start --daemon` spawns a detached supervisor; backend/MCP logs go to `~/.agent-deck/logs/` (`backend.log`, `mcp.log`, `supervisor.log`). Foreground `agent-deck start` still works for debugging in an open terminal.

## Environment variables

### Core

| Variable | Purpose |
|----------|---------|
| `PORT` | Backend port (default `8000`) |
| `HOST` | Bind address |
| `NODE_ENV` | `development` / `production` |
| `AGENT_DECK_DEV` | `1` → data under `~/.agent-deck/dev` (monorepo `npm run dev:all` sets this). `0` → production home even if `NODE_ENV=development`. |
| `AGENT_DECK_HOME` | Data root override (DB, credentials yaml, secrets dir) |
| `AGENT_DECK_LOG_LEVEL` | Backend Fastify log level (default `warn` so routine `/health` and live-display traffic stays out of journald). `LOG_LEVEL` is an alternate override; either accepts standard pino levels (`info`, `debug`, …). |
| `AGENT_DECK_DB_PATH` | SQLite file override (smoke tests use `.temporal/logs/smoke-agent_deck.db`) |
| `AGENT_DECK_DECK_SWITCH_APPROVAL` | **Default: unset**, so `switch_deck` waits for a human decision in the host form, the browser approval page, or the menubar inbox. When the client shows the host form, `switch_deck` waits up to 5 minutes for an answer there before returning `pending`. The client's own tool-call timeout (for example Claude Code `MCP_TOOL_TIMEOUT`, Codex `tool_timeout_sec`) can end the wait sooner. A `pending` request stays approvable in the browser page or menubar for 30 minutes. Every pending and dismissed-form (`cancel`) response carries an absolute `approvalUrl` for that request (see `AGENT_DECK_PUBLIC_URL` below), and its `message` names it. `client`: for single-owner hosts whose MCP client asks the human before every `switch_deck` call (for example a Claude Code `ask` permission rule, relayed to the Claude app by Remote Control, which does not show MCP form elicitation). The client's permission prompt is then the human approval: a local (bearer-less, non-grant) session's `switch_deck` commits as **This session only** at once, with no form and nothing left pending. The response says the switch is active (`approvedVia: "client"`) and tells the agent to call `get_session_context` next. The audit ledger records a `deck_switch.approved` event with reason `client_approved`, and the backend log names it. **Restrictions:** remote/bearer-grant sessions, **This workspace by default**, and hosts without a commit secret keep the normal approval flow. `DECK_FIXED` and `ADMIN_REQUIRED` rules are unchanged. Only set it when every client of this host asks the human before `switch_deck`; a client that auto-allows the tool would switch decks unattended. Restart the MCP server after changing it. |
| `AGENT_DECK_MCP_DASHBOARD_ACCESS` | **Default: unset (denies every call).** Exactly `1` or `true` lets the no-argument `create_dashboard_access_url` MCP tool mint a one-time dashboard sign-in link (single use, 2-minute expiry) for a bound local session, so an agent can hand the owner a ready-to-open URL without the CLI. Single-owner local deployments only — never on shared, multi-user, or hosted deployments. Hosted, remote-grant, worker, and unassigned sessions stay denied even with the opt-in. See [MCP_DASHBOARD_ACCESS.md](./MCP_DASHBOARD_ACCESS.md) for trust prerequisites, origin resolution, and safe handling. Restart the MCP server after changing it. |
| `AGENT_DECK_MCP_WORKER_HOST` | **Default: unset (no worker listener).** Explicit tailnet bind address only (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`, or a `*.ts.net` MagicDNS name) for the separate run-token-only worker MCP listener (NOT-1284). When set with a usable `AGENT_DECK_MCP_WORKER_PORT`, the MCP server also listens there and accepts only scoped runner-grant bearers — bearerless, deck-ID-only, standing-admin, legacy-grant, expired/revoked/forged, and wrong-scope presentations are denied before any session is created, and stale session ids are never resurrected from headers. Loopback, wildcard, LAN, public, other DNS hosts, and invalid ports leave the listener off. The owner loopback (`AGENT_DECK_MCP_HOST`, default `127.0.0.1`) is unchanged. Restart the MCP server after changing it. |
| `AGENT_DECK_MCP_WORKER_PORT` | Worker-listener port when `AGENT_DECK_MCP_WORKER_HOST` is set (default `3002`). Invalid values leave the worker listener off. |
| `AGENT_DECK_WORKER_MCP_SERVERS_FILE` | **Default: unset (worker runs connect to `agent-deck` only).** Path to a host-local JSON file listing extra stdio MCP servers that Claude, Cursor, and Muse worker runs (`start_run`) attach beside `agent-deck` — see [Extra MCP servers on worker runs](#extra-mcp-servers-on-worker-runs-not-1192) below for the schema. Typically set in the daemon environment (for example `~/.config/agent-cloud/deck.env` on the agent box) and read at worker spawn time. Unset, blank, missing, or unreadable file: behavior is identical to no extras (no warning). Invalid (readable but malformed/schema-violating) file: the run logs a warning and continues with `agent-deck` only. Codex workers never load extras in v1. |

### Extra MCP servers on worker runs (NOT-1192)

By default every headless worker run (`start_run`) connects to exactly one MCP server: the per-run `agent-deck` entry. The host owner can widen that isolation with an **owner-configured allowlist**: set `AGENT_DECK_WORKER_MCP_SERVERS_FILE` in the daemon environment (on the agent box, in `~/.config/agent-cloud/deck.env`) to a host-local JSON file, and each Claude, Cursor, and Muse worker run merges the listed stdio servers into its per-run MCP config beside `agent-deck`. The file is read at worker spawn time. Project/workspace MCP configs never feed workers through this knob — the owner file is the only source — and Codex workers do not load extras in v1.

The motivating example is EchoMem memory search for delegated workers (readonly runs may search; only edit runs may save):

```json
{
  "servers": {
    "echomem": {
      "command": "echomem-mcp",
      "args": ["serve"],
      "env": { "ECHOMEM_HOME": "/srv/echomem" },
      "tools": {
        "readonly": ["search_memories"],
        "edit": ["search_memories", "save_conversation"]
      }
    }
  }
}
```

Schema (v1, stdio only):

| Key | Required | Meaning |
|-----|----------|---------|
| `servers` | yes | Object mapping server name → stdio entry. Names are `[A-Za-z0-9][A-Za-z0-9_-]*` (no `__`); `agent-deck` is reserved. |
| `command` | yes | Server executable. |
| `args` | no | Argument array (default `[]`). |
| `env` | no | Object of string env values for the server process. |
| `tools.readonly` / `tools.edit` | yes | Allowed tool names for `start_run` runs with that profile. Both lists are required (either may be empty). Tool names may contain dots (for example `memory.search`); wildcards and `__` are rejected. |

Fail-closed rules: unset/blank env var, a missing file, or an unreadable file means agent-deck-only behavior, unchanged (no warning, identical to no extras). A readable but invalid file — malformed JSON, a non-stdio entry (`url`, HTTP/SSE `type`, …), bad `tools` lists (wildcards, non-strings, unknown profiles), or the reserved `agent-deck` name — is rejected as a whole: the run logs a warning notice (server names only, never env values) and continues with `agent-deck` only. There is no partial widening from a partly-valid file. Each run that attaches extras logs `Worker extra MCP servers attached: <names>` in its run log.

Enforcement differs by client. **Claude** gates every call: only `mcp__<listedServer>__<tool>` with `<tool>` in the run profile's list is allowed; unlisted servers and tools stay denied exactly as before, and `strictMcpConfig` plus isolated settings (no user/project settings) still apply. **Cursor** and **Muse** merge the listed servers into the per-run worker config (`--approve-mcps` for Cursor; user-layer settings for Muse, never `--trust-workspace`); those clients have no per-tool worker gate, so the `tools` lists are enforced by Claude only — list tools in the owner file knowing Cursor/Muse workers can call any tool the attached server exposes. Cursor's project-MCP rejection is unchanged: a project `.cursor/mcp.json` defining foreign servers (or its own `agent-deck`) still fails the run closed before spawn.

### OAuth redirect (see [OAUTH_AND_HOSTING.md](./OAUTH_AND_HOSTING.md))

| Variable | Purpose |
|----------|---------|
| `AGENT_DECK_OAUTH_REDIRECT_URI` | Full callback URL override |
| `AGENT_DECK_PUBLIC_URL` | HTTPS origin → `{url}/api/oauth/callback`. Also the base of the absolute `approvalUrl` (`{url}/deck-switch/approve?request=…&session=…`) in `switch_deck` pending and cancel responses, and in the pending-request reads (`GET /api/trusted-session/deck-switch/pending` and `GET /api/trusted-session/deck-switch/:requestId` while the request is still pending). Unset: the local dashboard origin (`AGENT_DECK_DASHBOARD_URL`, else the bundled UI's `HOST:PORT`, with `0.0.0.0` shown as `127.0.0.1`). |
| `AGENT_DECK_DASHBOARD_URL` | Where to send browser after OAuth |

### Hosted-mode destination security

When `AGENT_DECK_HOSTED_MODE=1`, remote service registration, discovery, OAuth,
and proxied calls reject loopback, private, link-local, CGNAT, cloud-metadata,
`localhost`, and `*.internal` destinations. Local mode is unchanged.

`AGENT_DECK_ALLOW_PRIVATE_DESTINATIONS=1` disables this protection for the
whole deployment. This is dangerous: it lets registered services make the
hosted instance send requests into its private network. Set it only when the
deployment owner intentionally accepts that SSRF exposure and has equivalent
network-level controls.

### Shared provider apps (maintainers)

| Variable | Purpose |
|----------|---------|
| `AGENT_DECK_SLACK_CLIENT_ID` | Agent Deck–owned Slack app |
| `AGENT_DECK_SLACK_CLIENT_SECRET` | Slack client secret (never commit) |

## Common issues

### NODE_MODULE_VERSION / better-sqlite3

You changed Node major after `npm install`:

```bash
npm rebuild better-sqlite3 -w @agent-deck/backend
```

### Port in use

```bash
agent-deck stop
```

### MCP tools missing after reconnect (Claude Code)

If `claude mcp list` shows agent-deck as **Connected** but the agent cannot call any `mcp__agent-deck__*` tool (`ToolSearch` returns no matches), the host session has a **stale tool index** — the server is healthy; the harness did not refresh after a brief disconnect.

**Fix:** Exit and restart the Claude Code session.

**Workaround:** Call the MCP JSON-RPC endpoint directly (`initialize` → `tools/call`) or use `curl` against `http://127.0.0.1:1110/mcp` (port may differ — check `claude mcp list`).

The terminal status line (Claude Code / Cursor CLI footer, installed by `setup`) reflects live MCP sessions on the backend API — never a workspace-wide guess. One live session shows that session's deck; two sessions on the same deck show the common deck plus a session count; two sessions on different decks show `◆ Agent Deck · multiple session decks · see chat receipt` (the per-session chat receipt stays authoritative). With no live session, a saved assignment is labeled `workspace default`, otherwise the line stays **unbound** until `bind_workspace`. The line does not prove the harness can reach agent-deck when MCP is disconnected.

Sessions that die without a clean disconnect (killed terminal, `kill -9`, crashed host) stop counting once their registry entry goes stale: entries whose `lastActivityAt` is older than `LIVE_DISPLAY_STALE_MS` (default 30 minutes, `0` disables expiry) are ignored by the status line, swept from the registry, and omitted from `GET /api/scope/bindings`. Every MCP tool call refreshes `lastActivityAt`, and an idle-but-connected session sends a keep-alive touch every 5 minutes (`AGENT_DECK_MCP_LIVE_TOUCH_KEEPALIVE_MS` overrides), so healthy sessions never expire. The keep-alive interval is clamped under a third of the stale bound, and the MCP server resolves the bound from its own environment — so export a custom `LIVE_DISPLAY_STALE_MS` for both the backend and the MCP server processes, not just one. If a live session is ever swept during a host sleep longer than the bound, its next touch reports the miss and the session re-registers itself without a reconnect.

### No Agent Deck tools in Codex / Claude Code / Cursor / Muse (pure-MCP connection)

Codex, Claude Code, Cursor, and Muse connect over pure MCP (streamable HTTP) with no `agent-deck` executable lookup. The plugins carry skills and guidance only — they declare no MCP server (Muse has no plugin; it uses native bootstrap skills). The connection is plain host MCP config: `agent-deck setup --client codex|claude|cursor|muse` writes one **global headerless fallback** entry (`http://127.0.0.1:1110/mcp`, no headers — `~/.codex/config.toml`, `~/.claude.json`, `~/.cursor/mcp.json`, `$XDG_CONFIG_HOME/muse/settings.json`), so every folder connects through it; sessions with no folder pin bind to the user's default deck, and only a session with no usable default deck lands in the explain-only unassigned session. An existing `agent-deck use <deck>` pin is a same-name **per-folder entry** carrying the workspace header (`.codex/config.toml`, `.mcp.json`, `.cursor/mcp.json`); it shadows the fallback where an assignment exists, and the daemon resolves the deck from `.agent-deck/use.json`. Existing pins stay valid and keep precedence, but no new pin is needed for the connection. Cursor sends header values literally, so `use` writes the absolute folder path into the header (`${workspaceFolder}` would arrive uninterpolated). For Muse an existing per-folder entry lands in the same `.mcp.json` Claude uses (identical shape, written by plain `use` or `use --client muse`): trust the folder, then reload MCP (restart Muse), and `/mcp` should show agent-deck.

> **Connection model:** no folder pin or per-project approval is needed for a working connection. A session with no pin binds to your default deck and the receipt line says so (`default deck, no folder pin`); only a session with no usable default deck lands in the unassigned session. Existing pins keep working and keep precedence. See [folder pins](./MONOREPO_SCOPE.md#folder-pins).

If the host shows no Agent Deck tools, first run `agent-deck start --daemon` and `agent-deck setup --client codex|claude|cursor|muse` (with the host plugin installed where one exists), then work the recovery steps in order:

1. **Trust the folder** so the host loads project guidance (Codex needs the canonical path trusted; Claude Code loads `.mcp.json` after trust; Cursor loads `.cursor/mcp.json` after trust; Muse loads the project entry and `AGENTS.md` after trust — restart Muse so the user entry reloads).
2. **Approve an existing per-folder entry, if the folder has one,** when the host prompts (Claude Code project entries start as Pending approval). Cursor shows no prompt: enable the project `agent-deck` server in Cursor Settings (Tools & MCP). Cursor records the approval in `~/.cursor/projects/<slug>/mcp-approvals.json`. No new entry is needed — the global fallback carries the connection.
3. **Set a default deck** when the session lands unassigned (no usable default deck): run `agent-deck default <deck>` (or pick a deck in the dashboard Decks panel), then reload MCP (start a new task / restart the session). From the unassigned session the agent can instead call `request_deck_assignment` with the absolute folder path and the user picks a deck in the dashboard/menubar (no terminal step, no reload for the current session).

The daemon must be running (`agent-deck start --daemon`); a refused connection at the HTTP entry means the entry is present but the daemon is down.

### Slack distribution requires HTTPS

[SLACK_OAUTH_APP.md](./SLACK_OAUTH_APP.md) — set `AGENT_DECK_PUBLIC_URL` on your hosted backend.

## Client compatibility

The table records installed CLI versions reported by `--version` on the
agent box, with Agent Deck 2.6.0 as the documentation baseline.
MCP connection and delegation were not live-tested for these exact builds,
and the Cursor desktop version is unknown.
The [setup code](../packages/cli/src/setup.ts) and
[config resolver](../packages/shared/src/utils/mcp-config.ts) define the
connection paths. See [Delegation](./DELEGATION.md#clients-at-a-glance) for
sign-in and run details and [Folder pins](./MONOREPO_SCOPE.md#folder-pins)
for project binding.

| Client | Global setup and config | Minimum client version | Installed on agent box (2026-11-21) | Known limitations |
|---|---|---|---|---|
| Claude Code | `agent-deck setup --client claude` · streamable HTTP · `~/.claude.json` | None enforced or documented | `2.1.327` | A pinned project uses `.mcp.json` and may need approval. Runs use the Agent SDK and resume with its `session_id`. The adapter passes no workspace trust override. |
| Codex | `agent-deck setup --client codex` · streamable HTTP · `~/.codex/config.toml` | None enforced or documented | `codex-cli 0.169.0` | Trust the project to load `.codex/config.toml`. Run resume uses a thread UUID from an Agent Deck run with the same deck, canonical workspace, and tool profile. The adapter skips the Git repo check only outside a Git worktree. |
| Cursor | `agent-deck setup --client cursor` · streamable HTTP · `~/.cursor/mcp.json` | None enforced or documented | `cursor-agent 2026.11.17-f532c45` | Enable a pinned project server in Tools & MCP. Runs pass `--trust`, resume with a chat ID, and deliver JSON output at process exit. |
| Muse | `agent-deck setup --client muse` · streamable HTTP · `$XDG_CONFIG_HOME/muse/settings.json` or `~/.config/muse/settings.json` | No numeric minimum. Readonly runs require `--disable-write` and `--disable-shell` support. | `Muse Code 1.4.24 (1.4.24-R9131.1)` | Setup installs four managed bootstrap skills. Trust the project to load its `.mcp.json`, then restart Muse and check `/mcp`. Runs pass no trust override and resume with a session UUID. |

When a client changes, capture its exact `--version` output, the date, and
the Agent Deck version. Review the setup writer and run adapter. Record MCP
bootstrap and delegation smoke results separately after testing on an
isolated install, and mark any path you could not exercise as **not verified**.

## Dashboard

Open with `agent-deck start` (default) or `agent-deck open` after [Quick start](#quick-start-npm--end-users). Dev: `npm run dev:all` then use the Vite UI. `status` and start banners intentionally do not print the one-shot bootstrap URL. A valid dashboard session survives backend/browser restarts and renews for 24 hours after activity. If dashboard authority is missing or expired, the UI tells you to run `agent-deck open`; restarting the daemon is only for an actual API outage. Bare `http://127.0.0.1:1111` grants no authority by itself. MCP `GRANT_REQUIRED` (**No deck selected for this connection**) is separate and is fixed with `request_deck_assignment` from the unassigned session (the user picks the deck in the dashboard/menubar; the daemon writes the folder assignment and the per-folder MCP entry, and the same session binds without a reload), or with `agent-deck use <deck>` in the workspace as the fallback (reload MCP afterwards). Host agent sandboxes (workspace-writable only) can still repair a missing per-folder MCP entry when `.agent-deck/use.json` already assigns the deck; creating a new assignment via the CLI or writing `~/.agent-deck` needs an unsandboxed terminal — `status` / `doctor` label those recoveries separately.

`start` opens the dashboard with a one-shot bootstrap cookie by default (`--no-open` for CI / headless, or `AGENT_DECK_NO_OPEN=1`). Bare `http://127.0.0.1:1111` without a launch pass shows the dashboard recovery view (**Open your dashboard securely**, with an **Open dashboard** action and the `agent-deck open` fallback) — that is **not** the MCP `GRANT_REQUIRED` case (**No deck selected for this connection**; fix with `request_deck_assignment`, or set the user default with `agent-deck default <deck>` and reload MCP). Day to day: `agent-deck start --daemon` / `agent-deck open` / `agent-deck stop` · `agent-deck status` if something fails. Use plain `agent-deck start` when you want a foreground process (logs to stdout).

| Area | What it does |
|------|----------------|
| **My Collection** | All MCP, API key, and playbook cards (vault) |
| **Deck fan** | Cards on the **editing deck** — drag from collection to link/unlink |
| **My Decks** | Select which deck to edit; copy deck id (copy icon) |

**Terminology ([Architecture](./ARCHITECTURE.md)):**

- **Editing deck** — dashboard UI only; does not change agent scope
- **Bound deck** — the deck the session sees through its connection and any approved switch
- There is no “activate deck” for agents; ignore legacy API `POST /api/decks/:id/activate`

**Common tasks:**

1. **Register MCP** — remote URL, local stdio (tab in modal), or paste JSON config
2. **Register API key** — secret stored in Keychain; metadata in collection
3. **Register playbook** — markdown body; deps auto-detected on save
4. **OAuth** — Connect on MCP card; redirect URI shown in UI ([OAUTH_AND_HOSTING.md](./OAUTH_AND_HOSTING.md))
5. **Session bind** — agent calls `get_session_context` and prints the binding receipt
6. **Export / import layouts** — dashboard **Export all** / **Import** on My Collection, or per-deck Export on My Decks; CLI:

```bash
agent-deck export all -o backup.agent-deck.json
agent-deck export deck <uuid> -o my-deck.agent-deck.json
agent-deck import backup.agent-deck.json
```

Credentials and secrets are never included. Import creates cards/decks when names are new; **skips** any display name that already exists (same name = same card/deck). See the [export/import implementation](../packages/backend/src/routes/export-import.ts).

Card colors are fixed by type (MCP, API key, playbook). Service health and OAuth status update live via WebSocket.

## Grok agents — per-agent default deck (NOT-298)

Each Grok (xAI remote MCP) agent picks its **durable default deck** in that agent's MCP connector config via the existing launch header `x-agent-deck-deck-id`. Agent Deck does not store a remote-client registry for this. A mid-session `switch_deck` approved as **This session only** changes only that runtime session; a fresh session starts from the configured header again.

**Example** (replace URL, grant secret, and deck ids): see [examples/grok-agent.mcp.json](./examples/grok-agent.mcp.json). On the xAI API remote-MCP surface the fields map to `server_url`, `authorization`, and `headers` ([personal-cloud auth contract](./decisions/personal-cloud-auth-contract.md) §2–3). Put the bare grant secret in `authorization` unless the host UI already expects a full `Bearer …` value — Agent Deck’s wire form is `Authorization: Bearer <grant-secret>`. Reachability (any tunnel or public HTTPS) is an ops concern — not an Agent Deck product concept.

**Dogfood check**

For this check, the bearer grant used by agent A must allow both Planner and Builder. A human approval cannot extend a grant’s deck allowlist.

1. Configure agent A with Planner's deck id and agent B with Builder's deck id (two connector entries).
2. Start both; each first turn calls `get_session_context` once and prints exactly one `display_summary` receipt — they must name different decks and must not leak into each other.
3. From agent A, call `switch_deck` toward Builder; approve **This session only** in the dashboard/menubar inbox (launch/remote sessions without `workspaceRoot` do not offer **This workspace by default**).
4. Same MCP session: `get_session_context` / tool scope now follow Builder; no reconnect.
5. End the session and start agent A again — the receipt returns to Planner (configured default unchanged).

---

## Development commands

```bash
npm run dev:all
npm test
npm run build
```

## Documentation map

| Guide | When to read |
|-------|----------------|
| [README.md](./README.md) | Doc index |
| [Architecture](./ARCHITECTURE.md) | Shipped product & agent MCP |
| [OAUTH_AND_HOSTING.md](./OAUTH_AND_HOSTING.md) | Slack, HTTPS, local vs hosted |
| [DEVELOPMENT.md](./DEVELOPMENT.md) | Contributing |
| [SLACK_OAUTH_APP.md](./SLACK_OAUTH_APP.md) | Shared Slack app |
