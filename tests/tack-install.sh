#!/usr/bin/env bash
# NOT-1643 — Tack anonymous-install gate.
#
# Proves a stranger can install Agent Deck from the packed public artifact
# with no owner configuration, no credentials, and no private modules:
#   1. npm pack --dry-run --json inventories each publishable tarball and
#      rejects owner/private paths (.git, .agent-deck homes, databases,
#      env files, decision fixtures) before anything is installed.
#   2. Each packed package.json is MIT, declares no install hooks
#      (preinstall/install/postinstall), and every dependency is a plain
#      registry semver range (no git/file/http/private-registry specs).
#   3. The three tarballs install into a clean HOME with an empty npmrc
#      and an empty npm cache (AGENT_DECK_TACK_OFFLINE=1 swaps the registry
#      fetch for local unpack + repo node_modules links, for offline hosts;
#      CI runs the real anonymous registry fetch).
#   4. node_modules contains exactly the three public @agent-deck packages,
#      every lockfile-resolved URL except the three local test tarballs is
#      registry.npmjs.org, and `agent-deck --version` exits 0 printing the
#      packed version.
#   5. Local functionality survives without any private feature: setup
#      exits 0 and writes the statusline/harness files; `agent-deck start`
#      serves /health on loopback only (a fetch via the machine's LAN
#      address must fail, for both backend and MCP listeners) while a
#      wildcard bind outside hosted mode is refused; and the local MCP
#      listener answers a real initialize/tools exchange with per-deck
#      grant enforcement (a key minted for deck A binds A and is refused
#      deck B at initialize). The start runs with a throwaway
#      AGENT_DECK_VAULT_KEY (the documented Linux encrypted-file store;
#      production Linux fails closed without a configured store by design).
#
# Isolation: HOME is redirected AND AGENT_DECK_HOME is pinned inside the
# temp workdir before the packed CLI is ever invoked, and the related
# home/db/auth/port config overrides are unset. Agent Deck resolves
# AGENT_DECK_HOME (and AGENT_DECK_DB_PATH, USE_CWD_DB, ...) before HOME,
# so redirecting HOME alone would let setup/start/stop write to — or stop
# — an operator's real store and daemon when the gate is run with those
# variables set in the environment.
#
# Exit predicate: a reviewed MIT package installs anonymously and works
# with private features absent. Publication itself is operator-owned.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
VERSION="$(node -p "require('$ROOT_DIR/package.json').version")"
REAL_HOME="$HOME"
WORK="$(mktemp -d)"
START_PID=""

WILDCARD_PID=""

# Portable bounded-run helper (neither GNU timeout nor gtimeout is
# guaranteed on macOS runners). Runs COMMAND in the background, polls
# once a second, and TERM/KILLs it past the bound, returning 124 like
# timeout(1). Unbounded invocations are how a single stalled step
# (registry fetch, setup prompt, wedged daemon stop) ate the whole CI
# job timeout and surfaced only as a silent "cancelled" with no log
# attribution (macos-latest, PR #359 @ 1d8611f: exactly 15m0s, job log
# blob gone). Every long external call below goes through this helper
# and its output lands in a log file shown on failure.
run_bounded() {
  local seconds="$1"; shift
  "$@" &
  local pid=$!
  local waited=0
  while kill -0 "$pid" 2>/dev/null; do
    if [[ "$waited" -ge "$seconds" ]]; then
      echo "[tack-install] TIMEOUT after ${seconds}s: $*" >&2
      kill "$pid" 2>/dev/null || true
      sleep 2
      kill -9 "$pid" 2>/dev/null || true
      wait "$pid" 2>/dev/null || true
      return 124
    fi
    sleep 1
    waited=$((waited + 1))
  done
  local rc=0
  wait "$pid" 2>/dev/null || rc=$?
  return "$rc"
}

cleanup() {
  if [[ -n "$START_PID" ]]; then
    kill "$START_PID" 2>/dev/null || true
  fi
  if [[ -n "$WILDCARD_PID" ]]; then
    kill "$WILDCARD_PID" 2>/dev/null || true
  fi
  # Best-effort daemon stop inside the clean HOME before removing it.
  # AGENT_DECK_HOME is re-pinned explicitly here (not just inherited) so
  # cleanup can never stop a daemon belonging to some other home.
  (export HOME="$WORK/home" AGENT_DECK_HOME="$WORK/home/.agent-deck"; run_bounded 30 "$WORK/proj/node_modules/.bin/agent-deck" stop >/dev/null 2>&1) || true
  rm -rf "$WORK"
}
trap cleanup EXIT

