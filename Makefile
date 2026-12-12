SHELL := /bin/bash

DC := docker compose
export TEAM

# GNU Make treats the folder argument as another goal. In add mode it is data,
# even when its name matches a command such as reset.
ifeq ($(firstword $(MAKECMDGOALS)),add)
export ADD_GOALS := $(MAKECMDGOALS)
MAKEFLAGS += -s

.PHONY: add
add:
	@if [[ "$$ADD_GOALS" != 'add '* ]]; then echo 'Usage: make add ../storefront' >&2; exit 1; fi; \
	bash scripts/add-project.sh "$${ADD_GOALS#add }" $(DC)

%: ;
else
ifneq ($(filter add,$(MAKECMDGOALS)),)
$(error Run make add ../storefront on its own)
endif

.PHONY: up down attach reset
up:
	@bash scripts/up.sh $(DC)

down:
	@$(DC) --progress quiet down && echo 'Mattermost and the agents are stopped. Your data is kept.'

attach:
	@$(DC) exec -T agents tmux has-session -t '=pi-mattermost:=activity' </dev/null >/dev/null 2>&1 || { echo 'No agents are running. Start them with make up.' >&2; exit 1; }
	@$(DC) exec agents tmux attach-session -f read-only -t '=pi-mattermost:=activity'

reset:
	@bash scripts/reset.sh $(DC)
endif
