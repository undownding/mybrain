import { randomUUID } from 'node:crypto'
import { lstat, realpath } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { z } from 'zod'
import { discoveryDays, maxPrimarySessions, recentCodexSessions } from './codex-sessions.ts'
import type { Project, Repo, Space } from './contracts.ts'
import { all, settings, tx, write } from './db.ts'
import { discoverGit, type FoundRepo } from './discovery-git.ts'
import { suggestGroup } from './discovery-groups.ts'
import { stableId } from './evidence-memory.ts'
import { invalid } from './ext-policy.ts'

export type DiscoveryPreview = {
  days: number
  scanned: number
  skipped: number
  unavailable: boolean
  truncated: boolean
  candidates: DiscoveryCandidate[]
}
export type DiscoveryCandidate = {
  id: string
  name: string
  groupName: string
  reason: string
  path: string
  slug: string
  sessions: number
  lastActive: number
  status: 'new' | 'bind' | 'linked' | 'conflict' | 'ignored'
  projectId?: string
  manualOnly?: boolean
}
export type DiscoveryResult = { created: number; bound: number; skipped: number }

const field = z
  .string()
  .trim()
  .max(100)
  .regex(/^[^\x00-\x1f]*$/u)
const discoveryRequest = z
  .object({
    confirmed: z.literal(true),
    items: z
      .array(z.object({ id: z.string().uuid(), name: field.min(1), groupName: field }).strict())
      .min(1)
      .max(maxPrimarySessions),
  })
  .strict()
type Selection = z.infer<typeof discoveryRequest>['items']
type Seen = FoundRepo & { sessions: number; lastActive: number; paths: Set<string> }
type Plan = { candidate: DiscoveryCandidate; repoId?: string; ignored: Ignored[] }
type Ignored = Omit<Repo, 'id'>
const fold = (value: string) => value.toLowerCase()
const stale = () => invalid('仓库或项目已变化，请重新扫描后再导入。', 409)

async function observe(now: number) {
  const { sessions, unavailable, truncated } = await recentCodexSessions(now)
  const cache = new Map<string, FoundRepo | undefined>()
  const found = new Map<string, Seen>()
  let skipped = 0
  // Sessions are newest first. Keep the latest checkout for a shared remote.
  for (const { cwd, at, slug } of sessions) {
    if (!cache.has(cwd)) cache.set(cwd, await discoverGit(cwd))
    const repo = cache.get(cwd)
    // A different checkout may now occupy an old session's directory.
    if (!repo || (slug && repo.slug && fold(slug) !== fold(repo.slug))) {
      skipped++
      continue
    }
    const key = repo.slug ? fold(repo.slug) : repo.path
    const item = found.get(key) ?? {
      ...repo,
      paths: new Set<string>(),
      sessions: 0,
      lastActive: Math.min(at, now),
    }
    item.sessions++
    item.paths.add(repo.path)
    found.set(key, item)
  }
  return {
    stats: { days: discoveryDays, scanned: sessions.length, skipped, unavailable, truncated },
    found: [...found.values()],
  }
}

function uniqueName(base: string, names: Set<string>, owner: string) {
  const stem = base.trim().slice(0, 100).trim() || '未命名项目'
  let name = stem
  for (let n = 1; names.has(fold(name)); n++) {
    const suffix = '（' + (owner && n === 1 ? owner : n + 1) + '）'
    name = stem.slice(0, 100 - suffix.length) + suffix
  }
  names.add(fold(name))
  return name
}

function knownPaths(ctx: Space) {
  return all<{ path: string }>(
    ctx,
    "SELECT path FROM repos WHERE path<>'' UNION SELECT path FROM discovery_ignored WHERE path<>'' ORDER BY path",
  ).map((r) => r.path)
}

