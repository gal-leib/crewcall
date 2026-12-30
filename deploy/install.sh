#!/usr/bin/env bash
# Installs the Board app as a systemd user service and publishes it on the tailnet for you alone.
#
#   deploy/install.sh [login]    # default: the tailnet user this machine belongs to
#
# 1. Bun from mise (the version the unit names). No mise config names it, so `mise prune` removes it: run this again.
# 2. ~/.config/orchestration/board-app.env: OWNER_LOGIN, checked against `tailscale status --json`
#    (a tailnet user who owns devices), and ALLOWED_HOSTS, this machine's Serve name. Its other settings stay.
# 3. The unit, which scripts/deploy.sh installed (run it first), enabled and (re)started.
# 4. Tailscale Serve: https://<name>:8443 → http://127.0.0.1:4180, tailnet only. Other entries stay.
set -euo pipefail

bun_version=1.5.0
port=4180
serve_port=8443
env_dir=$HOME/.config/orchestration
env_file=$env_dir/board-app.env
unit=board-app.service

mise install "bun@$bun_version"

status=$(tailscale status --json)
name=$(jq -r '.Self.DNSName | rtrimstr(".")' <<<"$status")
login=${1:-$(jq -r '.User[.Self.UserID | tostring].LoginName' <<<"$status")}
devices=$(jq -r --arg login "$login" '
  (.User | to_entries | map(select(.value.LoginName == $login)) | .[0].value.ID) as $id
  | if $id == null then empty else [.Self, .Peer[]? | select(.UserID == $id and .Tags == null) | .DNSName | rtrimstr(".")] | join(", ") end
' <<<"$status")
if [[ -z $devices ]]; then
  echo "install: '$login' owns no device on this tailnet; pass your login as the first argument" >&2
  exit 1
fi
echo "Your login: $login (devices: $devices)"
echo "Serve name: $name:$serve_port"

mkdir -p "$env_dir"
chmod 700 "$env_dir"
umask 077
touch "$env_file"
sed -i '/^OWNER_LOGIN=/d; /^ALLOWED_HOSTS=/d' "$env_file"
printf 'OWNER_LOGIN=%s\nALLOWED_HOSTS=%s:%s\n' "$login" "$name" "$serve_port" >>"$env_file"

systemctl --user enable "$unit"
systemctl --user restart "$unit"

# Only this port's entry: :443 and the others are left as they are.
current=$(tailscale serve status --json | jq -r --arg hp "$name:$serve_port" '.Web[$hp].Handlers["/"].Proxy // empty')
if [[ -n $current && $current != "http://127.0.0.1:$port" ]]; then
  echo "install: :$serve_port already serves $current; leaving it" >&2
  exit 1
fi
[[ -z $current ]] && tailscale serve --bg --https="$serve_port" "http://127.0.0.1:$port"

for _ in $(seq 30); do
  code=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port/api/today" || true)
  [[ $code == 403 ]] && break
  sleep 1
done
echo "Without your login: $code (403 expected)"
echo "Open https://$name:$serve_port/ on your devices."
