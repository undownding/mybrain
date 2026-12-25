#!/usr/bin/env bash
# Install the user-level supervisor from the checkout. Existing service.env
# contains machine-specific data paths and proxy settings; never replace it.
set -euo pipefail
umask 077
cd "$(dirname -- "$0")/.."
root="$(pwd -P)"
unit=mybrain-pm2.service
link="$HOME/.local/opt/mybrain"
envfile="$HOME/.config/mybrain/service.env"
manager="$HOME/.local/state/mybrain/pm2"
die() { printf '%s\n' "$*" >&2; exit 1; }
[[ -s dist/index.html ]] || die '请先运行 pnpm build。'
for bin in node pm2 pm2-runtime systemctl curl; do
  command -v "$bin" >/dev/null || die "未找到 $bin。"
done
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 26 ? 0 : 1)' || die '需要 Node.js 26 或更新版本。'
if [[ -L $link || -e $link ]]; then
  [[ "$(realpath -- "$link")" == "$root" ]] || die "已有安装指向其他位置，已保留 $link。"
else
  mkdir -p "$HOME/.local/opt"
  ln -sT -- "$root" "$link"
fi
mkdir -p "$HOME/.config/mybrain" "$HOME/.config/systemd/user" "$manager"
if [[ ! -e $envfile ]]; then
  binpath="$(dirname "$(command -v node)")":"$(dirname "$(command -v pm2-runtime)")":"$HOME/.local/bin":/usr/local/bin:/usr/bin:/bin
  if command -v codex >/dev/null; then binpath="$(dirname "$(command -v codex)"):$binpath"; fi
  (set -C; printf 'MYBRAIN_HOME="%s"\nPATH="%s"\n' "${MYBRAIN_HOME:-$root/.mybrain}" "$binpath" > "$envfile")
fi

# Parse as data, never source a shell script. Use the service PATH, rather
# than assuming an interactive nvm initialization will happen at boot.
node --input-type=module - "$envfile" <<'JS'
import {readFileSync} from 'node:fs'
import {parseEnv} from 'node:util'
import {execFileSync} from 'node:child_process'
const cfg=parseEnv(readFileSync(process.argv[2],'utf8'))
if (!cfg.MYBRAIN_HOME?.startsWith('/') || !cfg.PATH) throw Error('请核对 service.env 中的 MYBRAIN_HOME 和 PATH')
if (cfg.PM2_HOME) throw Error('请勿在 service.env 中覆盖专用 PM2_HOME')
const env={PATH:cfg.PATH}
execFileSync('node',['-e','process.exit(parseInt(process.versions.node)>=26?0:1)'],{env})
execFileSync('which',['pm2-runtime'],{env,stdio:'ignore'})
JS
for old in mybrain@main.service mybrain@worker.service; do
  if systemctl --user is-active --quiet "$old" || systemctl --user is-enabled --quiet "$old" 2>/dev/null; then
    die "旧服务 $old 仍在运行或已启用。请先停用旧服务。"
  fi
done
install -m 600 "deploy/$unit" "$HOME/.config/systemd/user/$unit"
systemctl --user daemon-reload
systemctl --user enable "$unit"
systemctl --user restart "$unit"
for attempt in {1..25}; do
  if [[ -S $manager/rpc.sock ]] && curl --noproxy '*' -fsS --max-time 1 -o /dev/null http://127.0.0.1:4317/ 2>/dev/null &&
     PM2_HOME="$manager" pm2 jlist | node -e '
       const apps=JSON.parse(require("node:fs").readFileSync(0))
       const ready=["mybrain-web","mybrain-worker"].every(name=>apps.filter(a=>a.name===name&&a.pid>0&&a.pm2_env.status==="online").length===1)
       process.exit(ready?0:1)'
  then
    echo 'MyBrain Web 和 Worker 已在 PM2 下运行。http://localhost:4317/'
    exit 0
  fi
  sleep 1
done
die "启动未完成，请查看 journalctl --user -u $unit -n 60"
