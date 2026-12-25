import { useEffect, useState, useRef } from 'react'
import { DiscoveryButton } from './Discovery'
import type { Issue, Project, Status } from '../server/contracts'
import {
  ArrowRight,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  CircleDot,
  Clock3,
  Columns3,
  FolderPlus,
  GitPullRequest,
  GitBranch,
  Layers,
  List,
  X,
  PanelRightOpen,
  Pencil,
  Pin,
  Search,
  ListChecks,
  NotebookText,
  FileCheck2,
  GitFork,
  BookText,
  Plus,
  RefreshCw,
  Rocket,
  Sparkles,
  Sun,
  SunMoon,
  Zap,
} from 'lucide-react'
import {
  Issues,
  issueKeywords,
  IssueSummary,
  TodoList,
  Empty,
  ago,
  go,
  useUI,
  ProjectIcon,
  runStates,
  statuses,
  type Popup,
} from './common'
import { Companion } from './companion'
import { TodayChat } from './TodayChat'
import { ActivitySteps, MarkdownReply } from './ChatReply'
import { ChatOperations } from './ChatOperations'
import {
  encodeAttachments,
  LocalAttachments,
  MessageAttachments,
  useChatAttachments,
} from './ChatAttachments'
import type { Activity } from '../server/chat-activity'
import { api, url } from './ui'
import './records.css'

