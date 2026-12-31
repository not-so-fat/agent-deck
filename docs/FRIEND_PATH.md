# Friend path to your first deck switch

See [Setup](./SETUP.md) for troubleshooting and [Architecture](../ARCHITECTURE.md) for scope.

## Prerequisites

- **macOS** — production Deck secret storage uses macOS Keychain.
- **Node.js 22+** and **npm** (`node -v` to check).
- **One working agent runtime:** Claude Code or Cursor, installed and signed in.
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

## If you get stuck

- **Typed `http://127.0.0.1:1111` and see “Open your dashboard securely”?**
  Nothing is broken — that address alone can never sign anyone in.
  Click **Open dashboard**, or run `agent-deck open` in your terminal.
