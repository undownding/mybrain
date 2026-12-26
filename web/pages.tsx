import { useEffect, useLayoutEffect, useState, useRef } from 'react'
import { DiscoveryButton } from './Discovery'
import type { Issue, Message, Project, Repo } from '../server/contracts'
import {
  ArrowRight,
  ArrowUp,
  Check,
  ChevronRight,
  ChevronUp,
  CircleDot,
  Clock3,
  FolderPlus,
  GitPullRequest,
  GitBranch,
  Layers,
  X,
  PanelRightOpen,
  Pencil,
  Pin,
  NotebookText,
  FileCheck2,
  GitFork,
  BookText,
  Plus,
  RefreshCw,
  Sparkles,
  Square,
  Sun,
  SunMoon,
  Zap,
} from 'lucide-react'
import { Empty, Modal, ago, go, useUI, ProjectIcon, runStates, statuses, type Popup } from './common'
import { Companion } from './companion'
import { TodayChat } from './TodayChat'
import { FollowupLinks, FollowupSettings, useFollowupChat } from './Followups'
import { chatStream, type ChatFrame } from './chat-stream'
import { ActivitySteps, MarkdownReply, SearchSources } from './ChatReply'
import { ChatOperations } from './ChatOperations'
import {
  encodeAttachments,
  LocalAttachments,
  MessageAttachments,
  useChatAttachments,
} from './ChatAttachments'
import type { Activity } from '../server/chat-activity'
import type { WebSource } from '../server/web-search'
import { api } from './ui'
import { chatRequest } from './chat-request'
import { ProjectFilter, RecordSearch } from './RecordFilters'
import { Issues, Tasks } from './Issues'
export { Tasks }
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
  const sent = useRef(false)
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
    .filter(
      (i) =>
        i.status !== 'done' &&
        (!i.snoozeUntil || i.snoozeUntil <= data.now) &&
        !data.followups.some((c) => c.issueId === i.id),
    )
    .sort((a, b) => rank(a) - rank(b) || (a.dueAt || Infinity) - (b.dueAt || Infinity))
  const needs = data.runs.filter(
    (r) => ['approval', 'proposed'].includes(r.status) && !data.followedRuns.includes(r.id),
  )
  const ongoing =
    data.runs.some((r) => r.status === 'running') || data.repairs.some((r) => r.status === 'running')
  const visibleCount = data.followups.filter((c) => c.delivery !== 'today').length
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
      title: r.title,
    })),
    ...data.memories
      .filter((m) => !m.sourceId)
      .map((m) => ({ id: m.id, type: 'memory' as const, time: m.updatedAt, info: '记忆', title: m.text })),
  ]
    .filter(
      (entry) =>
        !data.followups.some(
          (c) => c.issueId === entry.id || c.runId === entry.id || c.memoryId === entry.id,
        ),
    )
    .sort((a, b) => b.time - a.time)
    .slice(0, 5)
  const follow = items.filter((i) => ['blocked', 'review'].includes(i.status)).length
  const target = data.projects[0]
  const brief = !target
    ? '我是白龙，今天想先做点什么？'
    : visibleCount
      ? '有 ' + visibleCount + ' 条跟进等你查看，已收在今日概览。'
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
        <svg className="view" viewBox="0 0 720 200" preserveAspectRatio="xMaxYMid slice" aria-hidden="true">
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
        <div className="heroText" id="today-brief">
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
          aria-controls="today-brief"
          aria-label={heroExpanded ? '收起白龙简报' : '展开白龙简报'}
          aria-expanded={heroExpanded}
          onClick={() => setHeroExpanded((value) => !value)}
        >
          <ChevronUp size={20} />
        </button>
      </section>
      <TodayChat
        onSent={() => {
          if (sent.current) return
          sent.current = true
          setHeroExpanded(false)
        }}
      />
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
            {!!data.followups.length && (
              <div className="panel pad">
                <FollowupLinks />
              </div>
            )}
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
                  <b className="grow truncate">{r.title}</b>
                  <span className="state review">{runStates[r.status]}</span>
                </button>
              ))}
              <Issues compact items={expanded ? items : items.slice(0, Math.max(0, 3 - needs.length))} />
              {items.length > Math.max(0, 3 - needs.length) && (
                <button className="more" onClick={() => expand(!expanded)}>
                  {expanded ? '收起' : '还有 ' + (items.length - Math.max(0, 3 - needs.length)) + ' 件事项'}
                </button>
              )}
              {!items.length && !needs.length && !data.followups.length && (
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
            {(!data.followups.length || !!data.suggestions.length) && (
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
            )}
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
  const repos = data.repos.filter((r) => r.projectId === p.id)
  const first = repos[0]
  if (!first) return <p>{p.description || '暂无项目简介'}</p>
  return (
    <p>
      {p.description}
      <span className="projectRepository" title={first.path || first.slug}>
        <GitBranch size={14} />
        <span>{first.slug || first.path}</span>
        {repos.length > 1 && <small>+{repos.length - 1}</small>}
      </span>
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
export { Runs } from './Runs'

function RepoInfo({ repo }: { repo: Repo }) {
  return (
    <div className="grow">
      {repo.slug ? (
        <a href={'https://github.com/' + repo.slug} target="_blank" rel="noreferrer">
          <b>{repo.slug}</b>
        </a>
      ) : (
        <b>本地仓库</b>
      )}
      {repo.path && <small>{repo.path}</small>}
    </div>
  )
}

export function ProjectPage({ p }: { p: Project }) {
  const { data, open, refresh, notify, focusedFollowup } = useUI()
  const [tab, select] = useState('对话')
  useEffect(() => {
    if (focusedFollowup && data.followups.some((c) => c.id === focusedFollowup && c.scope === p.id))
      select('对话')
  }, [focusedFollowup, p.id])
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
      <div className="tabs projectTabs">
        {['对话', '事项', 'PR 与仓库', '记忆', '白龙跟进'].map((t) => (
          <button key={t} className={t === tab ? 'active' : ''} onClick={() => select(t)}>
            {t}
            {t === '白龙跟进' && data.followupProjects.some((s) => s.projectId === p.id) && (
              <i className="followupOn" aria-label="已开启" />
            )}
          </button>
        ))}
      </div>
      {tab === '对话' ? (
        <Chat p={p} />
      ) : tab === '事项' ? (
        <Tasks p={p} />
      ) : tab === '记忆' ? (
        <MemoryPage p={p} />
      ) : tab === '白龙跟进' ? (
        <FollowupSettings project={p} />
      ) : (
        <>
          <section className="panel pad">
            <div className="heading">
              <h2>关联仓库</h2>
              <button className="btn" onClick={() => open({ type: 'repo', pid: p.id })}>
                <Plus size={15} />
                {repos.length ? '添加仓库' : '绑定仓库'}
              </button>
            </div>
            {repos.map((r) => (
              <div className="entry" key={r.id}>
                <RepoInfo repo={r} />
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

function ChatRepositories({ projectId }: { projectId: string }) {
  const { data, open } = useUI()
  const [show, setShow] = useState(false)
  const repos = data.repos.filter((r) => r.projectId === projectId)
  if (!repos.length)
    return (
      <button className="textBtn" onClick={() => open({ type: 'repo', pid: projectId })}>
        绑定仓库
      </button>
    )
  return (
    <>
      {show && (
        <Modal title="已绑定的仓库" onClose={() => setShow(false)}>
          {repos.map((repo) => (
            <div className="entry" key={repo.id}>
              <GitBranch size={16} />
              <RepoInfo repo={repo} />
            </div>
          ))}
        </Modal>
      )}
      <button className="textBtn" aria-haspopup="dialog" onClick={() => setShow(true)}>
        <GitBranch />
        已绑定 {repos.length} 个仓库
      </button>
    </>
  )
}

type ChatRow = Pick<Message, 'role' | 'id'> &
  Partial<Message> &
  ChatFrame & { files?: File[]; live?: boolean }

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
  const [sources, setSources] = useState<WebSource[]>([])
  const [draft, type] = useState(initial),
    [pending, push] = useState<{ key: string; text: string; files: File[]; saved?: string } | null>(null),
    [stream, output] = useState<ChatFrame>({ text: '' }),
    [localKeys, setLocalKeys] = useState<Record<string, string>>({}),
    [credential, setCredential] = useState(false)
  const busy = !!pending && !pending.saved
  const attachments = useChatAttachments(busy && !!memoDraft, data.connected, draft, {
    memo,
    initialFiles,
    locked: !!memoDraft,
  })
  const log = useRef<HTMLDivElement>(null),
    turn = useRef<ReturnType<typeof chatRequest> | null>(null),
    follow = useRef(true),
    lastTop = useRef(0),
    mounted = useRef(true)
  const timeline: ChatRow[] = data.messages.filter((m) => m.projectId === p.id)
  // The saved reply may arrive during playback via a background refresh.
  // Keep one bubble (and its open activity details) through that handoff.
  const synced = !!pending?.saved && timeline.some((m) => m.id === pending.saved)
  if (pending && !synced) {
    const userKey = pending.key + '-user'
    if (!timeline.some((m) => localKeys[m.id] === userKey))
      timeline.push({ id: userKey, role: 'user', text: pending.text, files: pending.files })
    const index = timeline.findIndex((m) => localKeys[m.id] === pending.key)
    timeline[index < 0 ? timeline.length : index] = {
      id: pending.key,
      role: 'assistant',
      ...stream,
      activities,
      sources,
      live: busy,
    }
  }
  const [scrolled, setScrolled] = useState(false)
  const handoff = useFollowupChat(
    p.id,
    log,
    timeline,
    attachments,
    draft,
    type,
    busy,
    !memoDraft && !memo,
    scrolled,
  )
  useEffect(() => {
    if (synced) push(null)
  }, [synced])
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      turn.current?.abort()
      turn.current = null
    }
  }, [])
  function trackPosition() {
    const el = log.current
    if (!el || lastTop.current === el.scrollTop) return
    lastTop.current = el.scrollTop
    follow.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 1
    setScrolled(!follow.current)
  }
  useLayoutEffect(() => {
    const el = log.current
    if (!el) return
    // A scroll may reach the DOM before its event and the next stream update.
    if (el.scrollTop < lastTop.current) trackPosition()
    if (follow.current) {
      el.scrollTop = el.scrollHeight
      lastTop.current = el.scrollTop
    }
  }, [timeline.length, pending, stream, sources, activities, attachments.files, handoff.key])
  async function stop() {
    const controller = turn.current
    if (!controller) return
    const message = await controller.stop()
    if (message && turn.current === controller) notify(message)
  }
  async function submit() {
    if (turn.current || busy || handoff.stale || (!draft.trim() && !attachments.files.length)) return
    const { files, ...request } = attachments.take(draft.trim(), false, handoff.ref)
    handoff.clear()
    setScrolled(false)
    follow.current = true
    lastTop.current = 0
    const { text } = request
    setCredential(false)
    reportSteps([])
    setSources([])
    push({ key: request.requestId, text, files })
    type('')
    output({ text: '' })
    const controller = (turn.current = chatRequest(request.requestId, p.id))
    const player = chatStream(controller.signal, output)
    let complete = false
    let replyId: string | undefined
    try {
      const payload = await encodeAttachments(files)
      if (controller.signal.aborted) return
      const res = await controller.post({ ...request, attachments: payload, memoDraft: memoDraft?.id })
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
        if (controller.signal.aborted) return
        buf += done ? '\n' : value
        const chunks = buf.split('\n')
        buf = chunks.pop()!
        for (const chunk of chunks) {
          if (!chunk.trim()) continue
          const msg = JSON.parse(chunk)
          if (msg.error) throw Error(msg.error)
          if (msg.done) {
            controller.finish(msg.stopped)
            if (msg.stopped) return
            complete = true
          }
          if (msg.activities) reportSteps(msg.activities)
          if (msg.sources) setSources(msg.sources)
          if (msg.userId) setLocalKeys((keys) => ({ ...keys, [msg.userId]: request.requestId + '-user' }))
          if (msg.replyId) {
            replyId = msg.replyId
            setLocalKeys((keys) => ({ ...keys, [msg.replyId]: request.requestId }))
          }
          if (msg.delta) player.append(msg.delta)
          if (msg.mood) express(msg.mood)
          if (msg.runId) open({ type: 'run', id: msg.runId })
        }
        if (done) break
      }
      if (!complete) throw Error('回复中断，请先核对历史记录。')
      await player.drain()
      if (controller.signal.aborted) return
      attachments.sent()
    } catch (e) {
      if (!controller.signal.aborted) {
        handoff.restoreDraft()
        notify((e as Error).message)
      }
    } finally {
      player.stop()
      if (turn.current === controller) {
        if (controller.signal.aborted) {
          express('idle')
          if (!controller.submitted) handoff.restoreDraft()
          attachments.sent()
        }
        await refresh().catch(() => notify('暂时无法刷新记录，请刷新页面后核对结果。'))
        // Close only the picker that initiated this save. Re-read the
        // original Today message so its receipt replaces the draft action.
        if (complete && memoDraft && mounted.current) {
          memoDraft.onSaved()
          open(null)
        }
        turn.current = null
        // A competing poll can supersede refresh(). Keep the final text
        // visible until its persisted counterpart is actually in the log.
        push((current) => (complete && replyId && current ? { ...current, saved: replyId } : null))
        output(({ text }) => ({ text }))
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
        <ChatRepositories projectId={p.id} />
      </div>
      <div
        className="log"
        ref={log}
        tabIndex={0}
        aria-busy={busy}
        onScroll={trackPosition}
        onClickCapture={(event) => {
          if (
            !(event.target as Element).closest(
              '.foldToggle, .chatSteps summary, .followupCard summary, .followupCard [aria-expanded]',
            )
          )
            return
          follow.current = false
          requestAnimationFrame(() => {
            lastTop.current = -1
            trackPosition()
          })
        }}
      >
        {!timeline.length && (
          <div className="bubble">
            这里是「{p.name}」的项目对话。
            {data.connected
              ? '可以查询进展、调整提醒或准备 Codex 任务，派工前会请你确认。'
              : '勾选「存为备忘」可直接在本机记录问题。'}
          </div>
        )}
        {timeline.flatMap((m, i) => {
          const issue = data.issues.find((i) => i.sourceId === m.id)
          const memory = data.memories.find((i) => i.sourceId === m.id)
          return [
            handoff.at(i),
            <div key={localKeys[m.id] || m.id} className={'bubble ' + m.role}>
              {m.role === 'assistant' ? (
                <>
                  <ActivitySteps items={m.activities ?? []} live={m.live && !m.text} />
                  {m.text && <MarkdownReply text={m.text} fades={m.fades} sources={m.sources} />}
                  {m.sources && <SearchSources sources={m.sources} />}
                  <ChatOperations operations={m.operations} scope={p.id} />
                </>
              ) : (
                <>
                  {m.files ? (
                    <LocalAttachments files={m.files} />
                  ) : (
                    <MessageAttachments files={m.attachments} />
                  )}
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
            </div>,
          ]
        })}
        {handoff.at(timeline.length)}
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
        {handoff.marker}
        {attachments.preview}
        <textarea
          {...attachments.textarea(type, submit)}
          placeholder={handoff.placeholder ?? (attachments.isNote ? '输入备忘内容…' : '给白龙发消息…')}
          aria-label="项目消息"
          maxLength={handoff.maxLength}
          readOnly={busy && !!memoDraft}
        />
        <div className="split">
          <div className="actions">
            {!handoff.ref?.followupAction && attachments.picker}
            {!handoff.ref && attachments.memoButton}
            {busy && !memoDraft && (
              <button
                type="button"
                className="textBtn"
                aria-label="停止生成"
                title="停止生成，已完成的操作不会撤销"
                onClick={stop}
              >
                <Square size={14} fill="currentColor" />
                停止
              </button>
            )}
          </div>
          <button
            disabled={handoff.stale || (!draft.trim() && !attachments.files.length) || busy}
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
