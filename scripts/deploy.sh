#!/bin/bash
here=$(readlink -f "${BASH_SOURCE[0]}"); here=${here%/*}
git=$HOME/work/orchestration/.git
if [[ -f $here/../.git && $(git -C "$here" rev-parse --path-format=absolute --git-common-dir) == "$git" ]]; then
  echo "deploy: a worktree's own code never deploys: run $HOME/work/orchestration/scripts/deploy.sh" >&2; exit 3
fi
# One deploy at a time: the lock lasts as long as the process this becomes.
exec 9>"$git/deploy.lock"
flock -n 9 || { echo "deploy: another deploy is running" >&2; exit 3; }
exec "$here/bun.sh" "$here/../apps/cli/src/orch.ts" deploy "$@"
