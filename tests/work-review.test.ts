import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ActivityLog } from '../server/chat-activity.ts'
import { branchPulls, type BranchPull } from '../server/branch-prs.ts'
import type { Space } from '../server/contracts.ts'
import { all, openSpace, saveSettings, settings, write } from '../server/db.ts'
import { discoverGit } from '../server/discovery-git.ts'
import { gitActivity, type GitActivity } from '../server/git-activity.ts'
import { workReview, type ReviewOptions } from '../server/work-review.ts'

// Exercise the real workbench query and date handling. Nothing in the
// fixture can touch the host's repositories, gh login, or Codex sessions.
vi.mock('../server/discovery-git.ts', () => ({ discoverGit: vi.fn() }))
vi.mock('../server/git-activity.ts', () => ({ gitActivity: vi.fn() }))
vi.mock('../server/branch-prs.ts', () => ({ branchPulls: vi.fn() }))

const now = Date.parse('2026-12-26T00:55:30+08:00')
const priorAfternoon = Date.parse('2026-12-25T16:10:00+08:00')
const head = 'a'.repeat(40)
const branch = 'fix/checkout'
const slug = 'org/checkout'
const url = 'https://github.com/org/checkout/pull/42'

let ctx: Space, root: string, log: ActivityLog
const sources = new Map<string, string>()
function project(name: string, group: string, remote: string) {
  const path = join(root, name)
  sources.set(path, remote)
  write(ctx, "INSERT INTO projects VALUES(?,?,'',?,'#123456',1,1)", name, name, group)
  write(ctx, 'INSERT INTO repos VALUES(?,?,?,?)', 'r-' + name, name, remote, path)
  return path
}
function local(overrides: Partial<GitActivity['branches'][number]> = {}): GitActivity {
  return {
    available: true,
    truncated: false,
    branches: [
      {
        branch,
        head,
        dirty: 0,
        recentDirty: 0,
        dirtyKnown: true,
        upstream: 'origin/' + branch,
        ahead: 0,
        defaultBranch: false,
        merged: false,
        commits: [{ sha: head, at: priorAfternoon, title: '修复支付按钮' }],
        ...overrides,
      },
    ],
  }
}
function pull(overrides: Partial<BranchPull> = {}): BranchPull {
  return {
    number: 42,
    owner: 'org',
    branch,
    sha: head,
    state: 'open',
    url,
    updatedAt: priorAfternoon,
    ...overrides,
  }
}
const ask = (opts: ReviewOptions = { pr: true }) => workReview(ctx, opts, log, now)
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mybrain-review-'))
  vi.stubEnv('CODEX_HOME', join(root, 'codex'))
  ctx = openSpace('work', root)
  log = new ActivityLog(() => {})
  project('Checkout', '工作', slug)
  vi.mocked(discoverGit).mockImplementation(async (path) => {
    const slug = sources.get(path)
    return slug ? { path, slug } : undefined
  })
  vi.mocked(gitActivity).mockResolvedValue(local())
  vi.mocked(branchPulls).mockResolvedValue({ available: true, truncated: false, pulls: [] })
})
afterEach(() => {
  ctx.db.close()
  sources.clear()
  rmSync(root, { recursive: true, force: true })
  vi.resetAllMocks()
  vi.unstubAllEnvs()
})

it('checks the prior Shanghai workday just after midnight and reports measured activity without dispatch', async () => {
  const result = await ask()
  expect(gitActivity).toHaveBeenCalledTimes(1)
  const [path, since, until] = vi.mocked(gitActivity).mock.calls[0]
  expect(path).toBe(join(root, 'Checkout'))
  expect(since).toBe(Date.parse('2026-12-25T00:00:00+08:00'))
  expect(until).toBe(now)
  expect(branchPulls).toHaveBeenCalledTimes(1)
  expect(vi.mocked(branchPulls).mock.calls[0][0]).toBe(slug)
  expect(result).toContain('Checkout')
  expect(result).toContain(branch)
  expect(result).not.toContain(root)
  expect(log.items.map((item) => item.tool)).toEqual(expect.arrayContaining(['gitActivity', 'branchPulls']))
  expect(log.items.every((item) => item.status !== 'running')).toBe(true)
  expect(all(ctx, 'SELECT id FROM runs')).toEqual([])
  expect(all(ctx, 'SELECT id FROM issues')).toEqual([])
})

