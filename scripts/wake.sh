#!/bin/bash
# The wake listener is orchestration's apps/cli (`wake.sh --help`), run under the name
# wake.sh. `wake.sh --hook` is Claude Code's and Codex's Stop hook: it starts every agent's listener.
# Its release's own path, not the live link's: deploy keeps a release while a process names it.
here=$(readlink -f "${BASH_SOURCE[0]}"); here=${here%/*}
[[ $1 == wake && $2 == --hook ]] && shift  # Codex runs it as `~/.local/bin/orch-hooks wake --hook ...`, a path it trusts
exec -a wake.sh "${WAKE_BUN:-$HOME/.local/share/mise/installs/bun/1.5.0/bin/bun}" --no-env-file --config=/dev/null "$here/../apps/cli/src/wake.ts" "$@"
