# Deck responsibility now

## Session binding

Deck uses a launch selection, an existing folder pin, or the user's default deck, in that order. A folder pin is optional. Call `get_session_context` for the receipt, service metadata, credential labels, playbook triggers, and operating instructions.

Read `active_source` to tell how the active deck was selected. The compatibility field `effective_deck_source` describes the session binding. Its value `launch` can accompany `active_source: "default-deck"` because the authenticated session used the default. It does not prove the launcher named a deck.

## Access and administration

- Discover and call scoped services with `list_service_tools` and `call_service_tool`. Fetch playbooks with `get_playbook` and submit feedback or signals with `propose_playbook_patch`.
- The owner approves `switch_deck` requests. Worker-deck approvals moved to the Runner dispatcher (`agent-runner worker-decks`) in NOT-1487; Deck no longer ships a `worker-decks` command or approval store, and the launcher no longer checks Deck-side approvals at submission. The frozen `worker-decks.json` rollback export is left untouched on disk so the previous Deck release can still read it.
- An MCP request whose launch deck header (`x-agent-deck-deck-id`) names an unknown deck answers HTTP 404 with a JSON-RPC `LAUNCH_DECK_INVALID: Deck not found` error and no OAuth challenge, so clients do not start OAuth registration. Missing or invalid credentials still answer 401. The wire form of the launch deck stays the deck UUID.
- Deck issues, verifies, and revokes standing agent grants: owner-managed, deck-scoped bearer grants for authorized assets and feedback. Deck no longer issues per-run worker grants, binds run-bound tool profiles, or serves a worker listener — port 2211 and the `AGENT_DECK_MCP_WORKER_*` config are retired (NOT-1393).
- Deck provides the owner dashboard and standing admin. Admin sessions come only from connections showing the admin secret. In normal mode `get_decks` returns metadata for the active deck. In admin mode it lists all decks.

## Execution

Runner owns execution, forwarding, status, cancellation, and completion notifications. Use the launcher for [delegation](./DELEGATION.md). Deck owns no runs and requires no Runner drain for a Deck restart. Deck MCP neither executes commands with secrets nor stores repository credentials. Checkout uses the execution node's GitHub sign-in.
