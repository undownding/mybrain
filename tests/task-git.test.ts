import { randomUUID } from 'node:crypto'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { git } from '../server/agent-git.ts'
import { bindOperations, chatTools, decide } from '../server/chat-tools.ts'
import type { ChatOperation, Run, Space } from '../server/contracts.ts'
import { one, openSpace, write } from '../server/db.ts'
import { prepareTaskTree } from '../server/task-git.ts'
import { fetchCommits, remoteHeads } from '../server/task-remote.ts'
import { details, propose, runNext } from '../server/tasks.ts'

vi.mock('../server/task-remote.ts', () => ({ remoteHeads: vi.fn(), fetchCommits: vi.fn() }))

let ctx: Space, root: string, repo: string, stable: string, main: string
const task = { repoId: 'r', goal: '检查差异', acceptance: '列出变更' }
const run = () => one<Run>(ctx, 'SELECT * FROM runs')!
const head = async (path: string) => (await git(path, ['rev-parse', 'HEAD'])).trim()
async function commit(path: string, text: string) {
  writeFileSync(join(path, 'version'), text)
  await git(path, ['add', '.'])
  await git(path, ['-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-qm', text])
  return head(path)
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'mb-task-git-'))
  ctx = openSpace('work', root)
  repo = mkdtempSync(join(root, 'repo-'))
  write(ctx, "INSERT INTO projects VALUES('p','示例','','','',1,1)")
  write(ctx, "INSERT INTO repos VALUES('r','p','example/demo',?)", repo)
  await git(repo, ['init', '-q', '-b', 'main'])
  writeFileSync(join(repo, '.gitignore'), 'ignored\n')
  stable = await commit(repo, 'stable')
  await git(repo, ['branch', 'release/v1'])
  main = await commit(repo, 'main')
})

afterEach(() => {
  vi.resetAllMocks()
  ctx.db.close()
  rmSync(root, { recursive: true, force: true })
})

async function ask(name: string, args: object, text = '派工') {
  const id = Number(
    write(ctx, "INSERT INTO today_messages(role,text,createdAt) VALUES('user',?,1)", text).lastInsertRowid,
  )
  const result = await chatTools(ctx, 'today', id, text, () => true).invoke(name, args)
  const [card] = bindOperations(ctx, 'today', id, randomUUID())
  return { result, card }
}
async function confirm(card: ChatOperation) {
  expect(card?.state).toBe('pending')
  const { operation } = await decide(ctx, { scope: 'today', id: card.id, decision: 'confirm' })
  expect(operation?.state, operation?.result).toBe('applied')
  return operation!.result
}
async function work() {
  let prepared: (Awaited<ReturnType<typeof prepareTaskTree>> & { threadId: string | null }) | undefined
  expect(
    await runNext(ctx, async (req) => {
      prepared = { ...(await prepareTaskTree(req)), threadId: req.run.threadId }
      if (!req.run.threadId) req.progress({ threadId: 'original' })
      return { summary: '已核查', diff: '' }
    }),
  ).toBe(true)
  return prepared
}

it('预览固定分支与 PR，确认后才获取缺失对象，并从指定基线创建独立工作树', async () => {
  const remote = mkdtempSync(join(root, 'pr-'))
  await git(remote, ['init', '-q'])
  const pr = await commit(remote, 'pr')
  vi.mocked(remoteHeads).mockResolvedValue({ 'refs/pull/42/head': pr })
  vi.mocked(fetchCommits).mockImplementation(async () => {
    cpSync(join(remote, '.git/objects'), join(repo, '.git/objects'), { recursive: true })
  })
  const refs = { baseRef: 'release/v1', compareRef: 'pr/42' }
  const { card } = await ask('dispatch_task', { ...task, ...refs })
  expect(card.detail).toContain('本机 Codex 的登录账号')
  for (const value of [refs.baseRef, stable, refs.compareRef, pr]) expect(card.detail).toContain(value)
  expect(remoteHeads).toHaveBeenCalledWith(expect.objectContaining({ path: repo }), ['refs/pull/42/head'])
  expect(run()).toBeUndefined()
  await confirm(card)
  expect(fetchCommits).not.toHaveBeenCalled()
  expect(run()).toMatchObject({ status: 'queued', worktree: null })
  const prepared = await work()
  expect(prepared).toMatchObject({
    base: { ref: refs.baseRef, sha: stable },
    compare: { ref: refs.compareRef, sha: pr },
  })
  expect(fetchCommits).toHaveBeenCalledWith(expect.anything(), [pr], expect.any(AbortSignal))
  expect(await head(prepared!.tree)).toBe(stable)
  expect(await git(prepared!.tree, ['show', prepared!.compare!.sha + ':version'])).toBe('pr')
  expect(await head(repo)).toBe(main)
  expect((await ask('get_run', { runId: run().id })).result).toMatchObject({
    status: 'review',
    git: { ...refs, baseSha: stable, compareSha: pr, pending: 0 },
  })
})