fail() { echo "[tack-install] FAIL: $*" >&2; exit 1; }
pass() { echo "[tack-install] $*"; }

export HOME="$WORK/home"
# Pin the Agent Deck home inside WORK before any packed-CLI invocation:
# AGENT_DECK_HOME takes precedence over HOME in resolveAgentDeckHome(),
# so an inherited value would point setup/start/stop (and the admin-secret
# the MCP probe reads) at the operator's real store. $HOME/.agent-deck is
# the same path the HOME redirect alone implies, now made explicit and
# immune to the inherited environment.
export AGENT_DECK_HOME="$HOME/.agent-deck"
mkdir -p "$HOME" "$AGENT_DECK_HOME" "$WORK/proj" "$WORK/pack"
# Empty user npmrc + fresh cache: no credentials can leak into the install.
export npm_config_userconfig="$HOME/.npmrc"
: >"$npm_config_userconfig"
if [[ "${AGENT_DECK_TACK_OFFLINE:-}" == "1" ]]; then
  export npm_config_cache="${AGENT_DECK_TACK_NPM_CACHE:-$REAL_HOME/.npm}"
else
  export npm_config_cache="$WORK/npm-cache"
fi
export NO_COLOR=1
# Isolate every config override that could redirect the packed CLI away
# from the pinned temp home/store or change the listener/grant semantics
# under probe. AGENT_DECK_HOME itself is set (not unset) above;
# AGENT_DECK_VAULT_KEY is re-supplied throwaway for the start check below.
unset AGENT_DECK_ADMIN_SECRET AGENT_DECK_OWNER_BOOTSTRAP_SECRET \
  AGENT_DECK_HOST AGENT_DECK_MCP_HOST AGENT_DECK_HOSTED_MODE HOST PORT \
  AGENT_DECK_DB_PATH AGENT_DECK_USE_CWD_DB AGENT_DECK_CANARY_HOME \
  AGENT_DECK_DEV AGENT_DECK_BACKEND_URL AGENT_DECK_PORT \
  AGENT_DECK_BACKEND_PORT AGENT_DECK_MCP_PORT \
  AGENT_DECK_MCP_REQUIRE_BEARER AGENT_DECK_MCP_SKIP_ADMIN_CHECK \
  AGENT_DECK_MCP_SKIP_DECK_HEADER AGENT_DECK_PUBLIC_URL \
  AGENT_DECK_DASHBOARD_URL AGENT_DECK_DASHBOARD_ORIGIN \
  AGENT_DECK_SECRET_STORE AGENT_DECK_VAULT_KEY \
  AGENT_DECK_DECK_ID AGENT_DECK_WORKSPACE \
  XDG_CONFIG_HOME XDG_DATA_HOME XDG_STATE_HOME || true

# --- 0. Build publishable workspaces when dist is absent (CI builds first) ---
for ws in shared backend cli; do
  if [[ ! -f "$ROOT_DIR/packages/$ws/dist/index.js" && ! -f "$ROOT_DIR/packages/$ws/dist/bin.js" ]]; then
    run_bounded 240 npm --prefix "$ROOT_DIR" run build --workspace="@agent-deck/$ws" >"$WORK/build-$ws.log" 2>&1 \
      || fail "build of @agent-deck/$ws failed: $(tail -5 "$WORK/build-$ws.log")"
  fi
done
pass "publishable workspaces built (version $VERSION)"

