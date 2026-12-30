#!/usr/bin/env bash
set -euo pipefail
source "$HATCH_HOOK_RUNTIME"

state_dir="${MUSE_DISCORD_STATE_DIR:-$HOME/hooks/state/discord-bot}"
poll_script="${MUSE_DISCORD_POLL_SCRIPT:-$HOME/hooks/scripts/discord-poll.ts}"
mkdir -p "$state_dir"

set +e
output="$(MUSE_DISCORD_STATE_DIR="$state_dir" bun run "$poll_script" 2>"$state_dir/poll.stderr")"
status=$?
set -e

if [[ $status -ne 0 ]]; then
  log "discord poll failed" "{\"status\":$status}"
  silent "discord poll failed" "{\"status\":$status}"
  exit 0
fi

if [[ -s "$state_dir/poll.stderr" ]]; then
  log "discord poll reported errors" '{}'
fi

if [[ -n "$output" ]]; then
  wake "discord trigger detected" "$output"
else
  silent "no discord trigger" '{}'
fi
