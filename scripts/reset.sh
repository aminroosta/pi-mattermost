#!/usr/bin/env bash
set -euo pipefail

if [[ ! -t 0 ]]; then echo 'Run make reset in a terminal to confirm.' >&2; exit 1; fi
if [[ -e compose.override.yml ]] || { [[ -e compose.override.yaml ]] && ! grep -q '"PI_MATTERMOST_TEAM_ID"[[:space:]]*:' compose.override.yaml; }; then
  echo 'Move your custom Compose override aside before resetting.' >&2; exit 1
fi
echo 'This deletes local accounts, chats, sign-ins, sessions, project links, and nested Docker data. Your project files stay on disk.'
read -r -p 'Type reset to erase local data: ' answer
if [[ "$answer" != reset ]]; then echo 'Reset cancelled.'; exit 0; fi
"$@" --progress quiet -f compose.yaml down --volumes
rm -f -- compose.override.yaml
echo 'Reset complete. Run make up to start again.'
