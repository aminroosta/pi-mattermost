#!/usr/bin/env bash
set -euo pipefail
umask 077

session=pi-mattermost
application=/opt/pi-mattermost

if [[ "${1:-}" == missing-auth ]]; then
  roster=$(node "$application/bots.mjs" roster)
  declare -A checked=()
  while IFS=$'\t' read -r _ _ model; do
    provider=${model%%/*}
    [[ -z "${checked[$provider]:-}" ]] || continue
    checked[$provider]=1
    if ! pi auth check --provider "$provider" </dev/null >/dev/null 2>&1; then
      printf '%s\n' "$provider"
    fi
  done <<< "$roster"
  exit 0
fi

[[ "${1:-}" == start ]] || exit 2
owner=${2:?Missing Mattermost owner}
target="=$session:=activity"
command=(node --experimental-strip-types "$application/mattermost-router.ts" "$owner")

# Concurrent make invocations should not start a second router.
exec 9>/var/lib/pi-mattermost/launch.lock
flock 9

if ! tmux has-session -t "=$session" 2>/dev/null; then
  tmux new-session -d -s "$session" -n activity -c /workspace "${command[@]}" 9>&- \
    \; set-option -w -t "$target" remain-on-exit on
elif ! tmux has-session -t "$target" 2>/dev/null; then
  tmux new-window -d -t "=$session:" -n activity -c /workspace "${command[@]}" 9>&- \
    \; set-option -w -t "$target" remain-on-exit on
elif [[ $(tmux display-message -p -t "$target" '#{pane_dead}') == 1 ]]; then
  tmux respawn-pane -t "$target" "${command[@]}" 9>&-
fi