it('reports uncommitted work even if the committed HEAD already has a matching open PR', async () => {
  vi.mocked(gitActivity).mockResolvedValue(local({ dirty: 3, recentDirty: 2 }))
  vi.mocked(branchPulls).mockResolvedValue({
    available: true,
    truncated: false,
    pulls: [pull({ owner: 'Org' })],
  })
  const result = await ask()
  expect(result).toContain('3 项未提交')
  expect(result).toMatch(/其中 2 项/)
  expect(result).toContain(url)
  expect(result).not.toMatch(/全部已提交|全部已提 PR/)
})

it('does not treat a PR on an older commit as covering the new local HEAD', async () => {
  vi.mocked(gitActivity).mockResolvedValue(local({ ahead: 1 }))
  vi.mocked(branchPulls).mockResolvedValue({
    available: true,
    truncated: false,
    pulls: [pull({ sha: 'b'.repeat(40) })],
  })
  const result = await ask()
  expect(result).toContain(branch)
  expect(result).toContain(url)
  expect(result).toMatch(/头提交.*不同|不一致|未覆盖/)
})
it.each([
  { available: false, truncated: false },
  { available: true, truncated: true },
])('marks incomplete GitHub evidence as uncertain ($available, $truncated)', async (status) => {
  vi.mocked(branchPulls).mockResolvedValue({ ...status, pulls: [] })
  const result = await ask()
  expect(result).toContain('Checkout')
  expect(result).toMatch(/未能|不完整|无法|未核实|未核对|未确认|待核实|未查全/)
  expect(result).not.toMatch(/还没提 PR|没有 PR|尚未提 PR|未找到(?:匹配|同分支)/)
})

it('ignores an unrelated fork with the same branch name', async () => {
  vi.mocked(branchPulls).mockResolvedValue({
    available: true,
    truncated: false,
    pulls: [pull({ owner: 'other', sha: 'd'.repeat(40) })],
  })
  const result = await ask()
  expect(result).toContain(branch)
  expect(result).toContain('未找到同分支 PR')
  expect(result).not.toContain(url)
})

it('does not attribute a replaced checkout to its old binding', async () => {
  sources.set(join(root, 'Checkout'), 'other/app')
  const result = await ask()
  expect(result).toMatch(/不完整|无法核实|已变化/)
  expect(gitActivity).not.toHaveBeenCalled()
  expect(branchPulls).not.toHaveBeenCalled()
})

it('respects an explicit midnight-only window', async () => {
  await ask({ period: 'today', pr: true })
  expect(gitActivity).toHaveBeenCalledWith(
    join(root, 'Checkout'),
    Date.parse('2026-12-26T00:00:00+08:00'),
    now,
  )
})

it('runs a local Dream once, making a completed session available for review without enabling nightly imports', async () => {
  const cwd = join(root, 'Checkout')
  const sessions = join(root, 'codex', 'sessions', '2026', '12', '25')
  mkdirSync(join(cwd, '.git'), { recursive: true })
  mkdirSync(sessions, { recursive: true })
  const path = join(sessions, 'rollout-sample.jsonl')
  const lines = [
    { type: 'session_meta', payload: { id: 'sample', cwd, source: 'cli' } },
    { type: 'event_msg', payload: { type: 'user_message', message: '已完成私有对话' } },
    {
      type: 'event_msg',
      timestamp: new Date(priorAfternoon).toISOString(),
      payload: { type: 'task_complete', last_agent_message: '已实现一键退款。' },
    },
  ]
  writeFileSync(path, lines.map((line) => JSON.stringify(line)).join('\n') + '\n')
  utimesSync(path, priorAfternoon / 1000, priorAfternoon / 1000)
  const before = settings(ctx)
  expect(await ask()).not.toContain('一键退款')
  const result = await ask({ dream: true })
  expect(result).toContain('已实现一键退款')
  expect(result).not.toContain('私有对话')
  expect(log.items.some((item) => item.tool === 'manualDream' && item.status === 'done')).toBe(true)
  expect(await ask({ dream: true })).toContain('已实现一键退款')
  expect(await ask()).not.toContain('一键退款')
  expect(all(ctx, "SELECT id FROM memories WHERE kind='summary'")).toHaveLength(1)
  expect(all(ctx, 'SELECT id FROM jobs')).toEqual([])
  expect(settings(ctx)).toEqual(before)
})
it('limits a work-specific check to the work group', async () => {
  const personal = project('Notebook', '个人', 'me/notebook')
  const game = project('Adventure', '娱乐', 'game/adventure')
  const result = await ask({ groupName: '工作', pr: true })
  expect(result).toContain('Checkout')
  expect(result).not.toMatch(/Notebook|Adventure/)
  expect(vi.mocked(gitActivity).mock.calls.map(([path]) => path)).toEqual([join(root, 'Checkout')])
  expect(vi.mocked(branchPulls).mock.calls.map(([slug]) => slug)).toEqual([slug])
  expect(discoverGit).not.toHaveBeenCalledWith(personal)
  expect(discoverGit).not.toHaveBeenCalledWith(game)
})
it('does not infer actions from plain text or malformed filters', async () => {
  for (const opts of [
    '先手动 dream 一下吧',
    '今天工作分组有哪些 PR',
    { projectID: 'Checkout' },
    { projectId: '' },
    { dream: true, groupName: '工作' },
    { dream: true, projectId: 'Checkout' },
  ]) {
    await expect(ask(opts as ReviewOptions)).rejects.toThrow()
  }
  expect(gitActivity).not.toHaveBeenCalled()
  expect(discoverGit).not.toHaveBeenCalled()
  expect(branchPulls).not.toHaveBeenCalled()
  expect(log.items).toEqual([])
})

