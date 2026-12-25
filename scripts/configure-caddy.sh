#!/usr/bin/env bash
# Keep Caddy's existing sites and imports outside one managed site block.
set -euo pipefail
umask 077
export LC_ALL=C

die() { printf '%s\n' "$*" >&2; exit 1; }
usage() {
  cat <<'HELP'
用法 scripts/configure-caddy.sh [--domain HOST] [--config Caddyfile]
       [--dry-run] [--no-reload] [--tls cloudflare|internal|auto | --cert CHAIN KEY]

默认读取 MYBRAIN_ORIGIN 或 deploy/mybrain.env，代理到 127.0.0.1:4317。
默认使用 Cloudflare DNS-01，Caddy 需要 dns.providers.cloudflare 模块和服务环境中的 CLOUDFLARE_API_TOKEN。
--tls internal 使用 Caddy 内部 CA，客户端需要信任其根证书。也可指定已有证书的绝对路径。
--tls auto 让 Caddy 自动申请证书，需自行确保域名验证可用。
--dry-run 只检查并显示新增站点。--no-reload 写入后由你自行重载。
HELP
}
config=/etc/caddy/Caddyfile
domain=''
tls=cloudflare
preview=0
reload=1
while (( $# )); do
  case "$1" in
    --dry-run) preview=1 ;;
    --no-reload) reload=0 ;;
    --domain) domain=${2:?请指定域名}; shift ;;
    --config) config=${2:?请指定配置文件}; shift ;;
    --tls)
      tls=${2:?请指定证书模式}
      [[ $tls == cloudflare || $tls == internal || $tls == auto ]] || die '可选的证书模式为 cloudflare、internal 和 auto。'
      shift ;;
    --cert)
      chain=${2:?请指定证书链路径}
      key=${3:?请指定私钥路径}
      for path in "$chain" "$key"; do
        [[ $path =~ ^/[a-zA-Z0-9_./-]+$ && -f $path && -r $path ]] || die '请提供可读的证书和私钥绝对路径，路径不含空格或特殊字符。'
      done
      tls=cert
      shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; exit 1 ;;
  esac
  shift
done

