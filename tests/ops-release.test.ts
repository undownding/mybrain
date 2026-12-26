import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { actionStatus, bindOperations, chatTools, decide, withOperations } from '../server/chat-tools.ts'
import type { ChatOperation, Repo, Run, Space } from '../server/contracts.ts'
import { diffTree } from '../server/agent-git.ts'
import { one, openSpace, write } from '../server/db.ts'
import { pushFastForward } from '../server/push-remote.ts'
import { localHost, localQueue, selfRepository, webRelease } from '../server/self-deploy.ts'
import { remoteHeads } from '../server/task-remote.ts'
import { commit, deploy, push, requestedSteps } from '../server/release-intent.ts'

vi.mock('../server/task-remote.ts', () => ({ remoteHeads: vi.fn(), fetchCommits: vi.fn() }))
vi.mock('../server/push-remote.ts', () => ({ pushFastForward: vi.fn() }))
vi.mock('../server/self-deploy.ts', () => ({
  localHost: { inspect: vi.fn() },
  localQueue: vi.fn(),
  selfRepository: vi.fn(),
  webRelease: vi.fn(),
}))

const scope = 'today'
const paths = ['banner.ts', 'theme.ts']
const args = { repoId: 'r', message: 'Update theme and banner', paths }
const dark = 'push & commit，重新部署，我看看效果'
const banner = '提交 & 部署'
const job = randomUUID()
const prior = randomUUID()
const submit = vi.fn()
const status = vi.fn()
let ctx: Space, root: string, repo: string, base: string, remote: string

async function git(...argv: string[]) {
  const env = { HOME: root, PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: '' }
  return (await promisify(execFile)('git', argv, { cwd: repo, env })).stdout.trim()
}
function session(text: string) {
  const owner = Number(
    write(ctx, "INSERT INTO today_messages(role,text,createdAt) VALUES('user',?,1)", text).lastInsertRowid,
  )
  const reply = randomUUID()
  const tools = chatTools(ctx, scope, owner, text, () => true)
  return { ...tools, reply, cards: () => bindOperations(ctx, scope, owner, reply) }
}
const click = (card: ChatOperation, decision = 'confirm') => decide(ctx, { id: card.id, scope, decision })
const read = (card: ChatOperation) => actionStatus(ctx, { id: card.id, scope })

async function propose(text: string) {
  const chat = session(text)
  for (const path of paths) writeFileSync(join(repo, path), 'new\n')
  expect(await chat.invoke(commit, args)).toMatchObject({ state: 'pending' })
  expect(await chat.invoke(deploy, {})).toHaveProperty('error')
  expect(await chat.invoke(push, { repoId: 'r' })).toHaveProperty('error')
  const cards = chat.cards()
  expect(cards).toHaveLength(1)
  return { first: cards[0], reply: chat.reply }
}

beforeEach(async () => {
  vi.resetAllMocks()
  root = mkdtempSync(join(tmpdir(), 'mb-release-'))
  repo = join(root, 'repo')
  mkdirSync(repo)
  ctx = openSpace('work', root)
  write(ctx, "INSERT INTO projects VALUES('p','示例','','','',1,1)")
  write(ctx, "INSERT INTO repos VALUES('r','p','demo/test',?)", repo)
  await git('init', '--template=', '-q', '-b', 'main')
  await git('remote', 'add', 'origin', 'https://github.com/demo/test.git')
  for (const path of paths) writeFileSync(join(repo, path), 'old\n')
  await git('add', '.')
  await git('-c', 'user.name=T', '-c', 'user.email=t@example.org', 'commit', '-qm', 'fixture')
  base = remote = await git('rev-parse', 'HEAD')
  vi.mocked(remoteHeads).mockImplementation(async () => ({ 'refs/heads/main': remote }))
  vi.mocked(pushFastForward).mockImplementation(async (_repo, _branch, _before, revision) => {
    remote = revision
  })
  vi.mocked(selfRepository).mockReturnValue(repo)
  vi.mocked(localHost.inspect).mockImplementation(async () => ({
    revision: await git('rev-parse', 'HEAD'),
    branch: 'main',
    previous: prior,
    fingerprint: 'settings',
  }))
  submit.mockImplementation(async ({ revision }) => ({ id: job, revision, message: '已排队' }))
  vi.mocked(localQueue).mockReturnValue({ submit, status, close: vi.fn(), run: vi.fn() })
})
afterEach(() => {
  ctx.db.close()
  rmSync(root, { recursive: true, force: true })
})

