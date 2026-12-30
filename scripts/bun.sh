#!/bin/sh
# Run the checkout's tools with the same Bun as the app and watcher.
bun_dir=$HOME/.local/share/mise/installs/bun/1.5.0/bin
if [ -n "${ORCH_BUN:-}" ] && [ -x "$ORCH_BUN" ]; then
  exec "$ORCH_BUN" "$@"
fi
if [ -x "$bun_dir/bun" ]; then
  export PATH="$bun_dir:$PATH"
  exec "$bun_dir/bun" "$@"
fi
exec bun "$@"