function Progress({ p }: { p: Project }) {
  const { data } = useUI(),
    tasks = data.issues.filter((i) => i.projectId === p.id)
  const count = tasks.filter((i) => i.status === 'done').length
  return (
    <a href={'#projects/' + p.id} className="progressRow">
      <ProjectIcon project={p} />
      <div className="grow">
        <div className="split">
          <b>{p.name}</b>
          <small>{tasks.length ? count + ' / ' + tasks.length : '暂无事项'}</small>
        </div>
        {!!tasks.length && (
          <div className="track">
            <div style={{ width: (100 * count) / tasks.length + '%', background: p.color }} />
          </div>
        )}
      </div>
    </a>
  )
}
export function Today({ overview, close }: { overview: boolean; close: () => void }) {
  const { data, open, mood } = useUI()
  const drawer = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const d = drawer.current
    if (!overview || !d) return
    d.showModal()
    return () => d.close()
  }, [overview])
  const [expanded, expand] = useState(false)
  const [heroExpanded, setHeroExpanded] = useState(true)
  const now = new Date(data.now)
  const timezone = data.settings.timezone
  const hours = Number(
    now.toLocaleTimeString('en-GB', { hour: '2-digit', hourCycle: 'h23', timeZone: timezone }),
  )
  const time =
    hours < 6 ? '夜深了' : hours < 12 ? '早上好' : hours < 14 ? '中午好' : hours < 18 ? '下午好' : '晚上好'
  const rank = (i: Issue) =>
    i.status === 'review'
      ? 0
      : i.dueAt && i.dueAt < data.now + 86400000
        ? 1
        : i.status === 'blocked'
          ? 2
          : data.suggestions.some((s) => s.issueId === i.id)
            ? 3
            : i.status === 'doing'
              ? 4
              : 5
  const items = data.issues
    .filter((i) => i.status !== 'done' && (!i.snoozeUntil || i.snoozeUntil <= data.now))
    .sort((a, b) => rank(a) - rank(b) || (a.dueAt || Infinity) - (b.dueAt || Infinity))
  const needs = data.runs.filter((r) => ['approval', 'proposed'].includes(r.status))
  const ongoing = data.runs.some((r) => r.status === 'running')
  const recent = [
    ...data.issues.map((i) => ({
      id: i.id,
      type: 'issue' as const,
      time: i.updatedAt,
      info: statuses[i.status],
      title: i.title,
    })),
    ...data.runs.map((r) => ({
      id: r.id,
      type: 'run' as const,
      time: r.updatedAt,
      info: runStates[r.status],
      title: r.goal,
    })),
    ...data.memories
      .filter((m) => !m.sourceId)
      .map((m) => ({ id: m.id, type: 'memory' as const, time: m.updatedAt, info: '记忆', title: m.text })),
  ]
    .sort((a, b) => b.time - a.time)
    .slice(0, 5)
  const follow = items.filter((i) => ['blocked', 'review'].includes(i.status)).length
  const target = data.projects[0]
  const brief = !target
    ? '我是白龙，今天想先做点什么？'
    : needs.length
      ? '有 ' + needs.length + ' 个执行请求在等你确认。'
      : follow
        ? '有 ' + follow + ' 件事项需要你验收或解除阻塞。'
        : items.length
          ? '今天有 ' +
            items.length +
            ' 件事待推进。' +
            (data.suggestions.length
              ? '我整理了 ' + data.suggestions.length + ' 条跟进建议。'
              : '先从最重要的一件开始吧。')
          : '当前没有待办。想起什么，随时和我说。'
  return (
    <div className="today">
      <section className={heroExpanded ? 'hero' : 'hero heroCollapsed'}>
        <svg className="view" viewBox="0 0 720 200" preserveAspectRatio="none" aria-hidden="true">
          <circle cx="530" cy="118" r="105" fill="#ffffff" opacity=".32" />
          <ellipse
            cx="530"
            cy="125"
            rx="203"
            ry="101"
            fill="none"
            stroke="white"
            opacity=".75"
            transform="rotate(-19 530 125)"
          />
          <path d="M0 191Q140 184 255 124T480 116T720 48V200H0" fill="white" opacity=".27" />
          <path d="M0 200Q150 129 320 164T605 139T720 96V200H0" fill="white" opacity=".4" />
          <path d="M0 200Q120 163 280 180T575 174T720 136V200H0" fill="#fff" opacity=".54" />
        </svg>
        <span className="stars" aria-hidden="true">
          ✦
        </span>
        <div className="heroText">
          <div className="eyebrow">
            {hours > 5 && hours < 18 ? <Sun size={17} /> : <SunMoon size={17} />}
            {now.toLocaleDateString('zh-CN', {
              timeZone: timezone,
              month: 'long',
              day: 'numeric',
              weekday: 'long',
            })}
          </div>
          <h1>
            {time}，{hours < 6 ? '别忘了休息' : items.length ? '今天先做哪件事？' : '欢迎回来'}
          </h1>
          <p>{brief}</p>
        </div>
        <Companion
          mood={mood !== 'idle' ? mood : ongoing ? 'working' : needs.length ? 'concerned' : 'idle'}
        />
        <button
          type="button"
          className="heroToggle"
          aria-label={heroExpanded ? '收起白龙简报' : '展开白龙简报'}
          aria-expanded={heroExpanded}
          onClick={() => setHeroExpanded((value) => !value)}
        >
          {heroExpanded ? <ChevronUp size={20} /> : <ChevronDown size={20} />}
        </button>
      </section>
      <TodayChat />
      {overview && (
        <dialog
          className="overviewPanel"
          ref={drawer}
          aria-label="今日概览"
          onCancel={close}
          onClick={(e) => {
            if (e.target === e.currentTarget) close()
          }}
        >
          <div className="overviewBody">
            <div className="heading overviewTitle">
              <h2>
                <PanelRightOpen />
                今日概览
              </h2>
              <button className="icon" aria-label="关闭概览" onClick={close}>
                <X />
              </button>
            </div>
            <section className="panel pad">
              <div className="heading">
                <h2>
                  <CircleDot />
                  今日焦点 <small>{items.length + needs.length}</small>
                </h2>
                <button className="textBtn" onClick={() => go('issues')}>
                  全部事项
                  <ChevronRight />
                </button>
              </div>
              {needs.map((r) => (
                <button key={r.id} className="entry" onClick={() => open({ type: 'run', id: r.id })}>
                  <Zap size={18} />
                  <b className="grow truncate">{r.goal}</b>
                  <span className="state review">{runStates[r.status]}</span>
                </button>
              ))}
              <Issues compact items={expanded ? items : items.slice(0, Math.max(0, 3 - needs.length))} />
              {items.length > Math.max(0, 3 - needs.length) && (
                <button className="more" onClick={() => expand(!expanded)}>
                  {expanded ? '收起' : '还有 ' + (items.length - Math.max(0, 3 - needs.length)) + ' 件事项'}
                </button>
              )}
              {!items.length && !needs.length && (
                <Empty>
                  <Check /> 暂无待推进的事项
                </Empty>
              )}
              <button
                className="addLine"
                onClick={() => open(target ? { type: 'issue', pid: target.id } : { type: 'project' })}
              >
                <Plus size={16} />
                添加事项
              </button>
            </section>
            <section className="panel pad">
              <div className="heading">
                <h2>
                  <Sparkles />
                  白龙的建议
                </h2>
                <button className="textBtn" onClick={() => open({ type: 'notices' })}>
                  查看全部
                  <ChevronRight />
                </button>
              </div>
              {data.suggestions.slice(0, 3).map((s) => (
                <button
                  className="suggestion"
                  key={s.id}
                  onClick={() => open({ type: 'issue', id: s.issueId! })}
                >
                  <b>{s.title}</b>
                  <p>{s.detail}</p>
                  <small>{ago(s.createdAt)} · 查看依据</small>
                </button>
              ))}
              {!data.suggestions.length && <Empty>暂无新的跟进建议</Empty>}
            </section>
            <section className="panel pad">
              <div className="heading">
                <h2>
                  <Layers />
                  项目进度
                </h2>
                <button className="icon" title="查看所有项目" onClick={() => go('projects')}>
                  <ChevronRight />
                </button>
              </div>
              {data.projects.slice(0, 5).map((p) => (
                <Progress p={p} key={p.id} />
              ))}
              {!target && (
                <button className="addLine" onClick={() => open({ type: 'project' })}>
                  <FolderPlus size={16} /> 新建项目
                </button>
              )}
            </section>
            {recent.length > 0 && (
              <section className="panel pad">
                <div className="heading">
                  <h2>
                    <Clock3 />
                    最近动态
                  </h2>
                </div>
                {recent.map((r) => (
                  <button className="recent" key={r.id} onClick={() => open({ type: r.type, id: r.id })}>
                    <i />
                    <div className="grow">
                      <div className="truncate">{r.title}</div>
                      <small>
                        {r.info} · {ago(r.time)}
                      </small>
                    </div>
                  </button>
                ))}
              </section>
            )}
          </div>
        </dialog>
      )}
    </div>
  )
}
function group(p: Project) {
  const text = p.name + ' ' + p.description
  if (/图|艺术|设计|创作|写作|design|art\b/i.test(text)) return '创作与设计'
  if (/调研|学习|读书|研究|study/i.test(text)) return '学习与研究'
  if (/开发|接口|软件|服务|代码|web|app|api|工程|系统|端|部署/i.test(text)) return '软件开发'
  return '其他项目'
}
function ProjectDescription({ p }: { p: Project }) {
  const { data } = useUI()
  if (p.description) return <p>{p.description}</p>
  const repos = data.repos.filter((r) => r.projectId === p.id)
  const first = repos[0]
  if (!first) return <p>暂无项目简介</p>
  return (
    <p className="projectRepository" title={first.path || first.slug}>
      <GitBranch size={14} />
      <span>{first.slug || first.path}</span>
      {repos.length > 1 && <small>+{repos.length - 1}</small>}
    </p>
  )
}
export function Projects() {
  const { data, open } = useUI()
  const [mode, set] = useState('group')
  const list = Object.groupBy(data.projects, (p) =>
    mode === 'group'
      ? p.groupName || '未分组'
      : mode === 'theme'
        ? group(p)
        : data.issues.some((i) => i.projectId === p.id && i.status === 'blocked')
          ? '存在阻塞'
          : Date.now() - p.updatedAt < 7 * 86400000
            ? '近期活跃'
            : '最近较少活动',
  )
  return (
    <>
      <div className="heading pageTitle">
        <h1>项目</h1>
        <div className="actions">
          <select className="plain" value={mode} onChange={(e) => set(e.target.value)}>
            <option value="group">按项目分组</option>
            <option value="theme">智能分组</option>
            <option value="recent">按活跃度</option>
          </select>
          <DiscoveryButton prominent={!data.projects.length} />
          <button className="btn" onClick={() => open({ type: 'project' })}>
            <Plus size={16} />
            新建项目
          </button>
        </div>
      </div>
      {!data.projects.length && <Empty>从近期 Codex 会话中批量添加项目，或手动新建一个。</Empty>}
      {Object.entries(list).map(([g, ps]) => (
        <section className="projectGroup" key={g}>
          <h2>
            {g} <small>{ps!.length}</small>
          </h2>
          <div className="cards">
            {ps!.map((p) => (
              <section key={p.id} className="panel pad card">
                <Progress p={p} />
                <ProjectDescription p={p} />
                <div className="split">
                  <small>更新于 {ago(p.updatedAt)}</small>
                  <button className="textBtn" onClick={() => go('projects/' + p.id)}>
                    打开项目
                    <ArrowRight />
                  </button>
                </div>
              </section>
            ))}
          </div>
        </section>
      ))}
    </>
  )
}
function RecordSearch({
  label,
  query,
  change,
}: {
  label: string
  query: string
  change: (value: string) => void
}) {
  return (
    <label className="recordSearch">
      <Search size={16} />
      <input
        type="search"
        className="field"
        placeholder={label + '…'}
        aria-label={label}
        value={query}
        onChange={(e) => change(e.target.value)}
      />
    </label>
  )
}