it('暗色主题只发话一次，逐次确认提交、推送和本机部署，丢回执后按任务查询实际发布', async () => {
  const { first, reply } = await propose(dark)
  expect(first.detail).toContain('推送 → 本机部署')
  expect(await git('rev-parse', 'HEAD')).toBe(base)
  expect(remoteHeads).not.toHaveBeenCalled()
  await Promise.all([click(first), click(first)])
  const head = await git('rev-parse', 'HEAD')
  expect(head).not.toBe(base)
  const [committed, pushCard] = read(first).operations
  expect(committed.state).toBe('applied')
  expect(committed.canPreviewPush).toBeUndefined()
  expect(pushCard.tool).toBe(push)
  expect(pushCard.detail).toContain(head)
  expect(pushFastForward).not.toHaveBeenCalled()
  expect(localHost.inspect).not.toHaveBeenCalled()
  await Promise.all([click(pushCard), click(pushCard)])
  expect(pushFastForward).toHaveBeenCalledTimes(1)
  expect(remote).toBe(head)
  ctx.db.close()
  ctx = openSpace('work', root)
  const messages = withOperations<{ id: string; operations?: ChatOperation[] }>(ctx, [{ id: reply }], true)
  const rows = messages[0].operations!
  expect(rows.map((r) => r.state)).toEqual(['applied', 'applied', 'pending'])
  const deployment = rows[2]
  expect(deployment.tool).toBe(deploy)
  expect(deployment.detail).toContain(head)
  expect(submit).not.toHaveBeenCalled()
  await Promise.all([click(deployment), click(deployment)])
  expect(submit).toHaveBeenCalledTimes(1)
  status.mockImplementation((id) => ({
    id,
    revision: id === job ? head : base,
    phase: '构建中',
    finished: false,
  }))
  expect(read(deployment).operation!.deployment).toMatchObject({ finished: false, webRevision: null })
  vi.mocked(webRelease).mockReturnValue(prior)
  status.mockImplementation((id) => ({
    id,
    revision: id === job ? head : base,
    phase: '部署失败，已恢复并验证旧版本',
    finished: true,
  }))
  expect(read(deployment).operation!.deployment).toMatchObject({
    finished: true,
    revision: head,
    webRevision: base,
    phase: expect.stringContaining('已恢复'),
  })
  expect(status.mock.calls.every(([id]) => id === job || id === prior)).toBe(true)
  expect(submit).toHaveBeenCalledTimes(1)
})

it('Banner 一张写入卡，提交 & 部署仅生成部署预览，补推入口另行确认', async () => {
  const edit = session('修改 Banner 和主题')
  await Promise.all(
    paths.map((path) =>
      edit.invoke('write_file', { repoId: 'r', path, oldText: 'old', content: 'folded' }),
    ),
  )
  const changes = edit.cards()
  expect(changes).toHaveLength(1)
  expect(changes[0].detail.match(/\+folded/g)).toHaveLength(2)
  expect((await click(changes[0])).operations).toHaveLength(1)
  const chat = session(banner)
  await chat.invoke(commit, args)
  const [first] = chat.cards()
  const { operations } = await click(first)
  expect(operations.map((r) => r.tool)).toEqual([commit, deploy])
  expect(operations[0].result).toContain('未推送')
  expect(operations[0].canPreviewPush).toBe(true)
  expect(remoteHeads).not.toHaveBeenCalled()
  await click(operations[1])
  expect(submit).toHaveBeenCalledTimes(1)
  expect(remoteHeads).not.toHaveBeenCalled()
  await Promise.all([click(first, 'preview_push'), click(first, 'preview_push')])
  expect(read(first).operations.map((r) => r.tool)).toEqual([commit, deploy, push])
  expect(pushFastForward).not.toHaveBeenCalled()
})

