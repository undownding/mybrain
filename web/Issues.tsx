import { useState } from 'react'
import {
  CalendarDays,
  Check,
  ChevronRight,
  CircleCheck,
  ClipboardCheck,
  Columns3,
  List,
  ListChecks,
  Paperclip,
  Plus,
} from 'lucide-react'
import type { Issue, Project, Status } from '../server/contracts'
import { ago, date, Empty, issueKeywords, State, statusIcons, statuses, useUI } from './common'
import { activeRun, IssueActions, issuePull } from './IssueReview'
import { ProjectFilter, RecordSearch } from './RecordFilters'

function IssueSummary({ issue, project, board }: { issue: Issue; project?: Project; board?: boolean }) {
  const { open } = useUI()
  // An automatically split body can still contain its original heading.
  const body = issue.body?.trim() ?? ''
  const excerpt =
    body.startsWith(issue.title) &&
    /^[\s·｜|。；，]/.test(body.slice(issue.title.length, issue.title.length + 1))
      ? body.slice(issue.title.length).replace(/^[\s·｜|。；，]+/, '')
      : body
  const late = !!issue.dueAt && issue.dueAt < Date.now() && issue.status !== 'done'
  return (
    <button className="itemInfo" onClick={() => open({ type: 'issue', id: issue.id })}>
      <strong className={issue.status === 'done' ? 'strike' : ''}>{issue.title}</strong>
      {excerpt && <span className="issueExcerpt">{excerpt}</span>}
      <span className="meta">
        {!board && <State status={issue.status} />}
        {project && (
          <span>
            <i className="dot" style={{ background: project.color }} />
            {project.name}
          </span>
        )}
        {issue.dueAt && (
          <span className={late ? 'danger' : ''}>
            <CalendarDays size={13} />
            {date(issue.dueAt, true)} {late ? '已逾期' : '截止'}
          </span>
        )}
        {issue.snoozeUntil && issue.snoozeUntil > Date.now() && <span>已暂缓</span>}
        {!!issue.attachments?.length && (
          <span>
            <Paperclip size={13} />
            {issue.attachments.length} 个附件
          </span>
        )}
        {!issue.dueAt && <time title={date(issue.updatedAt, true)}>{ago(issue.updatedAt)}</time>}
      </span>
    </button>
  )
}

function TodoList({ issue }: { issue: Issue }) {
  const { save } = useUI()
  const [changing, setChanging] = useState(false)
  const todos = issue.todos
  if (!todos?.length) return null
  const finished = todos.filter((t) => t.done).length
  return (
    <details className="todoList">
      <summary>
        <ListChecks size={15} />
        {todos.length - finished} 项待办
        <progress max={todos.length} value={finished} aria-label="待办进度" />
        {finished}/{todos.length}
        <ChevronRight size={14} />
      </summary>
      {todos.map((todo) => (
        <label key={todo.id} className="todoCheck">
          <input
            type="checkbox"
            checked={todo.done}
            disabled={changing}
            onChange={async (e) => {
              const done = e.target.checked
              setChanging(true)
              try {
                await save('/issues/todo', { id: issue.id, todoId: todo.id, done })
              } finally {
                setChanging(false)
              }
            }}
          />
          <span>{todo.title}</span>
        </label>
      ))}
    </details>
  )
}

export function Issues({
  items,
  showProject = true,
  compact = false,
}: {
  items: Issue[]
  showProject?: boolean
  compact?: boolean
}) {
  const { open, data, save, express } = useUI()
  return (
    <div className={'issueRows' + (compact ? ' compactIssues' : '')}>
      {items.map((i) => {
        const p = data.projects.find((p) => p.id === i.projectId)!
        const suggestion = data.suggestions.find((s) => s.issueId === i.id && s.kind !== 'review')
        const active = activeRun(data.runs, i)
        const Tick = active ? statusIcons[i.status] : CircleCheck
        return (
          <div className="issueRow" key={i.id}>
            <button
              className={active ? 'tick linkedTask' : 'tick ' + i.status}
              aria-label={active ? '查看关联任务' : i.status === 'done' ? '重新打开' : '完成事项'}
              onClick={async () => {
                if (active) return open({ type: 'run', id: active.id })
                if (
                  (await save(
                    '/issues/update',
                    {
                      id: i.id,
                      expectedUpdatedAt: i.updatedAt,
                      status: i.status === 'done' ? 'todo' : 'done',
                    },
                    i.status === 'done' ? '已重新打开' : '已完成',
                  )) &&
                  i.status !== 'done'
                )
                  express('celebrate')
              }}
            >
              <Tick size={18} />
            </button>
            <div className="issueContent">
              <IssueSummary issue={i} project={showProject ? p : undefined} />
              {suggestion && (
                <button className="clue" onClick={() => open({ type: 'issue', id: i.id })}>
                  {suggestion.detail}
                </button>
              )}
              <TodoList issue={i} />
            </div>
            <IssueActions issue={i} />
          </div>
        )
      })}
    </div>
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
      (!filter || i.status === filter || (filter === 'pull' && !!issuePull(i))) &&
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
            <option value="pull">已关联 PR</option>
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
                  const item = items.find((i) => i.id === id)
                  if (!item || item.status === s) return
                  const active = activeRun(data.runs, item)
                  if (active && s === 'done') return open({ type: 'run', id: active.id })
                  void save(
                    '/issues/update',
                    { id, status: s, expectedUpdatedAt: item.updatedAt },
                    '状态已更新',
                  )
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
                      board
                      issue={i}
                      project={p ? undefined : data.projects.find((pr) => pr.id === i.projectId)}
                    />
                    <TodoList issue={i} />
                    <IssueActions issue={i} />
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
        <div className="panel issueGroup">
          {(
            [
              ['review', '待验收', ClipboardCheck],
              ['open', '待推进', ListChecks],
              ['done', '已完成', Check],
            ] as const
          ).map(([group, name, Icon]) => {
            const rows = items.filter((i) =>
              group === 'open' ? i.status !== 'review' && i.status !== 'done' : i.status === group,
            )
            return (
              rows.length > 0 && (
                <section key={group} className={'issueSection ' + group + 'Group'}>
                  <h2>
                    <Icon />
                    {name}
                    <small>{rows.length}</small>
                  </h2>
                  <Issues items={rows} showProject={!p} />
                </section>
              )
            )
          })}
        </div>
      )}
    </div>
  )
}
