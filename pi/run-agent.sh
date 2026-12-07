#!/usr/bin/env bash
set -euo pipefail
umask 077

model=$1
member=$2
export MATTERMOST_DISPLAY_NAME=$3
export MATTERMOST_RESET_USER=$4
export MATTERMOST_MEMBER=$member
state="/var/lib/pi-mattermost/state/$member.json"

# Restart only when Mattermost requested it. An ordinary quit still exits.
while true; do
  status=0
  pi --model "$model" --models "${model%%/*}/*" --name "$MATTERMOST_DISPLAY_NAME" \
    -e /opt/pi-mattermost/mattermost-extension.ts --mattermost "$member" || status=$?
  jq -e '.restart == true' "$state" >/dev/null 2>&1 || exit "$status"
  jq 'del(.restart)' "$state" > "$state.tmp"
  mv "$state.tmp" "$state"
done
