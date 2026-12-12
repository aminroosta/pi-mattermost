#!/usr/bin/env bash
# Shared by make up and make add. Run jq inside the stack, not on the host.
compose=("$@")
dc() { "${compose[@]}" "$@"; }
mmctl() { dc exec -T mattermost /mattermost/bin/mmctl --local --json "$@" </dev/null; }
bots() { dc exec -T agents node /opt/pi-mattermost/bots.mjs "$@"; }
launch() { dc exec -T agents /opt/pi-mattermost/launch-agents.sh "$@" </dev/null; }
jq() { dc exec -T agents jq "$@"; }
fail() { printf '%s\n' "$*" >&2; exit 1; }

accent='' value='' reset=''
if [[ -t 1 && "${TERM:-}" != dumb && -z "${NO_COLOR:-}" ]]; then
  accent=$'\033[1;36m'; value=$'\033[1;35m'; reset=$'\033[0m'
fi

# Docker resolves bind sources inside the daemon container, so it needs
# the same project paths as the agents.
compose_up() {
  dc config --format json |
    dc --progress quiet run --rm --no-deps -T --entrypoint jq agents '
    .services.dind.volumes += [
      .services.agents.volumes[]?
      | select(.type == "bind" and (.target == "/workspace" or (.target | startswith("/workspace/"))))
    ]' |
    dc -f - --progress quiet up -d --wait "$@"
}

# The team is pinned once the first project is linked.
select_team() {
  local team
  team=$(mmctl team list --no-stat | bots team "${TEAM:-}" "$@")
  IFS=$'\t' read -r team_id team_name <<< "$team"
}

join_channel() {
  local name=$1 channel_id roster bot
  owner=$(mmctl user list --all --no-stat | bots owner)
  roster=$(bots roster </dev/null)
  members=("$owner")
  while IFS=$'\t' read -r bot _; do members+=("$bot"); done <<< "$roster"

  channel_id=$(mmctl channel list "$team_id" --no-stat | jq -r --arg name "$name" '
    (first(.[]? | select(.name == $name)) // null)
    | if . == null then ""
      elif .type == "O" and .delete_at == 0 then .id
      else error("Use an active public channel for #" + $name + ".")
      end')
  mmctl team users add "$team_id" "${members[@]}" >/dev/null
  if [[ -z "$channel_id" ]]; then
    [[ "$name" != town-square ]] || fail 'Town Square is missing. Restore it in Mattermost.'
    channel_id=$(mmctl channel create --team "$team_id" --name "$name" --display-name "$name" | jq -er '.id')
  fi
  mmctl channel users add "$channel_id" "${members[@]}" >/dev/null
}
