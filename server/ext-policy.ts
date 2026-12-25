import { randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { z } from 'zod'
import type { Mcp, Settings, Space } from './contracts.ts'
import { all, one, saveSettings, settings, tx, write } from './db.ts'

export function invalid(message: string, statusCode = 400): never {
  throw Object.assign(new Error(message), { statusCode })
}

const name = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/)
const toolNames = z
  .array(z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/))
  .min(1)
  .max(100)
const mcpManifest = z
  .array(
    z.union([
      z
        .object({
          name,
          tools: toolNames,
          command: z.string().min(1).refine(isAbsolute),
          args: z.array(z.string().max(512)).max(50).optional(),
        })
        .strict(),
      z
        .object({
          name,
          tools: toolNames,
          url: z
            .string()
            .url()
            .refine((value) => {
              const url = new URL(value)
              return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash
            }),
        })
        .strict(),
    ]),
  )
  .max(100)
type Server = Omit<Mcp, 'projectId' | 'enabled'>
type Registry = { skills: string[]; mcp: Server[]; warnings: string[] }
const slug = /^[\p{L}\p{N}_-]{1,80}$/u

/** Local administrator owns these definitions. HTTP clients can only select them. */
function registry(ctx: Space): Registry {
  const dir = resolve(ctx.dir, 'skills')
  const warnings: string[] = []
  let mcp: Server[] = []
  const skills: string[] = []
  try {
    if (realpathSync(dir) !== dir) throw new Error()
    for (const d of readdirSync(dir, { withFileTypes: true })) {
      if (!d.isDirectory() || !slug.test(d.name)) continue
      const path = join(dir, d.name, 'SKILL.md')
      try {
        if (lstatSync(path).isFile() && realpathSync(path) === path) skills.push(path)
      } catch {
        warnings.push(d.name + ' 缺少 SKILL.md')
      }
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT')
      warnings.push('无法读取 skills 目录，请检查路径及权限。')
  }
  try {
    const path = resolve(ctx.dir, 'mcp.json')
    const st = lstatSync(path)
    if (!st.isFile() || st.size > 262144) throw new Error()
    const servers = mcpManifest.parse(JSON.parse(readFileSync(path, 'utf8')))
    if (new Set(servers.map((s) => s.name)).size !== servers.length) throw new Error()
    mcp = servers
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT')
      warnings.push('mcp.json 不可用。请检查服务名称、工具列表及地址。')
  }
  return { skills, mcp, warnings }
}

export function catalog(ctx: Space, includeDescriptions = true) {
  const { skills, mcp, warnings } = registry(ctx)
  return {
    skills: skills.map((path) => {
      const source = includeDescriptions && lstatSync(path).size <= 262144 ? readFileSync(path, 'utf8') : ''
      const frontmatter = source.match(/^---\r?\n([^]*?)\r?\n---(?:\s|$)/)?.[1]
      const description = frontmatter?.match(/^description:\s*(.+)$/m)?.[1]?.slice(0, 250) ?? ''
      return { path, name: basename(dirname(path)), description }
    }),
    mcp: mcp.map(({ name, tools, url }) => ({ name, tools, transport: url ? 'HTTPS' : 'stdio' })),
    warnings,
  }
}

const time = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/)
const basic = z
  .object({
    timezone: z
      .string()
      .min(1)
      .max(100)
      .refine((t) => {
        try {
          new Intl.DateTimeFormat('en', { timeZone: t })
          return true
        } catch {
          return false
        }
      }),
    digestTime: time,
    weekends: z.boolean(),
    dream: z.boolean(),
    codexSessions: z.boolean(),
    codexDiscovery: z.boolean(),
    model: z.string().regex(/^[A-Za-z0-9._-]{0,100}$/),
    images: z.boolean(),
    imageBudget: z.number().int().min(0).max(10000),
  })
  .partial()
const changes = basic
  .extend({
    access: z
      .object({
        projectId: z.string().min(1),
        skills: z.array(z.string()).max(100),
        mcp: z.array(z.object({ name, tools: toolNames }).strict()).max(100),
      })
      .strict()
      .optional(),
  })
  .strict()

