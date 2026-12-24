# Deck responsibility now

## Session binding

Deck uses a launch selection, an existing folder pin, or the user's default deck, in that order. A folder pin is optional. Call `get_session_context` for the receipt, service metadata, credential labels, playbook triggers, and operating instructions.

Read `active_source` to tell how the active deck was selected. The compatibility field `effective_deck_source` describes the session binding. Its value `launch` can accompany `active_source: "default-deck"` because the authenticated session used the default. It does not prove the launcher named a deck.

## Access and administration

- Discover and call scoped services with `list_service_tools` and `call_service_tool`. Fetch playbooks with `get_playbook` and submit feedback or signals with `propose_playbook_patch`.
<<<<<<< HEAD
- The owner approves `switch_deck` requests and manages worker deck approvals with `agent-deck worker-decks`. The launcher checks those approvals at submission. `agent-deck worker-decks <deck> --json` prints a JSON array of `{id, name}` objects (UUID ids) containing the deck itself first, then each approved worker deck; without `--json` the output is the existing one-line text. An unknown deck exits nonzero with an error.
- An MCP request whose launch deck header (`x-agent-deck-deck-id`) names an unknown deck answers HTTP 404 with a JSON-RPC `LAUNCH_DECK_INVALID: Deck not found` error and no OAuth challenge, so clients do not start OAuth registration. Missing or invalid credentials still answer 401. The wire form of the launch deck stays the deck UUID.
- Deck issues, verifies, and revokes scoped grants. The [worker listener on port 2211](./WORKER_MCP_HTTP_CONTRACT.md) requires a valid Runner grant on every request.
=======
- The owner approves `switch_deck` requests and manages worker deck approvals with `agent-deck worker-decks`. The launcher checks those approvals at submission.
- Deck issues, verifies, and revokes standing agent grants: owner-managed, deck-scoped bearer grants for authorized assets and feedback. Deck no longer issues per-run worker grants, binds run-bound tool profiles, or serves a worker listener — port 2211 and the `AGENT_DECK_MCP_WORKER_*` config are retired (NOT-1393).
>>>>>>> origin/main
- Deck provides the owner dashboard and supports approved elevation and standing admin. In normal mode `get_decks` returns metadata for the active deck. In admin mode it lists all decks.

## Execution

Runner owns execution, forwarding, status, cancellation, and completion notifications. Use the launcher for [delegation](./DELEGATION.md). Deck owns no runs and requires no Runner drain for a Deck restart. Deck MCP neither executes commands with secrets nor stores repository credentials. Checkout uses the execution node's GitHub sign-in.
