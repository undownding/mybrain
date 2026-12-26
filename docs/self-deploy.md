# 让白龙部署本机 MyBrain

仅支持[部署指南](deployment.md)的 Linux 用户级 `mybrain-pm2.service`。需要 Node 26、pnpm 12、PM2、Git、tar、curl、which、可用的 systemd 用户管理器和 `systemd-run` 定时单元。发布目录、配置和源仓库必须由服务用户控制。构建会以该用户执行提交中的代码和依赖脚本，只确认已审查的可信提交。先等任务结束并[备份](backup.md)。数据库变更必须向旧代码兼容。

## 首次启用

以下命令仅供维护人员在目标机器的维护窗口执行。先把本功能合入正式源码仓库。在该仓库根目录用服务账号运行以下 Bash 片段。源码与运行版本分开，初始运行版本也要包含部署工具。预留至少两套依赖和构建产物的空间。

```bash
set -euo pipefail
umask 077
repo=$(pwd -P)
state="$HOME/.local/state/mybrain"
cfg="$HOME/.config/mybrain"
live="$HOME/.local/opt/mybrain"
base="$state/releases/initial"
test "$(git rev-parse --show-toplevel)" = "$repo"
git status --porcelain --untracked-files=all
test -z "$(git status --porcelain --untracked-files=all)"
mkdir -p "$cfg" "$state/releases" "$HOME/.local/opt"
ln -sT "$repo" "$cfg/self-repo"
mkdir "$base"
git archive HEAD | tar -xf - -C "$base"
(cd "$base" && pnpm install --frozen-lockfile && pnpm build)
if test -f deploy/mybrain.env; then
  install -m 600 deploy/mybrain.env "$base/deploy/mybrain.env"
fi
```

已有同名文件或链接时先核实，勿覆盖。确认 `$cfg/service.env` 的 PATH 包含上述程序，MYBRAIN_HOME 是发布目录外真实的绝对路径。旧安装必须保留原数据路径及域名设置，核对初始目录中的域名文件与当前运行版本一致。新安装没有 service.env 时，可先执行 `export MYBRAIN_HOME="$state/data"` 和 `mkdir -p "$MYBRAIN_HOME"`，由安装脚本生成配置。

- 全新安装直接执行下方安装命令。配对、域名和用户驻留参见部署指南。
- 从原 PM2 源码安装迁移时，先确认 `readlink -f "$live"` 就是上述源码根目录。在同一 Bash 会话执行下方迁移片段，保留原链接以便首次安装失败时恢复。使用旧双服务的主机先按部署指南停止旧服务。

```bash
# 仅原 PM2 源码安装需要
test -L "$live" && test "$(readlink -f "$live")" = "$repo" || exit 1
test ! -e "$live.before-self" && test ! -L "$live.before-self" || exit 1
systemctl --user stop mybrain-pm2.service
mv -T "$live" "$live.before-self"
```

安装并验证初始版本，此步骤会启动或重启服务。

```bash
(cd "$base" && ./scripts/install-pm2.sh && ./scripts/pm2.sh ls)
curl --noproxy '*' -fsS -o /dev/null http://127.0.0.1:4317/
```

## 使用与查询

使用「今日」对话，或进入绑定了该本机源码仓库的项目。其他项目不能发起部署或读取部署结果。