export function previewConfig(ctx: Space, input: unknown): Settings {
  const before = settings(ctx)
  const validation = changes.safeParse(input)
  if (!validation.success) invalid('无效的配置，请检查时区、时间、模型名及预算。')
  const { access, ...patch } = validation.data
  const after = { ...before, ...patch }
  if (after.images && after.imageBudget === 0) invalid('启用生图时，每月请求上限至少为 1。')
  if (access) {
    const { projectId } = access
    if (!one(ctx, 'SELECT id FROM projects WHERE id=?', projectId)) invalid('项目不存在。')
    const available = registry(ctx)
    after.skills = before.skills.filter((s) => s.projectId !== projectId)
    after.mcp = before.mcp.filter((s) => s.projectId !== projectId)
    for (const path of new Set(access.skills)) {
      if (!available.skills.includes(path)) invalid('此 Skill 未在可信目录中。')
      after.skills.push({ path, projectId, enabled: true })
    }
    const seen = new Set<string>()
    for (const request of access.mcp) {
      const server = available.mcp.find((s) => s.name === request.name)
      if (!server || seen.has(server.name) || !request.tools.every((t) => server.tools.includes(t)))
        invalid('MCP 服务或工具未经授权。')
      seen.add(server.name)
      after.mcp.push({ ...server, tools: [...new Set(request.tools)], projectId, enabled: true })
    }
  }
  return after
}

export function initializeConfig(ctx: Space) {
  ctx.db.exec(`CREATE TABLE IF NOT EXISTS configRevisions (
    id TEXT PRIMARY KEY, beforeJson TEXT NOT NULL, afterJson TEXT NOT NULL, createdAt INTEGER NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending', appliedAt INTEGER
  )`)
}
interface Revision {
  id: string
  beforeJson: string
  afterJson: string
  createdAt: number
  state: string
  appliedAt: number | null
}

function insertRevision(ctx: Space, before: Settings, after: Settings) {
  const prev = JSON.stringify(before),
    next = JSON.stringify(after)
  if (prev === next) invalid('设置没有变化。')
  const existing = one<Revision>(
    ctx,
    "SELECT * FROM configRevisions WHERE state='pending' AND beforeJson=? AND afterJson=?",
    prev,
    next,
  )
  if (existing) return existing.id
  const id = randomUUID()
  write(
    ctx,
    'INSERT INTO configRevisions(id,beforeJson,afterJson,createdAt) VALUES(?,?,?,?)',
    id,
    prev,
    next,
    Date.now(),
  )
  return id
}

/** Public helper used by the chat router. No settings are applied here. */
export function proposeConfig(ctx: Space, patch: unknown): string {
  initializeConfig(ctx)
  const before = settings(ctx)
  return insertRevision(ctx, before, previewConfig(ctx, patch))
}

const visible = (s: Settings) => ({
  ...s,
  mcp: s.mcp.map(({ name, projectId, enabled, tools }) => ({ name, projectId, enabled, tools })),
})
export function revisions(ctx: Space) {
  initializeConfig(ctx)
  return all<Revision>(
    ctx,
    `SELECT * FROM configRevisions WHERE state='pending' OR id IN (
    SELECT id FROM configRevisions WHERE state='applied' ORDER BY appliedAt DESC LIMIT 10
  ) ORDER BY COALESCE(appliedAt, createdAt) DESC`,
  ).map((r) => ({
    id: r.id,
    createdAt: r.createdAt,
    appliedAt: r.appliedAt,
    state: r.state,
    before: visible(JSON.parse(r.beforeJson)),
    after: visible(JSON.parse(r.afterJson)),
  }))
}

function getRevision(ctx: Space, id: string) {
  initializeConfig(ctx)
  const revision = one<Revision>(ctx, 'SELECT * FROM configRevisions WHERE id=?', id)
  if (!revision) invalid('此变更不存在。', 404)
  return revision
}

export function pendingConfig(ctx: Space, id: string) {
  const row = getRevision(ctx, id)
  if (row.state !== 'pending') invalid('该草稿已处理。', 409)
  return {
    before: JSON.parse(row.beforeJson) as Settings,
    after: JSON.parse(row.afterJson) as Settings,
  }
}

