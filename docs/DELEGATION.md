# `agent-deck run` delegation reference (per-client)

## Agent-operated delegation is retired (NOT-1313); local worker execution is removed

Deck forwarding and local worker execution are retired. `start_run`,
`get_run`, `cancel_run`, and `run_with_credentials` no longer exist in the
MCP inventory, the grant and trusted-session agent-run HTTP endpoints
answer retired 404s, and the daemon constructs no run service at startup
(no process launches, worker-memory/isolation checks, restart
reconciliation, drain admission, or wake dispatch). The host CLI launch
(`agent-deck run <deck> …`, including `--detach`/`--resume`) is retired
the same way: it prints a retired message and launches nothing. Fleet
execution lives on Runner nodes (NOT-1312 enrollment); Deck serves scoped
grants, skills (playbooks), and feedback only, and owner dashboard access
stays local.

| | Who | How | When |
|---|---|---|---|
| **Normal: fleet placement** | An agent in a bound Agent Deck MCP session, including a Dealer role worktree or any coding sandbox | The fleet/Dealer placement flow the launcher provides (not Deck MCP tools); Deck supplies grants, `get_playbook`, and feedback capture | Every delegation an agent performs |
| **Legacy records (read-only)** | A human operator in a terminal on the Agent Deck host itself | `agent-deck run status|log|list` over pre-retirement run records; launches are retired | Inspecting legacy records only |

The caller's shell is not the Agent Deck host. A delegating agent never runs
the `agent-deck` CLI, writes a prompt file for it, calls the host's loopback
ports, inspects host processes, or installs a second Agent Deck copy as a
fallback. If MCP, the launch workspace, or the provider is unavailable, it
reports the structured error (`WORKSPACE_REQUIRED`, `CLIENT_UNAVAILABLE`, …)
and stops. `packages/cli/src/run-skill-contract.test.ts` enforces this for the
skill and every generated harness paragraph.

The rest of this file is the retained host-side reference for the
pre-retirement behavior below (per-client resume ids, tool mappings,
trust, sign-in). It describes records and mappings that exist only in
legacy runs; no path in it can launch work anymore.

