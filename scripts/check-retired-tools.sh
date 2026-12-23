#!/usr/bin/env bash
# Check all tracked text, including shipped instructions and test fixtures.
set -eu
cd "$(git rev-parse --show-toplevel)"
if git grep -nIE '(start|get|cancel)_run|run_with_[c]redentials' -- . ':!CHANGELOG.md' ':!docs/DELEGATION.md'; then
  echo 'Retired Deck tools belong only in the changelog and retirement note.' >&2
  exit 1
else
  status=$?
  if [ "$status" -ne 1 ]; then exit "$status"; fi
fi
