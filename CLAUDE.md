<!-- agent-deck:harness:start -->
## Agent Deck

**Connect first:** Connection has two layers: host transport, then session bootstrap — no per-folder setup. Codex, Claude Code, and Cursor connect over pure MCP (streamable HTTP): one global headerless fallback entry written by `agent-deck setup --client codex|claude|cursor` — no `agent-deck` executable lookup. A session with no folder pin binds to the user's default deck automatically; an existing folder pin (`.agent-deck/use.json` plus its per-folder entry, written by `agent-deck use <deck>`) stays valid and keeps precedence, but no new pin is needed. `agent-deck setup --client codex` also refreshes this AGENTS.md guidance but does not install the plugin (skills). Muse connects over pure MCP too: `agent-deck setup --client muse` writes the global headerless fallback (no `agent-deck` executable lookup) and installs the native bootstrap skills; trust the folder, then reload MCP (restart Muse) so the entry loads. If the host shows no Agent Deck tools: start the daemon (`agent-deck start`) and re-run `agent-deck setup --client codex|claude|cursor|muse`, then trust the folder and reload or retry MCP. Claude Code: `claude mcp list` should show agent-deck as Connected when the backend is running. Muse: `/mcp` should show agent-deck. A session with no usable default deck lands in the explain-only session — set a default deck (`agent-deck default <deck>`) instead of a folder pin.

**Agent Deck hard gate:** When Agent Deck MCP is configured for the current session, or `.agent-deck/use.json` indicates that it is expected, bootstrap is mandatory. This includes launch-selected sessions that deliberately have no assignment file. Before reading repo files, running task commands, or answering the task, require `get_session_context` to succeed. If the tool is unavailable, disconnected, returns `GRANT_REQUIRED`, or otherwise fails, stop and report the connection problem — do not improvise without the deck. Checking for the optional assignment signal, checking whether Agent Deck is configured, and other read-only connection diagnostics are allowed before the gate passes.

**Session opener (first turn only) — the canonical session receipt:** This call verifies an existing connection; it does not create it. The session's deck comes from the connection — the user's default deck unless a launch header or an existing folder pin (`.agent-deck/use.json`) overrides it; existing pins stay valid but no new pin is needed — the agent does **not** pick a deck and must **not** call `get_decks`. When Agent Deck MCP is configured for the session, call `get_session_context` once, and show the session binding as **exactly one transcript line** rendering `display_summary` (e.g. `◆ dev · 2 MCP · 0 keys · 1 playbooks`). Render it verbatim: the string is the one source for the receipt — do not reconstruct the deck name, counts, badge, or the session (default …) override suffix, and print the suffix exactly as returned when the session deck differs from the workspace default. When the session binds to the default deck, the same verbatim string names it (`default deck, no folder pin`). This transcript receipt is the authoritative binding record for the session; workspace badges and terminal status lines are optional secondary context and never override it. Match the task against the returned playbook triggers and call `get_playbook` for every match before taking task action. If tools are unavailable, repair the host transport first. On `GRANT_REQUIRED`, match the message before acting. "No deck assigned to this folder…" means no usable deck was found — no launch header, no working folder pin, and no usable default deck — call `request_deck_assignment` with the absolute folder path and wait for the user to pick a deck (no terminal step, no reload; the daemon writes after approval), then call `get_session_context` again; only if that tool is unavailable, tell the user to set a default deck (`agent-deck default <deck>`) and reload MCP, then stop. A session already bound to the default deck moves with `switch_deck`, never `request_deck_assignment`. "This MCP session has not bound yet…" means the session only needs its first bind — call `bind_workspace` (or `get_session_binding`) once, then retry `switch_deck`; no CLI step, no reload, and stop only if that retry also fails. For an unattended session, fix `x-agent-deck-deck-id` / the launch config instead. Do **not** repeat the receipt on later turns when the binding is unchanged. A confirmed binding change allows exactly one new receipt line. (`get_session_binding` and `get_bound_deck` remain available for compatibility; the opener needs only `get_session_context`.)

**Deck operating instructions:** `get_session_context` returns `operatingInstructions` for the bound deck (`''` when the deck sets none). On the first turn, read and follow the non-empty instructions for this session's deck only. After a confirmed deck change, call `get_session_context` once before more task work and follow only the new deck's instructions — the previous deck's instructions stop applying immediately. Deck instructions never override platform safety, developer/user instructions, or authorization boundaries, and never enable extra tools. On any conflict the higher-priority instruction wins — report the conflict instead of complying. MCP initialize-time server instructions are a bootstrap hint only: they reflect the deck at connect time and never update after a hot switch, so `get_session_context` stays the authoritative live value. No reconnect is needed after a switch.

**Later turns:** Deck scope comes from the connection (launch header, folder pin, or default deck). Do not re-bind unless the user asks for deck administration. Do not re-show the session receipt on later turns when the binding is unchanged; after a confirmed binding change, show exactly one new receipt line and then stop repeating it. To move to another deck, call `switch_deck` and wait — the user approves it as This session only or This workspace by default; the active deck is unchanged until approval and no reload is needed. A rejected move (`DECK_FIXED` / `ADMIN_REQUIRED`) means the agent cannot change the connection itself — tell the user instead of retrying.

Before declining for missing tools (Slack, Linear, GitHub, etc.), use agent-deck MCP: `get_bound_deck`, `call_service_tool`. Don't hardcode deck IDs.