One reference for orchestrators and operators: how `agent-deck run` behaves per
client. The brief–launch–monitor–review–resume protocol lives in the
orchestrator skill, and the first-run walk-through lives in the friend path
(see [Links](#links)); this file is the per-client detail both point to.

Source of truth is the code. The CLI, `packages/cli/src/`, owns `run.ts`
(retired-launch dispatch plus help), and `run-status.ts` (status/log/list
rendering over legacy records). The host-local run service the CLI and backend
historically shared (NOT-479), `packages/backend/src/agent-run/`, owns `service.ts` (binding
gate, run lifecycle), `records.ts` (log, meta.json, status reads),
`adapter.ts` (client list, tool profiles, `trustOverride`), and
`<client>.ts` (flag mappings, resume, trust and sign-in gates).
Every mapping below names its file; anything no adapter code or fixture shows
is marked `<TBD: confirm>`.

Remote coordinators use the same service over HTTP instead of the CLI: see
[AGENT_RUN_API.md](./AGENT_RUN_API.md) (same-host execution, run grants,
capabilities, cancel, restart recovery).


## Legacy run records and rollback (NOT-1313)

**Records on disk.** Runs started before retirement keep their records
under `$AGENT_DECK_HOME/runs/<runId>/` (`meta.json` plus the canonical
`run.jsonl` log; Runner-routed runs also have their mirrored shadow log
there). Retirement deletes nothing: the daemon simply stops constructing
the run service, so startup performs no reconciliation pass, no pid
liveness checks, and no memory/isolation verification, and no HTTP
endpoint reads the records anymore (legacy status/events/cancel/finalize
calls answer `RUN_NOT_FOUND`). The exported `@agent-deck/backend/agent-run`
library likewise carries no execution stack anymore — no run-service
factory, no Claude/Codex/Cursor/Muse spawn adapters, no worker-memory
(`systemd-run`) wrapper, no wake dispatcher, and no Runner forwarding
transport; only the record readers/writers, worker tool profiles, and the
daemon-secret env scrubber remain. The CLI `run status|log|list` polls remain
read-only over the same records. Operators keep the directory as the historical
record; remove it manually only when retention allows. Wake pending
entries under `$AGENT_DECK_HOME/run-wake/pending/` are likewise inert —
no dispatcher runs — and can be deleted with the records.

**Drain and wake.** The operator drain (`/api/agent-run-drain*`) and the
wake-cleanup eligibility endpoint are retired with the execution
surface. There is nothing to drain before a Deck restart anymore because
Deck owns no live runs; fleet nodes drain their own work.

**Rollback.** Revert the NOT-1313 retirement commit(s) as one unit:
restore the MCP run tools (including `run_with_credentials`), the HTTP
agent-run routes (including drain and wake), the CLI launch path, and
the daemon's startup service construction together — including the
exported library execution stack (run service, spawn adapters,
worker-memory wrapper, wake, and Runner forwarding), which rollback
restores as one piece.
Records written before retirement are readable again after rollback
(status/events derive from `meta.json` + log); runs that completed on
fleet nodes during the retired window exist only on the Runner and are
not reconstructed locally. Do not roll back partially — a restored
service without its routes (or vice versa) leaves execution unreachable
or unguarded.

## Launch

**Retired:** the launch form below (`agent-deck run <deck> --client … [--detach] [--resume …]`) no longer launches anything (NOT-1313); it is kept here as the legacy record of pre-retirement behavior. The poll subcommands `agent-deck run status <runId> [--json]`, `agent-deck run log <runId> [--tail <n>] [--follow] [--json]`, and `agent-deck run list [--json] [--limit <n>]` remain read-only; `agent-deck run --help` prints the retired notice plus those polls.

| Flag | Meaning (legacy `run.ts` `parseRunArgs`, retired) |
|------|-----------------------------------|
| `--client` | Required. One of `claude`, `codex`, `cursor`, `muse` (`agent-run/adapter.ts` `RUN_SUPPORTED_CLIENTS`). |
| `--cwd` | Required. Session working directory; its deck assignment must already name `<deck>` (`run` never rewrites it). |
| `--prompt` / `--prompt-file` | Exactly one required. The brief text, or a file it is read from. |
| `--tools readonly\|edit` | Tool profile, default `readonly`. Passed again on resume; nothing is inherited. |
| `--log` | Log file. Default `~/.agent-deck/runs/<runId>/run.jsonl`; `meta.json` sits next to the log either way. |
| `--resume <sessionId>` | Continue a previous client session id under a new run log. |
| `--playbook-version <playbookId>=<versionId>` | Pin one playbook to a stored version for this run only (baseline evaluation). |
| `--detach` | Start in the background in a new session, so the run survives the launching shell going away (formerly `run-detach.ts`, deleted). Prints `run <runId> detached: pid <pid> log <path>`; child stdout/stderr go to `run.out` next to the log. Stop a run with `kill <pid>` (`run.ts` `printRunHelp`). |

Examples (one per client, plus polling):

```sh
agent-deck run mydeck --client claude --cwd /path/to/repo --prompt-file ./brief.md --tools readonly --detach
agent-deck run mydeck --client codex --cwd /path/to/repo --prompt "Summarize this repo in five sentences." --tools readonly
agent-deck run mydeck --client cursor --cwd /path/to/repo --prompt-file ./brief.md --tools edit --resume <chatId>
agent-deck run mydeck --client muse --cwd /path/to/repo --prompt-file ./brief.md --tools readonly --detach
agent-deck run status <runId> --json
agent-deck run log <runId> --tail 50
```

Pinned playbook runs (legacy `run.ts` `parseRunArgs`, `agent-run/service.ts` validation; retired with launch): `agent-deck run mydeck --client codex --cwd /path/to/repo --prompt "..." --tools readonly --playbook-version pb_my_playbook=<versionId>` runs one session against a stored older version of one playbook, so a baseline-vs-candidate evaluation can test each version with a real agent. The run's MCP session reads that version's title, body and triggers with no open patches (the `get_playbook` result carries `pinnedVersionId`) and cannot file playbook proposals; the live playbook is never modified, the pin dies with the run's session, and a repeated flag, a malformed value, an unknown version, a version from another playbook, or a playbook off the run's deck all fail before any model work starts. Supported on all four clients: `--client codex` (pin travels as a `-c mcp_servers.agent-deck` override), `--client claude` (pin travels as an inline SDK MCP server), `--client cursor` (pin travels as a header in the worker home's per-run MCP entry), and `--client muse` (pin travels as a header in the worker config's per-run entry). The pin is recorded in the run's `meta.json` as `playbookPin`.

## Clients at a glance

| `--client` | Headless transport | Sign-in prerequisite (preflight) | Workspace trust / `trustOverride` |
|------------|--------------------|----------------------------------|-----------------------------------|
| `claude` | Claude Agent SDK `query()` in-process (`@anthropic-ai/claude-agent-sdk`, lazily required; `agent-run/claude.ts`) | `claude` CLI on PATH, plus `claude auth status` reporting a login — or `ANTHROPIC_API_KEY` set, which skips the login check once the CLI is found (`agent-run/claude-probe.ts` `defaultClaudeClientProbe`); fix: `claude auth login` | No trust gate; `trustOverride` is always false (`agent-run/claude.ts` `planStart`) |
| `codex` | `codex` binary (`CODEX_BIN` override; verified against codex-cli 0.157.1; `agent-run/codex.ts`) | `codex login status` exits 0 and reports `Logged in`; fix: `codex login` | `trustOverride` is true only when `--cwd` is outside a git work tree, in which case `--skip-git-repo-check` is passed (`agent-run/codex.ts` `codexTrustOverride`) |
| `cursor` | `cursor-agent` binary (`CURSOR_BIN` override; verified against cursor-agent 2026.10.01; `agent-run/cursor.ts`) | `cursor-agent status --format json` parses as authenticated (exit code alone is not enough); fix: `cursor-agent login` | `--trust` is passed on every launch, so `trustOverride` is always true (`agent-run/cursor.ts` `planStart`) |
| `muse` | `muse` binary (`MUSE_BIN` override; verified against Muse Code 1.4.4; `agent-run/muse.ts`) | `META_API_KEY` set, or the Muse auth file's `providers` object containing a `meta` entry (`agent-run/muse.ts` `isMuseSignedIn`); fix: `muse login`. No pre-registered `agent-deck` MCP entry is needed: the run writes its own entry into a per-run worker config | Never trusted from `run`: `--trust-workspace` is never passed, so `trustOverride` is always false; an untrusted-workspace warning surfaces as a log notice instead (`agent-run/muse.ts` `planStart`) |

## Resume: where the session id comes from

`--resume` takes the client session id of a previous run. For every client it
is read the same two places (`agent-run/records.ts`): the `sessionId` field
of `agent-deck run status <runId> --json`, and the log, where `result`, `end`,
`error`, and `notice` lines carry `sessionId` (human `run log` renders
`sessionId=<id>` on `result`/`end` lines; the final console line prints
`run <runId> <state>: log <path> sessionId <id>`). What differs per client is
which native id that is and how resume is invoked:

| `--client` | `sessionId` is... (`agent-run/<client>.ts`) | Resume invokes... |
|------------|----------------------------------------|-------------------|
| `claude` | The SDK message `session_id` (`agent-run/claude.ts` maps it onto every event) | SDK `query()` with the `resume` option set to the id |
| `codex` | The codex thread id (UUID) from the `thread.started` event's `thread_id` (`agent-run/codex.ts` `codexEventsFromLine`) | `exec resume --json [--skip-git-repo-check] -- <thread> <prompt>`; resume takes no `-s`, so the thread keeps its original sandbox; resume is allowed only for a thread an Agent Deck run started with the same deck, canonical cwd, and `--tools` (see **Resume gates**) |
| `cursor` | The chat id (32-hex) from the result object's `session_id` (aliases `sessionId`, `chat_id`, `chatId`; `agent-run/cursor.ts` `cursorEventsFromOutput`) | `--resume <id>` added to the same `-p --trust --output-format json` launch |
| `muse` | The muse session id (UUID) from every record's `stream: {kind: "session", id}` (`agent-run/muse.ts` `museEventsFromLine`) | `--session-id <id>` added to the `exec --json` launch; the `--tools` flags are still passed to the resumed process |

Resume ids starting with `-` fail closed for codex, cursor, and muse
(`agent-run/codex.ts`, `agent-run/cursor.ts`, `agent-run/muse.ts` `planStart`): session ids never
start with `-`. Cursor output is single-shot `json`, so all log lines land when
the process exits and status polling shows no intermediate lines
(`agent-run/cursor.ts`).

## `--tools` mapping per client

| `--client` | `--tools readonly` | `--tools edit` (`agent-run/<client>.ts`) |
|------------|--------------------|------------------------------------|
| `claude` | Isolated SDK session: `settingSources: []`, no skills, `permissionMode: default` (every call no rule settles goes to the `canUseTool` policy gate, which never asks a human; `dontAsk` would deny ask-routed shell and writes without consulting it), explicit `allowedTools` (reads, web reads, todos, the profile's `mcp__agent-deck__<tool>` entries — nothing shell-shaped, so no call pre-approves past the host gate), matching flag-layer allow/ask/deny rules with `Bash` in `ask`, and a `canUseTool` handler deciding every shell call from the same policy (`agent-run/claude-policy.ts`, `agent-run/claude.ts`) | Same isolation plus subagents, task tracking, `Monitor`, and the edit MCP allow set; `Bash`, `Edit`, `Write`, and `NotebookEdit` route through `ask` to the host gate (classifier/sandbox veto, write scope) instead of pre-approving. `bypassPermissions` is never used |
| `codex` (0.169.0+) | `-s read-only` plus `-c approval_policy="never"` and the per-run `mcp_servers.agent-deck` table (worker headers, `default_tools_approval_mode="approve"`, the profile's `enabled_tools`) | `-s workspace-write` plus the same `-c` pairs and explicit `-c sandbox_workspace_write.*` overrides (network on, exactly workspace-plus-agent-home writable roots) (`CODEX_SANDBOX_FOR_PROFILE`, `agent-run/codex.ts`). `--dangerously-bypass-approvals-and-sandbox` is never passed |
| `cursor` | `--sandbox enabled --plan --approve-mcps` (verified in `cursor-agent --help`; the worker home's per-run MCP entry is the only approved server; the gate also requires Cursor's own model-free preflight `cursor-agent sandbox run true` to exit 0 — `cursorSandboxHostSupport` — and otherwise rejects readonly before spawn with the probe's first error line, because flag presence alone passed on a box whose sandbox cannot start; a project `.cursor/mcp.json` `agent-deck` entry is rejected because Cursor prefers it over the run entry)  | `--sandbox disabled --force --approve-mcps`: `--force` is command preapproval, not a sandbox, and edit selects the sandbox off explicitly (the target host cannot start it at all). The run uses a per-run `HOME` overlay for MCP isolation; at run end, new top-level home entries move to the real home (`.cursor` excluded; an entry the real home already has is kept and reported as a notice). `--yolo` is never passed (`CURSOR_FORBIDDEN_FLAGS`; `agent-run/cursor.ts`). Whether the mapping truly holds is settled by the operator edit-vs-readonly test, not by the flags |
| `muse` | `--approval-mode never --disable-write --sandbox-network restricted` (fails closed unless the installed `muse` lists every flag in `muse exec --help`; `museEnforcementFlagsSupported`; no `--disable-shell`, so shell reads survive). A project `.mcp.json` `agent-deck` entry is allowed: the worker is never trusted (no `--trust-workspace`, no persisted trust in the per-run config), so Muse never loads project MCP servers | `--approval-mode never --disable-sandbox` (sandbox off, so workspace and agent-home writes work; `--sandbox-network` has no meaning without a sandbox). `--yolo`, `--trust-workspace`, `--disable-approval`, `--permission-profile`, `--disable-shell`, and `--disable-web-tools` are never passed (`MUSE_FORBIDDEN_FLAGS`; `agent-run/muse.ts`); `--disable-sandbox` is edit-only (`MUSE_EDIT_ONLY_FLAGS`) |

## Worker profiles

Agent Deck owns two worker profiles, `readonly` and `edit`, as one shared
definition: `packages/backend/src/agent-run/profiles.ts` (`WORKER_PROFILES`).
It is the single source of truth every client adapter maps onto its own
flags, and the MCP server enforces the Agent Deck tool sets server-side.
Contents are the owner decision of 2026-11-25 — one profile pair mapped
consistently onto claude, codex, cursor and muse, not tightened beyond the
table below.

| Capability | `readonly` | `edit` |
|---|---|---|
| Shell | Read-only commands | Any command |
| File writes | None | The run workspace and the agent user's home (git checkouts, `~/workspace/obsidian` Lexicon vault, caches) |
| Network and web | Reads | Full access |
| Git | No commit or push | Commit and push |
| Host CLIs | No mutations | `gh`, `npm`, `curl` (including `curl` to Agent Dealer at `127.0.0.1:2222`) |
| Claude `Monitor` | No | Yes |
| Agent Deck MCP tools | Read-only tools, explicitly allowed (`get_run`, `get_playbook`, `list_service_tools`, …); `call_service_tool` only when the target service tool is annotated `readOnlyHint: true`. Anything not in the allow set is denied. | Every tool outside the shared deny set, explicitly allowed — including `call_service_tool`, `propose_playbook_patch`, `bind_workspace`, and `cancel_run`. Anything not in the allow set is denied. |
| Always denied | `switch_deck` (and the retired `switch_bound_deck` alias), `request_deck_assignment` (the unassigned-session counterpart — it opens a pending human approval), `request_admin_elevation` and every admin-only tool (`exit_admin_mode`, `manage_deck_card`, `list_collection`, `create_deck`), the deprecated deck-card mutators, `start_run` (workers must not re-delegate), plus every mutating Agent Deck tool (`propose_playbook_patch`, `cancel_run`, `bind_workspace`, deck/card/service writes) | `switch_deck` (and `switch_bound_deck`), `request_deck_assignment`, `request_admin_elevation` and every admin-only tool, the deprecated deck-card mutators, `start_run` |

How it runs:

- The run service mints an unguessable per-run worker token at every
  launch/resume — including runs written to a custom `--log` path — stores
  only its SHA-256 hash in `meta.json` (`runTokenHash`), writes a
  token→record pointer under `<home>/runs-by-token/` so custom locations
  resolve server-side, and passes the plaintext to the adapter
  (`AdapterStartArgs.runToken`). Every adapter carries it as the
  `x-agent-deck-run-token` header in its per-run MCP override
  (`agent-run/codex.ts` `buildCodexMcpConfigOverride`,
  `agent-run/claude.ts` `buildClaudeRunMcpServer`, the Cursor worker
  home's per-run entry, and the Muse worker config's per-run entry).
- An MCP session presenting a valid token is a worker session bound to its
  run's effective profile (adopt-once per session: the identity can never be
  dropped or replaced). Tool calls outside the profile return
  immediately — no elicitation, no pending approval — with the structured
  error `{ code: "PROFILE_DENIED", profile, tool, reason }`. An invalid or
  expired token (no live run matches) is rejected with 401. Leader/owner
  sessions without a token are unchanged, including the `switch_deck`
  human approval (there is no workspace hold: a tokenless session may bind
  anywhere, including a workspace with a live run). Each adapter's per-run
  MCP override must replace the global agent-deck entry under the same server
  name (adapter tickets), so the worker's own client always connects with its token.
  Known limitation: profiles are not a sandbox against a deliberately
  adversarial `edit` worker — with shell, `curl` and agent-home writes it
  could open a tokenless loopback session; closing that would tighten
  `edit`, which is out of scope.
  Worker sessions also never learn their backend runtime session id, so the
  id cannot be reused for direct backend calls past the MCP layer.
- Every adapter answers `profileEnforcement(args)` before any spawn; a
  `false` answer fails the run with its remedy and no process starts.
  `claude` and `codex` enforce their mappings (isolated settings/`canUseTool`-gated default mode
  and `-s`/`-c` argv respectively, both with same-profile resume
  provenance); `cursor` and `muse` still reject launch and resume until
  their own mappings land and are verified.
- Denials are recorded on the run (`RunMeta.denials`, oldest first) with
  `{ at, client, profile, source: "agent-deck" | "client", kind:
  "mcp_tool" | "shell" | "file_write" | "network" | "client_tool", target,
  reason }`: `agent-deck` denials come from the MCP enforcement above,
  `client` denials from the `denial` normalized event adapters yield for
  client-reported refusals. Record writes serialize across processes on a
  per-record lock, so concurrent service and MCP-server writers lose no
  entry. `get_run` and `agent-deck run status` return
  `effectiveProfile` and `denials`. The plaintext token never appears in
  run records, logs, pointers, or `get_run`.

## Log and status fields (shared by all clients)

The JSONL log (`agent-run/records.ts` `RunLogLine`) has one line per event: `text`
(`ts`, `text`), `tool` (`ts`, `name`), `result` (`ts`, `sessionId`, `subtype`,
`result`, optional `usage`), `end` (`ts`, `sessionId`), `notice` (`ts`, `message`, `sessionId`),
`error` (`ts`, `message`, `sessionId`). A run writes at most one `result`
line per turn, just before `end`. For `claude`, `codex`, and `muse` a
`success` result's `result` is the final assistant answer as a string, so
callers read the answer from that line instead of picking among `text`
lines; `cursor` keeps its raw result object (`agent-run/cursor.ts`). Codex
token usage travels in `usage` and never replaces `result`; the answer is the
last `agent_message` of the turn, and every `agent_message`, commentary
included, still streams as a `text` line (`agent-run/codex.ts`
`codexEventsFromLine`). A codex turn that completes with no assistant message
is never an empty success: it writes a `failed` result whose `result` is
``codex turn completed without a final assistant message: re-run the prompt, or read the text and tool lines above for what the session did.``
and the run ends `error` (`CODEX_NO_FINAL_MESSAGE`). `meta.json` (`agent-run/records.ts` `RunMeta`) holds
`runId`, `deck`, `client`, `tools`, `cwd`, `canonicalCwd` (realpath of `cwd`
at launch), `pid`, `startedAt`, `state` (`running`|`ended`|`error`), plus
`sessionId` once known (a resume records its resume id at launch),
`trustOverride` only when the launch bypassed a client
workspace-trust guard, `resumedFrom` (`runId`, `sessionId`, `tools` of the
run that started the session) only on a codex resume, and `wakeTarget` only
on a run started with a terminal wake (NOT-750). A locally contained VPS run
also records `workerUnit`, the transient user service that owns its process
tree. New fields are only ever
added; existing ones keep their names and meaning, so external readers of
`meta.json` (for example agent-box's `wait-run.sh`) keep working.
`agent-deck run status` (`agent-run/records.ts` `RunStatusInfo`) reports `runId`,
`deck`, `client`, `state` (`running`|`ended`|`error`|`died` — a `running` meta
whose pid is gone reads as `died`), `sessionId`, `startedAt`, `lastLogTs`,
`logPath`, `effectiveProfile` (the enforced worker profile), `denials` (the
recorded profile denials, see **Worker profiles**), and `resumedFrom` when the
run resumed another run's session (human output: `resumed from <runId>
(--tools <profile>)`); `run log` prints one readable line per event (`--json` prints raw
JSONL, `--tail` limits, `--follow` streams until `end`/`error`); `run list`
shows recent runs newest first (default limit 20).

## VPS worker memory containment (NOT-837)

> **Deprecated (NOT-1286):** the Deck-side variables in this section
> (`AGENT_DECK_WORKER_MEMORY_MAX`, `AGENT_DECK_WORKER_MEMORY_HIGH`,
> `AGENT_DECK_WORKER_SLICE`) are legacy. Configure the **node budget** on
> the Runner node instead. When any of them is set, Agent Deck logs one
> startup notice naming the configured variables and pointing here; the
> values still bound *local fallback* runs only (with the isolation probe
> below still gating every local launch), and are ignored for runs
> forwarded to the Runner, which the node budget governs — forwarding
> never applies this wrapper a second time. Unset the variables once the
> node budget is in place.

For local fallback runs, Agent Box configures both
`AGENT_DECK_WORKER_MEMORY_HIGH` and `AGENT_DECK_WORKER_MEMORY_MAX` on the
Agent Deck service. Agent Deck supplies
no default cap: both values must come from the host configuration, and setting
only one makes startup fail. Values use systemd size syntax (for example
`2500M` or `3G`). The existing host swap and simulation admission guard remain
host policy; these variables only bound one run's process tree.

When configured, every client launches as a unique transient service in the
user systemd manager. The unit has `MemoryHigh`, `MemoryMax`,
`MemorySwapMax=0`, `OOMPolicy=kill`, and `KillMode=control-group`, so
subprocesses such as simulations stay inside the same cap and a worker at its
cap is OOM-killed instead of filling host swap. When Agent Box also sets
`AGENT_DECK_WORKER_SLICE` (for example `agent-deck-workers.slice`), every
worker unit is started in that user-manager slice, whose own limits bound all
workers together. Before the first launch Agent Deck runs a model-free probe through
that manager and verifies `/proc/self/cgroup` is outside the supervisor's own
cgroup (read from the daemon's `/proc/self/cgroup`, so it holds whether the
service runs in `system.slice` or Agent Box's `agentdeck.slice`); a missing user bus, invalid limit, or failed
placement rejects the run before the worker starts. The user manager therefore
must be available to the service account (including linger where required).

An OOM result from systemd ends only that worker unit. The run becomes terminal
`error` and its log contains `Worker memory limit exceeded`. Cancellation,
daemon shutdown, and restart reconciliation also stop the recorded unit, so a
worker moved outside the supervisor cgroup cannot be orphaned. At daemon
shutdown one bounded (2 s) `systemctl --user stop --no-block` call queues the
stop for every live worker before the process exits. If the manager refuses
the batch (for example one unit already gone), the surviving units get one
more graceful call; if the manager does not answer, each surviving worker
cgroup is killed through `cgroup.kill`.

`MemoryHigh` below `MemoryMax` throttles rather than kills: with no swap, a
runaway worker measured on the VPS sat just under `MemoryMax` (peak 95.6M of
96M, 244 ms CPU in 30 s) without being OOM-killed. Its memory stays contained,
but the run stalls until its own deadline. Hosts that prefer a prompt OOM
result can set `MemoryHigh` equal to `MemoryMax`.

The destructive host proof is opt-in and must run on the configured VPS, not
in ordinary CI. It submits both workers through the installed service's
authenticated `/api/agent-runs` route; it does not construct a second run
service in the test process. Before starting, the fixture proves that the
configured URL's listening socket belongs to `agent-deck.service`'s MainPID
or one of its descendants (`agent-deck start` serves the API from a child
backend) in the same service cgroup.

Configure a temporary systemd drop-in with small fixture-only limits and the
committed fake Codex executable, then restart the service *before* taking the
receipt (replace `<WORKTREE>` with this checkout's absolute path):

```ini
[Service]
Environment=AGENT_DECK_WORKER_MEMORY_HIGH=96M
Environment=AGENT_DECK_WORKER_MEMORY_MAX=96M
Environment=CODEX_BIN=<WORKTREE>/packages/backend/test-fixtures/not837-codex.mjs
```

Run the proof as the service account, with a short-lived run grant that allows
the selected deck and an existing absolute workspace assigned to that deck:

```bash
NOT837_VPS_FIXTURE_TOKEN='<run-grant-token>' \
NOT837_VPS_FIXTURE_DECK_ID='<allowed-deck-id>' \
NOT837_VPS_FIXTURE_CWD='<absolute-assigned-workspace>' \
npm run test:vps-worker-memory
```

The test preserves the robotics guard (`MemAvailable >= 3 GiB`), proves the
service account can reach its user manager, and inspects both transient units
while they are alive. One service-launched worker allocates past `MemoryMax`;
the other remains live concurrently and completes. The receipt includes both
worker cgroups and unit memory properties, the capped run's clear terminal
error, the survivor result, and the service's unchanged active MainPID. Remove
the fixture drop-in, restore the Agent Box supplied production limits and real
`CODEX_BIN`, restart, and revoke the fixture grant after the proof.

To prove the mechanism without restarting production, run an isolated
fixture daemon from this checkout as a *user* service (its own `HOME`, port
and store, with the same fixture environment) and set
`NOT837_VPS_FIXTURE_SCOPE=user` and `NOT837_VPS_FIXTURE_SERVICE` to its unit.
The supervisor checks then use `systemctl --user`, and every worker must sit
outside the supervisor's own cgroup, wherever the host placed it. This does
not replace the post-deploy check that production `agent-deck.service` keeps
its MainPID.

The fixture uses `MemoryHigh` equal to `MemoryMax` so that the capped worker
reaches its OOM within the test window (see the throttling note above).

`NOT837_VPS_FIXTURE_URL`, `NOT837_VPS_FIXTURE_SERVICE`,
`NOT837_VPS_FIXTURE_MEMORY_HIGH`, and `NOT837_VPS_FIXTURE_MEMORY_MAX` override
the loopback URL, service name, and expected safe test caps when a host needs
different values.

Polling cadence: the `agent-deck-run` skill polls `run status` every 30
seconds and caps feedback at 3 resume rounds before escalating to the human
(owner decision, NOT-432). The interval comes from three real read-only
planner/Codex runs on one workstation (2026-10-12), each ending `ended`:
`run-20261012T180930-b3e06c` in 66.787s, `run-20261012T180929-365f84` in
70.065s, and `run-20261012T180928-aa4fe8` in 196.119s. All three still read
`running` at ~42–44s and the two short runs read `ended` by ~67–71s, so their
ends were seen within one 30-second poll. For the long run only the end time
(196.119s) was recorded, not the poll that first read `ended`.

## Terminal run wakes for leaders (NOT-750)

An agent-box leader that delegates with `start_run` can be woken when the run
reaches a terminal state, even if the leader or the Agent Deck daemon
restarted in between. Opt-in per run; ordinary callers are unchanged.

**Opt-in.** `start_run` (trusted-session MCP only) accepts an optional
`wakeTarget`: exactly 64 lowercase hex characters, an opaque per-leader id
the host (agent-box) provisions. Any other value — uppercase, wrong length,
non-string — is rejected before launch, with nothing recorded. The grant HTTP
API (`POST /api/agent-runs`) does not accept it. The target is stored
privately on the run record (`meta.json` `wakeTarget`) and is never returned
by `get_run`, run status, or events. It changes nothing about the run's
starter, deck, workspace, or read/cancel scope. A transient MCP session id or
the shared cwd cannot identify a leader across restarts; the target can.

**Durable intent.** Before the worker starts (after every launch gate) the
service writes `$AGENT_DECK_HOME/run-wake/pending/<runId>.json`
(`{ v, runId, wakeTarget, createdAt }`, fsynced, mode 0600) and then the run
record. A rejected launch leaves no entry; a launch that throws removes it.

**Dispatch.** One dispatcher in the daemon (`agent-run/wake.ts`) runs a pass at
startup — after restart reconciliation — then every 5 seconds, plus at once
when a run finishes in-process. It reads only the pending directory, never
the run history. An entry is delivered only when the run's **persisted**
`meta.json` `state` is terminal: `ended`, `error`, `died`, or `canceled`. A
run abandoned by a crash, `agent-deck stop`, or an out-of-band kill stays
`running` on disk until the next daemon start reconciles it to `died`
(`endedAt` is not required and is not written); that `died` record is then
delivered like any other. `get_run` on a reconciled run still reports the
last known provider `sessionId` (a resumed run records its resume id at
launch), so the leader can resume explicitly with `resumeSessionId`. Runs
started before this change, or without `wakeTarget`, have no entry and keep
manual reconciliation (`get_run` polling).

At most 4 hooks run at once, each bounded to 10 seconds (the hook's process
group is killed at the timeout). A hook failure never affects the run record.
An entry that cannot be parsed, whose run record never appeared, or whose
record does not carry the same `wakeTarget` is dropped (logged) after 10
minutes or at once for a mismatch, so it never blocks other entries.

### Hook contract (for agent-box)

Host setup, owned by the host installer, not by Agent Deck:

1. Install an executable hook anywhere on the host.
2. Write its absolute path, on one line, to `$AGENT_DECK_HOME/run-wake/hook`
   (default `~/.agent-deck/run-wake/hook`). The file is re-read at every
   dispatch, so installing or replacing the hook needs no daemon restart.
   Missing file, a relative path, or a non-executable target: every wake
   stays pending.

Invocation: executed directly (never through a shell), argv exactly
`<wakeTarget> <runId>`, stdin/stdout/stderr closed, cwd
`$AGENT_DECK_HOME/run-wake`. No prompt, log, or result payload is passed; the
hook reads what it needs through the leader's own `get_run`. The environment
is minimal — `PATH`, `HOME`, `AGENT_DECK_HOME`, and `LANG`/`LC_ALL`/`TZ`/
`USER`/`LOGNAME` when set — and never includes the daemon's or any worker's
credential environment.

| Hook exit | Meaning | Deck does |
|---|---|---|
| `0` | Consumed: delivered, deliberately suppressed (for example an unknown or retired target), or a duplicate receipt | Removes the pending entry (atomic unlink) |
| `75` (EX_TEMPFAIL) | Leader offline | Keeps the entry; retries on the next 5 s pass |
| any other code, a signal, a spawn failure, or the 10 s timeout | Failure | Keeps the entry; retries with exponential backoff (5 s doubling, capped at 5 minutes; reset on daemon restart) |

**Idempotency and at-most-once are the hook's job.** Deck delivers
at-least-once: an ambiguous delivery — the hook delivered but timed out, or
the daemon died after the hook exited 0 but before the entry was removed —
is retried with the same `<wakeTarget> <runId>`. The hook must record
receipts by run id and answer a repeat with exit 0 without waking the leader
again. It must also validate the target against its own local registry
(Deck does not know which targets are live) and exit 0 to suppress a target
it does not recognize.

### Planned restarts: `agent-deck drain-runs`

The daemon owns each run's adapter stdout and canonical log writes, so a
daemon restart cannot keep a run alive: it is reconciled `died`. Before a
planned restart, drain first:

```sh
agent-deck drain-runs --timeout 600   # exit 0: drained; admission stays closed
agent-deck stop && <install> && agent-deck start
agent-deck drain-runs --release       # only if the install failed and the old daemon keeps running
```

- Host-only channel: `GET|POST /api/agent-run-drain` and
  `POST /api/agent-run-drain/release`, admin-secret bearer
  (`~/.agent-deck/admin-secret`) from a loopback peer. Dashboard cookies, run
  grants, MCP sessions, and remote peers are refused. The CLI only ever
  connects to `http://127.0.0.1:<backend port>` (`AGENT_DECK_HOST` is ignored)
  and refuses HTTP redirects, so the admin secret never leaves the host.
- Acquisition closes daemon-managed run admission first, then observes live
  runs, runs still finishing their post-run handling, and in-flight launches
  (admitted, still validating). Both launch surfaces — MCP `start_run` and
  grant `POST /api/agent-runs` — then fail with `503 RUNS_DRAINING`, recording
  nothing. Independent `agent-deck run` CLI processes are not daemon-managed
  and are not drained.
- Nothing is canceled; runs finish naturally. Zero live runs succeeds at once.
- Success holds admission closed until the daemon stops, or until the hold
  expires (`--hold`, default 15 minutes, max 1 hour) so an abandoned restart
  cannot block runs forever.
- `--timeout` expiry exits 1, prints the remaining run ids, and the daemon
  reopens admission. A deploy started from inside a run therefore times out
  without killing that run.
- A second concurrent `drain-runs` is refused (exit 1) without disturbing the
  active drain; an interrupted `drain-runs` releases its own drain.
- With nothing listening on the loopback port (connection refused),
  `drain-runs` exits 0: there is nothing to drain. Any other transport failure
  — a redirect, a timeout, a reset — exits 1 and attempts to release its own drain.
- Ownership is a client-chosen acquisition token: the CLI picks
  `drain_<32 lowercase hex>` before it sends `POST /api/agent-run-drain`
  (`{ timeoutSec, holdSec?, drainId }`), so even when the daemon applies the
  acquisition but the response is lost, reset, times out, or is unparseable,
  the CLI requests release for exactly that id (`POST /api/agent-run-drain/release
  { drainId }`). The CLI retries unconfirmed releases up to three total
  attempts and reports an unconfirmed cleanup with the drain id if all fail.
  The daemon's timeout or hold expiration still applies. Re-acquiring with the
  active id is an idempotent retry; an id that was released (even before its
  acquisition arrived) or finished is retired and a later acquisition with it
  is refused with `409`, so a delayed request cannot close admission again.
- `agent-deck stop` (explicit stop) never waits for a drain. Runs it
  abandons, and crashes, are covered by the durable `died` wake above.

### Wake-claim cleanup eligibility (NOT-768)

Agent-box may delete local wake-delivery claims only when Deck will not
dispatch again for that run id. The host-only maintenance channel answers
that question per run:

- `POST /api/agent-run-wake-cleanup-eligibility` with
  `{ runIds: [<run id>, …] }`, admin-secret bearer from a loopback peer (same
  boundary as `agent-run-drain`). Dashboard cookies, run grants, MCP sessions,
  and remote peers are refused.
- CLI: `agent-deck wake-cleanup-eligibility --runs <runId,runId,…>` (JSON on
  stdout; same loopback target as `drain-runs`).

Each result row is `{ runId, eligible, reason }`. `eligible: true` means no
pending wake entry on disk, the dispatcher is not running a hook for that
run, and it is not in retry backoff — so a normal restart or reconciliation
will not re-enqueue delivery. Unknown or ambiguous states fail closed
(`eligible: false`, `reason: uncertain` or `inconsistent_wake_state`). A
pending file (including legacy shapes without `v`) or an in-flight hook means
`pending_wake_entry` or `in_flight_dispatch`.

## Fail-closed modes and remedies

Every gate below exits non-zero before or without a usable session, printing
the remedy quoted. Placeholders in `<angle>` brackets stand for run values.

**Deck binding mismatch** (`agent-run/service.ts` `validate`; all clients). The
folder's assignment must already name the deck; `run` never rewrites it:

- ``No deck assigned in <cwd>: run `agent-deck use <deck>` there first, then retry. Refusing to start an unbound session.``
- ``Folder <cwd> is bound to "<other>" (<id>), not "<deck>". Run `agent-deck use <deck>` in that folder to rebind it, then retry. Refusing to start a mis-bound session.``
- After the run, a receipt naming another deck marks it `error`
  (`agent-run/service.ts` `findReceiptDeckMismatch`; printed by `run.ts` `runRun`): ``Session receipt names deck "<other>", not "<deck>": marking run error. Rebind the folder with `agent-deck use <deck>` and retry.``

**Missing sign-in or missing binary** (preflight; per client):

- claude (`agent-run/claude-probe.ts`): ``Claude Code is not installed (no `claude` on PATH). Install Claude Code, then run `claude auth login` to sign in, then retry.`` or ``Claude Code is not signed in. Run `claude auth login` to sign in with your own account, then retry.`` A missing SDK adds (`agent-run/claude.ts`): ``The Claude Agent SDK is not installed. Reinstall the CLI (`agent-deck upgrade` or `npm install -g @agent-deck/cli@latest`) so @anthropic-ai/claude-agent-sdk is present, then retry.``
- codex (`agent-run/codex.ts`): ``codex CLI not found (tried "<bin>"): install codex-cli 0.157+ and ensure 'codex' is on PATH (or set CODEX_BIN=/path/to/codex), then retry.`` or ``codex is not signed in: run `codex login`, then retry.``
- cursor (`agent-run/cursor.ts`): ``cursor-agent CLI not found (tried "<bin>"): install cursor-agent 2026.10+ and ensure 'cursor-agent' is on PATH (or set CURSOR_BIN=/path/to/cursor-agent), then retry.`` or ``cursor-agent is not signed in: run `cursor-agent login`, then retry.``
- muse (`agent-run/muse.ts`): ``muse CLI not found (tried "<bin>"): install Muse Code 1.4+ and ensure 'muse' is on PATH (or set MUSE_BIN=/path/to/muse), then retry.`` or ``muse is not signed in: run `muse login`, then retry.`` No pre-registered MCP entry is needed: the run writes its own `agent-deck` entry into a per-run worker config.

**Untrusted workspace** (per client):

- codex: not a failure — outside a git work tree `run` passes
  `--skip-git-repo-check` and records `trustOverride: true` (`agent-run/codex.ts`).
- cursor: `--trust` is always passed (`trustOverride: true`), but output
  containing `Workspace Trust Required` still fails the run as `error`
  (`agent-run/cursor.ts` `cursorEventsFromOutput`): `cursor-agent reported "Workspace Trust Required": open the folder in Cursor and accept the workspace trust prompt, then retry.` An empty result at exit 0 fails the same way.
- muse: never trusted from `run` (`trustOverride: false`); stderr lines
  matching `warning|untrusted|delegation|error|fail`
  (`MUSE_STDERR_NOTICE_PATTERN`) surface as log notices and never fail the run
  (`agent-run/muse.ts`). An untrusted workspace does not load project
  `.mcp.json` servers (Muse prints "project MCP servers from .mcp.json … are
  not loaded because the workspace is untrusted"; operator-verified on Muse
  Code 1.4.25), so worker runs only see their per-run `agent-deck` entry.
- claude: no workspace-trust gate in the adapter (`trustOverride` always
  false; `agent-run/claude.ts`).

**Resume gates** (per client): `codex exec resume` accepts no sandbox flag, so a
codex thread keeps the sandbox it started with — and a claude resume must
never keep another profile's permissions. `validate`
(`agent-run/service.ts`, via `agent-run/provenance.ts`
`resolveResumeProvenance`) therefore resumes a codex or claude session only
when the earliest non-resume run record under `~/.agent-deck/runs/` that
captured that `sessionId` (runs written to a custom `--log` path are not
discoverable) matches the request on client, deck, canonical cwd (realpath,
so a symlinked path to the same folder matches), and `--tools`. Edit→edit
and readonly→readonly continue under the unchanged session id and record
`resumedFrom`; everything else fails before the client is launched. Codex
additionally verifies the thread's recorded effective policy from its
rollout file (`agent-run/codex.ts` `verifyCodexResumePolicy`): approval
never plus a read-only sandbox for readonly, or approval never plus a
network-enabled workspace-write sandbox covering the workspace and the
agent home for edit; a missing or incompatible recording fails closed:

- unknown or external session: ``Cannot resume <client> session <id>: no Agent Deck run on this host started it, so its sandbox (codex) or permissions (claude) are unknown. Resume only a sessionId printed by `agent-deck run` (see `agent-deck run list`), or start a new run without --resume.``
- client mismatch: `Cannot resume session <id> with --client <client>: it was started by --client <other> in run <runId>. Resume it with --client <other>, or start a new run.`
- deck mismatch: `Cannot resume session <id> on deck "<deck>" (<deckId>): run <runId> started it on deck <originDeckId>. Resume it on that deck, or start a new run on "<deck>".`
- cwd mismatch: `Cannot resume session <id> in <cwd>: run <runId> started it in <canonicalCwd>. Resume it with --cwd <canonicalCwd>, or start a new run here.`
- profile mismatch (readonly→edit escalation, or edit→readonly, which would still write): `Cannot resume session <id> with --tools <requested>: run <runId> started it with --tools <origin>, and a resumed codex thread keeps its original sandbox (claude: a resumed session must never keep another profile's permissions). Resume with --tools <origin>, or start a new run with --tools <requested>.`

The codex and claude adapters re-check the profile against the resolved
origin in `planStart`, so a caller that skips `validate` still fails
closed. `--dangerously-bypass-approvals-and-sandbox` is never passed on
start or resume.
Cursor start with no deck receipt fails closed
(`agent-run/cursor.ts`): `cursor-agent run produced no deck receipt (missing ◆ display_summary line): the session may be bound to another folder's deck. Ask the agent to call get_session_context and print display_summary verbatim, then retry.` (Resume is exempt: the harness prints the receipt on the first turn only.)

## Links

- Orchestrator skill (brief–launch–monitor–review–resume protocol): [skills/agent-deck-run/SKILL.md](../skills/agent-deck-run/SKILL.md)
- Friend path (first delegated run walk-through): [FRIEND_PATH.md](./FRIEND_PATH.md)
- Worker profile operator acceptance (NOT-672 runbook): [WORKER_PROFILE_ACCEPTANCE.md](./WORKER_PROFILE_ACCEPTANCE.md)