it('写入接提交仅限已核对的文件，提交失败停止且不可重放', async () => {
  const chat = session('修改后提交并部署')
  const files = paths.map((path) => ({ path, oldText: 'old', content: 'new' }))
  await chat.invoke('write_files', { repoId: 'r', files })
  const [first] = chat.cards()
  writeFileSync(join(repo, 'other'), 'unrelated')
  const second = (await click(first)).operations[1]
  expect(second.detail).not.toContain('unrelated')
  writeFileSync(join(repo, paths[0]), 'changed')
  expect((await click(second)).operation!.state).toBe('failed')
  expect((await click(second)).operations).toHaveLength(2)
  expect(await git('rev-parse', 'HEAD')).toBe(base)
  expect(localHost.inspect).not.toHaveBeenCalled()
})

it('远端不可达时保留本地提交成功回执，不继续部署或重试', async () => {
  const { first } = await propose(dark)
  vi.mocked(remoteHeads).mockRejectedValueOnce(Error('private transport error'))
  const { operation, operations } = await click(first)
  expect(operations).toHaveLength(1)
  expect(operation!.state).toBe('applied')
  expect(operation!.result).toContain('后续步骤已停止')
  expect(operation!.result).not.toContain('private transport')
  await click(first)
  expect(remoteHeads).toHaveBeenCalledTimes(1)
  expect(localHost.inspect).not.toHaveBeenCalled()
})

it.each(['reject', 'drift', 'unknown'])('推送取消、漂移或无法验证立即中止 · %s', async (mode) => {
  const { first } = await propose(dark)
  const second = (await click(first)).operations[1]
  if (mode === 'drift') remote = await git('rev-parse', 'HEAD')
  if (mode === 'unknown') vi.mocked(pushFastForward).mockResolvedValueOnce(undefined)
  const { operations } = await click(second, mode === 'reject' ? 'reject' : 'confirm')
  expect(operations).toHaveLength(2)
  expect(operations[1].state).toBe(mode === 'reject' ? 'rejected' : 'failed')
  expect(localHost.inspect).not.toHaveBeenCalled()
  expect(submit).not.toHaveBeenCalled()
})

it('部署预览核对预期 SHA，点击时复核绑定和干净工作区', async () => {
  const { first } = await propose(banner)
  vi.mocked(localHost.inspect).mockResolvedValueOnce({
    branch: 'main',
    revision: base,
    previous: prior,
    fingerprint: 'x',
  })
  const stopped = await click(first)
  expect(stopped.operations).toHaveLength(1)
  expect(stopped.operation!.result).toContain('不符')
  writeFileSync(join(repo, paths[0]), 'next')
  const chat = session(banner)
  await chat.invoke(commit, { ...args, paths: [paths[0]] })
  const next = (await click(chat.cards()[0])).operations[1]
  writeFileSync(join(repo, 'unexpected'), 'drift')
  expect((await click(next)).operation!.state).toBe('failed')
  expect(submit).not.toHaveBeenCalled()
})

it('拒绝跨对话、过期、伪造目标和无意图的远端请求', async () => {
  for (const text of [
    '提交 & 部署',
    '提交，不要 push',
    '他说「push」',
    '能否 push？',
    '查一下推送状态',
    '提交 push.ts 并部署',
  ])
    expect(await session(text).invoke(push, { repoId: 'r' })).toHaveProperty('error')
  expect(remoteHeads).not.toHaveBeenCalled()
  const { first } = await propose(banner)
  await click(first)
  const action = { scope, id: first.id, decision: 'preview_push' }
  await expect(decide(ctx, { ...action, scope: 'p' })).rejects.toThrow()
  await expect(decide(ctx, { ...action, revision: base })).rejects.toThrow()
  write(ctx, "INSERT INTO today_messages(role,text,createdAt) VALUES('system','reset',2)")
  await expect(decide(ctx, action)).rejects.toThrow()
  expect(remoteHeads).not.toHaveBeenCalled()
})

it('区分明确指令、积压提交和历史描述', () => {
  expect(requestedSteps(dark)).toEqual([commit, push, deploy])
  expect(requestedSteps('把改动提交并推送，然后部署')).toEqual([commit, push, deploy])
  expect(requestedSteps('提交 & 部署，不要 push')).toEqual([commit, deploy])
  expect(requestedSteps('已经提交，部署吧')).toEqual([deploy])
  for (const text of ['补推积压的两个提交', '把本地提交推送到 origin', 'push all local commits'])
    expect(requestedSteps(text)).toEqual([push])
})