export function checkGrants(ctx: Space, after: Settings) {
  const available = registry(ctx)
  for (const s of after.skills) {
    if (s.enabled && !available.skills.includes(s.path)) invalid('Skill 目录已变化，请重新配置。', 409)
  }
  for (const m of after.mcp) {
    if (!m.enabled) continue
    const def = available.mcp.find((s) => s.name === m.name)
    if (
      !def ||
      m.url !== def.url ||
      m.command !== def.command ||
      JSON.stringify(m.args) !== JSON.stringify(def.args) ||
      !m.tools.every((t) => def.tools.includes(t))
    )
      invalid('MCP 配置已变化，请重新配置。', 409)
  }
}

export function review(ctx: Space, id: string, confirm: boolean) {
  const r = getRevision(ctx, id)
  tx(ctx, () => {
    if (
      !write(
        ctx,
        `UPDATE configRevisions SET state=?, appliedAt=? WHERE id=? AND state='pending'`,
        confirm ? 'applied' : 'rejected',
        Date.now(),
        id,
      ).changes
    )
      invalid('变更已处理。', 409)
    if (!confirm) return
    if (JSON.stringify(settings(ctx)) !== r.beforeJson) invalid('设置已变化，请忽略旧提议后重新提交。', 409)
    const after = JSON.parse(r.afterJson) as Settings
    const before = JSON.parse(r.beforeJson) as Settings
    // A removed manifest must never block revocation of a different grant.
    const newSkills = after.skills.filter(
      (s) => !before.skills.some((b) => JSON.stringify(s) === JSON.stringify(b)),
    )
    const newMcp = after.mcp.filter((s) => !before.mcp.some((b) => JSON.stringify(s) === JSON.stringify(b)))
    if (newSkills.length || newMcp.length) checkGrants(ctx, { ...after, skills: newSkills, mcp: newMcp })
    saveSettings(ctx, after)
  })
}

// Apply the inverse of this revision's edits, without replacing later grants
// for other skills, servers or even other tools on the same server.
function reverseDelta<T>(live: T[], before: T[], saved: T[]) {
  const index = (rows: T[]) => new Map(rows.map((r) => [JSON.stringify(r), r]))
  const result = index(live),
    prev = index(before),
    after = index(saved)
  for (const key of after.keys()) if (!prev.has(key)) result.delete(key)
  for (const [key, row] of prev) if (!after.has(key)) result.set(key, row)
  return [...result.values()]
}
function reverseMcp(live: Mcp[], before: Mcp[], saved: Mcp[]) {
  const split = (servers: Mcp[]) =>
    servers.flatMap(({ tools, ...server }) => tools.map((tool) => ({ ...server, tool })))
  const result = new Map<string, Mcp>()
  for (const { tool, ...server } of reverseDelta(split(live), split(before), split(saved))) {
    const key = JSON.stringify([server.projectId, server.name])
    const grant = result.get(key)
    if (!grant) result.set(key, { ...server, tools: [tool] })
    else {
      if (JSON.stringify({ ...grant, tools: [] }) !== JSON.stringify({ ...server, tools: [] }))
        invalid('同名 MCP 服务的配置已变化，请重新授权。', 409)
      grant.tools.push(tool)
    }
  }
  return [...result.values()].map(
    (entry) =>
      live.find(
        (g) =>
          g.projectId === entry.projectId &&
          g.name === entry.name &&
          JSON.stringify({ ...g, tools: undefined }) === JSON.stringify({ ...entry, tools: undefined }) &&
          JSON.stringify(g.tools) === JSON.stringify(entry.tools),
      ) ?? entry,
  )
}

export function previewRevert(ctx: Space, id: string): Settings {
  const r = getRevision(ctx, id)
  if (r.state !== 'applied') invalid('只能回退已应用的设置。')
  const now = settings(ctx)
  const prev = JSON.parse(r.beforeJson) as Settings
  const saved = JSON.parse(r.afterJson) as Settings
  const next = { ...now }
  for (const key of Object.keys(saved) as (keyof Settings)[]) {
    if (JSON.stringify(prev[key]) === JSON.stringify(saved[key])) continue
    if (key === 'skills') next.skills = reverseDelta(now.skills, prev.skills, saved.skills)
    else if (key === 'mcp') next.mcp = reverseMcp(now.mcp, prev.mcp, saved.mcp)
    else Object.assign(next, { [key]: prev[key] })
  }
  if (next.images && !next.imageBudget) invalid('请先设置每月请求上限。')
  return next
}

export function revert(ctx: Space, id: string): string {
  return insertRevision(ctx, settings(ctx), previewRevert(ctx, id))
}