function ProjectFilter({ value, select }: { value: string; select: (value: string) => void }) {
  const { data } = useUI()
  return (
    <select className="field" value={value} aria-label="筛选项目" onChange={(e) => select(e.target.value)}>
      <option value="">所有项目</option>
      {data.projects.map((p) => (
        <option key={p.id} value={p.id}>
          {p.name}
        </option>
      ))}
    </select>
  )
}

export function Tasks({ p }: { p?: Project }) {
  const { data, open, save } = useUI()
  const [board, set] = useState(false),
    [pid, select] = useState(p?.id || ''),
    [filter, filterBy] = useState(''),
    [query, search] = useState('')
  const key = query.trim().toLowerCase()
  const items = data.issues.filter(
    (i) =>
      (!pid || i.projectId === pid) &&
      (!filter || i.status === filter) &&
      (!key || issueKeywords(i).toLowerCase().includes(key)),
  )
  const options = Object.keys(statuses) as Status[]
  return (
    <div className="stack issuePage">
      <div className="toolbar recordFilters">
        <RecordSearch label="搜索事项" query={query} change={search} />
        {!p && <ProjectFilter value={pid} select={select} />}
        {!board && (
          <select
            className="field"
            value={filter}
            aria-label="筛选状态"
            onChange={(e) => filterBy(e.target.value)}
          >
            <option value="">全部状态</option>
            {options.map((s) => (
              <option key={s} value={s}>
                {statuses[s]}
              </option>
            ))}
          </select>
        )}
        <div className="seg">
          <button className={!board ? 'on' : ''} aria-pressed={!board} onClick={() => set(false)}>
            <List />
            列表
          </button>
          <button
            className={board ? 'on' : ''}
            aria-pressed={board}
            onClick={() => {
              filterBy('')
              set(true)
            }}
          >
            <Columns3 />
            看板
          </button>
        </div>
        <button
          className="btn primary"
          onClick={() =>
            open(data.projects.length ? { type: 'issue', pid: pid || undefined } : { type: 'project' })
          }
        >
          <Plus size={16} />
          添加事项
        </button>
      </div>
      {board ? (
        <div className="board">
          {options.map((s) => {
            const cards = items.filter((i) => i.status === s)
            return (
              <section
                key={s}
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault()
                  const id = e.dataTransfer.getData('text')
                  if (items.some((i) => i.id === id && i.status !== s))
                    void save('/issues/update', { id, status: s }, '状态已更新')
                }}
              >
                <h3>
                  <span className={'lane ' + s} />
                  {statuses[s]} <small>{cards.length}</small>
                </h3>
                {cards.map((i) => (
                  <article
                    key={i.id}
                    className="panel"
                    draggable
                    onDragStart={(e) => e.dataTransfer.setData('text', i.id)}
                  >
                    <IssueSummary
                      issue={i}
                      project={p ? undefined : data.projects.find((pr) => pr.id === i.projectId)}
                    />
                    <TodoList issue={i} compact={(i.todos?.length ?? 0) > 3} />
                  </article>
                ))}
              </section>
            )
          })}
        </div>
      ) : !items.length ? (
        <div className="panel">
          <Empty>没有符合条件的事项</Empty>
        </div>
      ) : (
        [false, true].map((done) => {
          const rows = items.filter((i) => (i.status === 'done') === done)
          return (
            !!rows.length && (
              <section className="panel issueGroup" key={String(done)}>
                <h2>
                  {done ? <Check /> : <ListChecks />}
                  {done ? '已完成' : '未完成'}
                  <small>{rows.length}</small>
                </h2>
                <Issues items={rows} showProject={!p} />
              </section>
            )
          )
        })
      )}
    </div>
  )
}

