import { useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import { ArrowRight, BookOpen, Check, FolderPlus, ListPlus, MessageCircle, Trash2 } from 'lucide-react'
import { Chat } from './pages'
import { FollowupLinks } from './Followups'
import { IssueEditor } from './IssueEditor'
import { MessageAttachments } from './ChatAttachments'
import { useUI, go, Modal, date, colors, runStates, Empty, issueKeywords } from './common'
import type { Popup } from './common'
import { api } from './ui'
import { GitFields, gitSelection } from './GitFields'
import { TaskDelivery, deliveryOption } from './TaskDelivery'
import type { Issue, Repo } from '../server/contracts'
import { RepairModal } from './RepairModal'
import { RunModal } from './Runs'
import { recordTitle } from '../server/record-title'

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
          delivery: values.has('delivery') ? 'pr' : 'local',
          title: field('title'),
          goal: field('goal') || field('title'),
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
          至少填写一项。GitHub 用于核查进展，本地路径用于创建独立工作树。同时绑定两项可选择交付
          PR。仅绑定你信任的仓库。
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
        <form className="form dispatchEditor" onSubmit={submit}>
          <DispatchFields issue={issue} repos={repos} />
          {ok('预览任务')}
        </form>
      ),
      !!repos.length,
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

          {source && (
            <details>
              <summary>查看原始消息</summary>
              {source}
            </details>
          )}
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
  if (type === 'repair' && id && popup.pid)
    return wrap('自主修复', <RepairModal key={id} popup={popup} id={id} projectId={popup.pid} />, true)
  if (type === 'run' && id)
    return wrap('Codex 任务', <RunModal id={id} showDiff={popup.showDiff} handoff={popup.handoff} />, true)
  if (type === 'notices')
    return wrap(
      '待确认与提醒',
      <>
        <FollowupLinks notices />
        {data.runs
          .filter(
            (r) =>
              ['approval', 'review', 'proposed'].includes(r.status) && !data.followedRuns.includes(r.id),
          )
          .map((r) => (
            <button className="entry" key={r.id} onClick={() => open({ type: 'run', id: r.id })}>
              <b>{runStates[r.status]}</b>
              {r.title}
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
        {!data.followups.some((c) => c.delivery !== 'today') &&
          !data.suggestions.length &&
          !data.runs.some(
            (r) =>
              ['approval', 'review', 'proposed'].includes(r.status) && !data.followedRuns.includes(r.id),
          ) && <Empty>暂时没有新提醒</Empty>}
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
    ...data.runs.map((r) => ({
      name: r.title,
      terms: [r.title, r.goal, r.summary, r.acceptance].join(' '),
      group: '执行记录',
      click: () => open({ type: 'run', id: r.id }),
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
        placeholder="搜索项目、事项、执行记录、记忆和对话"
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

function DispatchFields({ issue, repos }: { issue: Issue; repos: Repo[] }) {
  const [repoId, selectRepo] = useState(repos[0].id)
  const [title, setTitle] = useState(() => recordTitle(issue.title))
  const [goal, setGoal] = useState(() =>
    [
      title !== issue.title && issue.title,
      issue.body,
      issue.todos?.map((t) => (t.done ? '- [x] ' : '- [ ] ') + t.title).join('\n'),
    ]
      .filter(Boolean)
      .join('\n\n'),
  )
  const [acceptance, setAcceptance] = useState('完成目标并运行相关测试，报告验证结果和剩余风险。')
  const [deliver, choose] = useState(true)
  const repo = repos.find((r) => r.id === repoId)
  return (
    <>
      <label>
        任务标题
        <input
          className="field"
          name="title"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          maxLength={120}
          required
        />
      </label>
      <label>
        任务目标
        <textarea
          name="goal"
          className="field"
          rows={6}
          placeholder="补充具体要求，留空时使用任务标题。"
          value={goal}
          onChange={(e) => setGoal(e.target.value)}
        />
      </label>
      {!!issue.attachments?.length && <small>事项附件仅保存在本机，不会随任务发送。</small>}
      <label>
        验收标准
        <textarea
          name="acceptance"
          className="field"
          value={acceptance}
          onChange={(e) => setAcceptance(e.target.value)}
          required
        />
      </label>
      <label>
        执行仓库
        <select className="field" name="repoId" value={repoId} onChange={(e) => selectRepo(e.target.value)}>
          {repos.map((r) => (
            <option key={r.id} value={r.id}>
              {r.path}
            </option>
          ))}
        </select>
      </label>
      <GitFields />
      <TaskDelivery option={deliveryOption(repo?.slug, deliver, title, goal, acceptance)} choose={choose} />
    </>
  )
}