# --- 1. Pack inventory: dry-run JSON recorded, forbidden paths rejected ---
for ws in shared backend cli; do
  dry_json="$WORK/pack/$ws.dry-run.json"
  (cd "$ROOT_DIR/packages/$ws" && run_bounded 120 npm pack --dry-run --json) >"$dry_json" 2>"$WORK/pack-$ws.log" \
    || fail "npm pack --dry-run failed for $ws: $(tail -5 "$WORK/pack-$ws.log")"
  node -e '
    const fs = require("fs");
    const files = JSON.parse(fs.readFileSync(process.argv[1], "utf8"))[0].files.map((f) => f.path);
    const forbidden = /(^|\/)(\.git|\.agent-deck|\.env($|\.)|.*\.db$|docs\/decisions\/)/;
    const bad = files.filter((f) => forbidden.test(f));
    if (bad.length) { console.error("forbidden packed paths:", bad.join(", ")); process.exit(1); }
    if (!files.includes("LICENSE")) { console.error("LICENSE missing from tarball"); process.exit(1); }
    console.log(files.length);
  ' "$dry_json" >/dev/null || fail "$ws dry-run inventory contains forbidden paths or lacks LICENSE"
  (cd "$ROOT_DIR/packages/$ws" && run_bounded 120 npm pack --pack-destination "$WORK/pack" >/dev/null 2>>"$WORK/pack-$ws.log") \
    || fail "npm pack failed for $ws: $(tail -5 "$WORK/pack-$ws.log")"
done
pass "npm pack --dry-run --json inventories clean for shared/backend/cli (LICENSE present, no private paths)"

# --- 2. Packed manifests: MIT, no install hooks, registry-only deps ---
node - "$WORK/pack" "$VERSION" <<'NODE'
const fs = require("fs");
const { execSync } = require("child_process");
const [packDir, version] = process.argv.slice(2);
const hooks = ["preinstall", "install", "postinstall"];
const allowedDeps = {
  "@agent-deck/shared": ["zod"],
  "@agent-deck/backend": ["@1password/sdk", "@agent-deck/shared", "@fastify/compress",
    "@fastify/cors", "@fastify/static", "@fastify/websocket", "@modelcontextprotocol/sdk",
    "better-sqlite3", "dotenv", "express", "fastify", "gray-matter", "openid-client",
    "use-mcp", "yaml", "zod"],
  "@agent-deck/cli": ["@agent-deck/backend", "@agent-deck/shared", "@anthropic-ai/claude-agent-sdk"],
};
let failed = false;
for (const [name, allowed] of Object.entries(allowedDeps)) {
  const tgz = `${packDir}/agent-deck-${name.split("/")[1]}-${version}.tgz`;
  const pkg = JSON.parse(execSync(`tar -xzOf ${tgz} package/package.json`, { encoding: "utf8" }));
  if (pkg.name !== name) { console.error(`${tgz}: name ${pkg.name} != ${name}`); failed = true; }
  if (pkg.version !== version) { console.error(`${name}: version ${pkg.version} != ${version}`); failed = true; }
  if (pkg.license !== "MIT") { console.error(`${name}: license ${pkg.license} != MIT`); failed = true; }
  for (const hook of hooks) {
    if (pkg.scripts?.[hook]) { console.error(`${name}: install hook ${hook} present`); failed = true; }
  }
  for (const [dep, spec] of Object.entries(pkg.dependencies ?? {})) {
    if (!allowed.includes(dep)) { console.error(`${name}: unexpected dependency ${dep}`); failed = true; }
    if (!/^[~^>=<0-9.*xX -]+$/.test(spec)) { console.error(`${name}: non-registry dep spec ${dep}@${spec}`); failed = true; }
  }
}
process.exit(failed ? 1 : 0);
NODE
pass "packed manifests are MIT, hook-free, and depend only on public registry packages"

# --- 3. Anonymous install into the clean HOME ---
SHARED_TGZ="$WORK/pack/agent-deck-shared-$VERSION.tgz"
BACKEND_TGZ="$WORK/pack/agent-deck-backend-$VERSION.tgz"
CLI_TGZ="$WORK/pack/agent-deck-cli-$VERSION.tgz"
for tgz in "$SHARED_TGZ" "$BACKEND_TGZ" "$CLI_TGZ"; do
  [[ -f "$tgz" ]] || fail "packed tarball missing: $tgz"
done

