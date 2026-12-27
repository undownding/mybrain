import { mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { git, worktree } from '../server/agent-git.ts'
import type { AgentRequest, Repo, Run, Space } from '../server/contracts.ts'
import { openSpace, write } from '../server/db.ts'
import { publishPull } from '../server/pr-remote.ts'
import { createTaskPull } from '../server/task-pr.ts'
import { taskPullServer } from '../server/task-pr-mcp.ts'
import { remoteHeads } from '../server/task-remote.ts'
import { lookup, propose } from '../server/tasks.ts'

vi.mock('../server/pr-remote.ts', () => ({ publishPull: vi.fn() }))
vi.mock('../server/task-remote.ts', () => ({ remoteHeads: vi.fn(), fetchCommits: vi.fn() }))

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
