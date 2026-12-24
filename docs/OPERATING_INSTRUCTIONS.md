# Syncing deck operating instructions from a repo file

A leader can keep a deck's operating instructions in version control instead
of pasting them into the dashboard. The canonical case is the leader deck:
its instructions live at `core/leader/operating-instructions.md` in the
agent-box checkout, and the leader session syncs that file onto its bound
deck over MCP.

The server never reads a file at a caller-supplied path. The complete
Markdown travels as tool-call data, so the write path is exactly as
authorized as every other deck write:

- MCP tool `set_operating_instructions` (editing/standard profile) —
  requires agent-admin (`requireMcpAdmin`), takes no deck id, and always
  applies to the session's bound deck.
- `PUT /api/decks/:id/operating-instructions` — route policy
  `requireDeckAdmin` (dashboard or agent-admin) plus bound-deck scope, so
  an agent-admin cannot target another deck. Validation reuses the shared
  operating-instructions schema (16,000-character limit, trailing-newline
  normalization) and persistence reuses `updateDeck` + the deck file-store
  flush, so SQLite and `decks/<id>.md` stay byte-identical.
- Worker profiles (`readonly` and `edit`) deny the tool outright.

## Leader workflow

Prerequisites: the session is bound to the leader deck, and it holds
agent-admin mode — standing admin on the box, or an approved
`request_admin_elevation`.

1. **Preflight the source locally.** From the agent-deck checkout:

   ```sh
   node scripts/sync-operating-instructions.mjs --agent-box <agent-box-checkout>
   ```

   This reads `<agent-box-checkout>/core/leader/operating-instructions.md`,
   refuses a missing, empty, or over-limit file (non-zero exit, nothing
   applied), and prints the normalized length and SHA-256 for the
   verification step. If preflight fails, stop — do not call the tool.

2. **Read the file locally** (exact contents, UTF-8) in the leader session.

3. **Apply it** with the complete contents as data:

   ```json
   set_operating_instructions { "operatingInstructions": "<exact file contents>" }
   ```

   The result reports `changed: true` when the stored text was replaced, or
   `changed: false` when the deck already held the identical normalized
   text (no store write is performed in that case, so re-running the sync
   is safe and idempotent).

4. **Verify with a fresh read.** Call `get_session_context` once and compare
   its `operatingInstructions` against the file contents. Apart from the
   shared normalization — a missing trailing newline is added, everything
   else (Unicode, blank lines, existing trailing newline) is preserved
   exactly — the strings must match. The preflight SHA-256 is over the
   normalized text, so it can be compared the same way.

5. **Report** the `changed` flag and the verification result. No MCP
   reconnect is needed; the same session's next `get_session_context`
   already returns the new text.

## Failure modes (stored instructions never change on failure)

| Failure | Result |
|---|---|
| Missing source file | Preflight exits non-zero before any MCP call |
| Empty / whitespace-only source | Preflight refuses; the tool and the HTTP route also reject empty text with a 400-class error |
| Over 16,000 characters after normalization | Rejected by the shared schema; no write |
| Session is not agent-admin | `ADMIN_REQUIRED`; elevate first (`request_admin_elevation` or standing admin) |
| Worker profile session | Tool denied by profile in both `readonly` and `edit` |
| Target would be another deck | Impossible via MCP (bound deck only); direct HTTP is `RESOURCE_OUT_OF_SCOPE` for agents |

Clearing a deck's instructions entirely remains a dashboard operation
(`PUT /api/decks/:id`); the sync path deliberately refuses empty input so a
truncated or wrong-path file can never wipe a deck's instructions.

## Exercising the flow in tests

`packages/backend/src/mcp-tools/operating-instructions.http.test.ts` runs
this exact workflow against a temporary deck and a fixture
`core/leader/operating-instructions.md`: the real preflight script
(spawned; missing, empty, and over-limit sources refuse with exit 2, a
valid source reports its normalized length and SHA-256, and the limit is
checked against the shared `OPERATING_INSTRUCTIONS_MAX_LENGTH`), apply,
fresh `get_session_context` (including from a new session after reload),
idempotent repeat, a changed file, and the
unprivileged/invalid/missing cases above (NOT-1393 retired worker
profiles and per-run grants, so there is no worker session to deny —
the admin gate in the tool itself is the denial surface).
`packages/backend/src/routes/decks.operating-instructions.test.ts` covers
the HTTP write path and on-disk reload.

Run them from `packages/backend`:

```sh
npx vitest run src/mcp-tools/operating-instructions.http.test.ts src/routes/decks.operating-instructions.test.ts
npx vitest run src/store/deck-codec.test.ts src/lib/deck-resolve.test.ts
```
