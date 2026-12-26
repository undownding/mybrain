import { useState } from 'react'
import { GitBranch, Wrench } from 'lucide-react'
import type { RepairPolicy, Repo } from '../server/contracts'
import { useUI } from './common'
import { api } from './ui'
import './repairs.css'

type Recipe = RepairPolicy['recipe']
type Setup = { branch: string; supported: Recipe[]; recipes: Record<Recipe, string[]> }
const modes = { off: '已关闭', observe: '仅观察', auto: '自主修复' }
function Repository({ repo, policy }: { repo: Repo; policy?: RepairPolicy }) {
  const { save, notify, data } = useUI()
  const [busy, work] = useState(false)
  const [info, show] = useState<Setup>()
  const [mode, choose] = useState<keyof typeof modes>(policy?.mode ?? 'observe')
  const [branch, base] = useState(policy?.branch ?? '')
  const [commands, select] = useState<string[]>(policy?.commands ?? [])
  const [recipe, tool] = useState<Recipe>(policy?.recipe ?? 'pnpm')
  const [download, permit] = useState(policy?.download ?? false)
  const { id: repoId, projectId } = repo
  const active = data.repairs.filter(
    (a) => a.repoId === repoId && ['queued', 'running', 'approval'].includes(a.status),
  )
  const dirty =
    !policy ||
    policy.mode !== mode ||
    policy.recipe !== recipe ||
    policy.branch !== branch ||
    policy.download !== download ||
    commands.join() !== policy.commands.join()
  async function inspect(recheck = false) {
    work(true)
    try {
      const result = await api<Setup>('/repairs/setup', {
        projectId,
        repoId,
        branch: recheck ? branch.trim() : policy?.branch,
      })
      show(result)
      base(result.branch)
      const preferred = recheck ? recipe : policy?.recipe
      const next =
        preferred && result.supported.includes(preferred) ? preferred : (result.supported[0] ?? 'pnpm')
      tool(next)
      const current = recheck ? commands : policy?.commands
      select(result.recipes[next].filter((cmd, i) => !i || current?.includes(cmd)))
      if (!recheck) {
        choose(policy?.mode ?? 'observe')
        permit(policy?.download ?? false)
      }
    } catch (err) {
      notify((err as Error).message)
    } finally {
      work(false)
    }
  }
  async function update(off = false) {
    if (
      active.length &&
      !confirm(
        '更改授权会停止这个仓库中 ' +
          active.length +
          ' 条排队或执行中的修复。保留已创建的临时分支。继续吗？',
      )
    )
      return
    work(true)
    try {
      const ok = await save(
        '/repairs/policy',
        {
          repoId,
          projectId,
          generation: policy?.generation ?? null,
          ...(off ? { mode: 'off' } : { mode, branch, recipe, commands, download }),
        },
        off
          ? '已关闭仓库自主修复'
          : mode === 'observe'
            ? '仅记录候选，不执行修复'
            : '已授权新报告的明确缺陷',
      )
      if (ok) show(undefined)
    } finally {
      work(false)
    }
  }
  return (
    <article className="repairRepo">
      <div className="heading">
        <strong>
          <GitBranch size={16} /> {repo.slug || repo.path.split('/').at(-1)}
        </strong>
        <span className={policy ? 'state ' + (policy.mode === 'auto' ? 'done' : '') : 'state'}>
          {modes[policy?.mode ?? 'off']}
        </span>
      </div>
      <small>{repo.path}</small>
      {policy && (
        <p>
          {policy.branch} · {policy.commands.join('、')} ·{' '}
          {policy.download ? '可补齐公开依赖' : '仅本机缓存'}
        </p>
      )}
      {!info && (
        <div className="followupActions">
          <button type="button" disabled={busy} className="btn" onClick={() => inspect()}>
            {policy ? '修改配置' : '配置仓库'}
          </button>
          {policy && (
            <button type="button" disabled={busy} className="textBtn danger" onClick={() => update(true)}>
              关闭授权
            </button>
          )}
        </div>
      )}
      {info && (
        <form
          className="repairForm"
          onSubmit={(e) => {
            e.preventDefault()
            void update()
          }}
        >
          <div className="repairFields">
            <label>
              工作方式
              <select
                className="field"
                value={mode}
                onChange={(e) => choose(e.target.value as RepairPolicy['mode'])}
              >
                <option value="observe">仅观察</option>
                <option value="auto">自主修复</option>
              </select>
            </label>
            <label>
              本地基准分支
              <input
                className="field"
                required
                maxLength={200}
                value={branch}
                onChange={(e) => base(e.target.value)}
              />
            </label>
            <label>
              工具链
              <select
                className="field"
                value={recipe}
                onChange={(e) => {
                  const next = e.target.value as Recipe
                  tool(next)
                  select([info.recipes[next][0]])
                }}
              >
                {Object.keys(info.recipes).map((key) => (
                  <option key={key} value={key}>
                    {key}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {branch !== info.branch ? (
            <button
              className="textBtn"
              type="button"
              disabled={busy || !branch.trim()}
              onClick={() => inspect(true)}
            >
              核对分支和测试入口
            </button>
          ) : (
            !info.supported.includes(recipe) && (
              <small className="danger">
                当前分支根目录缺少所选工具的清单、测试入口或锁文件。请选择其他分支或工具。
              </small>
            )
          )}
          <fieldset>
            <legend>验证命令</legend>
            {info.recipes[recipe].map((cmd, i) => (
              <label key={cmd}>
                <input
                  type="checkbox"
                  disabled={!i}
                  checked={commands.includes(cmd)}
                  onChange={(e) =>
                    select(e.target.checked ? [...commands, cmd] : commands.filter((c) => c !== cmd))
                  }
                />
                <code>{cmd}</code> {!i && <small>必选</small>}
              </label>
            ))}
          </fieldset>
          <label className="repairDownload">
            <input type="checkbox" checked={download} onChange={(e) => permit(e.target.checked)} />
            本机缓存不足时，可从 npm 或 crates.io 补齐锁文件中的公开依赖
          </label>
          <div className="followupStatus">
            {mode === 'observe'
              ? '只在执行记录中展示新候选，不启动 Codex，不创建分支。'
              : '授权白龙使用本机 Codex 登录、模型、Skills 和 MCP，在单独工作树中修改代码并本地提交。审批规则与手动任务相同。仅对可信仓库开启。'}
            <small>更改配置后，旧任务保留现场。新授权只适用于之后的报告。</small>
          </div>
          <div className="followupActions">
            <button
              className="btn primary"
              disabled={
                busy ||
                !dirty ||
                !branch.trim() ||
                branch !== info.branch ||
                !info.supported.includes(recipe)
              }
            >
              {mode === 'auto' ? '授权自主修复' : '保存仅观察'}
            </button>
            <button className="textBtn" type="button" onClick={() => show(undefined)} disabled={busy}>
              取消
            </button>
          </div>
        </form>
      )}
    </article>
  )
}

export function RepairSettings({ projectId, enabled }: { projectId: string; enabled: boolean }) {
  const { data } = useUI()
  const repos = data.repos.filter((r) => r.projectId === projectId && r.path)
  return (
    <section className="panel pad followupSettings">
      <div className="heading">
        <h2>
          <Wrench size={18} />
          自主修复
        </h2>
        <a className="textBtn" href="#runs">
          执行记录
        </a>
      </div>
      <p>
        收到明确的故障报告后，白龙先复现，再在本地临时分支修复。验证通过后带着变更和测试结果回到对话，等你验收。整合需要另行确认。
      </p>
      <small>每仓库每天 2 次，全局 4 次。每轮最多 45 分钟，手动任务优先。优先复用本机工具和缓存。</small>
      {!enabled ? (
        <div className="followupStatus">先开启本项目主动发现，再为仓库单独授权。</div>
      ) : !repos.length ? (
        <div className="followupStatus">请先给项目绑定本地 Git 仓库。</div>
      ) : (
        repos.map((repo) => {
          const policy = data.repairPolicies.find((p) => p.repoId === repo.id)
          return <Repository key={repo.id + (policy?.generation ?? '')} repo={repo} policy={policy} />
        })
      )}
    </section>
  )
}
