# Agent Deck architecture

Reviewed: 2026-12-30 at 1e0bb6a

## Purpose

Agent Deck lets a person share procedures, tools and credentials across coding agents.
The owner selects cards and instructions in the dashboard. Each agent connects to its deck through MCP.

## Owns

- The collection and deck layouts. A deck references service, credential and playbook cards
  and carries its own operating instructions. The [store](docs/STORE_FORMAT.md) records these definitions.
- Session binding and access. An explicit launch selection takes precedence over a recognized
  [folder pin](docs/MONOREPO_SCOPE.md#folder-pins), then the user default. The owner approves deck switches.
  The server issues, verifies and revokes standing deck-scoped grants. Administration requires the admin secret.
- Service connections, tool visibility and call policy. The daemon manages remote connections and
  local stdio children, probes service health and refreshes OAuth tokens in the background.
- Playbook versions, feedback signals, patch proposals, owner review and evaluation scenarios.
  Clients match playbook triggers and fetch the relevant procedures.
- The managed CLI installation, host setup and local credential injection into a command via
  `agent-deck exec`. The backend serves the dashboard, API and WebSocket on loopback port 1111
  and MCP on 1110 by default. It expires stale sessions. See [ports](docs/SETUP.md#ports).

## Does not own

- No delegated job queue, worker execution, forwarding, status, cancellation or completion notifications.
- No worker deck approval list, per-run grants, run-bound tool profiles or dedicated worker listener.
- No repository checkout credentials for delegated work. MCP does not run shell commands with injected secrets.
- No [in-process model reasoning](docs/decisions/no-backend-llm-boundary.md).

## Contracts

Provides

The repository has no `contract/` directory. These are the implementation and format references.
Package versions identify the reviewed release.

| id | kind | definition | version |
|---|---|---|---|
| `/mcp` | MCP | [Transport](packages/backend/src/mcp-server.ts) and [tool registry](packages/backend/src/mcp-tools/register.ts) | 4.1.2 |
| `/api` | HTTP | [Routes](packages/backend/src/routes/) and [schemas](packages/shared/src/schemas/) | 4.1.2 |
| Dashboard updates | WebSocket | [Handlers](packages/backend/src/routes/websocket.ts) | 4.1.2 |
| `agent-deck` | CLI | [Entry point](packages/cli/src/bin.ts) | 4.1.2 |
| `agent-deck-store` | file format | [Schema](packages/shared/src/schemas/store.ts) and [examples](docs/STORE_FORMAT.md) | 2 |

Uses

| id | pinned at | what for |
|---|---|---|
| MCP service tools | Backend SDK 1.32.2 in [package-lock.json](package-lock.json), service versions selected by the owner | Discover and call tools on service cards |

## Data and secrets

- The data home defaults to `~/.agent-deck/` (`~/.agent-deck/dev/` in development).
  Override it with `AGENT_DECK_HOME`. Only portable definitions belong in store sync.
- [SQLite](packages/backend/src/models/database.ts) in `agent_deck.db` indexes portable files
  and holds runtime records including usage events, feedback, local execution history and
  [grant verifiers](packages/backend/src/auth/client-grants.ts). Reindexing files cannot recover runtime records.
- The [vault](packages/backend/src/vault/secret-store.ts) holds API keys, OAuth client secrets
  and tokens. The defaults are macOS Keychain locally on macOS and encrypted files in hosted mode.
  Keep the vault key separate from backups. [1Password](docs/ONEPASSWORD_VAULT.md) is opt-in.
  Portable credential cards contain metadata, never secret values.

## Deploy

- A `vX.Y.Z` tag triggers [publication](.github/workflows/release.yml) of `@agent-deck/shared`,
  `@agent-deck/backend` (including the dashboard) and `@agent-deck/cli` in that order.
  See [Publishing](docs/PUBLISHING.md).
- Follow [Quick Start](README.md#quick-start) for a managed install or [Deployment](docs/DEPLOYMENT.md) for hosting.
- To roll back, stop the daemon, restore the previous installation and matching data backup, then restart.

## Code map

- `apps/agent-deck/` — dashboard
- `packages/backend/` — Fastify server, MCP, store, vault and service clients
- `packages/cli/` — installer, daemon control and client setup
- `packages/shared/` — schemas and shared utilities
- `skills/` — client instructions

## Open questions

- 2026-12-30: **Deck and the word "run".** You said Deck "must not be job concept". The Deck repo still ships the `agent-deck-run` skill and a README section on delegating. Does that leave the Deck repo, or is a skill that teaches an agent to use its launcher acceptable there?
