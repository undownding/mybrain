import { mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { codexTurn } from '../server/agent-codex.ts'
import { deliveryRecord, recordTaskPull } from '../server/run-delivery.ts'
import { deliveryMode } from '../server/task-delivery-policy.ts'
import { git, worktree } from '../server/agent-git.ts'
import type { AgentRequest, Repo, Run, Space } from '../server/contracts.ts'
import { one, openSpace, write } from '../server/db.ts'
import { publishPull } from '../server/pr-remote.ts'
import { createTaskPull } from '../server/task-pr.ts'
import { taskPullServer } from '../server/task-pr-mcp.ts'
import { remoteHeads } from '../server/task-remote.ts'
import { act, details, lookup, propose, runNext } from '../server/tasks.ts'

vi.mock('../server/agent-codex.ts', () => ({ codexTurn: vi.fn() }))
vi.mock('../server/pr-remote.ts', () => ({ publishPull: vi.fn() }))
vi.mock('../server/task-remote.ts', () => ({
  remoteDefaultBranch: async () => 'develop',
  remoteHeads: vi.fn(),
  fetchCommits: vi.fn(),
}))

const slug = 'example/demo'
const url = 'https://github.com/' + slug + '/pull/17'
const input = { title: '修复同步', body: '补齐离线重试测试' }
const target = { ...input, base: 'develop' }
const identity = ['-c', 'user.name=Test', '-c', 'user.email=test@example.org']
let root: string, ctx: Space, req: AgentRequest, tree: string, baseSha: string
const approve = vi.fn<AgentRequest['approve']>()

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'mb-task-pr-'))
  ctx = openSpace('work', root)
  const path = mkdtempSync(join(root, 'repo-'))
  write(ctx, "INSERT INTO projects VALUES('p','示例','','','',1,1)")
  write(ctx, "INSERT INTO repos VALUES('r','p',?,?)", slug, path)
  write(ctx, "INSERT INTO issues VALUES('i','p','同步','doing',NULL,1,1,NULL,NULL,NULL)")
  await git(path, ['init', '-q', '-b', 'develop'])
  await git(path, ['remote', 'add', 'origin', 'https://github.com/' + slug + '.git'])
  writeFileSync(join(path, 'sync.txt'), 'original\n')
  writeFileSync(join(path, 'obsolete.txt'), 'obsolete\n')
  await git(path, ['add', '.'])
  await git(path, [...identity, 'commit', '-qm', 'initial'])
  await git(path, [...identity, 'commit', '--allow-empty', '-qm', 'base'])
  baseSha = (await git(path, ['rev-parse', 'HEAD'])).trim()
  await git(path, ['update-ref', 'refs/remotes/origin/develop', baseSha])
  await git(path, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/develop'])

  const id = propose(ctx, 'i', 'r', input.title, input.body)
  const repo = lookup<Repo>(ctx, 'repos', 'r')
  tree = await worktree(ctx, repo, lookup<Run>(ctx, 'runs', id))
  write(ctx, "UPDATE runs SET status='running',worktree=? WHERE id=?", tree, id)
  write(ctx, "INSERT INTO jobs VALUES(?,'run','running',1,NULL)", id)
  req = {
    ctx,
    repo,
    run: lookup<Run>(ctx, 'runs', id),
    signal: new AbortController().signal,
    approve: approve.mockResolvedValue(true),
    progress: vi.fn(),
    event: vi.fn(),
  }
  vi.mocked(remoteHeads).mockImplementation(async (_, refs) => {
    if (refs.some((ref) => ref !== 'refs/heads/develop')) throw Error('Unknown branch')
    return { 'refs/heads/develop': baseSha }
  })
  vi.mocked(publishPull).mockResolvedValue(url)
})

afterEach(() => {
  vi.resetAllMocks()
  ctx.db.close()
  rmSync(root, { recursive: true, force: true })
})

function snapshot(path: string) {
  return Promise.all([
    git(path, ['rev-parse', 'HEAD']),
    git(path, ['branch', '--show-current']),
    git(path, ['ls-files', '--stage']),
    git(path, ['diff']),
    git(path, ['status', '--porcelain', '--untracked-files=all']),
  ])
}

