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
      onCancel={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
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
    | 'repair'
    | 'memory'
    | 'search'
    | 'quick'
    | 'notices'
    | 'new'
  id?: string
  pid?: string
  showDiff?: boolean
  showTests?: boolean
  handoff?: { id: string; version: string }
  query?: string
  files?: File[]
  action?: 'chat' | 'memo'
  memoDraft?: { id: number; onSaved: () => void }
}
export const go = (page: string) => {
  location.hash = page
}
export type UI = {
  focusedFollowup?: string
  focusFollowup: (card?: import('../server/contracts').Followup) => void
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
export function issueKeywords(issue: Issue) {
  return [
    issue.title,
    issue.body,
    issue.prUrl,
    issue.todos?.map((t) => t.title).join(' '),
    issue.attachments?.map((f) => f.name).join(' '),
  ].join(' ')
}
