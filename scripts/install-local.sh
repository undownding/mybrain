#!/usr/bin/env bash
# A first install never replaces an existing configuration.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
root="$(pwd -P)"
[ -s dist/index.html ] || { echo '先运行 pnpm build'; exit 1; }
for entry in "$HOME/.local/opt/mybrain" "$HOME/.config/mybrain/service.env" "$HOME/.config/systemd/user/mybrain@.service"; do
  if [[ -e "$entry" || -L "$entry" ]]; then echo "保留已有安装 $entry"; exit 1; fi
done
if [[ -n "$(ss -lntH 'sport = :4317')" ]]; then echo "4317 端口被占用"; exit 1; fi
# Start on loopback. Accept the machine's private HTTPS host only with its
# owner identity injected by Tailscale Serve, plus a paired device session.
private=""
if [[ "${1:-}" == "--tailnet" ]]; then
  private="$(tailscale status --json | node -e '
    const d=JSON.parse(require("node:fs").readFileSync(0))
    const login=d.User?.[d.Self.UserID]?.LoginName
    const host=d.Self.DNSName.replace(/\.$/,"")
    if(!/^[a-z0-9.-]+\.ts\.net$/i.test(host)||!login||!/^[a-z0-9.@_+-]+$/i.test(login))process.exit(1)
    console.log("MYBRAIN_ORIGIN=https://"+host+"\nMYBRAIN_OWNER="+login)
  ')"
fi
mkdir -p "$HOME/.local/opt" "$HOME/.config/mybrain" "$HOME/.config/systemd/user"
ln -sT "$root" "$HOME/.local/opt/mybrain"
set -C
{
  echo "MYBRAIN_HOME=$root/.mybrain"
  echo "PATH=$(dirname "$(command -v node)"):$(dirname "$(command -v codex)"):/usr/local/bin:/usr/bin:/bin"
  echo "PORT=4317"
  echo "$private"
} > "$HOME/.config/mybrain/service.env"
cat deploy/mybrain@.service > "$HOME/.config/systemd/user/mybrain@.service"
systemctl --user daemon-reload
systemctl --user enable --now mybrain@main.service mybrain@worker.service
systemctl --user is-active mybrain@main mybrain@worker