const memoryKinds = {
  note: ['笔记', NotebookText],
  fact: ['事实', FileCheck2],
  decision: ['决策', GitFork],
  summary: ['摘要', BookText],
} as const

export function MemoryPage({ p }: { p?: Project }) {
  const { data, open } = useUI()
  const [q, query] = useState(''),
    [pid, select] = useState(p?.id || ''),
    [kind, filter] = useState('')
  const keyword = q.trim().toLowerCase()
  const items = data.memories.filter(
    (m) =>
      (!pid || m.projectId === pid) && (!kind || m.kind === kind) && m.text.toLowerCase().includes(keyword),
  )
  return (
    <div className="stack memoryPage">
      <div className="toolbar recordFilters">
        <RecordSearch label="搜索记忆" query={q} change={query} />
        {!p && <ProjectFilter value={pid} select={select} />}
        <select
          className="field"
          value={kind}
          aria-label="筛选记忆类型"
          onChange={(e) => filter(e.target.value)}
        >
          <option value="">全部类型</option>
          {Object.entries(memoryKinds).map(([key, [title]]) => (
            <option key={key} value={key}>
              {title}
            </option>
          ))}
        </select>
        <button
          className="btn primary"
          onClick={() =>
            open(data.projects.length ? { type: 'memory', pid: pid || undefined } : { type: 'project' })
          }
        >
          <Plus size={16} />
          新记忆
        </button>
      </div>
      {[true, false].map((pinned) => {
        const group = items.filter((m) => !!m.pinned === pinned)
        return (
          !!group.length && (
            <section className="memoryGroup" key={String(pinned)}>
              <h2>
                {pinned ? <Pin /> : <Clock3 />}
                {pinned ? '已置顶' : '最近更新'}
                <small>{group.length}</small>
              </h2>
              <div className="cards">
                {group.map((m) => {
                  const project = data.projects.find((p) => p.id === m.projectId)
                  const [kindLabel, Icon] = memoryKinds[m.kind] ?? memoryKinds.note
                  return (
                    <button
                      className="panel memory"
                      key={m.id}
                      onClick={() => open({ type: 'memory', id: m.id })}
                    >
                      <div className="split">
                        <span className={'memoryKind ' + m.kind}>
                          <Icon size={14} />
                          {kindLabel}
                        </span>
                        <small>{ago(m.updatedAt)}</small>
                      </div>
                      <p>{m.text}</p>
                      <div className="split">
                        <span className="memoryProject">
                          <i className="dot" style={{ background: project?.color }} />
                          {project?.name}
                        </span>
                        <small>v{m.version}</small>
                      </div>
                    </button>
                  )
                })}
              </div>
            </section>
          )
        )
      })}
      {!items.length && (
        <div className="panel">
          <Empty>暂无匹配的记忆</Empty>
        </div>
      )}
    </div>
  )
}
export function Runs() {
  const { data, open } = useUI()
  return (
    <div className="panel pad">
      {data.runs.map((r) => (
        <button className="entry" key={r.id} onClick={() => open({ type: 'run', id: r.id })}>
          <Rocket size={18} />
          <div className="grow">
            <strong>{r.goal}</strong>
            <small>
              {data.projects.find((p) => p.id === r.projectId)?.name} · {ago(r.updatedAt)}
            </small>
          </div>
          <span
            className={
              'state ' +
              (['approval', 'proposed'].includes(r.status)
                ? 'review'
                : r.status === 'failed'
                  ? 'blocked'
                  : '')
            }
          >
            {runStates[r.status]}
          </span>
        </button>
      ))}
      {!data.runs.length && <Empty>从事项中选择「交给 Codex」，确认后在这里跟踪进度。</Empty>}
    </div>
  )
}
export function ProjectPage({ p }: { p: Project }) {
  const { data, open, refresh, notify } = useUI()
  const [tab, select] = useState('对话')
  const repos = data.repos.filter((r) => r.projectId === p.id)
  const pulls = data.pulls.filter((pr) => repos.some((r) => r.slug === pr.slug))
  const [syncing, setSync] = useState(false)
  async function sync() {
    setSync(true)
    try {
      const res = await api<{ errors: { slug: string; error: string }[] }>('/sync', {})
      await refresh()
      notify(res.errors.map((e) => e.slug + ' ' + e.error).join(' · ') || 'PR 核查完成')
    } catch (e) {
      notify((e as Error).message)
    } finally {
      setSync(false)
    }
  }
  return (
    <div className="stack">
      <div className="heading projectTitle">
        <h1>{p.name}</h1>
        <button className="btn" onClick={() => open({ type: 'project', id: p.id })}>
          <Pencil size={15} />
          编辑
        </button>
      </div>
      {p.description && <p className="muted">{p.description}</p>}
      <div className="tabs">
        {['对话', '事项', 'PR 与仓库', '记忆'].map((t) => (
          <button key={t} className={t === tab ? 'active' : ''} onClick={() => select(t)}>
            {t}
          </button>
        ))}
      </div>
      {tab === '对话' ? (
        <Chat p={p} />
      ) : tab === '事项' ? (
        <Tasks p={p} />
      ) : tab === '记忆' ? (
        <MemoryPage p={p} />
      ) : (
        <>
          <section className="panel pad">
            <div className="heading">
              <h2>关联仓库</h2>
              <button className="btn" onClick={() => open({ type: 'repo', pid: p.id })}>
                <Plus size={15} />
                绑定仓库
              </button>
            </div>
            {repos.map((r) => (
              <div className="entry" key={r.id}>
                <div className="grow">
                  <b>{r.slug || '本地'}</b>
                  <small>{r.path}</small>
                </div>
                <button
                  className="textBtn"
                  onClick={async () => {
                    if (confirm('确定解除绑定？'))
                      try {
                        await api('/repos/unbind', { id: r.id })
                        await refresh()
                      } catch (e) {
                        notify((e as Error).message)
                      }
                  }}
                >
                  解除绑定
                </button>
              </div>
            ))}
            {!repos.length && <Empty>可单独绑定本地 Git 路径或 GitHub 仓库。</Empty>}
          </section>
          <section className="panel pad">
            <div className="heading">
              <h2>Pull Requests</h2>
              <button className="btn" disabled={syncing || !repos.length} onClick={sync}>
                <RefreshCw size={15} />
                {syncing ? '核查中' : '同步并核查'}
              </button>
            </div>
            {!data.github && (
              <a href="#settings/connection" className="textBtn">
                在设置检查 gh 登录或添加只读令牌
              </a>
            )}
            {pulls.map((pr) => (
              <a key={pr.url} className="entry" href={pr.url} target="_blank" rel="noreferrer">
                <GitPullRequest size={18} />
                <div className="grow">
                  {pr.title}
                  <small>
                    {pr.slug} #{pr.number} · {ago(pr.updatedAt)}
                  </small>
                </div>
                {pr.state}
              </a>
            ))}
          </section>
        </>
      )}
    </div>
  )
}
export function Chat({
  p,
  initial = '',
  memo = false,
  initialFiles,
  memoDraft,
}: {
  p: Project
  initial?: string
  memo?: boolean
  initialFiles?: File[]
  memoDraft?: Popup['memoDraft']
}) {
  const { data, notify, refresh, open, mood, express } = useUI()
  const [activities, reportSteps] = useState<Activity[]>([])
  const [draft, type] = useState(initial),
    [pending, push] = useState<{ text: string; files: File[]; previousId?: string } | null>(null),
    [stream, output] = useState(''),
    [credential, setCredential] = useState(false)
  const busy = !!pending
  const attachments = useChatAttachments(busy, data.connected, draft, {
    memo,
    initialFiles,
    locked: !!memoDraft,
  })
  const log = useRef<HTMLDivElement>(null),
    mounted = useRef(true)
  const messages = data.messages.filter((m) => m.projectId === p.id)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  useEffect(() => {
    if (log.current) log.current.scrollTop = log.current.scrollHeight
  }, [messages.length, pending, stream, attachments.files])
  async function submit() {
    if (busy || (!draft.trim() && !attachments.files.length)) return
    const { files, ...request } = attachments.take(draft.trim())
    const { text } = request
    setCredential(false)
    reportSteps([])
    push({ text, files, previousId: messages.at(-1)?.id })
    type('')
    output('')
    let complete = false
    try {
      const payload = await encodeAttachments(files)
      if (!mounted.current) return
      const res = await fetch(url('/conversations'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: p.id,
          ...request,
          attachments: payload,
          memoDraft: memoDraft?.id,
        }),
      })
      if (res.status === 401) window.dispatchEvent(new Event('expired'))
      if (!res.ok || !res.body) {
        const err = await res.json().catch(() => null)
        if (mounted.current) setCredential(err?.code === 'credential')
        throw Error(err?.message || '无法发送，请刷新后重试')
      }
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
      let buf = ''
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        buf += value
        const chunks = buf.split('\n')
        buf = chunks.pop()!
        for (const chunk of chunks) {
          const msg = JSON.parse(chunk)
          if (msg.error) throw Error(msg.error)
          if (msg.done) complete = true
          if (!mounted.current) continue
          if (msg.activities) reportSteps(msg.activities)
          if (msg.delta) output((old) => old + msg.delta)
          if (msg.mood) express(msg.mood)
          if (msg.runId) open({ type: 'run', id: msg.runId })
        }
      }
      if (!complete) throw Error('回复中断，请先核对历史记录。')
      attachments.sent()
    } catch (e) {
      if (mounted.current) {
        type((current) => current || draft)
        if (files.length) attachments.restore(files)
        notify((e as Error).message)
      }
    } finally {
      if (mounted.current) {
        await refresh().catch(() => notify('暂时无法刷新记录，请刷新页面后核对结果。'))
        // Close only the picker that initiated this save. Re-read the
        // original Today message so its receipt replaces the draft action.
        if (complete && memoDraft && mounted.current) {
          memoDraft.onSaved()
          open(null)
        }
        push(null)
        output('')
      }
    }
  }
  return (
    <section className={'chat panel' + (attachments.dragging ? ' fileDrop' : '')} {...attachments.events}>
      <div className="chatHead">
        <Companion small mood={busy ? 'thinking' : mood} />
        <div>
          <b>白龙</b>
          <small>
            {busy ? '处理中…' : attachments.isNote || !data.connected ? '本地模式' : '使用 ChatGPT 订阅'}
          </small>
        </div>
        <button className="textBtn" onClick={() => open({ type: 'repo', pid: p.id })}>
          绑定仓库
        </button>
      </div>
      <div className="log" ref={log}>
        {!messages.length && (
          <div className="bubble">
            这里是「{p.name}」的项目对话。
            {data.connected
              ? '可以查询进展、调整提醒或准备 Codex 任务，派工前会请你确认。'
              : '勾选「存为备忘」可直接在本机记录问题。'}
          </div>
        )}
        {messages.map((m) => {
          const issue = data.issues.find((i) => i.sourceId === m.id)
          const memory = data.memories.find((i) => i.sourceId === m.id)
          return (
            <div key={m.id} className={'bubble ' + m.role}>
              {m.role === 'assistant' ? (
                <>
                  <ActivitySteps items={m.activities ?? []} />
                  <MarkdownReply text={m.text} />
                  <ChatOperations operations={m.operations} scope={p.id} />
                </>
              ) : (
                <>
                  <MessageAttachments files={m.attachments} />
                  {m.text && <span>{m.text}</span>}
                </>
              )}
              {issue && (
                <button className="chatAction" onClick={() => open({ type: 'issue', id: issue.id })}>
                  查看事项
                  <ChevronRight size={14} />
                </button>
              )}
              {memory && !issue && (
                <button className="chatAction" onClick={() => open({ type: 'memory', id: memory.id })}>
                  查看备忘
                  <ChevronRight size={14} />
                </button>
              )}
            </div>
          )
        })}
        {pending && (
          <>
            {messages.at(-1)?.id === pending.previousId && (
              <div className="bubble user">
                <LocalAttachments files={pending.files} />
                {pending.text && <span>{pending.text}</span>}
              </div>
            )}
            <ActivitySteps items={activities} live={!stream} />
            {stream && (
              <div className="bubble assistant">
                <MarkdownReply text={stream} />
              </div>
            )}
          </>
        )}
      </div>
      <div className="composer">
        {credential && (
          <div className="attachmentError" role="alert">
            请勿在对话中粘贴密钥。
            <a className="textBtn" href="#settings/connection" onClick={() => open(null)}>
              设置连接
            </a>
          </div>
        )}
        {attachments.preview}
        <textarea
          ref={attachments.input}
          placeholder={attachments.isNote ? '输入备忘内容…' : '给白龙发消息…'}
          aria-label="项目消息"
          maxLength={10000}
          readOnly={busy}
          value={draft}
          onChange={(e) => type(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault()
              void submit()
            }
          }}
        />
        <div className="split">
          <div className="actions">
            {attachments.picker}
            {attachments.memoButton}
          </div>
          <button
            disabled={(!draft.trim() && !attachments.files.length) || busy}
            className="send"
            aria-label="发送"
            onClick={submit}
          >
            <ArrowUp size={18} />
          </button>
        </div>
      </div>
    </section>
  )
}
