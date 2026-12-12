#!/usr/bin/env bash
set -euo pipefail
source scripts/compose.sh

plan_bots() {
  mmctl user list --all --no-stat | bots plan
}

create_account() {
  printf '\n%bStep 1:%b Open Mattermost: %b%s%b\n' "$accent" "$reset" "$value" "$url" "$reset"
  printf '%bStep 2:%b Create a local account. Choose a username and password.\n' "$accent" "$reset"
  printf '        A placeholder email like %byou@example.invalid%b works.\n' "$value" "$reset"
  printf '%bStep 3:%b Create or join a team in Mattermost.\n' "$accent" "$reset"
  if [[ ! -t 0 || ! -t 1 ]]; then
    printf '%bStep 4:%b Run %s in a terminal to continue.\n' "$accent" "$reset" "$up_cmd"
    exit 0
  fi
  printf '%bStep 4:%b Press Enter here to continue. ' "$accent" "$reset"
  read -r
}

provision_bots() {
  local name display action password
  while read -r name display action; do
    if [[ "$action" == create ]]; then
      password=$(dc exec -T agents node -e 'console.log("X1!" + require("node:crypto").randomBytes(24).toString("hex"))' </dev/null)
      mmctl user create --username "$name" --email "$name@bots.pi-mattermost.invalid" \
        --password "$password" --disable-welcome-email >/dev/null
      unset password
    fi
    if [[ "$action" != token ]]; then
      mmctl user convert --bot "$name" >/dev/null
      mmctl bot update "$name" --display-name "$display" >/dev/null
    fi
    mmctl token generate "$name" pi-mattermost | bots save "$name"
  done
}

# Keep the temporary admin credential out of the running agents container.
setup_profiles() (
  credential=$(mmctl token generate "$owner" pi-mattermost-setup --expires-in 10m)
  token_id=$(dc --progress quiet run --rm --no-deps -T agents jq -er '.[0].id' <<< "$credential")
  trap 'mmctl token revoke "$token_id" >/dev/null' EXIT
  dc --progress quiet run --rm --no-deps -T agents node /opt/pi-mattermost/bots.mjs setup "$owner" <<< "$credential"
  mmctl token revoke "$token_id" >/dev/null
  trap - EXIT
)

sign_in() {
  local missing provider provider_name
  missing=$(launch missing-auth)
  [[ -n "$missing" ]] || return 0
  if [[ ! -t 0 || ! -t 1 ]]; then
    printf 'Run %s in an interactive terminal to sign in to Pi.\n' "$up_cmd"
    exit 0
  fi
  while IFS= read -r provider <&3; do
    case "$provider" in
      openai-codex) provider_name='OpenAI Codex' ;;
      anthropic) provider_name='Anthropic' ;;
      *) provider_name="$provider" ;;
    esac
    printf '\n%bSign in to %s%b\n' "$accent" "$provider_name" "$reset"
    dc exec agents pi auth login "$provider" --no-browser ||
      fail "Sign-in didn’t finish. Run $up_cmd to try again."
  done 3<<< "$missing"
}

dc version >/dev/null 2>&1 || fail 'Install Docker with Compose, then run make up again.'
up_cmd="${value}make up$reset"
printf '%bStarting Mattermost…%b\n' "$accent" "$reset"
compose_up --build --wait-timeout 300
url="http://$(dc port mattermost 8065)"
plan=$(plan_bots)
if [[ "$plan" == needs-admin ]]; then
  create_account
  plan=$(plan_bots)
  [[ "$plan" != needs-admin ]] || fail "Create your Mattermost account first, then run $up_cmd again."
fi
if [[ -n "$plan" ]]; then provision_bots <<< "$plan"; fi

trap 'echo "Open Mattermost: $url" >&2' EXIT
select_team
join_channel town-square
setup_profiles
trap - EXIT
sign_in
launch start "$owner"

printf '\n%bAgents are ready.%b Chat in Town Square: %b%s/%s/channels/town-square%b\n' "$accent" "$reset" "$value" "$url" "$team_name" "$reset"
if ! dc exec -T agents sh -c 'test -n "${PI_MATTERMOST_TEAM_ID:-}"' </dev/null; then
  printf 'Add a project folder: %bmake add ../storefront%b\n' "$value" "$reset"
fi
printf 'To watch the agents, run %bmake attach%b.\n' "$value" "$reset"