对白龙说「核对 MyBrain 当前分支和已验收任务，确认改动已经提交后再提议部署」。验收会保留独立工作树，部署只打包源码仓库的当前提交。白龙可用[本地仓库工具](agent.md#本地仓库工具)核对两处文件，按需提议切分支、整合任务或提交改动。明确要求提交并部署时，提交成功后自动核对源码并显示下一张卡。只有明确要求推送时才在两步之间增加推送确认。后续部署要求源码与回执中的仓库、分支和完整提交一致，且工作区干净。

展开部署卡，核对分支、完整提交、服务和中断风险，再点击「确认本机部署」。取消或仅口头同意不会排队。每次都需要新卡。工具 `rebuild_and_deploy_self` 不接受参数，不拉取、重置或清理源码。Git 忽略的本机文件不会打包，域名文件从运行版本单独复制。

首次回执只表示排队。卡片会在重连后按该回执的任务 ID 查询进度和实际 Web 发布版本，不重放部署。任务结束后可点「核对当前发布版本」，也可让白龙用 `get_self_deployment` 查询。若回执缺失或版本未知，请先核对部署记录，避免重复排队。状态保存在 `~/.local/state/mybrain/deployments.sqlite`，只记录固定阶段、时间、版本、任务标识与配置指纹，不保存构建输出和异常文本。相同时间只允许一个活动任务。

查询结果的 `revision` 是所查任务的目标提交，`webRevision` 根据当前 Web 进程的发布目录和运行链接匹配部署记录。初始版本或无法匹配时为空。源码仓库绑定唯一时，`source` 还会列出分支、提交和工作区状态。回退后这三个版本可能不同。健康检查只验证服务，功能效果需另行测试。

确认时、独立任务启动时和切换前复核版本、配置与旧服务。独立的 `mybrain-deploy-<id>.timer` 约 3 秒后启动同名用户服务。用 git archive 导出批准的提交，执行冻结锁文件安装和 pnpm build。构建失败不触碰运行链接。成功后原子替换 `~/.local/opt/mybrain` 并重启 PM2 用户服务。最多 30 轮检查本机首页 HTTP 200 和两个 PM2 进程的在线状态及实际工作目录，连续通过 3 轮才算成功。重启或检查失败会切回上一目录、重新启动并复查。工具不安装或更新 systemd 单元，单元变更需人工维护。

## 恢复

若 Web 不可用，用服务账号在主机上查看以下信息。SQLite 命令需要 sqlite3 客户端。

```bash
state="$HOME/.local/state/mybrain"
live="$HOME/.local/opt/mybrain"
sqlite3 -readonly "$state/deployments.sqlite" 'SELECT id,revision,previous,phase,active FROM deployments ORDER BY rowid DESC LIMIT 5'
systemctl --user list-units --all 'mybrain-deploy-*'
readlink -f "$live"
journalctl --user -u mybrain-pm2.service -n 60
```

独立任务能跨 Web 和 Worker 重启。主机断电、用户管理器退出或任务被强杀可能留下活动记录。先确认对应 timer 和 service 都已停止、没有构建或切换在进行。检查上一目录及备份，必要时手工恢复。把下面的 initial 换成查询结果中可信的 previous 目录名。

```bash
previous=initial
old="$state/releases/$previous"
test -s "$old/dist/index.html" && test -L "$live" || exit 1
ln -sT "$old" "$live.recovery" && mv -Tf "$live.recovery" "$live" || exit 1
systemctl --user restart mybrain-pm2.service
"$live/scripts/pm2.sh" ls
curl --noproxy '*' -fsS -o /dev/null http://127.0.0.1:4317/
```

首次迁移失败时可在核实原链接后用 `mv -Tf "$live.before-self" "$live"` 恢复，再重启原服务。代码回退不会恢复数据，遇到不兼容迁移请停止服务并按备份指南恢复。仅当旧服务已验证、独立任务确定终止且记录仍为活动时，用 sqlite3 对上述库执行以下 SQL，把占位符换成该任务 UUID。不要删除数据库或重复启动原任务。

```sql
UPDATE deployments SET active=NULL,phase='人工恢复并验证旧版本',updated=unixepoch()*1000
WHERE id='任务UUID' AND active=1;
```

发布目录不会自动清理。确认无活动任务后再人工清理失败目录，保留运行版本和上一可用版本。隔离验证可运行 `node scripts/self-deploy.test.ts`，安装依赖后再运行 `pnpm exec vitest run tests/ops-self-deploy.test.ts` 和 `pnpm build`。
