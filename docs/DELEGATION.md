# Delegation

Use your launcher to submit work, check progress, cancel or receive completion notifications. See [Architecture](../ARCHITECTURE.md#does-not-own).

## Retirement (NOT-1313)

Deck retired `start_run`, `get_run`, `cancel_run`, `run_with_credentials`, and `agent-deck run`. Remove old run-token headers from launcher configuration. Historical files under `$AGENT_DECK_HOME/runs/` remain on disk. Deck does not resume them or dispatch wakes.

## Retirement (NOT-1441)

Admin elevation by approval is retired: the MCP elevation tools, the trusted-session admin approval routes, the CLI approval auto-open, and the dashboard/menubar elevation approval prompts are gone (the routes answer 404 and the tools are no longer listed). Administration needs an admin session — a connection showing the admin secret, which is an admin session from its first request. A connection showing a key is a normal session on its key's decks and stays one.