// A manually entered binding might be a symlink or a linked worktree.
// Resolve aliases outside the database transaction, without changing the saved path.
async function aliases(ctx: Space) {
  const result = new Map<string, string>()
  for (const path of knownPaths(ctx)) {
    const physical = await realpath(path).catch(() => resolve(path))
    const marker = await lstat(join(physical, '.git')).catch(() => undefined)
    const main = marker?.isFile() ? await discoverGit(physical) : undefined
    result.set(path, main?.path ?? physical)
  }
  return result
}

function plan(ctx: Space, found: Seen[], paths: Map<string, string>): Plan[] {
  if (knownPaths(ctx).some((p) => !paths.has(p))) stale()
  const projects = all<Project>(ctx, 'SELECT * FROM projects')
  const repos = all<Repo>(ctx, 'SELECT * FROM repos')
  const removed = all<Ignored>(ctx, 'SELECT * FROM discovery_ignored')
  const names = new Set(projects.map((p) => fold(p.name)))
  // Guesses must not become evidence for subsequent guesses.
  const examples = all<FoundRepo & { groupName: string }>(
    ctx,
    `
    SELECT r.path,r.slug,p.groupName FROM repos r JOIN projects p ON p.id=r.projectId
    LEFT JOIN discovery_groups g ON g.projectId=p.id
    WHERE g.projectId IS NULL OR g.groupName<>p.groupName`,
  )
  const slugs = new Set([...repos, ...found].map((r) => fold(r.slug)).filter(Boolean))
  return found.map(({ paths: clones, ...row }) => {
    const { path, slug } = row
    const byPath = (r: Ignored) => !!r.path && clones.has(paths.get(r.path)!)
    const matches = (r: Ignored) => byPath(r) || (!!slug && fold(r.slug) === fold(slug))
    const bindings = repos.filter(matches)
    const binding = bindings[0]
    const ignored = removed.filter(matches)
    const owner = fold(slug.split('/')[0])
    const name = basename(path)
    function entry(
      status: DiscoveryCandidate['status'],
      reason: string,
      project?: Project,
      groupName = '',
      manualOnly = false,
    ): Plan {
      const id = stableId(
        JSON.stringify([
          'codex-discovery',
          path,
          slug,
          status,
          binding?.id,
          project?.id,
          project?.name,
          project?.groupName,
        ]),
      )
      return {
        candidate: {
          ...row,
          id,
          status,
          reason,
          name: project?.name ?? name,
          groupName: project?.groupName ?? groupName,
          projectId: project?.id,
          manualOnly,
        },
        repoId: binding?.id,
        ignored,
      }
    }
    if (bindings.length > 1 || (binding?.slug && slug && fold(binding.slug) !== fold(slug)))
      return entry('conflict', '本地路径与已有绑定冲突，请在项目中核对仓库')
    if (binding) {
      const project = projects.find((p) => p.id === binding.projectId)!
      if (!binding.path || (!binding.slug && slug)) {
        if (ignored.length) return entry('ignored', '曾手动解绑，勾选后补充已有绑定', project)
        return entry(
          'bind',
          binding.path ? '为已有本地仓库补充 GitHub 关联' : '为已关联的 GitHub 仓库补充本地路径',
          project,
        )
      }
      return entry(
        'linked',
        byPath(binding) ? '保留已有分组和绑定' : '同一 GitHub 仓库已绑定到其他目录，保留原路径',
        project,
      )
    }
    if (ignored.length) {
      if (
        new Set(ignored.map((r) => r.projectId)).size > 1 ||
        ignored.some((r) => r.slug && slug && fold(r.slug) !== fold(slug))
      )
        return entry('conflict', '与曾解绑的仓库不一致，请手动核对')
      return entry(
        'ignored',
        '曾手动解绑，勾选后重新绑定到原项目',
        projects.find((p) => p.id === ignored[0].projectId),
      )
    }
    // Names alone are not proof of identity. Only offer this match for an
    // explicit import, never auto-attach it during the nightly job.
    const same = projects.find((p) => p.name === name && !repos.some((r) => r.projectId === p.id))
    if (same && found.filter((r) => basename(r.path) === name).length === 1)
      return entry('bind', '仅名称与未绑定项目相同，请核对后再绑定', same, '', true)
    const shared = !!owner && [...slugs].some((s) => s !== fold(slug) && s.startsWith(owner + '/'))
    const suggestion = suggestGroup(row, examples, shared)
    const next = entry('new', suggestion.reason, undefined, suggestion.groupName)
    next.candidate.name = uniqueName(name, names, owner)
    return next
  })
}

