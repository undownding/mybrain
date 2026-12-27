import { useEffect, useMemo, useRef, useState } from 'react'
import { ChevronRight, ExternalLink, FileDiff, FileText, ListChecks, ScrollText } from 'lucide-react'
import type { Run, RunEvent, TaskGit } from '../server/contracts'
import { MarkdownReply } from './ChatReply'
import { GitFields, gitSelection } from './GitFields'
import { TaskDelivery, deliveryOption } from './TaskDelivery'
import { PullLink } from './IssueReview'
import { ProjectFilter, RecordSearch } from './RecordFilters'
import { Empty, ago, date, runStates, useUI, type Popup } from './common'
import { splitDiff } from './run-diff'
import { api, url } from './ui'
import './runs.css'

const networkNotice = '沙箱命令可直接访问外网、局域网和本机服务，无需联网审批。'

const colors: Record<Run['status'], string> = {
  proposed: 'review',
  queued: '',
  running: 'doing',
  approval: 'review',
  interrupted: 'blocked',
  review: 'review',
  failed: 'blocked',
  accepted: 'done',
  discarded: '',
}

function RunState({ status }: { status: Run['status'] }) {
  return <span className={'state ' + colors[status]}>{runStates[status]}</span>
}

function deliveryLabel(run: Run) {
  if (run.prUrl) return '已关联 PR #' + run.prUrl.split('/').at(-1)
  return run.delivery === 'pr' ? '交付 PR' : '仅本地'
}