it.each(['移动', '删除'])('预览后%s本地分支会停止派工，不回退到 HEAD 或同名标签', async (change) => {
  const baseRef = 'release/v1'
  const { card } = await ask('dispatch_task', { ...task, baseRef })
  if (change === '移动') await git(repo, ['branch', '-f', baseRef, 'main'])
  else {
    await git(repo, ['branch', '-D', baseRef])
    await git(repo, ['tag', baseRef, stable])
    expect((await ask('dispatch_task', { ...task, baseRef })).result).toHaveProperty('error')
  }
  await confirm(card)
  expect(await work()).toBeUndefined()
  expect(run()).toMatchObject({ status: 'failed', worktree: null, threadId: null })
  expect(remoteHeads).not.toHaveBeenCalled()
})

it('确认之后对照 PR 更新时不获取新版本或启动任务', async () => {
  vi.mocked(remoteHeads).mockResolvedValueOnce({ 'refs/pull/42/head': main })
  const { card } = await ask('dispatch_task', { ...task, baseRef: stable, compareRef: 'pr/42' })
  await confirm(card)
  vi.mocked(remoteHeads).mockResolvedValueOnce({ 'refs/pull/42/head': 'a'.repeat(40) })
  expect(await work()).toBeUndefined()
  expect(run()).toMatchObject({
    status: 'failed',
    worktree: null,
    summary: expect.stringContaining('已变化'),
  })
  expect(fetchCommits).not.toHaveBeenCalled()
})

async function oldReview() {
  await confirm((await ask('dispatch_task', task)).card)
  const prepared = await work()
  expect(run()).toMatchObject({ status: 'review', threadId: 'original' })
  expect(await head(prepared!.tree)).toBe(main)
  return { tree: prepared!.tree, resume: { runId: run().id, action: 'continue' } }
}

it('白龙派工明确展示 PR 授权，续跑沿用原模式，查询与验收使用任务 PR', async () => {
  const { card } = await ask('dispatch_task', { ...task, goal: '修复同步' })
  expect(card.title).toContain('自动交付 PR')
  expect(card.detail).toContain('推送到 example/demo 的独立分支')
  expect(card.detail).toContain('推送前不再确认')
  expect(run()).toBeUndefined()
  await confirm(card)
  const runId = run().id
  expect(details(ctx, runId).run).toMatchObject({ delivery: 'pr', prUrl: null })
  await work()
  const prUrl = 'https://github.com/example/demo/pull/42'
  write(ctx, 'UPDATE run_delivery SET prUrl=? WHERE runId=?', prUrl, runId)
  const linked = { id: runId, delivery: 'pr', prUrl }
  expect((await ask('get_run', { runId })).result).toMatchObject(linked)
  expect((await ask('list_runs', { issueId: run().issueId })).result).toMatchObject([linked])
  const resume = await ask('run_action', { runId, action: 'continue', followup: '修复重试逻辑' })
  expect(resume.card.detail).toContain('更新已关联的 PR')
  expect(resume.card.detail).toContain(prUrl)
  await confirm(resume.card)
  expect(details(ctx, runId).run).toMatchObject(linked)
  await work()
  const accept = { runId, action: 'accept' }
  expect((await ask('run_action', { ...accept, delivery: 'local' })).result).toHaveProperty('error')
  const receipt = await confirm((await ask('run_action', accept)).card)
  expect(receipt).toContain(prUrl)
  expect(receipt).not.toContain('尚未整合')
})

it.each([
  ['只在本地修改，不要推送', { delivery: 'pr' }],
  ['修复同步', { delivery: 'local' }],
  ['修复同步', { delivery: 'pr', acceptance: '不要推送' }],
])('白龙派工按用户原话和任务要求限制交付 · %s %j', async (text, changes) => {
  const { card } = await ask('dispatch_task', { ...task, ...changes }, text)
  expect(card.title).toContain('仅本地交付')
  expect(card.detail).toContain('不自动推送')
  await confirm(card)
  expect(details(ctx, run().id).run.delivery).toBe('local')
})

