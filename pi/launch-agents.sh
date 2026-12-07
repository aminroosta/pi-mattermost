#!/usr/bin/env bash
set -euo pipefail
umask 077

session=pi-mattermost
application=/opt/pi-mattermost

roster=$(node "$application/bots.mjs" roster)
if [[ "${1:-}" == missing-auth ]]; then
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

[[ "${1:-}" == panes ]] || exit 2
owner=${2:?Missing Mattermost owner}
mx() { mux --session "$session" "$@"; }

while IFS=$'\t' read -r name display model; do
  command=("$application/run-agent.sh" "$model" "$name" "$display" "$owner")
  if ! tmux has-session -t "=$session" 2>/dev/null; then
    mx tab new agents --cwd /workspace -- "${command[@]}" >/dev/null
    mx pane rename agents/main "$name" >/dev/null
  else
    panes=$(mx list | jq -r '.tabs[] | select(.name == "agents") | .panes[] | select(.exited == false) | .target')
    if grep -Fxq "agents/$name" <<< "$panes"; then continue; fi
    if [[ -z "$panes" ]]; then
      mx tab new agents --cwd /workspace -- "${command[@]}" >/dev/null
      mx pane rename agents/main "$name" >/dev/null
    else
      mx pane split "${panes%%$'\n'*}" --right --name "$name" --cwd /workspace -- "${command[@]}" >/dev/null
    fi
  fi
  tmux select-layout -t "$session:⚙ agents" tiled >/dev/null
done <<< "$roster"