if [[ -z $domain ]]; then
  origin=${MYBRAIN_ORIGIN:-}
  envfile="$(dirname -- "$0")/../deploy/mybrain.env"
  if [[ -z $origin && -r $envfile ]]; then
    # Never source an application-owned file in a privileged shell.
    origin=$(sed -nE 's/^[[:space:]]*MYBRAIN_ORIGIN[[:space:]]*=[[:space:]]*//p' "$envfile")
    origin=${origin%$'\r'}
    origin=${origin%\"}; origin=${origin#\"}
    origin=${origin%\'}; origin=${origin#\'}
  fi
  [[ $origin == https://* ]] || die '请传入 --domain 或设置 MYBRAIN_ORIGIN=https://你的域名。'
  domain=${origin#https://}
  domain=${domain%/}
fi
domain=${domain,,}
label='[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?'
[[ ${#domain} -le 253 && $domain =~ ^($label\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$ ]] ||
  die '域名格式无效。请输入单个完整域名，不带协议、通配符、端口或路径。'
[[ -f $config && ! -L $config && -r $config ]] || die '请指定已存在、可读且非符号链接的 Caddyfile。'
command -v caddy >/dev/null || die '未找到 caddy。'
if [[ $tls == cloudflare ]]; then
  caddy list-modules | grep -Fx dns.providers.cloudflare >/dev/null ||
    die 'Caddy 缺少 dns.providers.cloudflare 模块，请使用带 Cloudflare DNS 插件的版本。'
fi
dir=$(dirname -- "$config")
if (( !preview )); then
  [[ -w $dir ]] || die '无权修改配置目录，请用 sudo 运行。'
  exec 9<"$dir"
  flock -n 9 || die '配置正在更新，请稍后重试。'
fi

work=$(mktemp -d)
stage=''
cleanup() {
  if [[ -n $stage ]]; then rm -f -- "$stage"; fi
  rm -rf -- "$work"
}
trap cleanup EXIT
begin='# BEGIN MYBRAIN MANAGED SITE'
end='# END MYBRAIN MANAGED SITE'
{
  printf '%s\n%s {\n' "$begin" "$domain"
  case "$tls" in
    cloudflare)
      printf '\ttls {\n'
      printf '\t\tdns cloudflare {env.CLOUDFLARE_API_TOKEN}\n'
      printf '\t\tresolvers 8.8.8.8 8.8.4.4\n'
      # Allow DNS propagation without direct access to authoritative port 53.
      printf '\t\tpropagation_delay 30s\n\t\tpropagation_timeout -1\n\t}\n'
      ;;
    internal) printf '\ttls internal\n' ;;
    cert) printf '\ttls %s %s\n' "$chain" "$key" ;;
  esac
  # Preserve Origin so MyBrain can verify it against the canonical Host.
  printf '\treverse_proxy 127.0.0.1:4317 {\n'
  printf '\t\theader_up Host %s\n' "$domain"
  printf '\t\theader_up -Tailscale-User-Login\n'
  printf '\t\tflush_interval -1\n\t}\n}\n%s\n' "$end"
} >"$work/site"
cp -- "$config" "$work/before"
awk -v begin="$begin" -v end="$end" -v site="$work/site" '
  function emit() { while ((getline line < site) > 0) print line; close(site) }
  $0 == begin { if (seen++) exit 1; block=1; emit(); next }
  $0 == end { if (!block) exit 1; block=0; next }
  !block { print }
  END { if (block) exit 1; if (!seen) { if (NR) print ""; emit() } }
' "$work/before" >"$work/after" || die '受管站点标记不完整或重复，未修改配置。'

# Validate the new site in isolation. Adapt the full file from its original
# directory for relative imports. Provisioning checks the token format, not
# account access. Only the running Caddy service should have real credentials.
preflight() (
  export XDG_CONFIG_HOME="$work" XDG_DATA_HOME="$work"
  printf -v CLOUDFLARE_API_TOKEN '%040d' 0
  export CLOUDFLARE_API_TOKEN
  caddy "$@"
)
preflight validate --adapter caddyfile --config "$work/site" >/dev/null 2>&1 ||
  die '新增站点校验失败，请检查证书和 Caddy 版本。'
(cd "$dir" && preflight adapt --config - --adapter caddyfile) <"$work/after" >/dev/null 2>&1 ||
  die '合并配置校验失败。请检查原站点、已有同名域名、导入文件及 Caddy 模块。'
if (( preview )); then
  cat "$work/site"
  exit 0
fi
if cmp -s -- "$config" "$work/after"; then
  echo '站点配置已是最新，无需修改。'
  exit 0
fi

stage=$(mktemp "$dir/.mybrain-stage.XXXXXXXX")
cp -p -- "$config" "$stage"
cat "$work/after" >"$stage"
cmp -s -- "$config" "$work/before" || die '配置已被其他程序更新，请重试。'
backup=$(mktemp "$dir/.mybrain-backup.XXXXXXXX")
cp -p -- "$config" "$backup"
printf '已备份至 %s\n' "$backup"
mv -fT -- "$stage" "$config"
stage=''
if (( reload )); then
  if ! systemctl reload caddy; then
    cmp -s -- "$config" "$work/after" || die '重载失败，配置随后发生变化，请核对上方备份。'
    stage=$(mktemp "$dir/.mybrain-restore.XXXXXXXX")
    cp -p -- "$backup" "$stage"
    mv -fT -- "$stage" "$config"
    stage=''
    die 'Caddy 重载失败，已恢复原配置文件。'
  fi
else
  echo '尚未重载 Caddy。'
fi
printf '站点 https://%s 已写入，反代至 127.0.0.1:4317。\n' "$domain"
