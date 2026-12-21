# Friend path: cold machine → first deck switch → first Dealer issue

> Start here, finish with one small issue sitting in the Dealer queue.
> Anything deeper lives in [Setup](./SETUP.md); the full product map is the [README](../README.md).

**The split in one line:** Agent Deck stores your portable method — playbooks, tools, and credentials. Agent Dealer runs the issue queue on top of it.

## Prerequisites

- **macOS** — production Deck secret storage uses macOS Keychain.
- **Node.js 22+** and **npm** (`node -v` to check).
- **`gh` authenticated** — `gh auth status` must succeed before Dealer can touch GitHub.
- **One working agent runtime:** Claude Code or Cursor, installed and signed in.
  Runtime install/doctor detail is out of scope here — see the Dealer setup guidance below
  and the deeper per-runtime guide landing with [NOT-166](https://linear.app/not-so-fat/issue/NOT-166/per-runtime-installation-guide-claude-codex-cursor-with-verifiable).
- Everything else (Linear, Notion, Slack keys) is **optional** — add only what your first deck needs.

## 1. Install Deck

```bash
curl -fsSL https://raw.githubusercontent.com/not-so-fat/agent_deck/main/scripts/install.sh | bash
export PATH="$HOME/.local/bin:$PATH"
```

(One-shot alternative: `npx @agent-deck/cli@latest install`.)
Verify before moving on: `agent-deck --version` prints a version.

## 2. Open the dashboard — always with `agent-deck open`

```bash
agent-deck open
```

This starts the backend when it is stopped and opens the dashboard with a fresh launch pass.
**Never type bare `http://127.0.0.1:1111` as the entry URL** — without a launch pass it only shows a recovery view.
Verify: the dashboard opens in your browser with **My Decks** and **My Collection** visible.

## 3. Create a small deck

In the dashboard: **My Decks → create a deck** (e.g. `friend`). Keep it tiny — no integration cards yet; you can drag cards on later.
Verify: the new deck appears under **My Decks**.

## 4. Connect your host and switch a sample workspace to that deck

```bash
agent-deck setup --client claude   # --client one of claude|codex|cursor|muse (once per machine)
agent-deck default friend
```

Restart the host after `setup` so it picks up the Agent Deck connection.
Open a fresh chat and check that its first-turn receipt names `friend`. If an existing folder pin selects a different deck, ask to switch to `friend` and approve the request.

## 5. Install Dealer, check `gh`, configure agents

```bash
npx agent-dealer@latest install
export PATH="$HOME/.local/bin:$PATH"
gh auth status
agent-dealer setup
```

(Managed install, same shape as Deck — existing `~/.agent-dealer` data is kept.
`agent-dealer --version` confirms the install; `agent-dealer doctor` reports install state.
Exact launch flags live in [the Dealer README](https://github.com/not-so-fat/agent-dealer).)

`setup` walks you to the Dealer Issues home. There, connect the **developer** and **reviewer** agents and choose a GitHub repository.
A fresh home shows a compact **First issue** strip pointing at the next missing step (**Agents** or **New issue**) — follow it until it stops pointing at Agents.
Verify: Dealer agent health is ready before moving on.

## 6. Create one small issue

In Dealer: **New issue**, pick the repository, and write one small task.
Verify: the issue appears in the Dealer queue — open it to see it in the timeline.

## First delegated run (retired records, NOT-1313)

Deck no longer delegates work to local sessions: `start_run`/`get_run`/`cancel_run`
and the `agent-deck run` launch command were retired, and Deck executes no
commands. Fleet workers run on Runner nodes through your launcher's placement
flow; Deck serves scoped grants, skills (playbooks), and feedback only. See
[DELEGATION.md](./DELEGATION.md#legacy-run-records-and-rollback-not-1313).

Runs started before retirement left records under `~/.agent-deck/runs/<runId>/`.
They are not deleted or rewritten, and the read-only poll commands below still
inspect them:

```bash
agent-deck run list
agent-deck run status <runId>
agent-deck run log <runId> --tail 20
```

Starting a new run with `agent-deck run <deck> --client …` now prints a retired
message and exits non-zero without launching anything.

## If you get stuck (two notes, nothing more)

- **Typed `http://127.0.0.1:1111` and see “Open your dashboard securely”?**
  Nothing is broken — that address alone can never sign anyone in.
  Click **Open dashboard**, or run `agent-deck open` in your terminal.
- **Dealer asks about a worktree or policy gate?**
  Read the short question and take the primary action (e.g. **Resume safely**).
  Open **Details** only when you need the paths, exact commands, or logs.
