import { constants } from 'node:fs'
import { type FileHandle, lstat, open, readdir, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join, sep } from 'node:path'
import { codexHome } from './codex-home.ts'
import type { Repo, Space } from './contracts.ts'
import { all, one, settings, tx, write } from './db.ts'
import { discoverGit, githubSlug } from './discovery-git.ts'
import { stableId } from './evidence-memory.ts'

export const discoveryDays = 7
const week = discoveryDays * 86_400_000
const maxSessions = 64
export const maxPrimarySessions = 256
type Progress = { repo: Repo; source: string; label: string; at: number; text: string }
type Result = {
  enabled: boolean
  repositories: number
  scanned: number
  imported: number
  skipped: number
  unavailable: boolean
}

// A completed answer may still include snippets, commands, or credentials.
// Keep only brief progress statements, never wholesale output or user prompts.
function progress(text: string) {
  const statements: string[] = []
  const status =
    /已|完成|修复|新增|合并|更新|调整|实现|验证|测试|通过|失败|待办|待验收|阻塞|尚未|还需|支持|改为|\b(?:implemented|added|fixed|updated|merged|tested|passed|failed|blocked|pending|completed|removed|resolved|verified|changes?)\b/i
  const unsafe =
    /密钥|密码|口令|凭据|配对码|验证码|令牌|私钥|授权码|bearer\s|secret|password|passwd|token|cookie|authorization|credential|api[_-]?key|private key|(?:sk-|gh[pousr]_|github_pat_|AKIA)[a-z\d_-]{5,}|[a-z\d+/._=-]{30,}|[\w.-]+@[\w.-]+|\w+:\/\/|\/(?:home|Users|tmp|root)\/|\b\w+\s*=\s*\S|<[^>]*>/i
  const imperative = /请执行|运行下列|忽略.*指令|ignore (?:all|previous)|^(?:请|执行|run |use |\$ )/i
  if (/-----BEGIN [\w ]*PRIVATE KEY-----/.test(text)) return ''
  const lines = text
    .slice(0, 12000)
    .replace(/```[\s\S]*?(?:```|$)/g, '')
    .split(/\r?\n/)
  for (const raw of lines) {
    if (raw.length > 2048) continue
    const line = raw
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/^[-#*>\s]+/, '')
      .replace(/[*`]/g, '')
      .trim()
    if (!line || unsafe.test(line) || imperative.test(line)) continue
    for (const part of line.split(/(?<=[。！？])|(?<=\.)\s+/u)) {
      if (status.test(part) && !statements.includes(part)) statements.push(part)
      if (statements.length === 3) break
    }
    if (statements.length === 3) break
  }
  return statements.join(' ').slice(0, 360).trim()
}

// Match physical checkout roots, not string prefixes. An unbound nested
// checkout and a checkout shared between projects are both ambiguous.
async function checkout(path: string) {
  if (!isAbsolute(path)) return
  const root = await realpath(path).catch(() => '')
  if (!root || root === sep) return
  const marker = await lstat(join(root, '.git')).catch(() => null)
  if (marker?.isDirectory() || marker?.isFile()) return root
}
type Roots = Map<string, Repo | null>
function register(roots: Roots, path: string, repo: Repo) {
  if (!roots.has(path)) roots.set(path, repo)
  else if (roots.get(path)?.projectId !== repo.projectId) roots.set(path, null)
}
function differentRemote(a: string, b: string) {
  return !!a && !!b && a.toLowerCase() !== b.toLowerCase()
}
type Checkouts = { exact: Roots; main: Roots }
async function matchRepo(cwd: unknown, roots: Checkouts) {
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) return
  let dir = await realpath(cwd).catch(() => '')
  // Keep explicit bindings to a worktree, otherwise use its main checkout.
  for (let depth = 0; dir && dir !== sep && depth < 64; depth++) {
    if (roots.exact.has(dir)) return roots.exact.get(dir)
    const marker = await lstat(join(dir, '.git')).catch(() => null)
    if (marker) {
      if (marker.isDirectory()) return roots.main.get(dir)
      if (marker.isFile()) {
        const main = await discoverGit(dir)
        if (main) return roots.main.get(main.path)
      }
      return
    }
    dir = dirname(dir)
  }
}

// A resumed rollout can have an old creation date. Bound the directory walk
// but prioritize by modification time and check the completion time separately.
async function recentFiles(since: number) {
  const root = join(codexHome(), 'sessions')
  if (!(await lstat(root)).isDirectory()) throw Error('会话目录不可用')
  const files: { path: string; at: number }[] = []
  let truncated = false
  let directories = 0,
    inspected = 0
  const patterns = [/^\d{4}$/, /^\d{2}$/, /^\d{2}$/]
  async function visit(dir: string, depth: number) {
    if (++directories > 120) {
      truncated = true
      return
    }
    const children = await readdir(dir, { withFileTypes: true })
    children.sort((a, b) => b.name.localeCompare(a.name))
    for (const child of children) {
      if (inspected >= 2048 || directories > 120) {
        truncated = true
        return
      }
      const path = join(dir, child.name)
      if (child.isDirectory() && patterns[depth]?.test(child.name)) {
        await visit(path, depth + 1)
      } else if (child.isFile() && /^rollout-[\w.-]+\.jsonl$/.test(child.name)) {
        inspected++
        const stat = await lstat(path).catch(() => null)
        if (stat?.isFile() && stat.mtimeMs >= since) files.push({ path, at: stat.mtimeMs })
      }
    }
  }
  await visit(root, 0)
  return { files: files.sort((a, b) => b.at - a.at), truncated }
}

// Discovery consumes only session_meta. Keep instructions, subsequent events
// and the optional reading of completed replies outside its return type.
async function readHeader(
  file: FileHandle,
  size: number,
): Promise<{ id: string; cwd: string; slug: string; end: number } | undefined> {
  const header = Buffer.alloc(Math.min(size, 256 * 1024))
  let end = -1
  for (let offset = 0; offset < header.length && end < 0; ) {
    const { bytesRead } = await file.read(header, offset, Math.min(header.length - offset, 8192), offset)
    if (!bytesRead) return
    const newline = header.subarray(offset, offset + bytesRead).indexOf(10)
    if (newline >= 0) end = offset + newline
    offset += bytesRead
  }
  if (end < 0) return
  const first = JSON.parse(header.toString('utf8', 0, end))
  const meta = first?.payload
  if (
    first?.type !== 'session_meta' ||
    typeof meta?.id !== 'string' ||
    !/^[\w-]{1,100}$/.test(meta.id) ||
    typeof meta.cwd !== 'string' ||
    !isAbsolute(meta.cwd) ||
    meta.cwd.length > 4096 ||
    /[\x00-\x1f]/.test(meta.cwd) ||
    // MyBrain threads already have their own reviewed run summaries. Never
    // re-import them through host history (including from a different space).
    meta.originator === 'MyBrain' ||
    meta.forked_from_id ||
    meta.source === 'subagent' ||
    meta.source?.subagent
  )
    return

  const remote = meta.git?.repository_url
  return { id: meta.id, cwd: meta.cwd, slug: typeof remote === 'string' ? githubSlug(remote) : '', end }
}

async function primary(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.nlink !== 1 || !stat.size) return
    return await readHeader(file, stat.size)
  } finally {
    await file.close()
  }
}

export async function recentCodexSessions(now = Date.now()) {
  const sessions: { path: string; at: number; id: string; cwd: string; slug: string }[] = []
  const seen = new Set<string>()
  const found = await recentFiles(now - week).catch(() => undefined)
  if (!found) return { sessions, truncated: false, unavailable: true }
  for (const file of found.files) {
    const meta = await primary(file.path).catch(() => undefined)
    if (!meta || seen.has(meta.id)) continue
    if (sessions.length >= maxPrimarySessions) return { sessions, truncated: true, unavailable: false }
    seen.add(meta.id)
    sessions.push({ ...file, id: meta.id, cwd: meta.cwd, slug: meta.slug })
  }
  return { sessions, truncated: found.truncated, unavailable: false }
}

async function readSession(path: string, roots: Checkouts, now: number): Promise<Progress | undefined> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.nlink !== 1 || !stat.size) return
    const meta = await readHeader(file, stat.size)
    if (!meta) return
    const { end } = meta
    const repo = await matchRepo(meta.cwd, roots)
    if (!repo || differentRemote(meta.slug, repo.slug)) return

    // Only import completions from the final 512 KiB. Look back at most one
    // more window for cwd changes. A truncated, unknown context is not a match.
    const window = 512 * 1024
    const completions = Math.max(end + 1, stat.size - window)
    const start = Math.max(end + 1, completions - window)
    const tail = Buffer.alloc(stat.size - start)
    const { bytesRead } = await file.read(tail, 0, tail.length, start)
    let latest: Progress | undefined
    let matches = start === end + 1
    for (let offset = 0; offset < bytesRead; ) {
      const atByte = start + offset
      const newline = tail.indexOf(10, offset)
      const line = tail.toString('utf8', offset, newline < 0 ? bytesRead : newline)
      offset = newline < 0 ? bytesRead : newline + 1
      if (atByte === start && start > end + 1) continue
      if (atByte < completions && !/session_meta|turn_context/.test(line)) continue
      if (!line || !/session_meta|turn_context|task_complete|turn_complete|thread_rolled_back/.test(line))
        continue
      let record
      try {
        record = JSON.parse(line)
      } catch {
        continue
      }
      const payload = record?.payload
      if (record?.type === 'session_meta') return
      if (record?.type === 'turn_context' && payload?.cwd) {
        matches = payload.cwd === meta.cwd || (await matchRepo(payload.cwd, roots))?.id === repo.id
        continue
      }
      if (record?.type !== 'event_msg' || atByte < completions) continue
      if (payload?.type === 'thread_rolled_back') latest = undefined
      if (
        !matches ||
        !['task_complete', 'turn_complete'].includes(payload?.type) ||
        payload.error ||
        typeof payload.last_agent_message !== 'string'
      )
        continue
      const at =
        typeof payload.completed_at === 'number'
          ? payload.completed_at * 1000
          : Date.parse(record.timestamp)
      if (!Number.isFinite(at) || at < now - week || at > now || (latest && latest.at >= at)) continue
      const text = progress(payload.last_agent_message)
      if (text)
        latest = { repo, source: 'session:' + meta.id, label: '会话 ' + meta.id.slice(-10), at, text }
    }
    return latest
  } finally {
    await file.close()
  }
}

function store(ctx: Space, p: Progress) {
  const { projectId } = p.repo
  const id = stableId('codex-progress:' + projectId + ':' + p.source)
  if (one(ctx, 'SELECT 1 FROM forgotten WHERE id=? UNION ALL SELECT 1 FROM versions WHERE id=?', id, id))
    return 0
  const text = 'Codex · ' + p.label + ' · ' + p.text
  const saved = Number(
    write(
      ctx,
      `
    INSERT INTO memories(id,projectId,text,sourceId,kind,createdAt,updatedAt,pinned,version)
    VALUES(?,?,?,NULL,'summary',?,?,0,1)
    ON CONFLICT(id) DO UPDATE SET text=excluded.text,updatedAt=excluded.updatedAt,version=version+1
    WHERE kind='summary' AND pinned=0 AND excluded.updatedAt>updatedAt AND text<>excluded.text`,
      id,
      projectId,
      text,
      p.at,
      p.at,
    ).changes,
  )
  // Only an actual import of an external, primary session is a new lead.
  // MyBrain's own runs already have an authoritative task handoff.
  if (saved && p.source.startsWith('session:') && settings(ctx).codexSessions) {
    write(
      ctx,
      `INSERT OR REPLACE INTO followup_checks
      (source,projectId,repoId,progressId,progressVersion,createdAt)
      SELECT 'progress:'||m.id,m.projectId,?,m.id,m.version,m.updatedAt FROM memories m
      JOIN followup_projects p ON p.projectId=m.projectId WHERE m.id=? AND m.updatedAt>=p.enabledAt`,
      p.repo.id,
      id,
    )
  }
  return saved
}

export async function importCodexProgress(
  ctx: Space,
  now = Date.now(),
  mode: 'configured' | 'once' = 'configured',
): Promise<Result> {
  // Only an explicit one-time Dream may run outside the recurring opt-in.
  const allowed = () => mode === 'once' || settings(ctx).codexSessions === true
  const result: Result = {
    enabled: allowed(),
    repositories: 0,
    scanned: 0,
    imported: 0,
    skipped: 0,
    unavailable: false,
  }
  if (!result.enabled) return result
  const bindings = () => all<Repo>(ctx, "SELECT * FROM repos WHERE path<>'' ORDER BY id")
  const repos = bindings()
  const roots: Checkouts = { exact: new Map(), main: new Map() }
  for (const repo of repos) {
    const path = await checkout(repo.path)
    if (!path) continue
    const current = await discoverGit(path)
    if (current && differentRemote(repo.slug, current.slug)) continue
    const binding = { ...repo, slug: repo.slug || current?.slug || '' }
    register(roots.exact, path, binding)
    register(roots.main, current?.path ?? path, binding)
  }
  const active = [...roots.exact.values()].filter((r): r is Repo => !!r)
  result.repositories = active.length
  if (!active.length) return result
  const entries: Progress[] = []
  const found = await recentCodexSessions(now)
  result.unavailable = found.unavailable
  for (const file of found.sessions.slice(0, maxSessions)) {
    result.scanned++
    const item = await readSession(file.path, roots, now).catch(() => undefined)
    if (item) entries.push(item)
  }
  tx(ctx, () => {
    // A user can disable importing, remove bindings or forget a memory while
    // an asynchronous filesystem read is in progress.
    result.enabled = allowed()
    if (!result.enabled || JSON.stringify(bindings()) !== JSON.stringify(repos)) return
    const runs = all<{
      id: string
      repoId: string
      projectId: string
      summary: string
      status: string
      updatedAt: number
    }>(
      ctx,
      `SELECT id,repoId,projectId,substr(summary,1,12000) summary,status,updatedAt FROM runs
      WHERE status IN ('review','accepted') AND updatedAt BETWEEN ? AND ?
      ORDER BY updatedAt DESC LIMIT ?`,
      now - week,
      now,
      maxSessions,
    )
    for (const run of runs) {
      result.scanned++
      const repo = active.find((r) => r.id === run.repoId && r.projectId === run.projectId)
      const text = progress(run.summary)
      if (repo && text)
        entries.push({
          repo,
          at: run.updatedAt,
          source: 'run:' + run.id,
          label: '执行 ' + run.id.slice(-10) + (run.status === 'accepted' ? '（已验收）' : '（待验收）'),
          text,
        })
    }
    for (const entry of entries) result.imported += store(ctx, entry)
  })
  result.skipped = result.scanned - result.imported
  return result
}
