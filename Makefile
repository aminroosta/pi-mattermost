SHELL := /bin/bash

DC := docker compose
MMCTL := $(DC) exec -T mattermost /mattermost/bin/mmctl --local --json
BOTS := $(DC) exec -T agents node /opt/pi-mattermost/bots.mjs
PLAN_BOTS := $(MMCTL) user list --all --no-stat </dev/null | $(BOTS) plan
LAUNCH := $(DC) exec -T agents /opt/pi-mattermost/launch

# Mattermost 12.1 permits local user conversion, but not local bot creation.
.PHONY: setup attach
setup:
	@$(DC) version >/dev/null 2>&1 || { echo 'Install Docker with the Compose plugin.' >&2; exit 1; }
	@set -euo pipefail; \
	accent= value= reset=; \
	if [[ -t 1 && "$${TERM:-}" != dumb && -z "$${NO_COLOR:-}" ]]; then \
	  accent=$$'\033[1;36m'; value=$$'\033[1;35m'; reset=$$'\033[0m'; \
	fi; \
	setup_cmd="$${value}make setup$$reset"; \
	printf '%bStarting Mattermost and Pi…%b\n' "$$accent" "$$reset"; \
	$(DC) --progress quiet up -d --build --wait --wait-timeout 300; \
	url="http://$$($(DC) port mattermost 8065)"; \
	plan=$$($(PLAN_BOTS)); \
	if [[ "$$plan" == needs-admin ]]; then \
	  printf '\n'; \
	  printf '%bStep %d:%b %s\n' \
	    "$$accent" 1 "$$reset" "Open Mattermost: $$value$$url$$reset" \
	    "$$accent" 2 "$$reset" "Use a placeholder email like $${value}you@example.invalid$$reset." \
	    "$$accent" 3 "$$reset" 'Choose a username and password for your local account.'; \
	  if [[ ! -t 0 || ! -t 1 ]]; then \
	    printf '%bStep 4:%b Run %s in a terminal when done.\n' "$$accent" "$$reset" "$$setup_cmd"; \
	    exit 0; \
	  fi; \
	  printf '%bStep 4:%b Press Enter here when done. ' "$$accent" "$$reset"; \
	  read -r; \
	  plan=$$($(PLAN_BOTS)); \
	  if [[ "$$plan" == needs-admin ]]; then \
	    printf 'Finish creating your Mattermost account, then run %s again.\n' "$$setup_cmd" >&2; \
	    exit 1; \
	  fi; \
	else \
	  printf '\n%bMattermost:%b %b%s%b\n' "$$accent" "$$reset" "$$value" "$$url" "$$reset"; \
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
	provider=$$($(LAUNCH) provider </dev/null); \
	if [[ -z "$$provider" ]]; then \
	  if [[ ! -t 0 || ! -t 1 ]]; then \
	    printf 'Run %s in an interactive terminal to sign in to Pi.\n' "$$setup_cmd"; \
	    exit 0; \
	  fi; \
	  printf '\n%bSign in to Pi%b\n  1. OpenAI Codex\n  2. Anthropic\n' "$$accent" "$$reset"; \
	  while [[ -z "$$provider" ]]; do \
	    read -r -p 'Choose 1 or 2: ' choice; \
	    case "$$choice" in \
	      1) provider=openai-codex ;; \
	      2) provider=anthropic ;; \
	    esac; \
	  done; \
	  if ! $(DC) exec agents pi auth login "$$provider" --no-browser; then \
	    printf 'Sign-in incomplete. Run %s to try again.\n' "$$setup_cmd" >&2; \
	    exit 1; \
	  fi; \
	fi; \
	$(LAUNCH) panes "$$provider" </dev/null; \
	printf '\n%bPi sessions are ready.%b Run %bmake attach%b to see them.\n' "$$accent" "$$reset" "$$value" "$$reset"

attach:
	@$(DC) exec -T agents tmux has-session -t '=pi-mattermost' </dev/null >/dev/null 2>&1 || { echo 'No Pi sessions running. Run make setup first.' >&2; exit 1; }
	@$(DC) exec agents tmux attach-session -t '=pi-mattermost'
