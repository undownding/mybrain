import { createContext, useContext, useEffect, useRef } from 'react'
import type { ReactNode } from 'react'
import {
  X,
  Circle,
  CircleDashed,
  CircleCheck,
  CircleDot,
  CirclePause,
  CircleEllipsis,
  Box,
  Globe2,
  Layers,
  Terminal,
  Orbit,
  Shapes,
} from 'lucide-react'
import type { AppData, Issue, Project, Run, Status } from '../server/contracts.ts'
export const statuses = {
  inbox: '收件箱',
  todo: '待处理',
  doing: '进行中',
  blocked: '已阻塞',
  review: '待验收',
  done: '已完成',
}
export const runStates: Record<Run['status'], string> = {
  proposed: '待确认',
  queued: '排队中',
  running: '执行中',
  approval: '待审批',
  interrupted: '已中断',
  review: '待验收',
  failed: '执行失败',
  accepted: '已验收',
  discarded: '已放弃',
}
export const colors = ['#506bea', '#17a987', '#8a5bd9', '#e9933c', '#cf6092', '#388cb7']
export const statusIcons = {
  inbox: CircleDashed,
  todo: Circle,
  doing: CircleDot,
  blocked: CirclePause,
  review: CircleEllipsis,
  done: CircleCheck,
}
export function State({ status }: { status: Status }) {
  const Icon = statusIcons[status]
  return (
    <span className={'state ' + status}>
      <Icon size={14} />
      {statuses[status]}
    </span>
  )
}
export function ProjectIcon({ project }: { project: Project }) {
  const Icon = [Layers, Box, Shapes, Orbit, Globe2, Terminal][colors.indexOf(project.color)] ?? Layers
  return (
    <i className="projectIcon" style={{ color: project.color, background: project.color + '16' }}>
      <Icon size={18} />
    </i>
  )
}
export function ago(t: number) {
  const n = Math.max(0, Date.now() - t)
  return n < 60000
    ? '刚刚'
    : n < 3600000
      ? Math.floor(n / 60000) + ' 分钟前'
      : n < 86400000
        ? Math.floor(n / 3600000) + ' 小时前'
        : date(t)
}
export const date = (t: number, full = false) =>
  new Date(t).toLocaleString('zh-CN', {
    month: 'short',
    day: 'numeric',
    ...(full ? { hour: '2-digit', minute: '2-digit' } : {}),
  })
export function Modal({
  title,
  onClose,
  children,
  wide = false,
}: {
  title: string
  onClose: () => void
  children: ReactNode
  wide?: boolean
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const d = ref.current!
    d.showModal()
    return () => d.close()
  }, [])
  return (
    <dialog
      className={wide ? 'wide' : ''}
      ref={ref}
      onCancel={onClose}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <section>
        <div className="heading">
          <h2>{title}</h2>
          <button type="button" className="icon" aria-label="关闭" onClick={onClose}>
            <X />
          </button>
        </div>
        {children}
      </section>
    </dialog>
  )
}
export type Popup = {
  type:
    | 'project'
    | 'issue'
    | 'repo'
    | 'dispatch'
    | 'run'
    | 'memory'
    | 'search'
    | 'quick'
    | 'notices'
    | 'new'
  id?: string
  pid?: string
  query?: string
  files?: File[]
  action?: 'chat' | 'memo'
  memoDraft?: { id: number; onSaved: () => void }
}
export const go = (page: string) => {
  location.hash = page
}
export type UI = {
  data: AppData
  refresh: () => Promise<void>
  notify: (text: string) => void
  open: (popup: Popup | null) => void
  save: (path: string, body: unknown, message?: string) => Promise<boolean>
  mood: string
  express: (mood: string) => void
}
export const Context = createContext<UI>(null!)
export const useUI = () => useContext(Context)
export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty">{children}</div>
}
export function Issues({ items, showProject = true }: { items: Issue[]; showProject?: boolean }) {
  const { open, data, save, express } = useUI()
  return (
    <div className="issueRows">
      {items.map((i) => {
        const p = data.projects.find((p) => p.id === i.projectId)!
        const suggestion = data.suggestions.find((s) => s.issueId === i.id)
        return (
          <div className="issueRow" key={i.id}>
            <button
              className={'tick ' + i.status}
              aria-label={i.status === 'done' ? '重新打开' : '完成事项'}
              onClick={async () => {
                if (
                  i.status === 'review' &&
                  data.runs.some((r) => r.issueId === i.id && r.status === 'review')
                )
                  return open({ type: 'issue', id: i.id })
                if (
                  (await save(
                    '/issues/update',
                    { id: i.id, status: i.status === 'done' ? 'todo' : 'done' },
                    i.status === 'done' ? '已重新打开' : '已完成',
                  )) &&
                  i.status !== 'done'
                )
                  express('celebrate')
              }}
            >
              <CircleCheck size={18} />
            </button>
            <button className="grow itemInfo" onClick={() => open({ type: 'issue', id: i.id })}>
              <strong className={i.status === 'done' ? 'strike' : ''}>{i.title}</strong>
              <div className="meta">
                {showProject && (
                  <span>
                    <i className="dot" style={{ background: p.color }} />
                    {p.name}
                  </span>
                )}
                {i.dueAt && (
                  <span className={i.dueAt < Date.now() && i.status !== 'done' ? 'danger' : ''}>
                    {date(i.dueAt)} 截止
                  </span>
                )}
                {i.snoozeUntil && i.snoozeUntil > Date.now() && <span>已暂缓</span>}
                {!showProject && !i.dueAt && ago(i.updatedAt)}
              </div>
              {suggestion && <div className="clue">{suggestion.detail}</div>}
            </button>
            <button onClick={() => open({ type: 'issue', id: i.id })}>
              <State status={i.status} />
            </button>
          </div>
        )
      })}
    </div>
  )
}
