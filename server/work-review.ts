import { z } from 'zod'
import type { Space, Repo } from './contracts.ts'
import { all, settings } from './db.ts'
import { gitActivity, type GitActivity } from './git-activity.ts'
import { branchPulls, type BranchPulls, type BranchPull } from './branch-prs.ts'
import { discoverGit } from './discovery-git.ts'
import { manualDream } from './evidence.ts'
import type { ActivityLog } from './chat-activity.ts'

const reviewOptions = z.strictObject({
  projectId: z.string().min(1).max(128).optional(),
  groupName: z.string().max(128).optional(),
  period: z.enum(['today', 'yesterday', 'recent', 'auto']).optional(),
  pr: z.boolean().optional(),
  dream: z.boolean().optional(),
})
export type ReviewOptions = z.infer<typeof reviewOptions>

type Binding = Repo & { name: string; groupName: string }
type Branch = GitActivity['branches'][number]
const day = 86_400_000
const code = (value: string) =>
  '`' + value.replace(/[`\r\n\u202a-\u202e\u2066-\u2069]/g, '').slice(0, 120) + '`'
const plain = (value: string) => value.replace(/[\r\n]+/g, ' ').replace(/[\\`*_\[\]<>]/g, '\\$&')
const ref = (pr: BranchPull) => '[PR #' + pr.number + '](' + pr.url + ')'
function state(pr: BranchPull) {
  if (pr.state === 'merged') return '已合并'
  if (pr.state === 'closed') return '已关闭'
  return pr.draft ? '草稿' : pr.draft === false ? '开放中，非草稿' : '开放中'
}

// Use local calendar boundaries, including on days with a daylight-saving change.
// In the first hours after midnight also show the preceding workday explicitly.
function period(window: ReviewOptions['period'] = 'auto', now: number, timeZone: string) {
  const formatter = new Intl.DateTimeFormat('sv-SE', {
    timeZone,
    dateStyle: 'short',
    timeStyle: 'short',
    hourCycle: 'h23',
  })
  const stamp = (time: number) => formatter.format(time)
  const today = stamp(now).slice(0, 10)
  const yesterday = window === 'yesterday'
  const previous = yesterday || (window === 'auto' && Number(stamp(now).slice(11, 13)) < 4)
  const days = window === 'recent' ? 6 : previous ? 1 : 0
  const midnight = (offset: number) => {
    const date = new Date(Date.parse(today) - day * offset).toISOString().slice(0, 10)
    let lo = Date.parse(date) - day,
      hi = lo + day * 2
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2)
      if (stamp(mid).slice(0, 10) < date) lo = mid
      else hi = mid
    }
    return hi
  }
  const since = midnight(days)
  const until = yesterday ? midnight(0) - 1 : now
  return { since, until, stamp, label: stamp(since) + ' 至 ' + stamp(until) }
}

function targets(ctx: Space, { projectId, groupName }: ReviewOptions) {
  return all<Binding>(
    ctx,
    `SELECT r.*,p.name,p.groupName FROM repos r JOIN projects p ON p.id=r.projectId
    WHERE r.path<>'' AND (? IS NULL OR p.id=?) AND (? IS NULL OR p.groupName=?)
    ORDER BY p.updatedAt DESC,p.name,r.id`,
    projectId ?? null,
    projectId ?? null,
    groupName ?? null,
    groupName ?? null,
  )
}

async function limited<T, R>(rows: T[], fn: (r: T) => Promise<R>) {
  const output: R[] = []
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(4, rows.length) }, async () => {
      while (next < rows.length) {
        const i = next++
        output[i] = await fn(rows[i])
      }
    }),
  )
  return output
}

function describe(branch: Branch, repo: Binding, compare: boolean, remote?: BranchPulls) {
  const { head, dirty, recentDirty, ahead, commits } = branch
  const parts: string[] = []
  const owner = repo.slug.split('/')[0].toLowerCase()
  const prs =
    remote?.pulls.filter((p) => p.owner.toLowerCase() === owner && p.branch === branch.branch) ?? []
  const match = prs.find((p) => p.sha === head)
  const other = prs.find((p) => p.state === 'open') ?? prs[0]
  const fresh = recentDirty > 0 || !!commits.length
  if (dirty) {
    parts.push(
      '**' +
        dirty +
        ' 项未提交**' +
        (recentDirty ? '，其中 ' + recentDirty + ' 项的修改时间在区间内' : '，时间未归入本次区间'),
    )
  }
  if (!branch.dirtyKnown) parts.push('未能完整读取工作树状态')
  const short = code(head.slice(0, 7))
  if (match) {
    parts.push(
      short +
        ' 对应 ' +
        ref(match) +
        '（' +
        state(match) +
        '）' +
        (dirty ? '，本地未提交部分仍需单独核对' : ''),
    )
  } else {
    if (ahead) parts.push('比本地记录的上游领先 ' + ahead + ' 个提交')
    if (!compare) parts.push('本地头提交 ' + short)
    else if (other)
      parts.push(
        ref(other) +
          '（' +
          state(other) +
          '）分支同名，但头提交与本地 ' +
          short +
          ' 不同，不能据此判断已覆盖',
      )
    else if (!remote?.available || remote.truncated) parts.push('PR 证据不完整，无法确认')
    else if (branch.merged || branch.defaultBranch)
      parts.push(
        '未找到同分支 PR' + (branch.merged ? '，当前提交已在本地记录的默认分支中' : '，当前在默认分支'),
      )
    else parts.push('近期未找到同分支 PR')
  }
  if (commits.length) {
    const tip = commits[0]
    parts.push(
      '最近提交' +
        (tip.sha === head && match ? '内容为 ' : ' ' + code(tip.sha.slice(0, 7)) + ' ') +
        plain(tip.title),
    )
  }
  const priority = recentDirty ? 0 : fresh && !match ? 1 : fresh ? 2 : 3
  return { priority, body: code(branch.branch) + ' · ' + parts.join('。') }
}

export async function workReview(
  ctx: Space,
  options: ReviewOptions,
  activity: ActivityLog,
  now = Date.now(),
  references?: { projectId: string; repoId: string }[],
): Promise<string> {
  const opts = reviewOptions.parse(options)
  const { pr = false, dream = false } = opts
  // manualDream is a global operation. A narrower view cannot authorize
  // reading or consolidating sessions from unrelated projects.
  if (dream && (opts.projectId !== undefined || opts.groupName !== undefined))
    throw Error('手动 Dream 只能在今日对话里对整个工作台执行。')
  const config = settings(ctx)
  const selected = targets(ctx, opts)
  const rows = selected.slice(0, 24)
  const { since, until, stamp, label } = period(opts.period, now, config.timezone)
  const intro: string[] = []
  // Ordinary reviews only consult already-saved summaries. Scanning the
  // machine or importing memories must never be a side effect of a query.
  if (dream) {
    const done = activity.start({
      kind: 'tool',
      tool: 'manualDream',
      label: '手动整理 Dream',
    })
    try {
      const result = await manualDream(ctx, now)
      const stats = '扫描 ' + result.scanned + ' 条记录，新增或更新 ' + result.imported + ' 条进展'
      done(result.unavailable ? 'error' : 'done', result.unavailable ? 'Codex 会话目录不可用' : stats)
      intro.push(
        '**本次 Dream** · ' +
          stats +
          '。' +
          (result.unavailable ? '会话目录不可用。' : '') +
          '自动整理设置保持不变。',
      )
    } catch {
      done('error', '未完成本次整理')
      intro.push('本次整理未完成，以下仅使用可核实的记录。')
    }
  }
  if (!rows.length) return [...intro, '此范围内没有已绑定的本地仓库。'].join('\n\n')
  const stale = () => JSON.stringify(targets(ctx, opts)) !== JSON.stringify(selected)
  if (dream && stale()) return '项目或绑定已变化，请重新核查。'
  const localDone = activity.start({
    kind: 'tool',
    tool: 'gitActivity',
    label: '检查本地分支、工作树和未提交改动',
  })
  const scans = await limited(rows, async (repo) => {
    const current = await discoverGit(repo.path)
    if (!current || (repo.slug && current.slug && repo.slug.toLowerCase() !== current.slug.toLowerCase()))
      return
    return gitActivity(repo.path, since, until)
  })
  const complete = scans.filter((s) => s?.available && !s.truncated).length
  localDone(complete === rows.length ? 'done' : 'error', complete + ' / ' + rows.length + ' 个仓库完整读取')
  const active = scans.map(
    (s) => s?.branches.filter((b) => b.dirty || !b.dirtyKnown || b.commits.length || (pr && b.ahead)) ?? [],
  )
  const slugs = [...new Set(rows.filter((r, i) => r.slug && active[i].length).map((r) => r.slug))]
  const remote = new Map<string, BranchPulls>()
  if (pr && slugs.length) {
    if (stale()) return '项目或绑定已变化，请重新核查。'
    const prsDone = activity.start({
      kind: 'tool',
      tool: 'branchPulls',
      label: '用 gh 比对 PR 来源分支和头提交',
    })
    await limited(slugs, async (slug) => {
      remote.set(slug, await branchPulls(slug, since))
    })
    const ok = [...remote.values()].filter((r) => r.available && !r.truncated).length
    prsDone(ok === slugs.length ? 'done' : 'error', ok + ' / ' + slugs.length + ' 个仓库完整核对')
  }
  if (stale()) return '项目或绑定已变化，请重新核查。'
  const includeSummaries = dream || (config.codexSessions === true && settings(ctx).codexSessions === true)
  const memoryDone = activity.start({ kind: 'tool', tool: 'workReview', label: '核对区间内的项目记忆' })
  const facts: { priority: number; body: string; repoId: string; projectId: string }[] = []
  let summaries = 0
  const seen = new Set<string>()
  const incomplete: string[] = []
  const pending = new Set<string>()
  for (const [index, repo] of rows.entries()) {
    const scan = scans[index]
    if (!scan?.available || scan.truncated) incomplete.push(plain(repo.name))
    if (active[index].some((b) => b.recentDirty > 0)) pending.add(plain(repo.name))
    const branches = active[index].map((b) => describe(b, repo, pr, remote.get(repo.slug)))
    const notes =
      !includeSummaries || seen.has(repo.projectId)
        ? []
        : all<{ text: string; updatedAt: number }>(
            ctx,
            `
      SELECT text,updatedAt FROM memories WHERE projectId=? AND kind='summary' AND text LIKE 'Codex · %'
      AND updatedAt BETWEEN ? AND ? ORDER BY updatedAt DESC LIMIT 2`,
            repo.projectId,
            since,
            until,
          )
    seen.add(repo.projectId)
    summaries += notes.length
    if (!branches.length && !notes.length) continue
    const section = ['**' + plain(repo.name) + '**']
    for (const b of branches.sort((a, b) => a.priority - b.priority).slice(0, 5))
      section.push('- ' + b.body)
    if (branches.length > 5) section.push('- 另有 ' + (branches.length - 5) + ' 个分支未展开。')
    for (const note of notes) {
      const statements = note.text.split(' · ').slice(2).join(' · ').split('。').filter(Boolean)
      // A final answer may describe the PR when it was still a draft.
      const summary = (statements.find((s) => !/\bDraft\b|草稿/i.test(s)) ?? statements[0] ?? '')
        .trim()
        .slice(0, 145)
      if (summary) section.push('- Codex 记录（' + stamp(note.updatedAt) + '）' + plain(summary) + '。')
    }
    facts.push({
      projectId: repo.projectId,
      repoId: repo.id,
      priority: Math.min(notes.length ? 1 : 3, ...branches.map((b) => b.priority)),
      body: section.join('\n'),
    })
  }
  memoryDone('done', includeSummaries ? summaries + ' 条已保存的 Codex 摘要' : '未启用 Codex 会话摘要')
  if (pending.size)
    intro.push(
      '**' +
        [...pending].join('、') +
        ' 有近期未提交的改动。**' +
        (pr ? '这些本地改动需要与已提 PR 分开核对。' : ''),
    )
  intro.push(
    '**' +
      label +
      '** · 核查 ' +
      rows.length +
      ' 个本地仓库，' +
      (pr ? 'Git 与 PR 状态以查询时为准。' : '仅核查本地记录，未查询 PR。'),
  )
  if (!facts.length) intro.push('可读取的记录中没有找到对应改动。')
  let remaining = 9000
  for (const [i, fact] of facts.sort((a, b) => a.priority - b.priority).entries()) {
    if (fact.body.length > remaining) {
      intro.push('还有 ' + (facts.length - i) + ' 组记录未展示，可指定项目继续核查。')
      break
    }
    references?.push({ projectId: fact.projectId, repoId: fact.repoId })
    intro.push(fact.body)
    remaining -= fact.body.length
  }
  if (incomplete.length) intro.push('本地核查不完整的项目有 ' + incomplete.join('、') + '。')
  if (selected.length > rows.length) intro.push('本次只检查前 ' + rows.length + ' 个仓库。')
  return intro.join('\n\n')
}