export function Runs() {
  const { data, open } = useUI()
  const [project, setProject] = useState('')
  const [status, setStatus] = useState('')
  const [search, setSearch] = useState('')
  const keyword = search.trim().toLowerCase()
  const repairs = data.repairs.filter(
    (r) =>
      (!project || r.projectId === project) &&
      (!status || status === r.status) &&
      (!keyword ||
        [r.title, r.branch, r.tip, r.summary, r.stage].join(' ').toLowerCase().includes(keyword)),
  )
  const runs = data.runs.filter(
    (r) =>
      (!project || project === r.projectId) &&
      (!status || status === r.status) &&
      (!keyword ||
        [r.title, r.goal, r.summary, r.acceptance, r.prUrl].join(' ').toLowerCase().includes(keyword)),
  )
  return (
    <div className="stack runPage">
      <div className="toolbar recordFilters">
        <RecordSearch label="搜索执行记录" query={search} change={setSearch} />
        <ProjectFilter value={project} select={setProject} />
        <select
          className="field"
          value={status}
          aria-label="筛选执行状态"
          onChange={(e) => setStatus(e.target.value)}
        >
          <option value="">全部状态</option>
          {Object.entries({
            ...runStates,
            observed: '仅观察',
            quiet: '暂未完成',
            blocked: '需要处理',
            stopped: '已停止',
            integrated: '已整合',
          }).map(([key, label]) => (
            <option value={key} key={key}>
              {label}
            </option>
          ))}
        </select>
      </div>
      {!!repairs.length && (
        <section className="panel runList repairRuns">
          <h2>
            自主修复 <small>{repairs.length}</small>
          </h2>
          {repairs.map((r) => {
            const project = data.projects.find((p) => p.id === r.projectId)
            const color = ['approval', 'review'].includes(r.status)
              ? 'review'
              : r.status === 'running'
                ? 'doing'
                : ['accepted', 'integrated'].includes(r.status)
                  ? 'done'
                  : ['blocked', 'interrupted'].includes(r.status)
                    ? 'blocked'
                    : ''
            return (
              <button
                className="entry runRow"
                key={r.id}
                onClick={() => open({ type: 'repair', id: r.id, pid: r.projectId })}
              >
                <span className="grow">
                  <strong>{r.title}</strong>
                  <span className="runExcerpt">{r.summary}</span>
                  <span className="meta">
                    <span>
                      <i className="dot" style={{ background: project?.color }} />
                      {project?.name}
                    </span>
                    <time title={date(r.updatedAt, true)}>{ago(r.updatedAt)}</time>
                  </span>
                </span>
                <span className={'state ' + color}>{r.stage}</span>
                <ChevronRight size={16} />
              </button>
            )
          })}
        </section>
      )}
      {(!!runs.length || !repairs.length) && (
        <div className="panel runList">
          {runs.map((r) => {
            const project = data.projects.find((p) => p.id === r.projectId)
            const goal = r.goal.startsWith(r.title + '\n')
              ? r.goal.slice(r.title.length).trimStart()
              : r.goal
            const preview = ((['review', 'accepted', 'failed'].includes(r.status) && r.summary) || goal)
              .slice(0, 400)
              .replace(/^\[(PR #\d+)\]\(https:\/\/github\.com\/[^)]+\)/, '$1')
              .replace(/^#+\s+/, '')
              .replaceAll('**', '')
              .trim()
            return (
              <button className="entry runRow" key={r.id} onClick={() => open({ type: 'run', id: r.id })}>
                <span className="grow">
                  <strong>{r.title}</strong>
                  {preview && preview !== r.title && <span className="runExcerpt">{preview}</span>}
                  <span className="meta">
                    <span>
                      <i className="dot" style={{ background: project?.color }} />
                      {project?.name}
                    </span>
                    <span>{deliveryLabel(r)}</span>
                    <time title={date(r.updatedAt, true)}>{ago(r.updatedAt)}</time>
                  </span>
                </span>
                <RunState status={r.status} />
                <ChevronRight size={16} />
              </button>
            )
          })}
          {!runs.length && (
            <Empty>
              {data.runs.length || data.repairs.length
                ? '没有符合条件的执行记录'
                : '从事项中选择「交给 Codex」，确认后在这里跟踪进度。'}
            </Empty>
          )}
        </div>
      )}
    </div>
  )
}

type Detail = {
  run: Run
  events: RunEvent[]
  approval: { id: string; description: string } | null
  git?: TaskGit
}
type RunUpdate = Pick<Detail, 'events' | 'approval'> & Pick<Run, 'status' | 'threadId' | 'worktree'>
const eventNames: Record<string, string> = {
  status: '状态',
  message: '回复',
  command: '命令',
  running: '启动命令',
  files: '文件',
  git: 'Git',
  mcp: 'MCP',
  approval: '审批',
  warning: '提醒',
  error: '错误',
  security: '安全',
}

function RunLog({ events }: { events: RunEvent[] }) {
  const [limit, setLimit] = useState(40)
  if (!events.length) return <Empty>暂时没有执行日志</Empty>
  return (
    <>
      <small>最近的记录在前</small>
      <ol className="runLog">
        {events
          .slice(-limit)
          .reverse()
          .map((e) => {
            const text =
              e.kind === 'status' && Object.hasOwn(runStates, e.text)
                ? runStates[e.text as Run['status']]
                : e.text
            const lines = text.trimEnd().split('\n')
            const exit = e.kind === 'command' && lines.find((s) => /^退出码 /.test(s))
            const warning =
              ['warning', 'error', 'security'].includes(e.kind) || (exit && exit !== '退出码 0')
            return (
              <li key={e.id}>
                <time title={date(e.createdAt, true)}>
                  {new Date(e.createdAt).toLocaleTimeString('zh-CN', { hour12: false })}
                </time>
                <span className={warning ? 'danger' : ''}>{eventNames[e.kind] || e.kind}</span>
                {lines.length > 2 || text.length > 150 ? (
                  <details>
                    <summary>
                      <ChevronRight size={14} />
                      <span>{lines[0] || '查看完整日志'}</span>
                      {exit && <small className={warning ? 'danger' : ''}>{exit}</small>}
                    </summary>
                    <pre>{text}</pre>
                  </details>
                ) : (
                  <p>{text}</p>
                )}
              </li>
            )
          })}
      </ol>
      {events.length > limit && (
        <button className="more" onClick={() => setLimit(limit + 40)}>
          加载更早的日志
        </button>
      )}
    </>
  )
}

export function DiffView({ files }: { files: ReturnType<typeof splitDiff> }) {
  const [expanded, setExpanded] = useState(new Set([0]))
  if (!files.length) return <Empty>这次执行没有记录代码变更</Empty>
  const allOpen = expanded.size === files.length
  const added = files.reduce((n, f) => n + f.added, 0)
  const removed = files.reduce((n, f) => n + f.removed, 0)
  return (
    <div className="runDiff">
      {files.length > 1 && (
        <div className="split">
          <small>
            新增 {added} 行 · 删除 {removed} 行
          </small>
          <button className="textBtn" onClick={() => setExpanded(new Set(allOpen ? [] : files.keys()))}>
            {allOpen ? '全部收起' : '全部展开'}
          </button>
        </div>
      )}
      {files.map(({ name, added, removed, blocks }, i) => (
        <div className="diffFile" key={i}>
          <button
            aria-expanded={expanded.has(i)}
            onClick={() => {
              const next = new Set(expanded)
              if (next.has(i)) next.delete(i)
              else next.add(i)
              setExpanded(next)
            }}
          >
            <ChevronRight size={16} />
            <span className="grow">{name}</span>
            {(added > 0 || removed > 0) && (
              <>
                <b className="added">+{added}</b>
                <b className="danger">−{removed}</b>
              </>
            )}
          </button>
          {expanded.has(i) && (
            <pre>
              <code>
                {blocks.map((block, n) => (
                  <span key={n} className={block.kind}>
                    {block.text}
                  </span>
                ))}
              </code>
            </pre>
          )}
        </div>
      ))}
    </div>
  )
}

export const threadUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function ContextInfo({ result, repo, expanded }: { result: Detail; repo?: string; expanded: boolean }) {
  const { run, git } = result
  return (
    <details className="runContext" open={expanded}>
      <summary>
        <ChevronRight size={16} />
        任务目标与执行环境
      </summary>
      <div>
        <p>{run.goal}</p>
        <p>
          {runStates[run.status]} · {repo}
        </p>
        {git ? (
          <>
            <p>
              基线 · {git.baseRef} · {git.baseSha}
            </p>
            {git.compareRef && (
              <p>
                只读对照 · {git.compareRef} · {git.compareSha}
              </p>
            )}
            {git.switchFrom && <p>执行时将从 {git.switchFrom} 切换干净的任务工作树。</p>}
            {run.status === 'proposed' && (
              <small>远端引用由工作台核验，确认后按需获取提交对象。沙箱不继承登录凭据。</small>
            )}
          </>
        ) : (
          run.status === 'proposed' && <p>基线 · 首次执行时的本地 HEAD</p>
        )}
        {run.worktree && (
          <p>
            工作树 · <code>{run.worktree}</code>
          </p>
        )}
        {run.threadId && (
          <p>
            Codex 会话 ID · <code className="select-all">{run.threadId}</code>
          </p>
        )}
        {run.threadId && threadUuid.test(run.threadId) && (
          <>
            <p>
              <a className="btn" href={`codex://threads/${run.threadId}`}>
                在 Codex 打开 <ExternalLink size={14} />
              </a>
            </p>
            <small>
              在 Codex 桌面端选择 Worker 所在主机，打开原项目或搜索「MyBrain · {run.title}」。请从 MyBrain
              继续执行，以沿用隔离工作树。
            </small>
          </>
        )}
      </div>
    </details>
  )
}

type View = 'result' | 'diff' | 'log'

export function RunModal({ id, showDiff, handoff }: { id: string } & Pick<Popup, 'showDiff' | 'handoff'>) {
  const selection = useRef<HTMLFormElement>(null)
  const contents = useRef<HTMLDivElement>(null)
  const { data, refresh, notify, express } = useUI()
  const [result, set] = useState<Detail>()
  const [error, setError] = useState('')
  const [busy, work] = useState(false)
  const [followup, type] = useState('')
  const [deliver, choose] = useState<boolean>()
  const [origin, bind] = useState(handoff)
  const expired = origin && !data.followups.some((f) => f.id === origin.id && f.version === origin.version)
  const [view, selectView] = useState<View>()
  const [editing, setEditing] = useState(false)
  const files = useMemo(() => splitDiff(result?.run.diff || ''), [result?.run.diff])
  const status = result?.run.status
  const live = !!status && ['queued', 'running', 'approval'].includes(status)
  const sequence = useRef(0)
  async function load() {
    const n = ++sequence.current
    const detail = await api<Detail>('/runs/' + id)
    if (n === sequence.current) {
      setError('')
      set(detail)
    }
  }
  useEffect(() => {
    void load().catch((e) => setError(e.message))
  }, [id])
  useEffect(() => {
    if (!live) return
    const events = new EventSource(url('/runs/' + id + '/events'))
    events.onmessage = (e) => {
      const v = JSON.parse(e.data) as RunUpdate
      if (v.status !== status) {
        void Promise.all([load(), refresh()]).catch((e) => setError(e.message))
        return
      }
      set(
        (old) =>
          old && {
            ...old,
            run: { ...old.run, threadId: v.threadId, worktree: v.worktree },
            approval: v.approval,
            events: [...old.events, ...v.events.filter((x) => x.id > (old.events.at(-1)?.id || 0))],
          },
      )
    }
    return () => events.close()
  }, [live, status, id])
  const panel = view ?? (live ? 'log' : showDiff && result?.run.diff ? 'diff' : 'result')
  useEffect(() => {
    contents.current?.scrollTo(0, 0)
  }, [panel, status])
  if (error)
    return (
      <div className="form">
        <p role="alert">{error}</p>
        <button className="btn" onClick={() => load().catch((e) => setError(e.message))}>
          重新加载
        </button>
      </div>
    )
  if (!result) return <Empty>正在加载任务…</Empty>
  const { run, events, approval } = result
  const repo = data.repos.find((r) => r.id === run.repoId)
  const issue = data.issues.find((i) => i.id === run.issueId)
  const project = data.projects.find((p) => p.id === run.projectId)
  const proposed = status === 'proposed'
  const review = status === 'review'
  const resumable = review || status === 'interrupted' || status === 'failed'
  const selectingDelivery = proposed || (resumable && (!review || editing))
  const delivery = deliveryOption(
    repo?.slug,
    deliver ?? run.delivery === 'pr',
    ...(proposed ? [run.title, run.goal, run.acceptance] : [followup]),
  )
  const fullDiff = panel === 'diff' && !editing && (!resumable || review)
  const fileCount = files.filter((f) => f.file).length
  async function act(action: string) {
    if (action === 'discard' && !confirm('确定放弃？该任务工作树及其中尚未提交的修改将会被删除。')) return
    if (action === 'continue' && review && !editing) {
      setEditing(true)
      return
    }
    work(true)
    try {
      const refs =
        action === 'continue' && selection.current
          ? gitSelection(new FormData(selection.current))
          : undefined
      let digest: string | undefined
      if (refs?.baseRef || refs?.compareRef) {
        const preview = await api<{ detail: string; digest: string }>('/runs/git-preview', { id, ...refs })
        if (!confirm(preview.detail + '\n\n' + delivery.hint + '\n\n确认按以上提交继续执行？')) return
        digest = preview.digest
      }
      await api('/runs/action', {
        id,
        action,
        handoff: origin,
        approvalId: approval?.id,
        followup: action === 'continue' ? followup : undefined,
        delivery:
          action === 'confirm' || action === 'continue' ? (delivery.checked ? 'pr' : 'local') : undefined,
        ...refs,
        digest,
      })
      bind(undefined)
      await Promise.all([load(), refresh()])
      type('')
      choose(undefined)
      setEditing(false)
      selectView(undefined)
      if (action === 'accept') express('celebrate')
    } catch (e) {
      notify((e as Error).message)
      if (origin) await refresh().catch(() => {})
    } finally {
      work(false)
    }
  }
  const btn = (action: string, label: string, primary = false) => (
    <button
      className={'btn' + (primary ? ' primary' : '')}
      disabled={busy || expired}
      onClick={() => act(action)}
    >
      {label}
    </button>
  )
  return (
    <div className="runModal">
      {expired && <p role="status">这轮跟进已变化或已处理。请关闭后从最新记录重新打开。</p>}
      <div className="runHeading">
        <RunState status={run.status} />
        <h3 className="grow" title={run.title}>
          {run.title}
        </h3>
        <PullLink issue={issue} prUrl={run.prUrl} />
      </div>
      <small className="runByline">
        {!selectingDelivery && deliveryLabel(run) + ' · '}
        {project?.name} · 更新于 {date(run.updatedAt, true)}
      </small>
      {!proposed && (
        <div className="tabs runTabs" role="group" aria-label="查看执行记录">
          {(
            [
              ['result', '执行结果', FileText, 0],
              ['diff', '代码变更', FileDiff, fileCount],
              ['log', '执行日志', ScrollText, events.length],
            ] as const
          ).map(([key, label, Icon, count]) => (
            <button
              key={key}
              aria-pressed={key === panel}
              className={key === panel ? 'active' : ''}
              onClick={() => selectView(key)}
            >
              <Icon size={16} />
              {label}
              {!!count && <small>{count}</small>}
            </button>
          ))}
        </div>
      )}
      <div className={'runContents' + (fullDiff ? ' fullDiff' : '')} ref={contents}>
        <div className="runBody">
          {status === 'approval' && approval && (
            <div className="evidence runApproval">
              <p>{approval.description}</p>
              <div className="toolbar">
                {btn('deny', '拒绝')}
                {btn('allow', '允许一次', true)}
              </div>
            </div>
          )}
          {proposed && <ContextInfo result={result} repo={repo?.path} expanded />}
          {!proposed && panel === 'result' && (
            <div className="runResult">
              {live && <p className="muted">本次执行尚未结束。{run.summary && '以下是上次执行结果。'}</p>}
              {status === 'interrupted' && run.summary && (
                <p className="muted">任务已中断，以下是最近保存的结果。</p>
              )}
              {run.summary ? (
                <MarkdownReply text={run.summary} />
              ) : (
                !live && <Empty>未返回执行结果，请查看执行日志。</Empty>
              )}
            </div>
          )}
          {panel === 'diff' && (
            <>
              {(live || status === 'failed' || status === 'interrupted') && (
                <small>展示最近保存的差异，可能与当前工作树不同。</small>
              )}
              {run.diff.includes('…差异超过 512 KiB') && (
                <p className="danger">差异超过 512 KiB，请在工作树本地查看完整内容。</p>
              )}
              <DiffView files={files} />
            </>
          )}
          {panel === 'log' && <RunLog events={events} />}
        </div>
        {!fullDiff && (
          <div className="runInfo">
            <div className="runCriteria">
              <h3>
                <ListChecks size={16} />
                验收标准
              </h3>
              <p>{run.acceptance}</p>
            </div>
            {!proposed && <ContextInfo result={result} repo={repo?.path} expanded={live} />}
            {proposed && (
              <div className="evidence">
                请用运行 Worker 的系统账号在主机上通过 ChatGPT 登录 Codex。任务使用该 ChatGPT 账号的额度和
                Codex 的模型配置。
                <p>会话保存在主机的 Codex 目录中。任务可使用主机上为 Codex 配置的 Skills 和 MCP。</p>
                <p>任务在独立工作树中执行。{networkNotice}</p>
              </div>
            )}
            {resumable && (!review || editing) && (
              <form className="form" ref={selection} onSubmit={(e) => e.preventDefault()}>
                <textarea
                  className="field"
                  placeholder="补充要求后继续执行…"
                  aria-label="补充要求"
                  disabled={busy}
                  autoFocus={editing}
                  value={followup}
                  maxLength={5000}
                  onChange={(e) => type(e.target.value)}
                />
                <GitFields resume />
                <small>
                  继续执行会使用主机上 Codex 当前的 ChatGPT 账号和模型配置。{networkNotice}
                  请勿在其他客户端同时继续此会话。
                </small>
              </form>
            )}
          </div>
        )}
      </div>
      {(live || proposed || resumable) && (
        <div className="runFooter">
          {selectingDelivery && <TaskDelivery option={delivery} choose={choose} busy={busy} />}
          {review && !editing && <small>接受会保留工作树，不会自动合并或部署。</small>}
          <div className="formActions">
            {(proposed || resumable) && !editing && btn('discard', '放弃')}
            {proposed && btn('confirm', '确认执行', true)}
            {live && btn('stop', '中断')}
            {editing && (
              <button
                className="btn"
                disabled={busy}
                onClick={() => {
                  type('')
                  choose(undefined)
                  setEditing(false)
                }}
              >
                取消
              </button>
            )}
            {resumable && btn('continue', editing ? '确认继续' : '继续执行', !review || editing)}
            {review && !editing && btn('accept', '接受结果', true)}
          </div>
        </div>
      )}
    </div>
  )
}