it('never falls back to a wider scope when an exact filter has no matches', async () => {
  project('CheckoutAdmin', '工作', 'org/admin')
  for (const options of [
    { projectId: 'checkout' },
    { projectId: 'Check' },
    { groupName: '工' },
    { groupName: '个人', projectId: 'Checkout' },
  ]) {
    expect(await ask({ ...options, pr: true })).toContain('没有已绑定的本地仓库')
  }
  expect(gitActivity).not.toHaveBeenCalled()
  expect(discoverGit).not.toHaveBeenCalled()
  expect(branchPulls).not.toHaveBeenCalled()
  const result = await ask({ projectId: 'Checkout', groupName: '工作' })
  expect(result).toContain('Checkout')
  expect(result).not.toContain('CheckoutAdmin')
  expect(result).toContain('未查询 PR')
  expect(branchPulls).not.toHaveBeenCalled()
  expect(vi.mocked(gitActivity).mock.calls.map(([path]) => path)).toEqual([join(root, 'Checkout')])
})

it('aborts remote queries if bindings change during a local scan', async () => {
  vi.mocked(gitActivity).mockImplementationOnce(async () => {
    write(ctx, "UPDATE projects SET groupName='个人'")
    return local()
  })
  const result = await ask({ groupName: '工作', pr: true })
  expect(result).toContain('已变化')
  expect(result).not.toContain('Checkout')
  expect(branchPulls).not.toHaveBeenCalled()
})

it('shows saved Codex summaries only with opt-in throughout a scoped review', async () => {
  project('Notebook', '个人', 'me/notebook')
  for (const project of ['Checkout', 'Notebook']) {
    write(
      ctx,
      "INSERT INTO memories VALUES (?,?,?,NULL,'summary',?,?,0,1)",
      project,
      project,
      'Codex · 会话 example · 已完成' + project + '备份。',
      priorAfternoon,
      priorAfternoon,
    )
  }
  const opts = { projectId: 'Checkout' }
  expect(await ask(opts)).not.toContain('备份')
  saveSettings(ctx, { ...settings(ctx), codexSessions: true })
  const result = await ask(opts)
  expect(result).toContain('已完成Checkout备份')
  expect(result).not.toContain('Notebook')
  expect(log.items.some((item) => ['manualDream', 'codexProgress'].includes(item.tool ?? ''))).toBe(false)
  vi.mocked(gitActivity).mockImplementationOnce(async () => {
    saveSettings(ctx, { ...settings(ctx), codexSessions: false })
    return local()
  })
  expect(await ask(opts)).not.toContain('备份')
})

it('uses local calendar bounds for yesterday and the most recent seven days across DST', async () => {
  saveSettings(ctx, { ...settings(ctx), timezone: 'America/New_York' })
  const clock = Date.parse('2026-11-02T12:15:00-05:00')
  await workReview(ctx, { period: 'yesterday' }, log, clock)
  await workReview(ctx, { period: 'recent' }, log, clock)
  expect(vi.mocked(gitActivity).mock.calls.map(([, from, to]) => [from, to])).toEqual([
    [Date.parse('2026-11-01T00:00:00-04:00'), Date.parse('2026-11-02T00:00:00-05:00') - 1],
    [Date.parse('2026-10-27T00:00:00-04:00'), clock],
  ])
})
