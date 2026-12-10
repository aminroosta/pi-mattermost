#!/usr/bin/env bash
set -euo pipefail

case "$1" in
  stack) up=(-d --build --wait --wait-timeout 300) ;;
  agents) up=(-d --wait --wait-timeout 120 agents) ;;
  *) printf 'Usage: %s {stack|agents} compose-command [args...]\n' "$0" >&2; exit 2 ;;
esac
shift
compose=("$@")

"${compose[@]}" config --format json |
  "${compose[@]}" --progress quiet run --rm --no-deps -T --entrypoint jq agents '
  .services.dind.volumes += [
    .services.agents.volumes[]?
    | select(.type == "bind" and (.target == "/workspace" or (.target | startswith("/workspace/"))))
  ]' |
  "${compose[@]}" -f - --progress quiet up "${up[@]}"
