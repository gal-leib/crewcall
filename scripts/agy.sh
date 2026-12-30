#!/bin/bash
# An Antigravity worker's pane (packages/agents' programs/antigravity.ts opens it), under agy's name, by which a launch
# and the watcher find a running agent.
here=$(readlink -f "${BASH_SOURCE[0]}"); here=${here%/*}  # the release's own path: deploy keeps one a process names
exec -a agy "${WAKE_BUN:-$HOME/.local/share/mise/installs/bun/1.5.0/bin/bun}" --no-env-file --config=/dev/null "$here/../apps/cli/src/AgyRunner.ts" "$@"