cd "$WORK/proj"
npm init -y >/dev/null 2>&1
if [[ "${AGENT_DECK_TACK_OFFLINE:-}" == "1" ]]; then
  # Offline host: unpack tarballs and link the repo's hoisted deps. This
  # proves the payload, not the registry fetch (CI covers the fetch).
  mkdir -p node_modules/@agent-deck
  tar -xzf "$SHARED_TGZ" -C node_modules/@agent-deck && mv node_modules/@agent-deck/package node_modules/@agent-deck/shared
  tar -xzf "$BACKEND_TGZ" -C node_modules/@agent-deck && mv node_modules/@agent-deck/package node_modules/@agent-deck/backend
  tar -xzf "$CLI_TGZ" -C node_modules/@agent-deck && mv node_modules/@agent-deck/package node_modules/@agent-deck/cli
  for entry in "$ROOT_DIR"/node_modules/*; do
    base="$(basename "$entry")"
    # Scopes are linked per-package below (a whole-scope symlink would
    # shadow packages that only exist nested in a workspace).
    [[ "$base" == @* || -e "node_modules/$base" ]] && continue
    ln -s "$entry" "node_modules/$base" 2>/dev/null || true
  done
  # Scoped deps the repo hoisted under a shared scope dir need per-package links.
  for scope in "$ROOT_DIR"/node_modules/@*; do
    base="$(basename "$scope")"
    [[ "$base" == "@agent-deck" ]] && continue
    mkdir -p "node_modules/$base"
    for entry in "$scope"/*; do
      ln -s "$entry" "node_modules/$base/$(basename "$entry")" 2>/dev/null || true
    done
  done
  # Workspace-nested deps (e.g. @fastify/static under packages/backend) mirror
  # npm's nesting into each unpacked package.
  for ws in shared backend cli; do
    nested="$ROOT_DIR/packages/$ws/node_modules"
    [[ -d "$nested" ]] || continue
    mkdir -p "node_modules/@agent-deck/$ws/node_modules"
    for entry in "$nested"/*; do
      base="$(basename "$entry")"
      case "$base" in
        @*)
          mkdir -p "node_modules/@agent-deck/$ws/node_modules/$base"
          for sub in "$entry"/*; do
            ln -s "$sub" "node_modules/@agent-deck/$ws/node_modules/$base/$(basename "$sub")" 2>/dev/null || true
          done ;;
        *)
          ln -s "$entry" "node_modules/@agent-deck/$ws/node_modules/$base" 2>/dev/null || true ;;
      esac
    done
  done
  # The lockfile assertion below is registry-based; offline mode synthesizes
  # the same expectation from the packed manifests instead.
  printf '{"packages":{}}\n' > package-lock.json
  mkdir -p node_modules/.bin
  ln -s ../@agent-deck/cli/dist/bin.js node_modules/.bin/agent-deck
  chmod +x node_modules/@agent-deck/cli/dist/bin.js 2>/dev/null || true
else
  echo "[tack-install] installing packed tarballs from registry.npmjs.org (bounded 480s; log kept on failure)..."
  run_bounded 480 npm install --registry=https://registry.npmjs.org --no-audit --no-fund \
    "$SHARED_TGZ" "$BACKEND_TGZ" "$CLI_TGZ" >"$WORK/npm-install.log" 2>&1 \
    || { cat "$WORK/npm-install.log" >&2; fail "anonymous npm install of packed tarballs failed"; }
fi
pass "packed tarballs installed with empty npmrc and fresh cache"

# --- 4. No private modules; no private fetches; --version works ---
installed="$(find "$WORK/proj/node_modules/@agent-deck" -maxdepth 1 -mindepth 1 -type d -exec basename {} \; | sort | tr '\n' ' ')"
[[ "$installed" == "backend cli shared " ]] \
  || fail "expected exactly the three public @agent-deck packages, found: $installed"
pass "node_modules/@agent-deck holds exactly shared, backend, cli (no private modules)"

if grep -q "_authToken\|_password\|registry.npmjs.org/:_auth" "$HOME/.npmrc" 2>/dev/null; then
  fail "credentials present in the clean npmrc"
fi

if [[ "${AGENT_DECK_TACK_OFFLINE:-}" != "1" ]]; then
  # The three @agent-deck entries resolve to the local packed tarballs under
  # test (file:…/agent-deck-*.tgz) — exempt exactly those; every other
  # resolution (all transitive deps) must be the public registry.
  node - "$WORK/proj/package-lock.json" <<'NODE' || fail "lockfile contains non-registry resolutions (private fetches)"
const fs = require("fs");
const lock = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const localTarballs = new Set([
  "node_modules/@agent-deck/shared",
  "node_modules/@agent-deck/backend",
  "node_modules/@agent-deck/cli",
]);
const bad = [];
for (const [where, entry] of Object.entries(lock.packages ?? {})) {
  const resolved = entry.resolved ?? "";
  if (!resolved) continue;
  if (localTarballs.has(where) && /^file:.*agent-deck-(shared|backend|cli)-[^/]+\.tgz$/.test(resolved)) continue;
  if (!resolved.startsWith("https://registry.npmjs.org/")) bad.push(`${where} -> ${resolved}`);
}
if (bad.length) { console.error("non-public-registry resolutions:\n" + bad.join("\n")); process.exit(1); }
NODE
  pass "every lockfile resolution is registry.npmjs.org (no private fetches)"
fi

BIN="$WORK/proj/node_modules/.bin/agent-deck"
[[ -x "$BIN" ]] || fail "agent-deck bin missing after install: $BIN"
version_out="$("$BIN" --version 2>/dev/null)" || fail "agent-deck --version exited non-zero"
[[ "$version_out" == "$VERSION" ]] || fail "agent-deck --version printed '$version_out', expected $VERSION"
pass "agent-deck --version exits 0 ($version_out)"

# --- 5. Preserved local functionality without private features ---
# setup must exit 0 — a statusline file written before a later setup
# failure must not let the gate pass a failed setup.
run_bounded 120 "$BIN" setup --client claude --no-menubar >"$WORK/setup.log" 2>&1 \
  || fail "setup --client claude exited nonzero: $(cat "$WORK/setup.log")"
SCRIPT_PATH="$HOME/.agent-deck/bin/statusline.sh"
[[ -x "$SCRIPT_PATH" ]] || fail "setup did not install executable statusline.sh"
pass "setup --client claude works in clean HOME (statusline installed)"

# A wildcard bind outside hosted mode must be refused before listen().
# Poll with a kill so a regression (server actually starts) fails fast
# instead of hanging the gate.
wildcard_log="$WORK/wildcard.log"
HOST=0.0.0.0 PORT=0 node "$WORK/proj/node_modules/@agent-deck/backend/dist/index.js" >"$wildcard_log" 2>&1 &
wildcard_pid=$!
WILDCARD_PID="$wildcard_pid"
for _ in $(seq 1 15); do
  kill -0 "$wildcard_pid" 2>/dev/null || break
  sleep 1
done
if kill -0 "$wildcard_pid" 2>/dev/null; then
  kill "$wildcard_pid" 2>/dev/null || true
  fail "backend started on a wildcard bind without hosted mode (still running after 15s)"
fi
wait "$wildcard_pid" 2>/dev/null || true
WILDCARD_PID=""
grep -q "refusing non-loopback bind" "$wildcard_log" \
  || fail "wildcard bind refusal did not name the guard (got: $(cat "$wildcard_log"))"
pass "wildcard backend bind without hosted mode is refused fail-closed"

# Start on loopback, prove /health locally, and prove the LAN address cannot reach it.
# Linux production deliberately fails closed without a usable secret store
# (there is no macOS Keychain; see docs/OAUTH_AND_HOSTING.md), so supply a
# throwaway vault key for this clean-HOME run — the documented encrypted-file
# path. That exercises a real production start on Ubuntu as well as macOS
# (where the key also keeps the gate out of the developer's real Keychain).
# The key exists only in this process env and dies with the temp HOME.
export AGENT_DECK_VAULT_KEY="$(node -e 'console.log(require("crypto").randomBytes(32).toString("base64"))')"
free_port() {
  node -e 'const n=require("net");const s=n.createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close();});'
}
BACKEND_PORT="$(free_port)"
MCP_PORT="$(free_port)"
"$BIN" start --no-open --port "$BACKEND_PORT" --mcp-port "$MCP_PORT" >"$WORK/start.log" 2>&1 &
START_PID=$!
healthy=""
for _ in $(seq 1 60); do
  if curl --silent --fail "http://127.0.0.1:$BACKEND_PORT/health" >/dev/null 2>&1; then healthy=1; break; fi
  kill -0 "$START_PID" 2>/dev/null || break
  sleep 1
done
[[ -n "$healthy" ]] || { cat "$WORK/start.log" >&2; fail "agent-deck start never became healthy on loopback"; }
pass "agent-deck start serves /health on 127.0.0.1:$BACKEND_PORT"

lan_ip="$(node -e 'const o=require("os");for(const v of Object.values(o.networkInterfaces()))for(const a of v||[])if(a.family==="IPv4"&&!a.internal){console.log(a.address);process.exit(0);}')"
if [[ -n "$lan_ip" ]]; then
  if curl --silent --fail --max-time 3 "http://$lan_ip:$BACKEND_PORT/health" >/dev/null 2>&1; then
    fail "backend reachable via LAN address $lan_ip — default listener is exposed"
  fi
  pass "backend unreachable via LAN address (loopback-only default)"
  if curl --silent --fail --max-time 3 "http://$lan_ip:$MCP_PORT/health" >/dev/null 2>&1; then
    fail "MCP reachable via LAN address $lan_ip — default listener is exposed"
  fi
  pass "MCP unreachable via LAN address (loopback-only default)"
fi

# Local MCP + per-deck grants on the packed install (NOT-1643): a real
# MCP initialize/tools exchange against the started listener, then a
# key minted for deck A only — it must bind A and be refused B at
# initialize (the NOT-1428 grant contract). The admin secret is the
# throwaway one `start` generated in this clean HOME.
node - "$BACKEND_PORT" "$MCP_PORT" "$HOME" "$WORK/proj" <<'NODE' || fail "local MCP / per-deck grant probe failed"
const fs = require("fs");
const path = require("path");
const [backendPort, mcpPort, home, proj] = process.argv.slice(2);
const MCP = `http://127.0.0.1:${mcpPort}/mcp`;
const BACKEND = `http://127.0.0.1:${backendPort}`;
const ACCEPT = "application/json, text/event-stream";
const ADMIN_HEADER = "x-agent-deck-standing-admin";
const fail = (m) => { console.error(`[tack-install] MCP probe: ${m}`); process.exit(1); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const secretCandidates = [
  process.env.AGENT_DECK_HOME && path.join(process.env.AGENT_DECK_HOME, "admin-secret"),
  path.join(home, ".agent-deck", "admin-secret"),
].filter(Boolean);
const secretPath = secretCandidates.find((p) => fs.existsSync(p));
if (!secretPath) fail(`admin-secret not found under clean HOME (looked in: ${secretCandidates.join(", ")})`);
const adminSecret = fs.readFileSync(secretPath, "utf8").trim();
if (adminSecret.length < 32) fail("generated admin-secret is unexpectedly short");

async function request(url, { method = "POST", headers = {}, body } = {}) {
  const res = await fetch(url, { method, headers: { Accept: ACCEPT, ...headers }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(10000) });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* SSE/empty bodies stay null */ }
  return { status: res.status, sessionId: res.headers.get("mcp-session-id"), json, text };
}