it.each([target, input])('经批准只发布任务树快照，保留两个工作树与暂存区 %j', async (params) => {
  const main = req.repo.path
  for (const path of [main, tree]) {
    writeFileSync(join(path, 'sync.txt'), 'staged\n')
    await git(path, ['add', 'sync.txt'])
  }
  writeFileSync(join(main, 'sync.txt'), 'local edit\n')
  writeFileSync(join(tree, 'sync.txt'), 'fixed\n')
  writeFileSync(join(tree, 'retry.txt'), 'new test\n')
  unlinkSync(join(tree, 'obsolete.txt'))
  const before = await Promise.all([snapshot(main), snapshot(tree)])
  approve.mockImplementationOnce(async () => {
    expect(publishPull).not.toHaveBeenCalled()
    return true
  })

  await expect(createTaskPull(req, tree, baseSha, params)).resolves.toBe(url)
  expect(approve).toHaveBeenCalledTimes(1)
  for (const part of [
    slug,
    target.base,
    target.title,
    target.body,
    'sync.txt',
    'retry.txt',
    'obsolete.txt',
  ])
    expect(approve.mock.calls[0][0]).toContain(part)
  expect(remoteHeads).toHaveBeenCalledWith(req.repo, ['refs/heads/develop'])
  expect(publishPull).toHaveBeenCalledTimes(1)
  const { revision } = vi.mocked(publishPull).mock.calls[0][1]
  expect(publishPull).toHaveBeenCalledWith(
    req.repo,
    { ...target, head: 'mybrain/' + req.run.id, parent: baseSha, revision },
    req.signal,
  )
  expect((await git(main, ['show', '-s', '--format=%P', revision])).trim()).toBe(baseSha)
  expect(await git(main, ['ls-tree', '-r', '--name-only', revision])).toBe('retry.txt\nsync.txt\n')
  expect(await git(main, ['show', revision + ':sync.txt'])).toBe('fixed\n')
  expect(await git(main, ['show', revision + ':retry.txt'])).toBe('new test\n')
  expect(await Promise.all([snapshot(main), snapshot(tree)])).toEqual(before)
  expect(readFileSync(join(tree, 'retry.txt'), 'utf8')).toBe('new test\n')
})

it.each(['拒绝', '修改文件', '新增文件', '更换仓库绑定', '停止任务'])(
  '审批期间%s不发布',
  async (change) => {
    writeFileSync(join(tree, 'sync.txt'), 'fixed\n')
    approve.mockImplementationOnce(async () => {
      if (change === '修改文件') writeFileSync(join(tree, 'sync.txt'), 'changed\n')
      if (change === '新增文件') writeFileSync(join(tree, 'late.txt'), 'late\n')
      if (change === '更换仓库绑定') write(ctx, "UPDATE repos SET slug='example/other' WHERE id='r'")
      if (change === '停止任务') write(ctx, "UPDATE runs SET status='interrupted' WHERE id=?", req.run.id)
      return change !== '拒绝'
    })
    await expect(createTaskPull(req, tree, baseSha, target)).rejects.toThrow()
    expect(approve).toHaveBeenCalledTimes(1)
    expect(publishPull).not.toHaveBeenCalled()
  },
)

it.each(['自主修复', '敏感内容', '敏感正文', '空变更', '错误目标分支'])('%s不能创建 PR', async (reason) => {
  if (reason === '自主修复') req.repair = true
  const sensitive = 'api_key=' + 'fixture-only'
  if (reason !== '空变更')
    writeFileSync(join(tree, 'sync.txt'), reason === '敏感内容' ? sensitive : 'fixed\n')
  const params = { ...target }
  if (reason === '错误目标分支') params.base = 'missing'
  if (reason === '敏感正文') params.body = sensitive
  await expect(createTaskPull(req, tree, baseSha, params)).rejects.toThrow()
  expect(approve).not.toHaveBeenCalled()
  expect(publishPull).not.toHaveBeenCalled()
})

it('即使提交内容相同，也不会把目标分支没有的本地基线提交一并发布', async () => {
  const previous = (await git(tree, ['rev-parse', 'HEAD^'])).trim()
  vi.mocked(remoteHeads).mockResolvedValue({ 'refs/heads/develop': previous })
  writeFileSync(join(tree, 'sync.txt'), 'fixed\n')
  await expect(createTaskPull(req, tree, baseSha, target)).rejects.toThrow()
  expect(approve).not.toHaveBeenCalled()
  expect(publishPull).not.toHaveBeenCalled()
})

it('拒绝后不会在主仓库留下未批准的文件对象', async () => {
  writeFileSync(join(tree, 'draft.txt'), 'unapproved draft')
  const id = (await git(tree, ['hash-object', 'draft.txt'])).trim()
  approve.mockResolvedValueOnce(false)
  await expect(createTaskPull(req, tree, baseSha, target)).rejects.toThrow(/未获批准/)
  await expect(git(req.repo.path, ['cat-file', '-e', id])).rejects.toThrow()
})

