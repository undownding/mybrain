import { useEffect, useRef, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import {
  ArrowRight,
  BookOpen,
  Check,
  FolderPlus,
  ListPlus,
  MessageCircle,
  SquareTerminal,
  Trash2,
} from 'lucide-react'
import type { Run, RunEvent, TaskGit } from '../server/contracts'
import { Chat } from './pages'
import { IssueEditor } from './IssueEditor'
import { MessageAttachments } from './ChatAttachments'
import { useUI, go, Modal, date, colors, runStates, Empty, issueKeywords } from './common'
import type { Popup } from './common'
import { api, url } from './ui'

function GitFields({ resume = false }: { resume?: boolean }) {
  return (
    <details>
      <summary>{resume ? '调整任务基线或对照' : '指定 Git 基线和对照（可选）'}</summary>
      <div className="form">
        <label>
          任务基线
          <input
            className="field"
            name="baseRef"
            maxLength={200}
            placeholder={resume ? '留空保留任务基线' : '留空使用首次执行时的 HEAD'}
          />
        </label>
        <label>
          只读对照
          <input
            className="field"
            name="compareRef"
            maxLength={200}
            placeholder={resume ? '留空保留已有对照' : '例如 origin/feature'}
          />
        </label>
        <small>
          可填本地分支、完整提交号、pr/编号或 origin/分支名。后两种通过 gh 核验
          GitHub，确认后按需获取提交，不切换主仓库分支。
          {resume && '更换基线需要干净的任务工作树。'}
        </small>
      </div>
    </details>
  )
}
function gitSelection(values: FormData) {
  return {
    baseRef: String(values.get('baseRef') || '').trim() || undefined,
    compareRef: String(values.get('compareRef') || '').trim() || undefined,
  }
}

export function Popups({ popup, toast }: { popup: Popup; toast: string }) {
  const { data, open, notify, save, refresh } = useUI()
  const { type, id } = popup
  const issue = data.issues.find((i) => i.id === id)
  const memory = data.memories.find((i) => i.id === id)
  const [pid, choose] = useState(
    issue?.projectId || memory?.projectId || popup.pid || data.projects[0]?.id || '',
  )
  const target = data.projects.find((p) => p.id === pid)
  const edit = data.projects.find((p) => p.id === id)
  const [category, group] = useState(edit?.groupName ?? '工作')
  const groups = [...new Set(['工作', '个人', ...data.projects.map((p) => p.groupName).filter(Boolean)])]
  const [color, pick] = useState(edit?.color || colors[data.projects.length % colors.length])
  const repos = data.repos.filter((r) => r.projectId === pid && r.path)
  const [q, query] = useState('')
  const [busy, setBusy] = useState(false)
  const close = () => open(null)
  const message = data.messages.find((m) => m.id === (issue?.sourceId || memory?.sourceId))
  const chooseProject = (
    <label>
      项目
      <select
        className="field"
        name="projectId"
        value={pid}
        onChange={(e) => choose(e.target.value)}
        disabled={!!id}
      >
        {data.projects.map((p) => (
          <option key={p.id} value={p.id}>
            {p.name}
          </option>
        ))}
      </select>
    </label>
  )
  const ok = (label: string) => (
    <div className="formActions">
      <button type="button" className="btn" onClick={close}>
        取消
      </button>
      <button type="submit" className="btn primary" disabled={busy}>
        {label}
      </button>
    </div>
  )
  const launch = (type: Popup['type']) => open({ type, pid })
  const relevant = data.runs.filter((r) => r.issueId === id)
  const evidence = data.suggestions.find((s) => s.issueId === id)
  function wrap(title: string, node: ReactNode, wide = false) {
    return (
      <Modal title={title} onClose={close} wide={wide}>
        {node}
        {toast && (
          <div className="toast" role="status">
            {toast}
          </div>
        )}
      </Modal>
    )
  }
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const field = (key: string) => String(values.get(key) || '').trim()
    const values = new FormData(e.currentTarget)
    setBusy(true)
    try {
      if (type === 'project') {
        const p = await api<{ id: string }>('/projects', {
          id,
          name: field('name'),
          description: field('description'),
          groupName: field('groupName'),
          color,
        })
        await refresh()
        close()
        go('projects/' + p.id)
        notify(id ? '项目已更新' : '项目已创建')
      } else if (type === 'dispatch') {
        if (field('goal').length > 10000) throw Error('任务目标过长，请删减至 10000 字以内。')
        const run = await api<{ id: string }>('/runs', {
          issueId: id,
          repoId: field('repoId'),
          ...gitSelection(values),
          goal: field('goal'),
          acceptance: field('acceptance'),
        })
        await refresh()
        open({ type: 'run', id: run.id })
      } else {
        if (type === 'repo')
          await api('/repos', {
            projectId: pid,
            slug: field('slug')
              .replace(/^https:\/\/github.com\//, '')
              .replace(/\.git$|\/$/, ''),
            path: field('path'),
          })
        if (type === 'memory')
          await api('/memories', {
            id,
            projectId: pid,
            kind: memory?.kind ?? field('kind'),
            text: field('text'),
            pinned: values.has('pinned'),
          })
        await refresh()
        close()
        notify('已保存')
      }
    } catch (e) {
      notify((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  if (type === 'new')
    return wrap(
      '新建',
      <div className="menuItems">
        {(
          [
            ['project', '项目', FolderPlus],
            ['issue', '事项', ListPlus],
            ['quick', '项目对话', MessageCircle],
            ['memory', '长期记忆', BookOpen],
          ] as const
        ).map(([t, label, Icon]) => (
          <button key={t} disabled={!target && t !== 'project'} onClick={() => launch(t)}>
            <Icon />
            {label}
            <ArrowRight />
          </button>
        ))}
      </div>,
    )
  if (type === 'project')
    return wrap(
      id ? '编辑项目' : '新建项目',
      <form onSubmit={submit} className="form">
        <label>
          项目名称
          <input
            className="field"
            name="name"
            placeholder="输入项目名称"
            autoFocus
            defaultValue={edit?.name}
            maxLength={100}
            required
          />
        </label>
        <label>
          项目简介
          <textarea
            name="description"
            className="field"
            placeholder="这个项目希望达成什么目标？"
            defaultValue={edit?.description}
          />
        </label>
        <label>
          项目分组
          <input
            name="groupName"
            className="field"
            list="project-groups"
            maxLength={100}
            placeholder="工作、个人或自定义分组"
            value={category}
            onChange={(event) => group(event.target.value)}
          />
          <datalist id="project-groups">
            {groups.map((name) => (
              <option key={name} value={name} />
            ))}
          </datalist>
        </label>
        <div className="categoryChoices">
          {groups.slice(0, 6).map((name) => (
            <button type="button" key={name} aria-pressed={name === category} onClick={() => group(name)}>
              {name}
            </button>
          ))}
        </div>
        <div className="colors">
          {colors.map((v, n) => (
            <button
              className="icon"
              key={v}
              type="button"
              style={{ background: v }}
              aria-label={'颜色 ' + (n + 1)}
              onClick={() => pick(v)}
            >
              {color === v && <Check />}
            </button>
          ))}
        </div>
        {ok(id ? '保存' : '创建项目')}
      </form>,
    )
  if (type === 'quick' && target)
    return wrap(
      target.name,
      <Chat
        key={pid}
        p={target}
        initial={popup.query}
        initialFiles={popup.files}
        memo={popup.action === 'memo'}
        memoDraft={popup.memoDraft}
      />,
      true,
    )
  if (type === 'repo')
    return wrap(
      '绑定仓库',
      <form className="form" onSubmit={submit}>
        {chooseProject}
        <label>
          GitHub 仓库
          <input name="slug" className="field" placeholder="owner/repo" />
        </label>
        <label>
          本地 Git 根目录
          <input name="path" className="field" placeholder="/home/me/projects/example" />
        </label>
        <p className="muted">
          至少填写一项。GitHub 用于只读核查，本地路径用于在确认派工后创建独立工作树。仅绑定你信任的仓库。
        </p>
        {ok('绑定仓库')}
      </form>,
    )
  if (type === 'dispatch' && issue)
    return wrap(
      '拟定 Codex 任务',
      !repos.length ? (
        <div className="form">
          <p>请先为此项目绑定本地 Git 仓库。</p>
          <button className="btn primary" onClick={() => launch('repo')}>
            绑定仓库
          </button>
        </div>
      ) : (
        <form className="form" onSubmit={submit}>
          <label>
            执行仓库
            <select className="field" name="repoId">
              {repos.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.path}
                </option>
              ))}
            </select>
          </label>
          <GitFields />
          <label>
            任务目标
            <textarea
              name="goal"
              className="field"
              defaultValue={[
                issue.title,
                issue.body,
                issue.todos?.map((t) => (t.done ? '- [x] ' : '- [ ] ') + t.title).join('\n'),
              ]
                .filter(Boolean)
                .join('\n\n')}
              required
            />
          </label>
          {!!issue.attachments?.length && <small>事项附件仅保存在本机，不会随任务发送。</small>}
          <label>
            验收标准
            <textarea
              name="acceptance"
              className="field"
              defaultValue="完成目标并运行相关测试，报告验证结果和剩余风险。"
              required
            />
          </label>
          {ok('预览任务')}
        </form>
      ),
    )
  if (type === 'issue' || type === 'memory') {
    if (!target)
      return wrap(
        '先创建项目',
        <button className="btn primary" onClick={() => launch('project')}>
          新建项目
        </button>,
      )
    const source = message && (
      <div className="evidence">
        来源 · {date(message.createdAt, true)}
        {message.text && <p>{message.text}</p>}
        <MessageAttachments files={message.attachments} />
      </div>
    )
    if (type === 'issue')
      return wrap(
        id ? '事项详情' : '添加事项',
        <IssueEditor issue={issue} project={chooseProject} projectId={pid}>
          {evidence && (
            <div className="evidence">
              <b>{evidence.detail}</b>
              <p>{evidence.evidence}</p>
              <button
                className="textBtn"
                type="button"
                onClick={async () => {
                  if (await save('/suggestions/dismiss', { id: evidence.id }, '已忽略此建议')) close()
                }}
              >
                忽略此建议
              </button>
            </div>
          )}
          {relevant.map((r) => (
            <button
              className="btn"
              type="button"
              key={r.id}
              onClick={() => open({ type: 'run', id: r.id })}
            >
              <SquareTerminal size={16} />
              Codex · {runStates[r.status]}
              <ArrowRight size={15} />
            </button>
          ))}
          {issue && (
            <div className="toolbar">
              <button type="button" className="btn" onClick={() => open({ type: 'dispatch', id })}>
                交给 Codex
              </button>
              <button
                type="button"
                className="btn"
                onClick={async () => {
                  if (
                    await save(
                      '/issues/update',
                      { id, snoozeUntil: issue.snoozeUntil ? null : Date.now() + 86400000 },
                      '已更新提醒',
                    )
                  )
                    close()
                }}
              >
                {issue.snoozeUntil ? '恢复提醒' : '暂缓一天'}
              </button>
            </div>
          )}

          {source}
        </IssueEditor>,
        true,
      )
    return wrap(
      id ? '记忆详情' : '新增记忆',
      <form className="form memoryEditor" onSubmit={submit}>
        <label>
          记忆内容
          <textarea
            className="field"
            name="text"
            rows={7}
            maxLength={10000}
            defaultValue={memory?.text}
            required
          />
        </label>
        <div className="fields">
          {chooseProject}
          <label>
            类型
            <select className="field" name="kind" defaultValue={memory?.kind || 'note'} disabled={!!id}>
              <option value="note">笔记</option>
              <option value="fact">事实</option>
              <option value="decision">决策</option>
              {memory?.kind === 'summary' && <option value="summary">摘要</option>}
            </select>
          </label>
        </div>
        <label className="checkbox">
          <input name="pinned" type="checkbox" defaultChecked={!!memory?.pinned} />
          置顶并优先检索
        </label>
        {memory && (
          <button
            type="button"
            className="textBtn danger"
            onClick={async () => {
              if (
                confirm(
                  '遗忘后会移除该记忆、相关原话、未派工的关联事项和衍生摘要。已有执行记录保留。确定遗忘？',
                ) &&
                (await save('/memories/forget', { id }, '已遗忘'))
              )
                close()
            }}
          >
            <Trash2 />
            遗忘这条记忆
          </button>
        )}

        {source}
        {ok(id ? '保存' : '添加')}
      </form>,
      true,
    )
  }
  if (type === 'run' && id) return wrap('Codex 任务', <RunModal id={id} />, true)
  if (type === 'notices')
    return wrap(
      '待确认与提醒',
      <>
        {data.runs
          .filter((r) => ['approval', 'review', 'proposed'].includes(r.status))
          .map((r) => (
            <button className="entry" key={r.id} onClick={() => open({ type: 'run', id: r.id })}>
              <b>{runStates[r.status]}</b>
              {r.goal}
            </button>
          ))}
        {data.suggestions.map((s) => (
          <button className="entry" key={s.id} onClick={() => open({ type: 'issue', id: s.issueId! })}>
            <div>
              <b>{s.title}</b>
              <p>{s.detail}</p>
            </div>
          </button>
        ))}
        {!data.suggestions.length &&
          !data.runs.some((r) => ['approval', 'review', 'proposed'].includes(r.status)) && (
            <Empty>暂时没有新提醒</Empty>
          )}
      </>,
    )
  const results: { name: string; terms?: string; group: string; click: () => void }[] = [
    ...data.projects.map((p) => ({
      name: p.name,
      group: '项目',
      click: () => {
        close()
        go('projects/' + p.id)
      },
    })),
    ...data.issues.map((i) => ({
      name: i.title,
      terms: issueKeywords(i),
      group: '事项',
      click: () => open({ type: 'issue', id: i.id }),
    })),
    ...data.memories.map((m) => ({
      name: m.text,
      group: '记忆',
      click: () => open({ type: 'memory', id: m.id }),
    })),
    ...data.messages.map((m) => ({
      name: m.text,
      group: '对话',
      click: () => open({ type: 'quick', pid: m.projectId }),
    })),
  ]
  const matches = results
    .filter((r) => (r.terms ?? r.name).toLowerCase().includes(q.trim().toLowerCase()))
    .slice(0, 30)
  return wrap(
    '搜索工作台',
    <>
      <input
        autoFocus
        className="field"
        placeholder="搜索项目、事项、记忆和对话"
        value={q}
        onChange={(e) => query(e.target.value)}
      />
      {matches.map((r, i) => (
        <button key={i} className="entry" onClick={r.click}>
          <small>{r.group}</small>
          <span className="grow truncate">{r.name}</span>
          <ArrowRight size={14} />
        </button>
      ))}
      {!matches.length && <Empty>未找到匹配记录</Empty>}
    </>,
  )
}

type Approval = { id: string; description: string }
type Detail = { run: Run; events: RunEvent[]; approval: Approval | null; git?: TaskGit }
function RunModal({ id }: { id: string }) {
  const selection = useRef<HTMLFormElement>(null)
  const { data, refresh, notify, express, open } = useUI()
  const [result, set] = useState<Detail>(),
    [busy, work] = useState(false),
    [followup, type] = useState('')
  async function load() {
    set(await api<Detail>('/runs/' + id))
  }
  useEffect(() => {
    void load().catch((e) => notify(e.message))
  }, [id])
  const status = result?.run.status
  useEffect(() => {
    if (!status || !['queued', 'running', 'approval'].includes(status)) return
    const events = new EventSource(url('/runs/' + id + '/events'))
    events.onmessage = (e) => {
      const v = JSON.parse(e.data) as { status: string; events: RunEvent[]; approval: Approval | null }
      if (v.status !== status) {
        void load()
        void refresh()
        return
      }
      set(
        (old) =>
          old && {
            ...old,
            approval: v.approval,
            events: [...old.events, ...v.events.filter((x) => x.id > (old.events.at(-1)?.id || 0))],
          },
      )
    }
    return () => events.close()
  }, [status, id])
  if (!result) return <Empty>正在加载任务…</Empty>
  const { run, events, approval } = result,
    repo = data.repos.find((r) => r.id === run.repoId)
  async function act(action: string) {
    if (action === 'discard' && !confirm('确定放弃？该任务工作树及其中尚未提交的修改将会被删除。')) return
    work(true)
    try {
      const refs =
        action === 'continue' && selection.current
          ? gitSelection(new FormData(selection.current))
          : undefined
      let digest: string | undefined
      if (refs?.baseRef || refs?.compareRef) {
        const preview = await api<{ detail: string; digest: string }>('/runs/git-preview', { id, ...refs })
        if (!confirm(preview.detail + '\n\n确认按以上提交继续执行？')) return
        digest = preview.digest
      }
      await api('/runs/action', { id, action, approvalId: approval?.id, followup, ...refs, digest })
      await Promise.all([load(), refresh()])
      type('')
      if (action === 'accept') express('celebrate')
    } catch (e) {
      notify((e as Error).message)
    } finally {
      work(false)
    }
  }
  const btn = (action: string, label: string, primary = false) => (
    <button className={'btn' + (primary ? ' primary' : '')} disabled={busy} onClick={() => act(action)}>
      {label}
    </button>
  )
  return (
    <div className="form runModal">
      <h3>{run.goal}</h3>
      <p>
        {runStates[run.status]} · {repo?.path}
      </p>
      <p>验收标准 · {run.acceptance}</p>
      {result.git ? (
        <div className="evidence">
          <p>
            基线 · {result.git.baseRef} · {result.git.baseSha}
          </p>
          {result.git.compareRef && (
            <p>
              只读对照 · {result.git.compareRef} · {result.git.compareSha}
            </p>
          )}
          {result.git.switchFrom && <p>执行时将从 {result.git.switchFrom} 切换干净的任务工作树。</p>}
          {run.status === 'proposed' && (
            <small>远端引用由工作台核验，确认后按需获取提交对象。沙箱不继承登录凭据。</small>
          )}
        </div>
      ) : (
        run.status === 'proposed' && <p>基线 · 首次执行时的本地 HEAD</p>
      )}
      {run.status === 'proposed' && (
        <>
          <div className="evidence">
            执行会使用 ChatGPT 订阅，在独立工作树中读写和测试。默认禁止命令联网，不会自动合并或推送。
            <p>
              技能 {data.settings.skills.filter((s) => s.enabled && s.projectId === run.projectId).length}{' '}
              个 · MCP{' '}
              {data.settings.mcp
                .filter((s) => s.enabled && s.projectId === run.projectId)
                .map((m) => m.name)
                .join('、') || '未启用'}
            </p>
          </div>
          {!data.connected && (
            <a className="textBtn" href="#settings" onClick={() => open(null)}>
              请先连接 ChatGPT 订阅
              <ArrowRight />
            </a>
          )}
        </>
      )}
      {run.worktree && <code>{run.worktree}</code>}
      {events.length > 0 && (
        <details open={['running', 'approval'].includes(run.status)}>
          <summary>执行日志 · {events.length}</summary>
          <pre>{events.map((e) => e.kind + '  ' + e.text).join('\n')}</pre>
        </details>
      )}
      {run.summary && <div className="evidence">{run.summary}</div>}
      {run.diff && (
        <details open>
          <summary>代码变更</summary>
          <pre>{run.diff}</pre>
        </details>
      )}
      {run.status === 'approval' && approval && (
        <div className="evidence">
          <p>{approval.description}</p>
          <div className="toolbar">
            {btn('deny', '拒绝')}
            {btn('allow', '允许一次', true)}
          </div>
        </div>
      )}
      {['review', 'interrupted', 'failed'].includes(run.status) && (
        <form className="form" ref={selection} onSubmit={(e) => e.preventDefault()}>
          <GitFields resume />
          <textarea
            className="field"
            placeholder="补充要求后继续执行…"
            value={followup}
            onChange={(e) => type(e.target.value)}
          />
        </form>
      )}
      {run.status === 'review' && <small>接受会保留工作树，原仓库需自行合并。</small>}
      <div className="formActions">
        {['proposed', 'review', 'interrupted', 'failed'].includes(run.status) && btn('discard', '放弃')}
        {run.status === 'proposed' && data.connected && btn('confirm', '确认执行', true)}
        {['queued', 'running', 'approval'].includes(run.status) && btn('stop', '中断')}
        {['review', 'interrupted', 'failed'].includes(run.status) && btn('continue', '继续执行')}
        {run.status === 'review' && btn('accept', '接受结果', true)}
      </div>
    </div>
  )
}
