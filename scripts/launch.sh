#!/bin/bash
# Starts a Board lead or worker (Claude, Codex or Antigravity) in its own Rex tab, or resumes or closes one: orchestration's apps/cli
# launch.ts (`launch.sh --help`).
here=$(readlink -f "${BASH_SOURCE[0]}"); here=${here%/*}  # the release's own path: deploy keeps one a process names
bun=${LAUNCH_BUN:-$HOME/.local/share/mise/installs/bun/1.5.0/bin/bun}; [[ -x $bun ]] || bun=$(command -v bun)
exec "$bun" "$here/../apps/cli/src/launch.ts" "$@"
