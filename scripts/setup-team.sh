#!/usr/bin/env bash
set -euo pipefail

owner=$1
shift
compose=("$@")
dc() { "${compose[@]}" "$@"; }
mmctl() { dc exec -T mattermost /mattermost/bin/mmctl --local --json "$@" </dev/null; }
bots() { dc exec -T agents node /opt/pi-mattermost/bots.mjs "$@"; }
jq() { dc exec -T agents jq "$@"; }

team=$(mmctl team list --no-stat | bots team "${TEAM:-}")
IFS=$'\t' read -r team_id team_name <<< "$team"
roster=$(bots roster </dev/null)
members=("$owner")
while IFS=$'\t' read -r bot _; do members+=("$bot"); done <<< "$roster"

town_square_id=$(mmctl channel list "$team_id" --no-stat |
  jq -er '.[] | select(.name == "town-square" and .type == "O" and .delete_at == 0) | .id')
mmctl team users add "$team_id" "${members[@]}" >/dev/null
mmctl channel users add "$town_square_id" "${members[@]}" >/dev/null

# Setup updates bot profiles and opens DMs as the local admin, without giving agents that credential.
credential=$(mmctl token generate "$owner" pi-mattermost-setup --expires-in 10m)
token_id=$(dc --progress quiet run --rm --no-deps -T agents jq -er '.[0].id' <<< "$credential")
trap 'mmctl token revoke "$token_id" >/dev/null' EXIT
printf '%s\n' "$credential" |
  dc --progress quiet run --rm --no-deps -T agents node --experimental-strip-types /opt/pi-mattermost/bots.mjs setup "$owner"
mmctl token revoke "$token_id" >/dev/null
trap - EXIT

printf '%s/channels/town-square\n' "$team_name"