let rpcId = 0;
async function initialize(headers) {
  rpcId += 1;
  return request(MCP, {
    headers: { "Content-Type": "application/json", ...headers },
    body: { jsonrpc: "2.0", id: rpcId, method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "tack-install", version: "1.0.0" } } },
  });
}
async function callTool(sessionId, headers, name, args) {
  rpcId += 1;
  const r = await request(MCP, {
    headers: { "Content-Type": "application/json", "mcp-session-id": sessionId, ...headers },
    body: { jsonrpc: "2.0", id: rpcId, method: "tools/call", params: { name, arguments: args } },
  });
  if (r.status !== 200 || r.json?.error) fail(`${name}: HTTP ${r.status} ${JSON.stringify(r.json?.error ?? r.text.slice(0, 200))}`);
  const text = r.json?.result?.content?.[0]?.text;
  if (typeof text !== "string") fail(`${name}: unexpected tools/call result ${JSON.stringify(r.json).slice(0, 200)}`);
  let data; try { data = JSON.parse(text); } catch { fail(`${name}: non-JSON tool result ${text.slice(0, 200)}`); }
  return { isError: Boolean(r.json.result.isError), data };
}

(async () => {
  // MCP listener up?
  for (let i = 0; i < 60; i++) {
    try { const r = await request(`http://127.0.0.1:${mcpPort}/health`, { method: "GET" }); if (r.status === 200) break; } catch { /* retry */ }
    if (i === 59) fail("MCP /health never answered on loopback");
    await sleep(1000);
  }
  console.log("[tack-install] MCP listener serves /health on loopback");

  // Two throwaway decks via the backend API (admin bearer / standing-admin header).
  async function createDeck(name) {
    const r = await request(`${BACKEND}/api/decks`, {
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminSecret}`, [ADMIN_HEADER]: adminSecret },
      body: { name },
    });
    const id = r.json?.id ?? r.json?.data?.id ?? r.json?.deck?.id;
    if (r.status < 200 || r.status >= 300 || typeof id !== "string") {
      fail(`create deck ${name}: HTTP ${r.status} ${JSON.stringify(r.json).slice(0, 200)}`);
    }
    return id;
  }
  const alphaId = await createDeck("tack-alpha");
  const betaId = await createDeck("tack-beta");

  // Admin MCP session bound to alpha: real tools exchange.
  const adminHeaders = { [ADMIN_HEADER]: adminSecret, "x-agent-deck-workspace": proj, "x-agent-deck-deck-id": alphaId };
  const adminInit = await initialize(adminHeaders);
  if (adminInit.status !== 200 || !adminInit.sessionId) fail(`admin MCP initialize: HTTP ${adminInit.status}`);
  const ctx = await callTool(adminInit.sessionId, adminHeaders, "get_session_context", {});
  if (ctx.isError) fail(`get_session_context errored: ${JSON.stringify(ctx.data).slice(0, 300)}`);
  if (!JSON.stringify(ctx).includes("tack-alpha")) fail(`get_session_context did not bind tack-alpha: ${JSON.stringify(ctx.data).slice(0, 300)}`);
  console.log("[tack-install] MCP initialize + get_session_context binds the granted deck");

  // Mint a key for alpha only, then prove enforcement both ways.
  const issued = await callTool(adminInit.sessionId, adminHeaders, "issue_key", { label: "tack-gate", decks: ["tack-alpha"] });
  if (issued.isError || !/^adg_/.test(String(issued.data.key ?? ""))) fail(`issue_key failed: ${JSON.stringify(issued.data).slice(0, 300)}`);
  const key = String(issued.data.key);

  const denied = await initialize({ Authorization: `Bearer ${key}`, "x-agent-deck-workspace": proj, "x-agent-deck-deck-id": betaId });
  // Require the specific authorization denial (HTTP 403, no session):
  // any other non-200 (500, 404, connection-shaped error page) must not
  // pass as proof of per-deck enforcement.
  if (denied.status !== 403 || denied.sessionId) fail(`key for tack-alpha binding tack-beta: expected HTTP 403 grant denial, got HTTP ${denied.status}${denied.sessionId ? " with a session id" : ""}`);
  console.log(`[tack-install] per-deck grant enforced: alpha-only key refused tack-beta at initialize (HTTP ${denied.status})`);

  const keyHeaders = { Authorization: `Bearer ${key}`, "x-agent-deck-workspace": proj, "x-agent-deck-deck-id": alphaId };
  const keyInit = await initialize(keyHeaders);
  if (keyInit.status !== 200 || !keyInit.sessionId) fail(`key MCP initialize for tack-alpha: HTTP ${keyInit.status}`);
  const bound = await callTool(keyInit.sessionId, keyHeaders, "get_bound_deck", {});
  if (bound.isError || bound.data.id !== alphaId) fail(`get_bound_deck with alpha key: ${JSON.stringify(bound.data).slice(0, 300)}`);
  console.log("[tack-install] per-deck grant works: alpha-only key binds tack-alpha via MCP");
})().catch((e) => fail(e?.message ?? String(e)));
NODE
pass "local MCP and per-deck grants work on the packed install"

run_bounded 30 "$BIN" stop >/dev/null 2>&1 || true
kill "$START_PID" 2>/dev/null || true
# Bounded reap: if the started process ignores TERM (wedged graceful
# shutdown), escalate to KILL instead of hanging the gate — and with
# it the CI job — forever.
for _ in $(seq 1 15); do
  kill -0 "$START_PID" 2>/dev/null || break
  sleep 1
done
kill -9 "$START_PID" 2>/dev/null || true
wait "$START_PID" 2>/dev/null || true
START_PID=""
pass "PASS — anonymous Tack install works with private features absent (version $VERSION)"