it('只接受本轮的 MCP 凭据，拒绝其他仓库参数，自主修复无工具', async () => {
  expect(await taskPullServer({ ...req, repair: true }, tree, baseSha)).toBeUndefined()
  using server = (await taskPullServer(req, tree, baseSha))!
  const call = (key: string, args: unknown) =>
    fetch(server.config.url, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'create_pull_request', arguments: args },
      }),
    })
  writeFileSync(join(tree, 'sync.txt'), 'fixed\n')
  expect((await call('wrong', target)).status).toBe(403)
  const key = server.env.MYBRAIN_PR_BEARER
  expect(await (await call(key, { ...target, repo: 'other/project' })).json()).toMatchObject({
    result: { isError: true },
  })
  expect(approve).not.toHaveBeenCalled()
  expect(await (await call(key, target)).json()).toMatchObject({ result: { content: [{ text: url }] } })
  expect(approve).toHaveBeenCalledTimes(1)
  expect(publishPull).toHaveBeenCalledTimes(1)
})

it('允许测试里的鉴权挑战和按字段名构造的占位值，仍拦截同一行的凭据', async () => {
  const file = join(tree, 'headers.test.ts')
  const fixture =
    "const header = 'Bearer error_description=\"denied\"'\nconst cfg = { DEMO_API_KEY: 'private-demo-key' }"
  writeFileSync(file, fixture + ', token=' + 'hidden-secret')
  await expect(createTaskPull(req, tree, baseSha, target)).rejects.toThrow()
  expect(approve).not.toHaveBeenCalled()
  writeFileSync(file, fixture)
  await expect(createTaskPull(req, tree, baseSha, target)).resolves.toBe(url)
})

it.each(['隐藏路径', '二进制文件', '软链接', '大文件'])('不上传%s', async (kind) => {
  const file = join(tree, kind === '隐藏路径' ? '.env.local' : 'source.txt')
  if (kind === '软链接') symlinkSync('sync.txt', file)
  else if (kind === '二进制文件') writeFileSync(file, Buffer.from([0, 127]))
  else writeFileSync(file, 'x'.repeat(kind === '大文件' ? 512 * 1024 : 1))
  await expect(createTaskPull(req, tree, baseSha, target)).rejects.toThrow()
  expect(approve).not.toHaveBeenCalled()
  expect(publishPull).not.toHaveBeenCalled()
})

function prepareRun() {
  write(ctx, "UPDATE runs SET title='私人项目代号',status='review' WHERE id=?", req.run.id)
  write(ctx, "UPDATE jobs SET state='review' WHERE id=?", req.run.id)
}

async function resume(
  text: string,
  mode?: 'pr' | 'local',
  options = { blocked: false, draft: true },
  followup = '',
) {
  const id = req.run.id
  act(ctx, id, 'continue', followup, undefined, mode)
  vi.mocked(codexTurn).mockImplementationOnce(async (request, path) => {
    expect(path).toBe(tree)
    if (options.draft) request.preparePull?.(input)
    writeFileSync(join(path, 'sync.txt'), text + '\n')
    return { summary: '私人执行日志', blocked: options.blocked }
  })
  await runNext(ctx)
  return details(ctx, id).run
}

it('成功后才交付并关联，续跑可幂等核对或在原 PR 追加提交，保留独立工作树', async () => {
  prepareRun()
  const original = await snapshot(req.repo.path)
  const run = await resume('fixed', 'pr')
  expect(run).toMatchObject({ status: 'review', delivery: 'pr', prUrl: url })
  expect(run.summary).toContain('[PR #17](' + url + ') 已关联原事项')
  expect(lookup(ctx, 'issues', 'i')).toMatchObject({ prUrl: url, status: 'review' })
  expect(one(ctx, 'SELECT 1 FROM approvals')).toBeUndefined()
  const calls = vi.mocked(publishPull).mock.calls
  const first = calls[0][1]
  expect(first).toMatchObject({ ...target, parent: baseSha, head: 'mybrain/' + run.id })
  expect(first.previous).toBeUndefined()
  expect(await git(tree, ['log', '-1', '--format=%s', first.revision])).not.toContain('私人项目代号')
  expect(deliveryRecord(ctx, run.id)).toMatchObject({ revision: first.revision, delivered: 1 })
  const previous = { url, revision: first.revision }
  await resume('fixed')
  expect(calls[1][1]).toEqual({ ...first, previous })
  await resume('second')
  const next = calls[2][1]
  expect(next.previous).toEqual(previous)
  expect((await git(tree, ['show', '-s', '--format=%P', next.revision])).trim()).toBe(first.revision)
  expect(await git(tree, ['show', next.revision + ':sync.txt'])).toBe('second\n')
  expect(await snapshot(req.repo.path)).toEqual(original)
  expect((await git(tree, ['rev-parse', 'HEAD'])).trim()).toBe(baseSha)
  expect(await resume('original')).toMatchObject({
    status: 'failed',
    prUrl: url,
    summary: expect.stringContaining('原 PR'),
  })
  expect(await resume('local', 'local')).toMatchObject({ status: 'review', prUrl: url, delivery: 'local' })
  expect(deliveryRecord(ctx, run.id)).toMatchObject({ revision: next.revision, delivered: 0 })
  expect(publishPull).toHaveBeenCalledTimes(3)
})

