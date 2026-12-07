SHELL := /bin/bash

ifneq ($(shell test -d '$(subst ','"'"',$(HOME))/.pi/agent/extensions' && echo yes),)
# Keep Compose’s usual project override when adding the optional extensions file.
override COMPOSE_FILE := $(or $(COMPOSE_FILE),compose.yaml$(addprefix :,$(firstword $(wildcard compose.override.yaml compose.override.yml)))):pi/compose.extensions.yaml
export COMPOSE_FILE
endif

DC := docker compose
MMCTL := $(DC) exec -T mattermost /mattermost/bin/mmctl --local --json
BOTS := $(DC) exec -T agents node /opt/pi-mattermost/bots.mjs
PLAN_BOTS := $(MMCTL) user list --all --no-stat </dev/null | $(BOTS) plan
LAUNCH := $(DC) exec -T agents /opt/pi-mattermost/launch
export TEAM

# GNU Make treats the folder argument as another goal. In add mode it is data,
# even when its name matches a command such as reset.
ifeq ($(firstword $(MAKECMDGOALS)),add)
export ADD_GOALS := $(MAKECMDGOALS)
MAKEFLAGS += -s

.PHONY: add
add:
	@if [[ "$$ADD_GOALS" != 'add '* ]]; then echo 'Usage: make add ../storefront' >&2; exit 1; fi; \
	bash pi/add-project "$${ADD_GOALS#add }" $(DC)

%: ;
else
ifneq ($(filter add,$(MAKECMDGOALS)),)
$(error Run make add ../storefront on its own)
endif

.PHONY: up down attach reset
up:
	@$(DC) version >/dev/null 2>&1 || { echo 'Install Docker with Compose, then run make up again.' >&2; exit 1; }
	@set -euo pipefail; \
	accent= value= reset=; \
	if [[ -t 1 && "$${TERM:-}" != dumb && -z "$${NO_COLOR:-}" ]]; then \
	  accent=$$'\033[1;36m'; value=$$'\033[1;35m'; reset=$$'\033[0m'; \
	fi; \
	up_cmd="$${value}make up$$reset"; \
	printf '%bStarting Mattermost…%b\n' "$$accent" "$$reset"; \
	$(DC) --progress quiet up -d --build --wait --wait-timeout 300; \
	url="http://$$($(DC) port mattermost 8065)"; \
	plan=$$($(PLAN_BOTS)); \
	if [[ "$$plan" == needs-admin ]]; then \
	  printf '\n'; \
	  printf '%bStep %d:%b %s\n' \
	    "$$accent" 1 "$$reset" "Open Mattermost: $$value$$url$$reset" \
	    "$$accent" 2 "$$reset" 'Create a local account. Choose a username and password.'; \
	  printf '        A placeholder email like %byou@example.invalid%b works.\n' "$$value" "$$reset"; \
	  printf '%bStep 3:%b Create or join a team in Mattermost.\n' "$$accent" "$$reset"; \
	  if [[ ! -t 0 || ! -t 1 ]]; then \
	    printf '%bStep 4:%b Run %s in a terminal to continue.\n' "$$accent" "$$reset" "$$up_cmd"; \
	    exit 0; \
	  fi; \
	  printf '%bStep 4:%b Press Enter here to continue. ' "$$accent" "$$reset"; \
	  read -r; \
	  plan=$$($(PLAN_BOTS)); \
	  if [[ "$$plan" == needs-admin ]]; then \
	    printf 'Create your Mattermost account first, then run %s again.\n' "$$up_cmd" >&2; \
	    exit 1; \
	  fi; \
	fi; \
	if [[ -n "$$plan" ]]; then \
	  while read -r name display action; do \
	    if [[ "$$action" == create ]]; then \
	      password=$$($(DC) exec -T agents node -e 'console.log("X1!" + require("node:crypto").randomBytes(24).toString("hex"))' </dev/null); \
	      $(MMCTL) user create --username "$$name" --email "$$name@bots.pi-mattermost.invalid" \
	        --password "$$password" --disable-welcome-email </dev/null >/dev/null; \
	      unset password; \
	    fi; \
	    if [[ "$$action" != token ]]; then \
	      $(MMCTL) user convert --bot "$$name" </dev/null >/dev/null; \
	      $(MMCTL) bot update "$$name" --display-name "$$display" </dev/null >/dev/null; \
	    fi; \
	    $(MMCTL) token generate "$$name" pi-mattermost </dev/null | $(BOTS) save "$$name"; \
	  done <<< "$$plan"; \
	fi; \
	owner=$$($(MMCTL) user list --all --no-stat </dev/null | $(BOTS) owner); \
	town_square_path=$$(bash pi/setup-team "$$owner" $(DC)) || { printf 'Open Mattermost: %b%s%b\n' "$$value" "$$url" "$$reset" >&2; exit 1; }; \
	missing_auth=$$($(LAUNCH) missing-auth </dev/null); \
	if [[ -n "$$missing_auth" ]]; then \
	  if [[ ! -t 0 || ! -t 1 ]]; then \
	    printf 'Run %s in an interactive terminal to sign in to Pi.\n' "$$up_cmd"; \
	    exit 0; \
	  fi; \
	  while IFS= read -r provider <&3; do \
	    case "$$provider" in \
	      openai-codex) provider_name='OpenAI Codex' ;; \
	      anthropic) provider_name='Anthropic' ;; \
	      *) provider_name="$$provider" ;; \
	    esac; \
	    printf '\n%bSign in to %s%b\n' "$$accent" "$$provider_name" "$$reset"; \
	    if ! $(DC) exec agents pi auth login "$$provider" --no-browser; then \
	      printf 'Sign-in didn’t finish. Run %s to try again.\n' "$$up_cmd" >&2; \
	      exit 1; \
	    fi; \
	  done 3<<< "$$missing_auth"; \
	fi; \
	$(LAUNCH) panes "$$owner" </dev/null; \
	printf '\n%bAgents are ready.%b Chat in Town Square: %b%s/%s%b\n' "$$accent" "$$reset" "$$value" "$$url" "$$town_square_path" "$$reset"; \
	if ! $(DC) exec -T agents sh -c 'test -n "$${PI_MATTERMOST_TEAM_ID:-}"' </dev/null; then \
	  printf 'Add a project folder: %bmake add ../storefront%b\n' "$$value" "$$reset"; \
	fi; \
	printf 'To watch the agents, run %bmake attach%b.\n' "$$value" "$$reset"

