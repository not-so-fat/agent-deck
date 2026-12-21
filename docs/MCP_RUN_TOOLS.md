# MCP run tools: `start_run`, `get_run`, `cancel_run`

> **Retired (NOT-1313):** Deck run execution — MCP tools, forwarding, and local spawn — is removed. Legacy endpoints answer 404 `RUN_NOT_FOUND`; Deck serves grants, skills, and feedback only. The reference below is kept as a legacy record of the retired execution surface; the CLI launch is retired as well, and only the read-only `run status|log|list` polls remain. See [DELEGATION.md](./DELEGATION.md#legacy-run-records-and-rollback-not-1313).


A bound Agent Deck MCP session — for example an agent that Agent Dealer
launched in a role worktree — can start, observe, resume, and cancel
coding-agent runs through MCP alone. It never executes the `agent-deck` CLI
and never needs to reach the host's loopback ports from its own sandbox.
The agent-facing protocol (brief, start, monitor, review, resume, cancel,
failure stops) is the [`agent-deck-run` skill](../skills/agent-deck-run/SKILL.md).

Tools: `packages/backend/src/mcp-tools/run-tools.ts`. Backend routes:
`/api/trusted-session/agent-runs*` in `packages/backend/src/routes/agent-runs.ts`.
Schemas: `StartSessionAgentRunRequestSchema` and `SessionAgentRunResponseSchema`
in `packages/shared/src/schemas/agent-run.ts`.

## Host-local execution

The run executes **on the Agent Deck host** through the same Agent Run service
as `agent-deck run` and the [HTTP API](./AGENT_RUN_API.md): the same client
adapters, run records, ordered events, cancellation, restart recovery, and
playbook pins. Nothing executes in, clones into, or syncs with the caller's
sandbox.

## Worker environment: private TMPDIR, workspace for deliverables

Every run gets a private scratch directory,
`<daemon-tmp>/agent-deck-run-<runId>`, exported to the worker process as
`TMPDIR`, `TMP`, and `TEMP`. Agent Deck deletes it when the run reaches a
terminal state (`ended`, `error`, `died`, `canceled`) and sweeps leftovers
from crashed runs, so test output, venvs, and build scratch never pile up in
the shared `/tmp`. Anything the run must keep — code, reports, artifacts —
belongs in the workspace (the run's cwd), never under `$TMPDIR`.

## Deck and workspace come from the session, not the caller

| | Source | Not from |
|---|---|---|
| Deck | The runtime session's **live** deck — including a human-approved *This session only* `switch_deck` — or an owner-approved worker deck named by `deck` ([below](#worker-decks-not-879)) | `deckId`; `.agent-deck/use.json` |
| Workspace (cwd) | The **launch-bound** workspace: the `x-agent-deck-workspace` header on the launch request (or the host's `AGENT_DECK_WORKSPACE`) | a tool argument; `bind_workspace`; `.agent-deck/use.json` |

- `start_run` accepts no `deckId` and no `cwd`; an extra field is rejected
  before any launch. The optional `deck` only selects among owner-approved
  worker decks (see [Worker decks](#worker-decks-not-879)).
- The workspace is read once, at the session's initial launch
  authentication, and stored on the backend runtime session. It never
  changes after that. A launch that named no workspace stays without one: a
  later request carrying a workspace header does not add one. `bind_workspace`
  can change the display workspace but never the execution workspace.
- The backend run routes take the cwd and the run scope from that stored
  value only. They ignore any workspace a caller sends with a run request.
- The host directory must still exist (`WORKSPACE_INVALID` otherwise).
- The folder's `.agent-deck/use.json` is neither required nor written for
  this entry point. The CLI and the grant-authenticated HTTP API keep their
  folder-assignment check unchanged.
- The worker binds the run's deck. Its own MCP connection would otherwise
  resolve a deck again from the workspace (folder assignment, then the user
  default deck), which is wrong after a *This session only* switch or on a
  host with no folder pins. Every client always sends the run's deck as the
  launch deck header (`x-agent-deck-deck-id`): Codex through its
  `-c mcp_servers.agent-deck` override, Claude through an inline MCP
  server, Cursor through the worker home's per-run entry, and Muse through
  the worker config's per-run entry.
- Remote-grant MCP sessions carry no trusted host workspace.

Without a launch-bound workspace every run tool fails with
`WORKSPACE_REQUIRED` before any client starts. The agent cannot fix this; the
launcher must provide the workspace when it starts the session.

## Worker decks (NOT-879)

A leader often needs its worker on another deck — for example a leader on
`leader` starting a Dealer worker that needs `planner`'s playbooks and
operating instructions — while the leader itself stays on `leader`. The owner
approves this once per calling deck:

```sh
agent-deck worker-decks leader planner            # approve exactly these worker decks for leader
agent-deck worker-decks leader                    # show them
agent-deck worker-decks leader --clear            # remove every approval for leader
```

Approvals live in `$AGENT_DECK_HOME/worker-decks.json` as deck ids (a rename
keeps them). There is no MCP tool to change them. Then:

- `start_run({ deck: "planner", … })` from a `leader` session launches the
  worker on `planner` with no per-run prompt. The leader session does not
  move. The worker's MCP connection carries `planner` as its launch deck, so
  its first `get_session_context` reports `planner` with `planner`'s
  playbooks and operating instructions. Playbooks stay on their owning deck.
- `deck` matches **exactly** (case-sensitive) against the live names of the
  decks approved for the caller's **current** deck. The caller's own deck is
  never implicitly approved (a deck cannot approve itself), so naming it
  fails too — omit `deck` to inherit. An unknown or unapproved name fails with
  `DECK_NOT_APPROVED` before anything is allocated or launched; the message
  lists the approved decks or says none are approved. Approvals on another
  deck grant nothing.
- Omitting `deck` keeps the inheritance above, except a resume: a
  `resumeSessionId` whose session a worker run started on an approved worker
  deck *from this deck* resumes on that worker deck.
- The run records the launching deck (`launcherDeckId`). Any session on that
  deck in the same workspace — the starter, or a reconnect — keeps `get_run`
  and `cancel_run` for it. `wakeTarget` is unchanged: the wake goes to the
  leader that passed it, whatever deck the worker ran on.

## Tools

### `start_run`

```json
{ "client": "codex", "prompt": "…", "tools": "edit", "deck": "planner",
  "resumeSessionId": "…", "prepareFinalization": true,
  "playbookVersion": { "playbookId": "pb_x", "versionId": "…" },
  "wakeTarget": "<64 lowercase hex>" }
```

`client` and `prompt` are required; `tools` defaults to `readonly`.
`deck` (optional) names an owner-approved worker deck; see
[Worker decks](#worker-decks-not-879).
`resumeSessionId` continues an earlier run's `sessionId` (Codex and Claude
resume only a session an Agent Deck run started on the same deck,
workspace, and tools).
`prepareFinalization` needs `tools: "edit"` and a clean Git worktree.
`playbookVersion` must name a version of a playbook on the session's deck.
`wakeTarget` (optional, 64 lowercase hex, provisioned by the host) opts the
run into a host-side wake once it is terminal — including `died` after a
crash or restart; see [Terminal run wakes](./DELEGATION.md#terminal-run-wakes-for-leaders-not-750).
It is stored privately and never returned. While an operator drains runs
before a restart, `start_run` fails with `RUNS_DRAINING`.
Returns `{ runId, state }`.

### `get_run`

```json
{ "runId": "run-…", "after": "3", "limit": 200 }
```

Returns the public run status (`runId`, `deckId`, `client`, `tools`, `state`,
`sessionId`, `startedAt`, `lastEventAt`, `finalization`) plus `events` — the
next page of ordered events after `after` — and `nextCursor`. Pass
`nextCursor` back as `after`. The state is read before the events, so a
terminal state (`ended`, `error`, `died`, `canceled`) means the terminal event
is already in the log.

### `cancel_run`

```json
{ "runId": "run-…" }
```

Idempotent: canceling a live run records `canceled` and stops its process
group; repeating it, or canceling a finished run, returns the current status
unchanged.

## Scope

`get_run` and `cancel_run` reach a run only when its captured deck **and**
canonical workspace match the caller's current session — or the run was
launched onto a worker deck from the caller's current deck — otherwise they
return `RESOURCE_OUT_OF_SCOPE`. The session that started a run also keeps
`get_run` after switching decks. A reconnected MCP session launched with the same deck
and workspace reaches the same runs. There is no grant, owner, or
multi-user model on this path.

## Not in these tools

Workspace discovery or creation, change manifests and finalization commits
(use the [HTTP API](./AGENT_RUN_API.md#finalization-one-reviewed-manifest--one-local-commit)),
remote runners, and provider capability probes.
