#!/bin/sh
# Runs a full suite, `suite.sh COMMAND...`. On a machine with the lock file one runs at a time, its temporary files on
# disk (/tmp is small) in a folder the next run empties. Elsewhere the command just runs.
scratch=$HOME/.cache/orch-suite
lock=$scratch.lock
# `flock <lock> orch-scratch -- COMMAND`, the form agents were told to type, holds the lock already.
# Remove after 2027-01-08, when no agent briefed with it is left.
case ${TMPDIR-} in */.o.??????/t) exec "$@" ;; esac
[ -e "$lock" ] || exec "$@"
exec 9<"$lock"
flock --nonblock 9 || { echo "Waiting for the suite that holds $lock" >&2; flock 9; } || exit
# A Codex sandbox cannot write there: its suite waits its turn, and keeps its own temporary folder.
rm -rf "$scratch" && mkdir "$scratch" && export TMPDIR="$scratch"
exec "$@"