down:
	@$(DC) --progress quiet down && echo 'Mattermost and the agents are stopped. Your data is kept.'

attach:
	@$(DC) exec -T agents tmux has-session -t '=pi-mattermost' </dev/null >/dev/null 2>&1 || { echo 'No agents are running. Start them with make up.' >&2; exit 1; }
	@$(DC) exec agents tmux attach-session -t '=pi-mattermost'

reset:
	@set -euo pipefail; \
	if [[ ! -t 0 ]]; then echo 'Run make reset in a terminal to confirm.' >&2; exit 1; fi; \
	if [[ -e compose.override.yml ]] || { [[ -e compose.override.yaml ]] && ! grep -q '"PI_MATTERMOST_TEAM_ID"[[:space:]]*:' compose.override.yaml; }; then \
	  echo 'Move your custom Compose override aside before resetting.' >&2; exit 1; \
	fi; \
	echo 'This deletes local accounts, chats, sign-ins, sessions, and project links. Your project files stay on disk.'; \
	read -r -p 'Type reset to erase local data: ' answer; \
	if [[ "$$answer" != reset ]]; then echo 'Reset cancelled.'; exit 0; fi; \
	$(DC) --progress quiet -f compose.yaml down --volumes; \
	rm -f -- compose.override.yaml; \
	echo 'Reset complete. Run make up to start again.'
endif
