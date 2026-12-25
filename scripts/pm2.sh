#!/usr/bin/env bash
# Never start a second daemon while the supervisor is stopped.
set -euo pipefail
export PM2_HOME="$HOME/.local/state/mybrain/pm2"
if [[ ! -S "$PM2_HOME/rpc.sock" ]] || ! systemctl --user is-active --quiet mybrain-pm2.service; then
  echo '请先启动 mybrain-pm2.service。' >&2
  exit 1
fi
exec pm2 "$@"
