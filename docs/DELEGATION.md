# Delegation

Use your launcher's fleet workflow to submit work, check progress, cancel, or receive completion notifications. See [Deck responsibility now](./RESPONSIBILITY.md).

## Retirement (NOT-1313)

Deck retired `start_run`, `get_run`, `cancel_run`, `run_with_credentials`, and `agent-deck run`. Remove old run-token headers from launcher configuration. Historical files under `$AGENT_DECK_HOME/runs/` remain on disk. Deck does not resume them or dispatch wakes.

Deck also no longer issues per-run worker grants or serves a worker MCP listener (NOT-1393): there is nothing to renew, revoke, or re-mint per run, and no worker profile constrains tool calls. Workers reach Deck's playbooks, services, credentials, and feedback through the normal local MCP session binding (deck header by name or UUID, folder pin, or default deck) or a standing agent grant. Runner owns execution, status, and completion; Deck provides the shared assets those runs read.

## Retirement (NOT-1441)

Admin elevation by approval is retired: the MCP elevation tools, the trusted-session admin approval routes, the CLI approval auto-open, and the dashboard/menubar elevation approval prompts are gone (the routes answer 404 and the tools are no longer listed). Administration needs an admin session — a connection showing the admin secret, which is an admin session from its first request. A connection showing a key is a normal session on its key's decks and stays one.