it('模型未提供草稿时仍交付，避免把私人标题、执行日志或错误链接发往 GitHub', async () => {
  prepareRun()
  const existing = 'https://github.com/example/demo/pull/22'
  write(ctx, 'UPDATE issues SET prUrl=? WHERE id=?', existing, 'i')
  const run = await resume('fixed', 'pr', { blocked: false, draft: false })
  expect(run).toMatchObject({
    status: 'review',
    prUrl: url,
    summary: expect.stringContaining('已保留原关联'),
  })
  expect(lookup(ctx, 'issues', 'i')).toMatchObject({ prUrl: existing })
  const published = vi.mocked(publishPull).mock.calls[0][1]
  expect(JSON.stringify(published)).not.toMatch(/私人|pull\/22/)
  expect(() => recordTaskPull(ctx, run, req.repo, existing)).toThrow()
  expect(() => recordTaskPull(ctx, run, req.repo, 'https://github.com/example/other/pull/17')).toThrow()
})

it('远端结果不明时保留差异并标记受阻，重试使用同一提交', async () => {
  prepareRun()
  vi.mocked(publishPull).mockRejectedValueOnce(Error('raw private failure'))
  const failed = await resume('fixed', 'pr')
  expect(failed).toMatchObject({ status: 'failed', prUrl: null, diff: expect.stringContaining('+fixed') })
  expect(failed.summary).toContain('PR 交付未确认')
  expect(failed.summary).not.toContain('raw private failure')
  expect(lookup(ctx, 'issues', 'i')).toMatchObject({ prUrl: null, status: 'blocked' })
  expect(await resume('fixed', undefined, { blocked: false, draft: false })).toMatchObject({
    status: 'review',
    prUrl: url,
  })
  const calls = vi.mocked(publishPull).mock.calls
  expect(calls[1][1].revision).toBe(calls[0][1].revision)
})

it('本地、无内容、受阻或明确禁止推送时不调用远端', async () => {
  prepareRun()
  expect(await resume('fixed', 'local')).toMatchObject({ status: 'review', delivery: 'local' })
  expect(await resume('original', 'pr')).toMatchObject({ status: 'review', prUrl: null })
  expect(await resume('unfinished', 'pr', { draft: true, blocked: true })).toMatchObject({
    status: 'failed',
    prUrl: null,
  })
  expect(await resume('fixed', 'pr', undefined, '不推送、不部署')).toMatchObject({
    status: 'review',
    delivery: 'local',
  })
  await expect(createTaskPull(req, tree, baseSha, target)).rejects.toThrow(/交付方式/)
  expect(remoteHeads).not.toHaveBeenCalled()
  expect(publishPull).not.toHaveBeenCalled()
  expect(approve).not.toHaveBeenCalled()
})

it('只在派工授权且没有明确限制时交付', () => {
  for (const text of [
    '不要创建 PR',
    '只改本地',
    '不推送、不部署',
    '只跑测试',
    '仅保留在本地',
    '不要提交',
    'do not create a PR',
    'without pushing',
    'keep it local',
    '先别开 PR',
  ]) {
    expect(deliveryMode(slug, text, 'pr'), text).toBe('local')
  }
  expect(deliveryMode(slug, '修复登录，提 PR，不合并、不部署')).toBe('pr')
  expect(deliveryMode('', '新功能')).toBe('local')
  expect(deliveryMode(slug, '创建 PR', 'local')).toBe('local')
  expect(deliveryMode(slug, '创建 PR', null)).toBe('local')
})

it('验收后补录核实过的 PR 保留完成状态，撤销待整合提醒且不授予后续推送权限', () => {
  prepareRun()
  write(ctx, "INSERT INTO followup_projects VALUES('p',1,'g')")
  write(ctx, "UPDATE runs SET diff='verified change' WHERE id=?", req.run.id)
  act(ctx, req.run.id, 'accept')
  const run = details(ctx, req.run.id).run
  expect(one(ctx, 'SELECT 1 FROM followup_integrations')).toBeDefined()
  expect(recordTaskPull(ctx, run, req.repo, url)).toBe(true)
  expect(recordTaskPull(ctx, run, req.repo, url)).toBe(true)
  expect(one(ctx, 'SELECT 1 FROM followup_integrations')).toBeUndefined()
  expect(details(ctx, run.id).run).toMatchObject({ status: 'accepted', delivery: 'local', prUrl: url })
  expect(lookup(ctx, 'issues', 'i')).toMatchObject({ status: 'done', prUrl: url })
})