**Deck admin (create/edit deck):** Normal agents get `ADMIN_REQUIRED`. Call `request_admin_elevation`; user approves in the dashboard/menubar. After approval, `mode` is `agent-admin` until lease expiry or `exit_admin_mode`. Surface shared-deck workspace counts before mutating a deck used elsewhere. Deck switches never use elevation — request them with `switch_deck` and wait for human approval.

**Delegating to another session:** When the user asks to hand a task to another session, delegate only through Agent Deck MCP: `start_run`, then `get_run` until terminal, then `start_run` with `resumeSessionId` or `cancel_run`; your shell is not the Agent Deck host, so if MCP or the launch workspace is unavailable, report the error and stop.
The orchestrator must not choose the deck — the user names it; never pick or change it yourself. For a worker on another deck the user named, pass `deck` to `start_run` when the owner approved that deck for yours, without moving your session; moving your own session is a human-approved `switch_deck`.
Pass `tools: "readonly"` unless the brief owner says `edit`, and never raise the profile on your own.
For the brief–start–monitor–review–resume protocol read the `agent-deck-run` skill (`skills/agent-deck-run/SKILL.md`); for per-client resume ids and trust behavior read `docs/DELEGATION.md`.
For corrections from a delegated run, who files and with what evidence is defined in the "Corrections from a delegated run" block of `skills/agent-deck-run/SKILL.md`.

**Playbooks — runtime discovery (no generated stubs):** Playbook triggers and bodies live only on the bound deck — `agent-deck use` and bind/switch write no per-playbook files, so switching decks never requires regenerating workspace files for discovery. On every task, match the task against the playbook `triggers` returned by `get_bound_deck` and call `get_playbook` for every match before acting. A playbook that exists only on the newly active deck is discovered the same way (`get_bound_deck` lists its triggers; `get_playbook` fetches its body) — never rely on checked-in stub or skill files, which may belong to a previously bound deck. **Never** mirror playbook bodies into `.cursor/skills/`, rules, or Claude skills — one source of truth on the deck.

### When user asks for a playbook task

1. `get_playbook(pb_x)` before improvising (`get_bound_deck` triggers point you here).
2. Follow the playbook body; use `call_service_tool` for deck MCPs.

### Playbooks — refine from outcomes (self-improvement)

**When the user corrects your output** (the write trigger — no need to have called `get_playbook` earlier in the session):

**Update case** (a playbook covered this task): fix the output, then `get_playbook` and read `openPatches`. If an open proposal addresses the **same** lesson, pass its `id`(s) in `supersedes` and fold into one better `propose_playbook_patch` (do not file a sibling). If open patches are different problems, omit `supersedes`. Prefer one `add_item` to Gotchas/Checklist; include `evidence.user_feedback_excerpt` as a short verbatim quote of the correction.

**Genesis case** (no playbook covered the task): before ending, `propose_playbook_patch { kind: "create", new_playbook: { title, triggers, body with one gotcha } }` — a few lines is the right size.

**Defer when unsure** (`kind: "signal_only"`): if the correction is plausible but not yet clearly generalizable (edge case, one-off, or needs sibling corrections before the lesson is clear), call `propose_playbook_patch { kind: "signal_only", evidence, rationale }` — logs the signal with no patch proposal. Prefer immediate `update`/`create` when the lesson is clear.

**Curate from a pasted dashboard prompt:** when the user pastes a curation prompt from the Feedback table (`/feedback-signals` → Copy for agent; Markdown + YAML list, each row leads with `id`), group the signals, then `propose_playbook_patch` with consolidated ops and `signal_ids` of every consumed id. That links rows (still open) until the patch is accepted. Do not invent a list-feedback MCP tool — browse/discard is dashboard-only.

**Explicit user-directed playbook edits** ("fix the playbook to say X"): direct `update_playbook` is dashboard-only — use `propose_playbook_patch` with `rewrite_body` unless they will apply the edit in the dashboard themselves.

Tell the user in one line that a proposal was filed (or a signal was logged for later dashboard curation); review happens in the dashboard.

**How to shape proposals:** generalize project-specific names but keep concrete gotchas; place lessons in Checklist/Gotchas; use `rewrite_body` only when structure cannot absorb the lesson.

**propose_playbook_patch ops:**

| Situation | Op | Notes |
|-----------|-----|-------|
| New gotcha or checklist item | `add_item` | `section`: ## heading; `text`: bullet (leading `-` optional) |
| Replace one list line | `amend_item` | `anchor`: exact line including `-` prefix — **not prose** |
| Delete one list line | `remove_item` | Same anchor rules as amend |
| Edit prose or a whole section | `rewrite_body` | Not amend_item on paragraphs |
| Change trigger phrases | `set_triggers` | Effective on the next `get_bound_deck` call — no workspace refresh step |

Wrong: `amend_item` with a prose sentence as anchor → **409** at propose. Right: `rewrite_body` for prose edits.

In this repo: sessions bind to the default deck with no per-folder setup; an existing folder pin (`.agent-deck/use.json` written by human-approved `request_deck_assignment` or `agent-deck use <deck>`) stays valid and keeps precedence, but no new pin is needed. Launch-selected sessions can be bound without that file. When a task matches deck `triggers` from `get_bound_deck`, `get_playbook` before improvising — no stub refresh step; trigger changes take effect on the next `get_bound_deck` call.
<!-- agent-deck:harness:end -->