it('验收、整合所选文件并本地提交、部署分别核对，保留任务树', async () => {
  const runId = randomUUID()
  const tree = join(ctx.dir, 'trees', runId)
  await git('worktree', 'add', '--quiet', '--detach', tree, 'HEAD')
  writeFileSync(join(tree, paths[0]), 'from task\n')
  write(
    ctx,
    "INSERT INTO issues(id,projectId,title,status,createdAt,updatedAt) VALUES('i','p','Banner','review',1,1)",
  )
  write(
    ctx,
    "INSERT INTO runs(id,issueId,projectId,repoId,goal,acceptance,status,worktree,createdAt,updatedAt) VALUES(?,'i','p','r','','','review',?,1,1)",
    runId,
    tree,
  )
  const diff = await diffTree(
    ctx,
    one<Repo>(ctx, 'SELECT * FROM repos')!,
    one<Run>(ctx, 'SELECT * FROM runs')!,
  )
  write(ctx, 'UPDATE runs SET diff=?', diff)
  const input = { runId, action: 'accept', integration: { paths: [paths[0]], message: 'Banner' } }
  expect(await session('验收').invoke('run_action', input)).toHaveProperty('error')
  const chat = session('验收后整合提交并部署')
  expect(await chat.invoke('run_action', input)).toMatchObject({ state: 'pending' })
  const accepted = await click(chat.cards()[0])
  expect(accepted.operation!.result).toContain('尚未整合')
  expect(await git('rev-parse', 'HEAD')).toBe(base)
  expect(accepted.operations[1].detail).toContain('+from task')
  const integrated = await click(accepted.operations[1])
  expect(integrated.operation!.result).toContain('已整合')
  expect(await git('-C', tree, 'rev-parse', 'HEAD')).toBe(base)
  expect(integrated.operations[2].tool).toBe(deploy)
  expect(submit).not.toHaveBeenCalled()
  expect(remoteHeads).not.toHaveBeenCalled()
})

it('明确要求推送和部署但远端已同步时仅出核对过的部署卡', async () => {
  const chat = session('推送并部署')
  await chat.invoke(push, { repoId: 'r' })
  const cards = chat.cards()
  expect(cards.map((op) => op.tool)).toEqual([deploy])
  expect(cards[0].detail).toContain('无需推送')
  expect(cards[0].detail).toContain(base)
  expect(pushFastForward).not.toHaveBeenCalled()
  expect(submit).not.toHaveBeenCalled()
})

it.each([
  ['推送上一轮 codex 中的代码', push],
  ['先部署吧', deploy],
  ['本地提交', undefined],
])('已验收任务先整合再预览本轮明确要求的后续步骤 · %s', async (text, next) => {
  const runId = randomUUID()
  const tree = join(ctx.dir, 'trees', runId)
  await git('worktree', 'add', '--quiet', '--detach', tree, 'HEAD')
  writeFileSync(join(tree, paths[0]), 'const token = ' + 'await accessToken(ctx)\n// …差异超过 512 KiB\n')
  write(
    ctx,
    "INSERT INTO issues(id,projectId,title,status,createdAt,updatedAt) VALUES('i','p','Banner','done',1,1)",
  )
  write(
    ctx,
    "INSERT INTO runs(id,issueId,projectId,repoId,goal,acceptance,status,worktree,createdAt,updatedAt) VALUES(?,'i','p','r','','','accepted',?,1,1)",
    runId,
    tree,
  )
  const diff = await diffTree(
    ctx,
    one<Repo>(ctx, 'SELECT * FROM repos')!,
    one<Run>(ctx, 'SELECT * FROM runs')!,
  )
  write(ctx, 'UPDATE runs SET diff=?', diff)
  const chat = session(text)
  expect(await chat.invoke('get_run', { runId })).toMatchObject({ diff })
  expect(await chat.invoke(commit, { ...args, paths: [paths[0]], runId })).toMatchObject({
    state: 'pending',
  })
  const [card] = chat.cards()
  const { operations } = await click(card)
  expect(operations[0].state).toBe('applied')
  expect(operations.map((op) => op.tool)).toEqual(next ? [commit, next] : [commit])
  if (next) expect(operations[1].state).toBe('pending')
  expect(pushFastForward).not.toHaveBeenCalled()
  expect(submit).not.toHaveBeenCalled()
})
