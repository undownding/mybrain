# 在 Linux 主机部署 MyBrain

Web 固定监听 `127.0.0.1:4317`。同机 Caddy 可以在 HTTPS 入口接收内网访问，同机隧道客户端也可直接转发到该回环端口。Worker 使用同一个数据目录，不需要 TCP 端口。

## 1. 安装与首次启动

普通用户需要 Linux、Node.js 26、pnpm 12 和 systemd 用户管理器。要执行任务需安装 Git 和 Codex CLI，并以 Worker 的系统账号运行 `codex login` 选择 ChatGPT 登录。用 `codex login status` 核对登录方式。要通过 GitHub CLI 查 PR，服务账号需已登录 `gh`。在项目根目录准备依赖并构建。

```bash
npm install --global pm2@7.1.4
pnpm install --frozen-lockfile
pnpm build
```

仅本机访问可跳过域名文件。通过 HTTPS 域名访问时，首次创建 `deploy/mybrain.env`，将示例域名换成真实域名。不要在文件中保存证书或令牌。

```bash
test -e deploy/mybrain.env || install -m 600 deploy/mybrain.env.example deploy/mybrain.env
```

`MYBRAIN_ORIGIN` 填完整的 HTTPS 来源，例如 `https://mybrain.example.com`。可选的 `MYBRAIN_PASSKEY_RP_ID` 只填同一域名 `mybrain.example.com`，不带协议或端口。两者不匹配时 Web 服务会拒绝启动。已有部署修改后运行 `./scripts/pm2.sh restart mybrain-web`。

若从旧版双服务迁移，先确认任务空闲，检查 `~/.config/mybrain/service.env` 中的 `MYBRAIN_HOME` 指向原数据目录，`PATH` 包含 Node 和 PM2 程序目录。命令行备份和配对也需要使用该数据目录。用 `pnpm backup work` 备份，再执行 `systemctl --user disable --now mybrain@main mybrain@worker`。请勿让两个 Worker 共用一个数据库。

```bash
./scripts/install-pm2.sh
./scripts/pm2.sh ls
pnpm pair
```

安装脚本保留已有的 `~/.config/mybrain/service.env`。首次安装会创建指向当前目录的 `~/.local/opt/mybrain` 软链接，并使用 `MYBRAIN_HOME` 或项目内的 `.mybrain` 作为数据目录。服务环境中的同名变量优先于域名文件，升级时请移除冲突的旧 `MYBRAIN_ORIGIN`。切换出原先的 Tailscale 身份校验时需同步检查 `MYBRAIN_OWNER`。可选素材安装方法见[白龙副官](../README.md#白龙副官)。

Web 和 Worker 默认使用服务账号的 `~/.codex`。若平时使用自定义 Codex 目录，在 `~/.config/mybrain/service.env` 中将 `CODEX_HOME` 设为相同的绝对路径，重启用户服务。派工前请核对该账号下的 [Codex 会话与扩展配置](agent.md#授权和验收任务)。如果 MCP 依赖环境变量，请确认 Worker 进程也能读取主机 `config.toml` 中为该服务指定的变量。交互式终端中的设置未必传给用户服务。

用户服务 `mybrain-pm2.service` 运行 `pm2-runtime`，读取根目录的 [ecosystem.yaml](../ecosystem.yaml)。PM2 单独管理 `mybrain-web` 和 `mybrain-worker`，每项一个实例，异常退出 3 秒后重启。systemd 负责启动和恢复 PM2。进程目录为 `~/.local/state/mybrain/pm2`，请用项目的 PM2 脚本查看。无需额外执行 `pm2 save` 或 `pm2 startup`。

运行 `loginctl show-user "$USER" -p Linger` 查看用户服务是否可在无人登录时启动。如果需要且尚未开启，可用有权限的账号执行 `loginctl enable-linger "$USER"`，这会影响此用户的所有服务。

## 2. Caddy 和 Cloudflare DNS-01

Caddy 需已安装 [Cloudflare DNS 插件](https://github.com/caddy-dns/cloudflare)。可用 `caddy list-modules | grep -Fx dns.providers.cloudflare` 检查。由 Caddy 服务环境提供对应区域的 `CLOUDFLARE_API_TOKEN`，密钥只交给 Caddy。脚本仅向配置写入环境变量引用。

```bash
./scripts/configure-caddy.sh --dry-run
sudo ./scripts/configure-caddy.sh
```

- 预览从本机域名文件或 `--domain HOST` 取值。使用占位令牌进行离线校验，不查询账号权限，不更改站点。预览通过不表示证书已签发。
- 正式执行会备份并更新 `/etc/caddy/Caddyfile` 内的 MyBrain 站点，保留其他站点和 import。配置冲突时停止，重载命令失败时恢复原文件。可用 `--config FILE` 指定路径，或用 `--no-reload` 仅落盘。重新执行同一配置不会重复添加站点。
- Caddy 申请与续签证书时会在 DNS 服务商临时创建验证 TXT 记录。脚本本身不配置 DNS 路由、hosts 或 Tunnel。DNS-01 不要求公网访问工作台。局域网可以把站点名解析到 Caddy 主机的局域网 IP，保留公网的 `_acme-challenge` 验证记录。配置使用公共解析器，等待 30 秒后交由证书机构验证，关闭 Caddy 的本地传播预检。若 DNS 传播较慢，需调整等待时间。参阅 [DNS-01 原理](https://letsencrypt.org/docs/challenge-types/#dns-01-challenge)和 [Caddy TLS 配置](https://caddyserver.com/docs/caddyfile/directives/tls)。
- 同机 Tunnel 可选 HTTP 上游 `http://127.0.0.1:4317`，需保留外部域名的 Host 与浏览器的 HTTPS Origin。请勿将回环端口直接暴露到公网。内网经 Caddy 访问时使用 `https://你的域名`，默认端口 443。
- 设置 `MYBRAIN_PASSKEY_RP_ID` 后，只有指定的 HTTPS 入口能创建和使用 Passkey。本机登录页会提供跳转链接，原有密钥不会迁移或删除。在新域名首次登录时运行 `pnpm pair` 获取配对码，再进入「设置 → 登录与安全」登记新密钥。本机仍可用配对码登录，白龙的 ChatGPT 订阅授权仍从服务主机上的 [localhost](http://localhost:4317/#settings/connection) 发起。

## 3. 维护

如果需要在对话内确认构建、重启并查询结果，请按[白龙部署指南](self-deploy.md)启用独立发布目录。启用后，源码仓库只提供已提交代码。在 `~/.local/opt/mybrain` 下维护当前运行版本的域名文件，使用原有 `MYBRAIN_HOME`。在源码目录重新运行安装脚本会把运行链接切回源码，升级时请使用白龙部署工具。

```bash
./scripts/pm2.sh ls
journalctl --user -u mybrain-pm2.service -n 60
systemctl --user restart mybrain-pm2.service
```

修改域名、PM2 配置或代理后重启用户服务。升级前先等待现有任务结束并[备份](backup.md)，更新依赖、运行测试和构建。再次运行 `./scripts/install-pm2.sh` 可同步服务文件和重启。停用时执行 `systemctl --user disable --now mybrain-pm2.service`，数据和凭据保留。