export async function previewDiscovery(ctx: Space, now = Date.now()): Promise<DiscoveryPreview> {
  const { stats, found } = await observe(now)
  const paths = await aliases(ctx)
  const candidates = tx(ctx, () => plan(ctx, found, paths).map((p) => p.candidate))
  return { ...stats, candidates }
}

const colors = ['#4869ea', '#028179', '#9764c7', '#b96436', '#317bba', '#a64978']
function apply(ctx: Space, plans: Plan[], items: Selection, now: number): DiscoveryResult {
  const result = { created: 0, bound: 0, skipped: 0 }
  const selected = new Set<string>()
  for (const item of items) {
    if (selected.has(item.id)) invalid('同一仓库只能选择一次。')
    selected.add(item.id)
    const match = plans.find((p) => p.candidate.id === item.id) ?? stale()
    const c = match.candidate
    if (c.status === 'conflict' || c.status === 'linked') stale()
    let projectId = c.projectId
    if (!projectId) {
      if (!item.name || !item.groupName) invalid('请填写项目名称和分组。')
      projectId = randomUUID()
      const color = colors[parseInt(c.id.slice(0, 2), 16) % colors.length]
      write(
        ctx,
        'INSERT INTO projects VALUES(?,?,?,?,?,?,?)',
        projectId,
        item.name,
        '',
        item.groupName,
        color,
        now,
        c.lastActive,
      )
      if (item.groupName === c.groupName)
        write(ctx, 'INSERT INTO discovery_groups VALUES(?,?)', projectId, item.groupName)
      result.created++
    }
    if (match.repoId) {
      write(
        ctx,
        `UPDATE repos SET path=CASE WHEN path='' THEN ? ELSE path END,
        slug=CASE WHEN slug='' THEN ? ELSE slug END WHERE id=?`,
        c.path,
        c.slug,
        match.repoId,
      )
    } else {
      write(ctx, 'INSERT INTO repos VALUES(?,?,?,?)', randomUUID(), projectId, c.slug, c.path)
    }
    if (c.status === 'ignored')
      for (const old of match.ignored)
        write(
          ctx,
          'DELETE FROM discovery_ignored WHERE projectId=? AND path=? AND slug=?',
          projectId,
          old.path,
          old.slug,
        )
    result.bound++
  }
  return result
}

// Neither POST accepts arbitrary paths or remotes. Re-scan before committing,
// then compare the current target and apply the entire selection atomically.
export async function importDiscovery(ctx: Space, request: unknown, now = Date.now()) {
  const { items } = discoveryRequest.parse(request)
  const { found } = await observe(now)
  const paths = await aliases(ctx)
  return tx(ctx, () => apply(ctx, plan(ctx, found, paths), items, now))
}

export async function discoverNightly(ctx: Space, now = Date.now()) {
  if (!settings(ctx).codexDiscovery) return
  const { found } = await observe(now)
  const paths = await aliases(ctx)
  return tx(ctx, () => {
    if (!settings(ctx).codexDiscovery) return
    const plans = plan(ctx, found, paths)
    const items = plans
      .filter(({ candidate: c }) => !c.manualOnly && (c.status === 'new' || c.status === 'bind'))
      .map((p) => p.candidate)
    return apply(ctx, plans, items, now)
  })
}