it('未绑定 GitHub 时不能授权推送，交付方式变更后旧续跑卡失效', async () => {
  write(ctx, "UPDATE repos SET slug='' WHERE id='r'")
  const { card } = await ask('dispatch_task', { ...task, delivery: 'pr' })
  expect(card.title).toContain('仅本地交付')
  await confirm(card)
  const runId = run().id
  expect(details(ctx, runId).run.delivery).toBe('local')
  await work()
  const resume = await ask('run_action', { runId, action: 'continue' })
  write(ctx, "UPDATE run_delivery SET delivery='pr' WHERE runId=?", runId)
  const result = await decide(ctx, { scope: 'today', id: resume.card.id, decision: 'confirm' })
  expect(result.operation?.state).toBe('failed')
  expect(run().status).toBe('review')
})

it('确认时核对原始要求，续跑可以明确改选交付方式，补充要求可禁止推送', async () => {
  write(ctx, "INSERT INTO issues VALUES('i','p','同步','todo',NULL,1,1,NULL,NULL,NULL)")
  const runId = propose(ctx, 'i', 'r', '修复同步，不要推送', '测试通过')
  const confirmTask = { runId, action: 'confirm', delivery: 'pr' }
  await confirm((await ask('run_action', confirmTask)).card)
  expect(details(ctx, runId).run.delivery).toBe('local')
  await work()
  const resume = { runId, action: 'continue', delivery: 'pr' }
  await confirm((await ask('run_action', resume, '继续并创建 PR')).card)
  expect(details(ctx, runId).run.delivery).toBe('pr')
  await work()
  await confirm((await ask('run_action', { ...resume, followup: '本轮不要推送' })).card)
  expect(details(ctx, runId).run.delivery).toBe('local')
})

it('升级前无交付授权的派工卡和旧任务续跑均保留本地交付', async () => {
  const { card } = await ask('dispatch_task', { ...task, goal: '修复同步' })
  write(ctx, "UPDATE chat_operations SET payload=json_remove(payload,'$.a.delivery') WHERE id=?", card.id)
  await confirm(card)
  const runId = run().id
  expect(details(ctx, runId).run.delivery).toBe('local')
  await work()
  write(ctx, 'DELETE FROM run_delivery WHERE runId=?', runId)
  const legacy = { delivery: null, prUrl: null }
  expect((await ask('list_runs', {})).result).toMatchObject([legacy])
  expect((await ask('get_run', { runId })).result).toMatchObject(legacy)
  const resume = await ask('run_action', { runId, action: 'continue' })
  expect(resume.card.title).toContain('仅本地交付')
  await confirm(resume.card)
  expect(details(ctx, runId).run.delivery).toBe('local')
})

it('在原待验收任务上纠正基线，后续继续保留工作树、线程和两端提交', async () => {
  const { tree, resume } = await oldReview()
  vi.mocked(remoteHeads).mockResolvedValue({ 'refs/heads/fix': stable })
  const { card } = await ask('run_action', { ...resume, baseRef: 'origin/fix', compareRef: 'main' })
  expect(card.detail).toContain('本机 Codex 的登录账号')
  expect(card.detail).toContain(main)
  expect(card.detail).toContain(stable)
  await confirm(card)
  expect(await head(tree)).toBe(main)
  const corrected = await work()
  expect(corrected).toMatchObject({
    tree,
    threadId: 'original',
    base: { sha: stable },
    compare: { sha: main },
  })
  expect(await head(tree)).toBe(stable)
  vi.mocked(remoteHeads).mockClear().mockResolvedValue({ 'refs/heads/fix': main })
  await commit(repo, 'next')
  writeFileSync(join(tree, 'version'), 'partial')
  await confirm((await ask('run_action', resume)).card)
  expect(await work()).toEqual(corrected)
  expect(remoteHeads).not.toHaveBeenCalled()
  expect(readFileSync(join(tree, 'version'), 'utf8')).toBe('partial')
})

it('预览和实际切换前都检查任务树，包括被忽略文件', async () => {
  const { tree, resume } = await oldReview()
  const args = { ...resume, baseRef: 'release/v1' }
  const { card } = await ask('run_action', args)
  writeFileSync(join(tree, 'ignored'), 'keep')
  expect((await ask('run_action', args)).result).toHaveProperty('error')
  await confirm(card)
  expect(await work()).toBeUndefined()
  expect(run()).toMatchObject({ status: 'failed', threadId: 'original', worktree: tree })
  expect(await head(tree)).toBe(main)
  expect(readFileSync(join(tree, 'ignored'), 'utf8')).toBe('keep')
})
