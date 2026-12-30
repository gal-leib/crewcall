#!/bin/bash
# The Board steps a lead runs from its shell, each done whole as BOARD_PROFILE (apps/cli lead.ts, `lead.sh --help`).
#   lead.sh note FILE | note --show        lead.sh join [CHANNEL...]   (a lead made by hand)
#   lead.sh land TASK [--answer "THE DIRECTOR'S WORDS"] [--seen ID]   (after their go: trial, merge, deploy, complete; rerun after a failure)
#   lead.sh land TASK --undoable "WHAT A REVERT DOES" --reviewed OWNER/REPO#N=HEAD [--seen ID]   (on their standing go, no card: STANDING_GO=on)
here=$(readlink -f "${BASH_SOURCE[0]}"); here=${here%/*}  # the release's own path: deploy keeps one a process names
exec "${LEAD_BUN:-$HOME/.local/share/mise/installs/bun/1.5.0/bin/bun}" "$here/../apps/cli/src/lead.ts" "$@"
