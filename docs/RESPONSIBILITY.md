# Reading a session receipt

See [Architecture](../ARCHITECTURE.md) for access rules and scope.

Call `get_session_context` for the receipt, service metadata, credential labels, playbook triggers and operating instructions.

Read `active_source` to tell how the active deck was selected. The compatibility field `effective_deck_source` describes the session binding. Its value `launch` can accompany `active_source: "default-deck"` because the authenticated session used the default. It does not prove the launcher named a deck.

## Access and administration

- Discover and call scoped services with `list_service_tools` and `call_service_tool`. Fetch playbooks with `get_playbook` and submit feedback or signals with `propose_playbook_patch`.
- An MCP request whose launch deck header (`x-agent-deck-deck-id`) names an unknown deck answers HTTP 404 with a JSON-RPC `LAUNCH_DECK_INVALID: Deck not found` error and no OAuth challenge, so clients do not start OAuth registration. Missing or invalid credentials still answer 401. The wire form of the launch deck stays the deck UUID.
