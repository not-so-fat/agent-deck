# Codex Plugin & HOL Marketplace — Design / Implementation Guide

> **Historical (2026-07-19)** — This record captures an earlier design, proposal, or verification run. See [the current guide](AGENT_HARNESS.md) for shipped behavior.


**Goal:** get Agent Deck listed in [hashgraph-online/awesome-codex-plugins](https://github.com/hashgraph-online/awesome-codex-plugins) (invited by the HOL CEO), packaged so the same bundle also serves Claude Code and Cursor users.

**Status:** Option A implemented (monorepo root) · local `plugin-scanner` **100/100**, zero high/critical · HOL awesome-list PR pending green scanner CI on `main` · owner: not-so-fat · created 2026-07-18 · as-built 2026-07-19

**As-built notes**

- Layout: Option A at repo root (not a thin sibling repo). Scanner scans the monorepo; [`.plugin-scanner.toml`](../.plugin-scanner.toml) `ignore_paths` mirrors [`.codexignore`](../.codexignore) so product surfaces (`apps/`, `packages/`, `scripts/`, …) do not tank secrets/code-quality checks.
- No `.mcp.json` ships in the bundle: the Codex/Claude plugins declare no MCP server (skills and guidance only). The connection is plain host MCP config written by `agent-deck setup` (global headerless fallback, port **1110** on the installed daemon) and `agent-deck use` (per-folder entry). Dev override lives in local `.cursor/mcp.json` (3001).
- Claude Code: [`.claude-plugin/plugin.json`](../.claude-plugin/plugin.json) + [`marketplace.json`](../.claude-plugin/marketplace.json) share the same `skills/`.
- Version: `scripts/sync-versions.mjs` updates `.codex-plugin/plugin.json` and Claude plugin manifests.

---

## 1. How the marketplace works (verified 2026-07-18)

`awesome-codex-plugins` is both an awesome list and an installable Codex marketplace:

- Your PR adds **one line to their README**. Their CI generator then mirrors your plugin bundle from your repo into `plugins/<owner>/<repo>/` and regenerates `plugins.json` / `marketplace.json`. You never commit bundle files into their repo.
- Listed plugins also appear on the hosted registry at `hol.org/registry/plugins`.
- Users install via `codex plugin marketplace add <repo-url>` or the Codex desktop/IDE settings.

**Hard requirements for listing** (from their `CONTRIBUTING.md`):

| Requirement | Detail |
|---|---|
| `.codex-plugin/plugin.json` | Valid manifest at repo root |
| Scanner score | HOL `plugin-scanner` ≥ **80/130**, **no high/critical findings** |
| Scanner in CI | `hashgraph-online/ai-plugin-scanner-action@v1` running on main + PRs, verified at review |
| `SECURITY.md` | Vulnerability disclosure policy |
| `LICENSE` | MIT or Apache-2.0 recommended (we have MIT ✔) |
| Repo hygiene | No hardcoded secrets, no dangerous MCP commands, SHA-pinned GitHub Actions, lockfiles (✔ `package-lock.json`) |
| PR content | One README line, alphabetical within category, + scanner score or CI-run link |

Scanner score categories (max 130): Manifest 31 · Security 36 · Operational Security 20 · Best Practices 15 · Marketplace 15 · Skill Security 15 · Code Quality 10. See their `SCANNER_GUIDE.md`.

## 2. Design decision: bundle in the monorepo vs. a dedicated plugin repo

The generator mirrors the **whole source repo** as the bundle (trimmed by `.codexignore`), and the scanner scans the repo you submit.

**Decision:** Option A (plugin files at `agent_deck` repo root). Baseline scanner after ignore + compliance artifacts: **100/100**, zero high/critical (2026-07-19). Option B remains the escape hatch only if future scanner/product churn reintroduces uncorrectable high/critical findings on the monorepo surface.

**Option A — plugin files at `agent_deck` repo root** (shipped)
- `+` The awesome-list line links to the product repo: stars, README, docs all compound.
- `+` One repo to version; plugin version can ride `sync-versions.mjs`.
- `−` Scanner runs against a large monorepo — mitigated by `.plugin-scanner.toml` `ignore_paths` (mirrors `.codexignore`). `.codexignore` still trims the *installed* bundle.

**Option B — dedicated `not-so-fat/agent-deck-codex-plugin` repo**
- `+` Tiny scan surface; near-guaranteed clean score; no churn in the product repo.
- `−` List entry points at a thin repo, not the product; second repo to release-manage.

**Decision gate (resolved 2026-07-19):** local `plugin-scanner` 2.0.1015 scores **100/100** with zero high/critical after packaging + ignore_paths → **Option A**. Option B remains an escape hatch if future findings cannot be ignored or fixed in-repo.

Everything below is written for Option A; it transfers to Option B unchanged (the files just live in the thin repo).

## 3. What ships in the bundle

```
agent_deck/
├── .codex-plugin/
│   └── plugin.json          # Codex manifest (new)
├── .codexignore             # trims bundle to plugin files only (new)
├── skills/
│   ├── agent-deck-setup/SKILL.md      # install/start/doctor (new)
│   ├── agent-deck-session/SKILL.md    # bootstrap session, deck status line (new)
│   └── agent-deck-playbooks/SKILL.md  # use playbooks + refine-from-outcomes (new)
├── SECURITY.md              # disclosure policy (new)
└── LICENSE, README.md, package-lock.json   # exist ✔
```

### 3.1 `.codex-plugin/plugin.json`

Modeled on live marketplace entries (e.g. `changelog-forge`):

```json
{
  "name": "agent-deck",
  "version": "1.4.4",
  "description": "Decks of MCP tools, keys, and self-improving playbooks that bind per-workspace.",
  "author": { "name": "not-so-fat", "url": "https://github.com/not-so-fat" },
  "homepage": "https://github.com/not-so-fat/agent-deck",
  "repository": "https://github.com/not-so-fat/agent-deck",
  "license": "MIT",
  "keywords": ["mcp", "playbooks", "agent-context", "codex-plugin"],
  "skills": "./skills/",
  "interface": {
    "displayName": "Agent Deck",
    "shortDescription": "Decks of tools, keys, and self-improving playbooks.",
    "longDescription": "Bind a deck to your workspace and every session starts with the right MCP tools, credentials, and task playbooks — and playbooks learn from your corrections via a review queue.",
    "developerName": "not-so-fat",
    "category": "Productivity",
    "capabilities": ["Read", "Write"],
    "websiteURL": "https://github.com/not-so-fat/agent-deck",
    "privacyPolicyURL": "https://github.com/not-so-fat/agent-deck/blob/main/SECURITY.md",
    "termsOfServiceURL": "https://github.com/not-so-fat/agent-deck/blob/main/LICENSE",
    "defaultPrompt": ["Bind this workspace's deck and show the deck status line."],
    "brandColor": "#0ea5e9",
    "composerIcon": "./assets/icon.svg"
  }
}
```

`mcpServers` must **not** be declared: the plugin ships skills and guidance only, and the connection is plain host MCP config (see 3.3). A plugin-declared server would sit beside the per-folder entry as a second deck-less server instead of being replaced by it. Prefer `Read`/`Write` capabilities over `Interactive` unless you also ship an `.app.json` connector.

Version: add `.codex-plugin/plugin.json` to `scripts/sync-versions.mjs` so it tracks the package version.

### 3.2 Skills — thin trigger stubs, per the deck philosophy

Playbook bodies live on the deck; the plugin ships only generic protocol stubs (same rule as `.cursor/skills/` stubs — pointers, never mirrored content). This also helps Skill Security scoring: no fat prompt bodies, no elevated steps.

- **`agent-deck-setup`** — triggers: "set up agent deck", "agent deck not connected". Body: diagnose daemon health, host transport, deck binding, and Codex instruction discovery separately. If agent-deck is missing, guide `npx @agent-deck/cli@latest install`; if outdated, `agent-deck upgrade`; if the daemon is down, `agent-deck start --daemon`. Codex connects over pure MCP (streamable HTTP) through one global headerless fallback entry — no `agent-deck` executable lookup and no per-folder setup. `agent-deck setup --client codex` writes the global fallback and marker-merges bootstrap guidance into global `~/.codex/AGENTS.md` (or project `./AGENTS.md`) without replacing other instructions; it does not install the plugin (skills). When the host shows no tools: trust the folder, then reload MCP / retry — sessions bind to the default deck with no per-folder setup, and existing pins stay valid but need no repair. Read-only checks only; the *user* runs install commands.
- **`agent-deck-session`** — triggers: session start when Agent Deck MCP is configured. Body: bootstrap is fail-closed for both launch-selected sessions and optional `.agent-deck/use.json` assignments — require `get_session_binding` → `get_bound_deck`, print the one-line `display_summary`, load every matching playbook, and stop before task work if the tools or selected deck are unavailable. Once per session.
- **`agent-deck-playbooks`** — triggers: task matches a bound-deck playbook / user corrects playbook-derived output. Body: check `triggers` on `get_bound_deck`, `get_playbook` before improvising; on correction, `propose_playbook_patch` (update case) or `kind: "create"` (genesis case) with `evidence.user_feedback_excerpt`.

Skill format is the standard Agent Skills `SKILL.md` (name/description frontmatter) — identical for Codex and Claude Code, so one `skills/` tree serves both (§5).

### 3.3 No bundled connection — host MCP config carries it

The plugin declares no MCP server: no `mcpServers` key in the manifest, no `.mcp.json` in the bundle. The connection is plain host MCP config — pure MCP with no `agent-deck` executable lookup, so desktop-launched hosts (minimal `PATH`) connect:

- `agent-deck setup --client codex|claude` writes the **global headerless fallback** (`http://127.0.0.1:1110/mcp`, no headers — `~/.codex/config.toml`, `~/.claude.json`). Folders with no pin connect through this entry and bind to the user's default deck; only a session with no usable default deck lands in the explain-only unassigned session.
- No per-folder setup is needed for the connection. An existing `agent-deck use <deck>` pin writes a same-name **per-folder entry** carrying the workspace header (`.codex/config.toml`, `.mcp.json`); it shadows the fallback where an assignment exists, and the daemon resolves the deck from `.agent-deck/use.json`. Existing pins stay valid and keep precedence.

> **Connection model:** the global fallback entry binds to the user's default deck, so a folder with no pin works with no per-folder setup; existing per-folder entries keep working and keep precedence, and no new pin tooling is planned. See [one default deck](./design/optional-folder-binding.md).

When the host shows no tools, first run `agent-deck start --daemon` and `agent-deck setup --client codex|claude` (with the plugin installed), then: trust the folder, then reload MCP. Sessions bind to the default deck; if the session lands unassigned (no usable default), set one (`agent-deck default <deck>`) or approve `request_deck_assignment` from that session.

Two constraints shape this:

1. **The daemon must already be running** — the HTTP entry cannot start it on demand — hence the `agent-deck-setup` skill as the recovery path. A refused connection at the entry means the entry is present but the daemon is down (`agent-deck start --daemon`).
2. **Dev-on-3001 stays in Cursor-local `.cursor/mcp.json`** — never commit a dev-port override where release config could pick it up.

### 3.3.1 Plugin inspection during `agent-deck upgrade` / `doctor`

Agent Deck reads and reconciles the plugin with local Codex plugin commands only (NOT-749): first `codex plugin marketplace list --json`, then `codex plugin list --marketplace <name> --json` for each configured local or Git marketplace. It never runs the unscoped `codex plugin list [--available] --json`, because on Codex 0.169.0 with a signed-in home that listing contacts the remote plugin catalog and can stall until the per-command timeout (`AGENT_DECK_CODEX_TIMEOUT_MS`, default 60s). `--disable remote_plugin` does not prevent this, so inspection uses the marketplace scope directly. With no configured marketplace the plugin is reported missing after one local command. A Codex CLI that rejects `--marketplace` reports the failed command. Timeouts are never retried. Git marketplace refresh and plugin remove/add each have the same timeout and use `--disable remote_plugin` for the subprocess. Older CLIs that reject the override retry that mutation using the same configured marketplace. Inspection never edits Codex config. Marketplace registration and plugin updates are applied through Codex's CLI. Failures name the exact subcommand that ran, e.g. `` `codex plugin remove agent-deck@agent-deck` exited 1: … ``.

Global `agent-deck setup --client codex` registers a missing Agent Deck marketplace at the installed CLI's release tag. To enable the skills, run `codex --disable remote_plugin plugin add agent-deck@agent-deck`. When upgrading a stale plugin from the official marketplace pinned to a release tag, Agent Deck moves the registration to the target release tag and reinstalls the plugin. Global setup also handles this migration when the previous CLI activated a new version before running setup. After upgrading with an older CLI on a machine where setup is skipped, run `agent-deck upgrade` again using the new CLI to synchronize the plugin.

For other Git marketplace sources, Agent Deck uses `codex plugin marketplace upgrade <name>` before reinstalling a stale plugin. If remove/add succeeds but the follow-up scoped listing fails or times out, upgrade prints that command. A failed marketplace listing leaves the plugin unchanged.

For local marketplace sources, Agent Deck never replaces the checkout: update the source at the reported root to the target release tag first — reinstalling alone re-reads the same stale files — then `codex plugin remove agent-deck@agent-deck` and `codex plugin add agent-deck@agent-deck`. `codex plugin marketplace upgrade` does not apply to local markets (Codex exits 1 with “not configured as a Git marketplace”). `agent-deck setup --client codex` leaves a local marketplace registration intact. To switch a local market to the official release instead (explicit opt-in), run `codex plugin marketplace remove agent-deck`, `codex plugin marketplace add https://github.com/not-so-fat/agent-deck.git --ref v<CLI>` and `codex plugin add agent-deck@agent-deck`. A failed `plugin add` prints only the recovery `plugin add` (never a second removal).

Verify installed version and enabled state after any manual sync with the scoped local-only listing:

```bash
codex plugin list --marketplace agent-deck --json
```

Unknown or ambiguous sources print `Inspect the configured sources before changing anything` with `codex plugin marketplace list --json` (and the scoped listing when the market name is known) before any remove/add commands, and never suggest the Git-only refresh.

### 3.4 `.codexignore`

Trim the installed bundle to plugin files only:

```
apps/
packages/
node_modules/
venv/
logs/
misc/
scripts/
docs/
*.log
turbo.json
tsconfig.json
server.json
```

(Keep: `.codex-plugin/`, `skills/`, `README.md`, `LICENSE`, `SECURITY.md`, `CHANGELOG.md`, `assets/`.)

## 4. Compliance work

- **`SECURITY.md`** — supported versions, private disclosure contact (GitHub Security Advisories), response SLA, scope note that the daemon binds to `127.0.0.1` only and keys are stored locally. The key-vault story is a genuine differentiator here — say it plainly.
- **SHA-pin actions** — audit `.github/workflows/ci.yml`: every `uses:` pinned to a full commit SHA (scanner checks this).
- **Scanner workflow** — add `.github/workflows/hol-plugin-scanner.yml` exactly per their `CONTRIBUTING.md` (checkout pinned to `11bd71901bbe5b1630ceea73d27597364c9af683`, `min_score: 80`, `fail_on_severity: high`, SARIF upload). Must be green on `main` before submitting; the PR includes the run URL.
- **Local preflight** (also the Step 0 spike):

  ```bash
  pipx install --force "plugin-scanner==2.0.1015"   # pinned wheel; SHA256 in their CONTRIBUTING.md
  plugin-scanner scan . --format text
  plugin-scanner lint . && plugin-scanner verify .
  ```

## 5. Cross-platform: Claude Code and Cursor

- **Claude Code**: add `.claude-plugin/plugin.json` (+ optional `.claude-plugin/marketplace.json` so the repo is directly addable via `/plugin marketplace add not-so-fat/agent-deck`), referencing the **same** `skills/` and likewise declaring no MCP server. Near-zero marginal cost, and it makes "works across Codex, Claude Code, and Cursor" literally true at install level.
- **Cursor**: already served by `agent-deck setup --client cursor` (stub generation). No new artifact; the README line and registry copy just mention it.

## 6. Implementation plan

| # | Step | Acceptance |
|---|---|---|
| 0 | **Scanner spike** on monorepo baseline | Score + findings list in hand → Option A/B decision |
| 1 | `SECURITY.md` | Exists, linked from README |
| 2 | `.codex-plugin/plugin.json` + `assets/icon.svg` | `plugin-scanner lint .` manifest checks pass |
| 3 | `skills/` (3 stubs) | Bodies < ~30 lines each; no playbook content; no elevated steps |
| 4 | `.codexignore`; no `.mcp.json` in the bundle (§3.3) | Bundle lists only plugin files; connection is host MCP config |
| 5 | Fix scanner findings | `scan .` ≥ 80, zero high/critical |
| 6 | Scanner CI workflow; SHA-pin audit of `ci.yml` | Green run on `main` |
| 7 | `.claude-plugin/` manifests | Installable via Claude Code plugin marketplace |
| 8 | Sync versions script covers plugin.json | version sync (via `release:prepare`) updates it |
| 9 | Fork + PR to awesome-codex-plugins | See below |

**The submission line** (Community Plugins → *Development & Workflow*, alphabetical — lands between "Aegis" and "Agent Guard"):

```markdown
- [Agent Deck](https://github.com/not-so-fat/agent-deck) - Decks of MCP tools, keys, and self-improving playbooks that bind per-workspace, for Codex, Claude Code, and Cursor.
```

PR description: scanner score output + link to the passing CI run on `main`. Do **not** include `plugins/`, `plugins.json`, or `marketplace.json` — their generator owns those.

## 7. Risks & open questions

- **Scanner vs. monorepo** — mitigated for Option A via `.plugin-scanner.toml` `ignore_paths`; re-check after large product-code adds that live outside ignore patterns.
- **HTTP-only MCP** — install UX depends on the daemon running; the setup skill mitigates. HTTP-only is the design (NOT-566): Codex re-initializes natively per the spec, so no stdio entrypoint is planned.
- **Registry metadata** — `interface.category` values in the wild include "Productivity"; no published enum found. Copy whatever the reviewer requests.
- **"Claim Your Plugin" / Trust Scores** — the list has a claim flow and trust scoring; after merge, claim the entry so we control the registry listing.
