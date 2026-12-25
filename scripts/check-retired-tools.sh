#!/usr/bin/env bash
# Check all tracked text, including shipped instructions and test fixtures.
set -eu
cd "$(git rev-parse --show-toplevel)"

run_guard() {
  # $1 = extended-regex pattern, $2 = failure message, rest = pathspec excludes.
  local pattern="$1" message="$2"
  shift 2
  if git grep -nIE "$pattern" -- . "$@"; then
    echo "$message" >&2
    exit 1
  else
    local status=$?
    if [ "$status" -ne 1 ]; then exit "$status"; fi
  fi
}

run_guard '(start|get|cancel)_run|run_with_[c]redentials' \
  'Retired Deck tools belong only in the changelog and retirement note.' \
  ':!CHANGELOG.md' ':!docs/DELEGATION.md'

# NOT-1393: the per-run worker MCP listener (port 2211), its
# AGENT_DECK_MCP_WORKER_* config, the grant-only listener mode, and the
# worker-profile probe are retired. Retirement notes may name them to
# say they are gone; code, config, and fixtures must not resurrect them.
run_guard 'AGENT_DECK_MCP_WORKER_HOST|AGENT_DECK_MCP_WORKER_PORT|resolveMcpWorkerListenerConfig|MCP_WORKER_DEFAULT_PORT|McpListenerMode|worker-profile-probe' \
  'Retired worker listener config/probe belongs only in the changelog and retirement notes.' \
  ':!CHANGELOG.md' ':!docs/RESPONSIBILITY.md' ':!docs/DELEGATION.md' ':!scripts/check-retired-tools.sh'

# NOT-1441: admin elevation by approval is retired — the two MCP tools, the
# trusted-session admin approval routes, and the CLI approval auto-open are
# gone. Administration needs an admin session (the admin secret at connect).
# Only the changelog, this list, and the absence tests that assert the
# removal may name them; guidance, docs, code, and other tests must not.
run_guard 'request_admin_elevation|exit_admin_mode|request-elevation' \
  'Retired admin-elevation tools/routes belong only in the changelog, this list, and absence tests.' \
  ':!CHANGELOG.md' ':!scripts/check-retired-tools.sh' ':!packages/backend/src/mcp-tools/standing-admin.http.test.ts' ':!packages/backend/src/mcp-tools/profile.test.ts' ':!packages/backend/src/trusted-session/route-policy-registry.test.ts' ':!packages/cli/src/agent-harness.test.ts'
