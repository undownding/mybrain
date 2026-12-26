# ChatGPT 订阅与 Codex 执行

## 首次连接

在运行 MyBrain 的电脑上用浏览器打开[设置 → 连接与权限](http://localhost:4317/#settings/connection)。白龙对话和 AI 夜间整理在所有分组共用一次 ChatGPT 订阅授权。Codex 派工使用[本机 Codex 登录](#授权和验收任务)。Passkey 仅用来登录 MyBrain。

1. 点击「Continue with ChatGPT」，在 OpenAI 页面选择账号并同意授权。
2. 浏览器自动返回工作台。工作台验证身份和权限、保存本机凭据后才显示「已连接 ChatGPT」。请勿分享授权链接或回调地址。
3. 若授权取消、失败或超时，回到同一入口重试。连接页会提示失败步骤。遇到 403 请先检查服务进程的出站网络与代理，浏览器能打开登录页并不代表服务能交换令牌或获取公钥。

服务可通过 `MYBRAIN_HTTPS_PROXY` 为 ChatGPT 登录、模型请求和 Codex 配置代理，也会读取标准 HTTPS 代理环境变量和 `NO_PROXY`。若使用本机用户服务，Web 和 Worker 从 `~/.config/mybrain/service.env` 读取配置。使用可信的代理，避免把认证信息写入代码或日志。

白龙的模型字段留空会使用该账号模型列表中的第一个可见模型。列出模型只能验证目录访问，发送一次对话才能确认实际模型权限。登录后，模型将收到当前项目的相关记忆、对话和近期活动。使用仓库工具时还可能收到选中仓库中的代码片段。请先确认工作数据可以发送到所选工作区。

- 使用 [Sign in with ChatGPT](https://developers.openai.com/siwc/token-sharing-open-source/sign-in) 动态注册和 PKCE，浏览器回调到相同端口的 `http://127.0.0.1:<端口>/auth/callback`。待授权请求五分钟内有效，同一时刻只接受最新一次。一次性凭据仅供发起授权的浏览器会话在原地址完成校验。验证签名、颁发者、客户端、nonce 和授权范围后保存凭据。
- 工作台仅保存一个当前注册。凭据存放在 `work/credentials/siwc.json`，文件权限为 0600。不要共享、提交或导出凭据。应用使用 SQLite 锁串行刷新令牌。
- 在「连接与权限」点击「断开连接」并确认，撤销白龙的可续订会话并移除本地令牌。断开后仍可在事项中派工、继续和验收 Codex 任务。注册标识会保留以便再次授权。如远程撤销失败，请到 ChatGPT 设置断开授权。
- 订阅适用性和额度由 OpenAI 决定。连接不会导入 ChatGPT 历史。订阅额度耗尽或不可用时白龙的模型请求停止，不会切换到 API Key。付费图片服务独立配置。
- 按[预览限制](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations)逐轮发送上下文，使用流式响应并禁用服务端会话存储。一次对话可先查询项目、再核查 PR，带着工具结果继续回答。界面展示思考状态、工具用途、耗时和回执。Dream 没有对话工具权限。

## 对话工具

在「今日」跨项目安排工作，在项目对话里处理当前项目。直接说想办的事就好。比如「查移动端登录超时的原始备忘，看看绑定仓库的 PR #11 是否相关」。白龙会根据语义选择工具。后续可以说「把这个 PR 关联到原事项」，在卡片上核对项目和事项后确认。普通中文提问、否定或举例不会因为包含某个关键词就触发本机写入。

下表列出 `mybrain` 下的工具，用户无需输入函数名。左侧操作可直接查询，右侧操作会在当前对话显示卡片。设置、项目、任务和资料都有独立的权限检查。

| 场景                                              | 查询或核查                                                  | 需要在对话里确认                                            |
| ------------------------------------------------- | ----------------------------------------------------------- | ----------------------------------------------------------- |
| 项目和分组                                        | `list_projects`                                             | `create_project`、`update_project`、`group_projects`        |
| 仓库和自动发现                                    | `discover_projects`                                         | `import_projects`、`bind_repo`、`unbind_repo`               |
| [本地仓库工具](#本地仓库工具)                     | `list_files`、`read_file`、`bash`                           | `write_file`、`switch_branch`、`commit_changes`             |
| 事项、看板和晨报建议                              | `list_issues`、`list_suggestions`                           | `create_issue`、`update_issue`、`dismiss_suggestion`        |
| 记忆和来源                                        | `search_memories`、`get_memory`                             | `update_memory`、`forget_memory`、`manual_dream`            |
| 进度和 GitHub 证据                                | `review_work`、`list_pulls`、`get_pull_request`、`sync_prs` | 更改关联 PR 使用 `update_issue`                             |
| 单次提醒                                          | `list_reminders`                                            | `create_reminder`、`reschedule_reminder`、`cancel_reminder` |
| 已分享附件                                        | `list_attachments`、`read_attachment`                       | 附件随任务转交时核对 `dispatch_task` 的资料清单             |
| Codex 派工、审批和验收                            | `list_runs`、`get_run`                                      | `dispatch_task`、`run_action`                               |
| [本机 MyBrain 部署](self-deploy.md)               | `get_self_deployment`                                       | `rebuild_and_deploy_self`                                   |
| [设置与版本](extensions.md#设置和撤销)            | `get_settings`                                              | `update_settings`、`review_settings`、`revert_settings`     |
| [Skills 和 MCP](extensions.md#添加-skills-和-mcp) | `list_extensions`、`read_skill`                             | `update_access`、`call_mcp`                                 |
| [相簿和生图](extensions.md#图片与费用)            | `list_album`                                                | `save_image`、`generate_image`、`delete_image`              |

创建项目、发现和导入仓库、跨项目分组及全局 Dream 请在今日对话进行。更改晨报、时区等基本设置会影响整个工作台。项目对话中只能调整本项目的 Skill 和 MCP 授权。

白龙可以查阅事项正文和清单、提议修改或勾选待办。事项附件始终留在本机，不属于已分享的聊天附件。部署工具只在今日和绑定了本机 MyBrain 源码的项目内使用。每次部署均须单独点击确认。

### 本地仓库工具

只绑定可信、允许把源码发给 ChatGPT 的 Git 仓库。白龙通过项目的仓库 ID 定位本地根目录。检查 Codex 工作树时还要提供同仓库的任务 ID。目录、源码片段和命令输出可直接进入模型上下文，修改预览和提交差异会保存在对话卡片中。工具过滤隐藏路径、常见敏感文件名、疑似凭据、链接和二进制内容。过滤无法识别所有秘密。

- 「帮我核对部署分支，查一下折叠按钮写在哪个文件里。」白龙能列目录、分页读文件，单个 UTF-8 文件最多 512 KiB。单独查询 `git status -sb`、`git branch -avv`、`git log --oneline`、`git rev-parse HEAD`、`git worktree list` 或 `git diff --stat` 时，服务会直接检查真实仓库，返回精简结果。仓库配置外部 Git 过滤器时会停止。
- 其他 Bash 命令（如 `grep -n 'aria-expanded' web/pages.tsx | head`）在只读文本快照内执行，没有网络、主机凭据、Git 元数据和项目依赖。Linux 主机需要可用的用户命名空间、`/usr/bin/bwrap` 和 `/usr/bin/prlimit`。沙箱不可用时会报错。快照最多 5000 个候选文件、32 MiB，命令限时 4 秒，标准输出和错误各限 8 KiB。文件可能被略过，输出也可能截断。
- 「把分支切回 main。」确认后只切换到已存在的本地分支。工作区有改动、目标提交发生变化或会覆盖被忽略的文件时停止。白龙还可在已有目录中新建文件，或精确替换一处原文。写入前会再次检查分支、版本和文件内容。
- 「把已验收的 Banner 改动和测试整合进当前分支。」确认卡列出目标分支、提交说明和所选文件的完整差异。任务必须保留验收时的差异，且与干净的目标分支基于同一提交。确认后保留任务树，快进目标分支。普通本机改动也可直接提议提交。每次限 30 个新增或修改的文本文件、20000 字符差异，暂存区需为空。以 MyBrain 身份在本机提交，禁用 Git 钩子，不推送。部署前需另行核对并确认。

### 直接记录和确认

- 对话里提到明确进展、决策、交接或要求记录时，`save_memo` 必须引用用户原文。当前项目明确，或今日的当前消息唯一指向某个项目时，可把原文摘录直接写入并显示回执。改写原话需要确认。事实和已完成进度只需长期记忆，需跟进的备忘还会进入收件箱。无法确定目标时请核对项目。引用上一条用户消息保存时需要确认卡。`set_mood` 只切换白龙表情。
- 想直接在本机记录问题时，点亮输入框旁的「存为备忘」，或使用 `/memo 内容`。本条直接走本地备忘流程，写入长期记忆和收件箱，原图及文件仅保存在本机。今日归属不清时先选择项目。下一条恢复普通对话。今日还支持单独发送 `/dream` 执行一次本地整理，或 `/reset` 开始新的上下文。
- 看到「待确认」时，展开内容核对目标、权限、材料、时间和费用，再点「确认执行」或「取消」。模型不能提交这个点击。卡片仅对原对话生效，24 小时后过期，重置上下文也会让未处理的旧卡失效。同一卡片重复点击不会重复执行。目标或状态已变时，请刷新后重新查询。
- 已发起的操作不会因为重置、关闭页面或模型后续回复失败而撤销。若连接中断，先查看卡片回执、执行记录、相簿或服务方账单，再决定是否重新请求。

### 数据与权限边界

- 普通在线对话把文本、[近期上下文](../README.md#今日对话)和本次工具查询结果发给 ChatGPT。今日可以按需查跨项目资料。项目对话限制在当前项目。备忘原话、执行日志摘录、diff、授权 Skill 指令、已保存的 Codex 进度和 PR 摘要都可能通过查询进入模型上下文。同一对话的短期对象引用、操作状态和回执摘录用于后续追问。
- 手动本机备忘保存时不请求模型。其**文字**成为项目记录，后续可经项目历史、记忆检索、今日简报或已启用的 AI 夜间整理传给模型。附件有单独的分享开关，默认关闭。已分享的可读附件可在本轮和同一上下文的后续轮次中使用。今日备忘转存项目的附件副本保持本机专用。
- Git 活动检查读取本地仓库。实时 PR 查询与同步会访问 GitHub，`sync_prs` 会更新本地快照和建议。工作台不会由此修改远程 PR。单次提醒由 Worker 发布到今日，已订阅的设备可收到通用推送。详见[证据和提醒](evidence.md)。
- 账号授权、Passkey、设备订阅、API 密钥和服务启动配置需要本人在浏览器设置或主机上管理。对话会检查正文、文件名和提取的文字中常见的凭据格式，也会拦截部分敏感工具结果。检查范围有限，图片和无法解析的内容尤其需要自行核对。请勿把秘密粘贴到对话、附件或工具参数里。

## 授权和验收任务

本机需安装 Git 和支持命名权限配置的 Codex CLI，Worker 的 PATH 能找到两者。验证用版本为 Codex 0.180.0。Linux 需要允许 Codex 创建 bubblewrap 沙箱。仅绑定自己信任的本地仓库根目录，推送前请审查工作区中可能包含的敏感文件。

用运行 Worker 的系统账号执行 `codex login status`，确认已通过 ChatGPT 登录。如有必要，运行 `codex login` 并选择 ChatGPT。Worker 启动本机 [Codex App Server](https://developers.openai.com/codex/app-server/) 并检查登录方式。Codex 自行管理登录凭据，使用内置 `openai` 提供方和本机模型配置。任务不读取工作台的订阅令牌或模型设置。未登录或仅配置了 API Key 时，任务会停止并提示登录。确认该账号可以接收任务内容及仓库代码后再派工。

Worker 每次启动或继续任务时，都会从服务 PATH 的绝对目录解析 `codex`，给沙箱单独授予实际可执行文件的只读权限。Node 同目录下的单文件版 `pnpm` 也可用于任务，主机的依赖目录和包缓存不会随之共享。Linux 会先用任务权限运行 `git rev-parse --verify HEAD^{commit}` 自检，失败时不会把任务发送给模型。若出现 `bwrap: execvp …/codex`，请确认服务 PATH 中的 `codex` 指向原生程序或其符号链接。修复后在「执行记录」打开原任务并点击「继续执行」。无需开放整个用户目录或关闭沙箱。

Worker 使用服务账号的 [`CODEX_HOME`](https://developers.openai.com/codex/config-advanced/#config-and-state-locations)，默认是该账号的 `~/.codex`。Codex 按自身规则加载主机上的 Skills 和 MCP。工作台的[项目授权](extensions.md#添加-skills-和-mcp)只供白龙对话使用。

任务的登录方式限制和沙箱配置只对本次进程生效，Worker 不覆盖主机上的 `config.toml`。执行期间禁用 Codex 的 hooks 和 `notify` 命令。沙箱允许只读访问主机上已启用的技能目录。确认派工前请检查主机上的扩展，尤其是能以服务账号权限运行程序或访问外部系统的 MCP 服务。命令沙箱的联网限制不约束这些服务。

1. 项目绑定本地 Git 仓库后，在事项中点击「交给 Codex」，或在已连接的白龙对话中输入「让 Codex 修复……并运行测试」，核对目标、仓库、原事项、验收条件和共享资料后确认。优先复用已有事项。需要新建时，卡片会说明。任务可引用已允许分享的文档摘录和去元数据的 WebP 预览。
2. Worker 从指定基线创建独立的 detached worktree。默认使用首次执行时的本地 HEAD，主仓库中未提交的修改不会进入任务。继续执行会重用工作树。首次继续使用旧版订阅授权的任务时，Codex 会从原会话历史创建新会话。工作台会保存新的会话 ID，后续继续时复用该 ID。原会话保留。
3. 工作台通过标准输入输出与本机 Codex 通信。命令在独立环境和临时目录中运行，默认禁止联网。工作台拒绝无沙箱提权，允许你审批本轮沙箱联网和简单的 MCP 确认请求。需要复杂表单或浏览器跳转的 MCP 请求会被拒绝。每轮最长 45 分钟。
4. 在「执行记录」中查看会话 ID、执行日志、待审批请求和任务结果。工作台只记录部分事件，Codex 自己管理会话历史。继续前请核对工作树，避免在工作台和其他 Codex 客户端同时继续同一会话。
5. 「接受」保存工作树并标记任务已完成，不自动提交或合并。Diff 最多展示 512 KiB。可以在任务详情里的工作树路径运行下面的命令手动整合。放弃将删除该任务的工作树和未提交的修改，不影响原始仓库。

```sh
cd /path/from/run/detail
git status --short
git diff
git switch -c mybrain/reviewed-change
git add --patch
# 按需单独添加新文件，审核暂存结果，再提交
git diff --cached
git commit
```

### 在桌面端查找任务会话

在 Codex 桌面端选择 Worker 所在的主机，使用与 Worker 相同的系统账号、ChatGPT 账号和 `CODEX_HOME`，打开原仓库对应的项目。新派工会话以「MyBrain · 任务标题」命名。侧栏同步可能有延迟，也可以搜索 `MyBrain ·` 或任务标题。继续执行会保留你在桌面端修改的标题。

Worker 按原仓库的完整路径匹配 Codex 的 `project/list`，仅在匹配到唯一项目且会话尚未归属时设置项目。SSH 远程项目可能只在桌面端登记，此时桌面端可根据主机和会话目录识别项目。会话目录指向原仓库，每轮执行环境和工作区根目录仍指向任务的独立工作树。请从 MyBrain 继续执行，直接在桌面端发消息会使用桌面端的执行设置。

在 MyBrain 的「执行记录」打开任务，展开「任务目标与执行环境」，可复制会话 ID 或点击「在 Codex 打开」。[会话链接](https://learn.chatgpt.com/docs/app/commands)会唤起当前设备上的桌面应用。若设备未安装桌面应用，或链接无法定位远程主机，请在对应主机的会话列表中搜索。任务审批和验收仍在 MyBrain 中进行，执行期间请勿在桌面端同时给同一会话发送消息。

使用独立 Codex 目录的早期任务，其会话文件保留在 MyBrain 数据目录的 `work/codex/<任务 ID>/` 下。升级后首次继续某个旧任务时，Worker 按需复制该会话到主机的 Codex 目录，保留原文件。未继续的任务不会批量迁移。

### 指定任务基线和对照

可以说「以 PR #42 为基线，对比同仓库远端的 feature/login 分支，移植登录修复」。在事项的「交给 Codex」里也能展开「指定 Git 基线和对照」，将任务基线填为 `pr/42`，只读对照填为 `origin/feature/login`。两栏都支持本地分支、完整提交号和 `HEAD`。对话工具用 `baseRef` 和 `compareRef` 传递这些选择。核对确认卡上的引用和完整提交号，尤其留意哪个版本会成为修改起点。

- `pr/编号` 和 `origin/分支名` 通过服务账号已登录的 `gh` 访问 GitHub，要求本地 origin 与绑定的 GitHub 仓库一致。预览只查引用，确认后 Worker 复核提交号，按需把缺少的 Git 对象取回本地。不会改写原仓库的分支、标签或 `FETCH_HEAD`。备用 PR 查询令牌不能用于取回提交。
- 任务沙箱每轮只读挂载本次基线及可选对照的 Git 快照。可运行 `git status`、`git diff` 及 `git diff --name-only HEAD mybrain-compare`。对照含受限文件时请按源码路径查看差异。快照保留提交信息和路径名，排除 `.env*` 等受限文件内容、其他提交的对象及宿主 Git 配置。仓库中已提交的其他内容仍可能进入模型上下文。
- 指定的引用缺失或已变化会停止派工。若 Codex 明确报告任务受阻或没有最终答复，事项会标为「已阻塞」，保留已有工作树与变更供检查。可以在执行记录里「调整任务基线或对照」，或让白龙用 `run_action` 继续并重新指定引用。只有干净且处于分离 HEAD 的任务树能切换基线，包含被忽略文件时也会停止。直接继续会沿用已准备好的提交，不追随分支的新版本。

## 验证

`MYBRAIN_TEST_BASH=1 pnpm test` 会实际启动 bubblewrap，在临时仓库验证筛选、只读保护、管道、超时和输出限制。普通测试会检查沙箱不可用时停止执行。

`pnpm exec vitest run tests/agent.test.ts tests/chat-safety.test.ts tests/ops-*.test.ts` 使用临时仓库、模拟身份和隔离数据库。`pnpm e2e` 还会在浏览器中模拟授权拒绝、重试、跨回环域名返回和断开连接，并检查任务会话 ID 和工作树的实时显示。额外运行 `MYBRAIN_TEST_CODEX=1 pnpm exec vitest run tests/agent.test.ts`，会在临时 `CODEX_HOME` 启动真实 Codex CLI，连接本机模拟 Responses 和 MCP 服务。测试覆盖本机模拟登录、主机技能读取、工具加载、首次执行、旧订阅会话迁移和后续继续执行，检查沙箱命令无法读取模拟令牌和工作树外的私有文件。两组测试均不使用个人账户或真实额度。
