#!/usr/bin/env bash
set -euo pipefail

project=$1
shift
compose=("$@")
dc() { "${compose[@]}" "$@"; }
mmctl() { dc exec -T mattermost /mattermost/bin/mmctl --local --json "$@" </dev/null; }
jq() { dc exec -T agents jq "$@"; }
fail() { printf '%s\n' "$*" >&2; exit 1; }

home=$(cd -- "$HOME" && pwd -P)
folder=$(cd -- "$project" 2>/dev/null && pwd -P) || fail "Folder not found: $project"
[[ "$folder" != / && "$home/" != "$folder/"* ]] || fail 'Choose a project folder rather than your home directory or a folder that contains it.'
[[ ! -S "$folder/docker.sock" ]] || fail "Choose another folder. $folder contains a Docker socket."
name=${folder##*/}
name=${name#.}
[[ "$name" =~ ^[a-z0-9][a-z0-9_-]{1,63}$ ]] ||
  fail "Cannot use '$name' as a channel name for $folder. Use 2–64 lowercase letters, digits, dashes, or underscores, starting with a letter or digit."
[[ "$name" != town-square ]] || fail 'Choose another folder name. Mattermost reserves town-square.'
mount=/workspace/$name

dc exec -T agents tmux has-session -t '=pi-mattermost' </dev/null >/dev/null 2>&1 ||
  fail 'Start the agents with make up, then add the project again.'

# Compose accepts JSON as YAML. Keep the bind mounts and the selected team here.
override=compose.override.yaml
if [[ -f "$override" ]]; then
  current=$(<"$override")
  [[ -n "$current" ]] || fail "$override is empty. Move it aside, then run make add again."
else
  current='{"services":{"agents":{"volumes":[],"environment":{"PI_MATTERMOST_TEAM_ID":""}}}}'
fi

saved_team=$(jq -r '.services.agents.environment.PI_MATTERMOST_TEAM_ID // ""' <<< "$current")
team=$(mmctl team list --no-stat | dc exec -T agents node /opt/pi-mattermost/bots.mjs team "${TEAM:-}" "$saved_team")
IFS=$'\t' read -r team_id team_name <<< "$team"

temporary=$(mktemp .compose.projects.XXXXXX)
trap 'rm -f -- "$temporary"' EXIT
jq -e --arg team "$team_id" --arg folder "$folder" --arg target "$mount" '
  if (.services.agents.volumes | type) != "array" or
     (.services.agents.environment.PI_MATTERMOST_TEAM_ID | type) != "string"
  then error("compose.override.yaml is not a pi-mattermost project configuration. Move it aside before adding a project.")
  else . end
  | ($folder | gsub("\\$"; "$$")) as $source
  | (.services.agents.volumes | map(select(.target == $target))) as $existing
  | if any($existing[]; .source != $source) then error($target + " already points to another folder. Choose a folder with a different name.")
    elif ($existing | length) == 0 then
      .services.agents.volumes += [{type:"bind", source:$source, target:$target, bind:{create_host_path:false}}]
    else . end
  | .services.agents.environment.PI_MATTERMOST_TEAM_ID = $team
' <<< "$current" > "$temporary"
dc -f compose.yaml -f "$temporary" config --quiet

owner=$(mmctl user list --all --no-stat | dc exec -T agents node /opt/pi-mattermost/bots.mjs owner)
roster=$(dc exec -T agents node /opt/pi-mattermost/bots.mjs roster </dev/null)
members=("$owner")
while IFS=$'\t' read -r bot _; do members+=("$bot"); done <<< "$roster"

channel=$(mmctl channel list "$team_id" --no-stat | jq -c --arg name "$name" 'first(.[]? | select(.name == $name)) // empty')
if [[ -n "$channel" ]]; then
  channel_id=$(jq -er 'select(.type == "O" and .delete_at == 0) | .id' <<< "$channel") ||
    fail "Use an active public channel for #$name, or add a folder with a different name."
fi
mmctl team users add "$team_id" "${members[@]}" >/dev/null
if [[ -z "$channel" ]]; then
  channel_id=$(mmctl channel create --team "$team_id" --name "$name" --display-name "$name" | jq -er '.id')
fi
mmctl channel users add "$channel_id" "${members[@]}" >/dev/null

if ! cmp -s "$temporary" "$override"; then
  mv -- "$temporary" "$override"
  printf 'Restarting the agents to open the project folder…\n'
fi
dc --progress quiet up -d --no-deps --wait --wait-timeout 60 agents
dc exec -T agents sh -c '
  if ! mountpoint -q "$1"; then
    printf "Compose did not mount the project at %s.\n" "$1" >&2
    exit 1
  fi
  if ! { test -r "$1" && test -w "$1" && test -x "$1"; }; then
    printf "The agents (UID %s) cannot read and write %s. Fix its permissions, then run make up.\n" "$(id -u)" "$2" >&2
    exit 1
  fi
' sh "$mount" "$folder" </dev/null
dc exec -T agents /opt/pi-mattermost/launch-agents.sh panes "$owner" </dev/null

url="http://$(dc port mattermost 8065)/$team_name/channels/$name"
accent= value= reset=
if [[ -t 1 && "${TERM:-}" != dumb && -z "${NO_COLOR:-}" ]]; then
  accent=$'\033[1;36m'; value=$'\033[1;35m'; reset=$'\033[0m'
fi
printf '\n%bOpen your project channel:%b %b%s%b\n' "$accent" "$reset" "$value" "$url" "$reset"
printf 'Send: %b@%s Reply with pong.%b\n' "$value" "${members[1]}" "$reset"
