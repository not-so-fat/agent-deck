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
#      writes the statusline/harness files, and `agent-deck start` serves
#      /health on loopback only (a fetch via the machine's LAN address must
#      fail), while a wildcard bind outside hosted mode is refused. The
#      start runs with a throwaway AGENT_DECK_VAULT_KEY (the documented
#      Linux encrypted-file store; production Linux fails closed without
#      a configured store by design).
#
# Exit predicate: a reviewed MIT package installs anonymously and works
# with private features absent. Publication itself is operator-owned.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
VERSION="$(node -p "require('$ROOT_DIR/package.json').version")"
REAL_HOME="$HOME"
WORK="$(mktemp -d)"
START_PID=""

cleanup() {
  if [[ -n "$START_PID" ]]; then
    kill "$START_PID" 2>/dev/null || true
  fi
  # Best-effort daemon stop inside the clean HOME before removing it.
  (export HOME="$WORK/home"; "$WORK/proj/node_modules/.bin/agent-deck" stop >/dev/null 2>&1) || true
  rm -rf "$WORK"
}
trap cleanup EXIT

fail() { echo "[tack-install] FAIL: $*" >&2; exit 1; }
pass() { echo "[tack-install] $*"; }

export HOME="$WORK/home"
mkdir -p "$HOME" "$WORK/proj" "$WORK/pack"
# Empty user npmrc + fresh cache: no credentials can leak into the install.
export npm_config_userconfig="$HOME/.npmrc"
: >"$npm_config_userconfig"
if [[ "${AGENT_DECK_TACK_OFFLINE:-}" == "1" ]]; then
  export npm_config_cache="${AGENT_DECK_TACK_NPM_CACHE:-$REAL_HOME/.npm}"
else
  export npm_config_cache="$WORK/npm-cache"
fi
export NO_COLOR=1
unset AGENT_DECK_ADMIN_SECRET AGENT_DECK_OWNER_BOOTSTRAP_SECRET \
  AGENT_DECK_HOST AGENT_DECK_MCP_HOST AGENT_DECK_HOSTED_MODE HOST || true

# --- 0. Build publishable workspaces when dist is absent (CI builds first) ---
for ws in shared backend cli; do
  [[ -f "$ROOT_DIR/packages/$ws/dist/index.js" || -f "$ROOT_DIR/packages/$ws/dist/bin.js" ]] \
    || npm --prefix "$ROOT_DIR" run build --workspace="@agent-deck/$ws" >/dev/null 2>&1 \
    || fail "build of @agent-deck/$ws failed"
done
pass "publishable workspaces built (version $VERSION)"

# --- 1. Pack inventory: dry-run JSON recorded, forbidden paths rejected ---
for ws in shared backend cli; do
  dry_json="$WORK/pack/$ws.dry-run.json"
  (cd "$ROOT_DIR/packages/$ws" && npm pack --dry-run --json) >"$dry_json" 2>/dev/null \
    || fail "npm pack --dry-run failed for $ws"
  node -e '
    const fs = require("fs");
    const files = JSON.parse(fs.readFileSync(process.argv[1], "utf8"))[0].files.map((f) => f.path);
    const forbidden = /(^|\/)(\.git|\.agent-deck|\.env($|\.)|.*\.db$|docs\/decisions\/)/;
    const bad = files.filter((f) => forbidden.test(f));
    if (bad.length) { console.error("forbidden packed paths:", bad.join(", ")); process.exit(1); }
    if (!files.includes("LICENSE")) { console.error("LICENSE missing from tarball"); process.exit(1); }
    console.log(files.length);
  ' "$dry_json" >/dev/null || fail "$ws dry-run inventory contains forbidden paths or lacks LICENSE"
  (cd "$ROOT_DIR/packages/$ws" && npm pack --pack-destination "$WORK/pack" >/dev/null 2>&1) \
    || fail "npm pack failed for $ws"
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
  npm install --registry=https://registry.npmjs.org --no-audit --no-fund \
    "$SHARED_TGZ" "$BACKEND_TGZ" "$CLI_TGZ" >/dev/null 2>&1 \
    || fail "anonymous npm install of packed tarballs failed"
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
setup_out="$("$BIN" setup --client claude --no-menubar 2>&1)" \
  || { grep -qE 'Status line|status line' <<<"$setup_out" || fail "setup --client claude failed: $setup_out"; }
SCRIPT_PATH="$HOME/.agent-deck/bin/statusline.sh"
[[ -x "$SCRIPT_PATH" ]] || fail "setup did not install executable statusline.sh"
pass "setup --client claude works in clean HOME (statusline installed)"

# A wildcard bind outside hosted mode must be refused before listen().
# Poll with a kill so a regression (server actually starts) fails fast
# instead of hanging the gate.
wildcard_log="$WORK/wildcard.log"
HOST=0.0.0.0 PORT=0 node "$WORK/proj/node_modules/@agent-deck/backend/dist/index.js" >"$wildcard_log" 2>&1 &
wildcard_pid=$!
for _ in $(seq 1 15); do
  kill -0 "$wildcard_pid" 2>/dev/null || break
  sleep 1
done
if kill -0 "$wildcard_pid" 2>/dev/null; then
  kill "$wildcard_pid" 2>/dev/null || true
  fail "backend started on a wildcard bind without hosted mode (still running after 15s)"
fi
wait "$wildcard_pid" 2>/dev/null || true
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
fi

"$BIN" stop >/dev/null 2>&1 || true
kill "$START_PID" 2>/dev/null || true
wait "$START_PID" 2>/dev/null || true
START_PID=""
pass "PASS — anonymous Tack install works with private features absent (version $VERSION)"
