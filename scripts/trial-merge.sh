#!/bin/bash
here=${BASH_SOURCE[0]%/*}; [[ $here == "${BASH_SOURCE[0]}" ]] && here=.
exec "$here/bun.sh" "$here/../apps/cli/src/orch.ts" trial-merge "$@"
