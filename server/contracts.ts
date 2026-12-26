import type { DatabaseSync } from 'node:sqlite'

export type Scope = 'work' | 'personal'
export type Space = { scope: Scope; dir: string; db: DatabaseSync }
export type Project = {
  id: string
  name: string
  description: string
  groupName: string
  color: string
  createdAt: number
  updatedAt: number
}
export type Repo = { id: string; projectId: string; slug: string; path: string }
export type ChatAttachment = {
  id: string
  name: string
  mime: string
  size: number
  kind: 'image' | 'text' | 'file'
  truncated: boolean
}
export type ChatOperation = {
  canPreviewPush?: boolean
  deployment?: {
    phase: string
    revision: string
    webRevision: string | null
    finished: boolean
  }
  id: string
  tool: string
  title: string
  detail: string
  state: 'pending' | 'running' | 'applied' | 'rejected' | 'failed' | 'expired'
  result?: string
  createdAt: number
  updatedAt: number
}
export type Message = {
  sources?: import('./web-search.ts').WebSource[]
  operations?: ChatOperation[]
  activities?: import('./chat-activity.ts').Activity[]
  attachments?: ChatAttachment[]
  id: string
  projectId: string
  role: 'user' | 'assistant'
  text: string
  createdAt: number
}
export type Status = 'inbox' | 'todo' | 'doing' | 'blocked' | 'review' | 'done'
export type IssueTodo = { id: string; title: string; done: boolean }
export type Issue = {
  id: string
  projectId: string
  title: string
  body?: string
  todos?: IssueTodo[]
  attachments?: ChatAttachment[]
  status: Status
  sourceId: string | null
  createdAt: number
  updatedAt: number
  dueAt: number | null
  snoozeUntil: number | null
  prUrl: string | null
}
export type Memory = {
  id: string
  projectId: string
  text: string
  sourceId: string | null
  kind: 'fact' | 'decision' | 'summary' | 'note'
  createdAt: number
  updatedAt: number
  pinned: number
  version: number
}
export type Suggestion = {
  id: string
  projectId: string
  issueId: string | null
  title: string
  detail: string
  evidence: string
  createdAt: number
  state: 'pending' | 'active' | 'dismissed'
  kind: string
}
export type Pull = {
  slug: string
  number: number
  title: string
  url: string
  body: string
  state: string
  updatedAt: number
}
export type Skill = { path: string; projectId: string; enabled: boolean }
export type Mcp = {
  name: string
  projectId: string
  enabled: boolean
  command?: string
  args?: string[]
  url?: string
  tools: string[]
}
export type Settings = {
  timezone: string
  digestTime: string
  weekends: boolean
  dream: boolean
  codexSessions: boolean
  codexDiscovery: boolean
  skills: Skill[]
  mcp: Mcp[]
  images: boolean
  imageBudget: number
  model: string
}
export type TaskGit = {
  baseRef: string
  baseSha: string
  compareRef: string | null
  compareSha: string | null
  switchFrom: string | null
}
export type Run = {
  id: string
  issueId: string
  projectId: string
  repoId: string
  title: string
  goal: string
  acceptance: string
  status:
    | 'proposed'
    | 'queued'
    | 'running'
    | 'approval'
    | 'interrupted'
    | 'review'
    | 'failed'
    | 'accepted'
    | 'discarded'
  threadId: string | null
  worktree: string | null
  diff: string
  summary: string
  createdAt: number
  updatedAt: number
}
export type RunEvent = { id: number; runId: string; kind: string; text: string; createdAt: number }
export type AgentRequest = {
  ctx: Space
  repo: Repo
  run: Run
  signal: AbortSignal
  event: (kind: string, text: string) => void
  progress: (patch: { threadId?: string; worktree?: string }) => void
  approve: (description: string) => Promise<boolean>
}
export type AppData = {
  projects: Project[]
  repos: Repo[]
  messages: Message[]
  issues: Issue[]
  memories: Memory[]
  suggestions: Suggestion[]
  pulls: Pull[]
  runs: Run[]
  settings: Settings
  connected: boolean
  github: boolean
  now: number
}
