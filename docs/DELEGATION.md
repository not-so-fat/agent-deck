# Delegation

Use your launcher's fleet workflow to submit work, check progress, cancel, or receive completion notifications. See [Deck responsibility now](./RESPONSIBILITY.md) and the [worker MCP contract](./WORKER_MCP_HTTP_CONTRACT.md).

## Retirement (NOT-1313)

Deck retired `start_run`, `get_run`, `cancel_run`, `run_with_credentials`, and `agent-deck run`. Remove old run-token headers from launcher configuration. Workers need a scoped grant. Historical files under `$AGENT_DECK_HOME/runs/` remain on disk. Deck does not resume them or dispatch wakes.
