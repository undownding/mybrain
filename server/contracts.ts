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
  mergeSha?: string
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
  delivery?: 'pr' | 'local' | null
  prUrl?: string | null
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
export type FollowupKind =
  | 'repair'
  | 'approval'
  | 'blocked'
  | 'failed'
  | 'interrupted'
  | 'review'
  | 'merged'
  | 'progress'
  | 'integration'
  | 'conflict'
export type Followup = {
  id: string
  repairId?: string
  delivery?: 'today'
  detail?: 'brief' | 'tests' | 'full'
  version: string
  projectId: string
  scope: string
  kind: FollowupKind
  title: string
  text: string
  evidence: { label: string; text: string; url?: string }[]
  memoryId?: string
  issueId?: string
  runId?: string
  repoId?: string
  approvalId?: string
  expiresAt?: number
  paths?: string[]
  hasDiff?: boolean
  retest?: string[]
  createdAt: number
}
export type FollowupRef = {
  followupId: string
  version: string
  followupAction?: 'continue' | 'integrate' | 'retest'
}
export type AgentRequest = {
  repair?: boolean
  preparePull?: (draft: { title: string; body: string }) => void
  ctx: Space
  repo: Repo
  run: Run
  signal: AbortSignal
  event: (kind: string, text: string) => void
  progress: (patch: { threadId?: string; worktree?: string }) => void
  approve: (description: string, signal?: AbortSignal) => Promise<boolean>
}
export type AppData = {
  preferences: InterventionPreference[]
  repairPolicies: RepairPolicy[]
  repairs: RepairSummary[]
  followups: Followup[]
  followedRuns: string[]
  followupProjects: { projectId: string; watching: number; retrying: number; checkedAt: number }[]
  followupMuted: { projectId: string; subject: string; title: string }[]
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

export type PreferenceKind = 'merged' | 'progress' | 'conflict' | 'integration' | 'repair' | 'discovery'
export type PreferenceValue = 'today' | 'later' | 'normal' | 'night' | 'brief' | 'tests' | 'full'
export type InterventionPreference = {
  id: string
  projectId: string
  kind: PreferenceKind
  value: PreferenceValue
  origin: 'explicit' | 'learned' | 'manual'
  universal: boolean
  updatedAt: number
  evidence: { action: string; quote: string; at: number }[]
}
export type RepairPolicy = {
  projectId: string
  repoId: string
  mode: 'observe' | 'auto'
  branch: string
  recipe: 'pnpm' | 'bun' | 'cargo'
  commands: string[]
  download: boolean
  generation: string
}
export type RepairSummary = {
  id: string
  projectId: string
  repoId: string
  title: string
  status:
    | 'observed'
    | 'queued'
    | 'running'
    | 'approval'
    | 'review'
    | 'blocked'
    | 'quiet'
    | 'stopped'
    | 'accepted'
    | 'integrated'
    | 'discarded'
    | 'interrupted'
  stage: string
  summary: string
  branch: string
  baseRef: string
  baseSha: string
  tip: string
  createdAt: number
  updatedAt: number
  revision: number
}
export type TestReceipt = {
  phase: 'baseline' | 'reproduction' | 'verification' | 'regression' | 'prepare'
  command: string
  code: number | null
  elapsed: number
  output: string
  tree: string
}
export type RepairDetails = RepairSummary & {
  canContinue: boolean
  issueId: string | null
  goal: string
  worktree: string | null
  threadId: string | null
  diff: string
  receipts: TestReceipt[]
  events: { at: number; text: string }[]
  approval: { id: string; description: string; expiresAt: number; decision?: boolean } | null
}
