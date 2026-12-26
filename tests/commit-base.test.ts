import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { diffTree } from '../server/agent-git.ts'
import { bindOperations, chatTools, decide } from '../server/chat-tools.ts'
import type { Repo, Run, Space } from '../server/contracts.ts'
import { one, openSpace, write } from '../server/db.ts'

let ctx: Space, root: string, repo: string, tree: string, base: string
const runId = randomUUID()
const paths = ['first file.txt', '第二.txt', 'last.txt']

async function git(...argv: string[]) {
  const env = { HOME: root, PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: '' }
  return (await promisify(execFile)('git', argv, { cwd: repo, env })).stdout.trim()
}

async function saveDiff() {
  const projectRepo = one<Repo>(ctx, 'SELECT * FROM repos')!
  const run = one<Run>(ctx, 'SELECT * FROM runs')!
  write(ctx, 'UPDATE runs SET diff=?', await diffTree(ctx, projectRepo, run))
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'mb-base-'))
  repo = mkdtempSync(join(root, 'repo-'))
  ctx = openSpace('work', root)
  tree = join(ctx.dir, 'trees', runId)
  await git('init', '-q', '--template=', '-b', 'main')
  await git('config', 'user.name', 'Tester')
  await git('config', 'user.email', 'test@example.org')
  writeFileSync(join(repo, paths[0]), 'before\n')
  await git('add', '.')
  await git('commit', '-qm', 'base')
  base = await git('rev-parse', 'HEAD')
  await git('worktree', 'add', '-q', '--detach', tree, base)
  for (const path of paths) writeFileSync(join(tree, path), path + '\n')
  write(ctx, "INSERT INTO projects VALUES('p','示例','','','',1,1)")
  write(ctx, "INSERT INTO repos VALUES('r','p','',?)", repo)
  write(
    ctx,
    "INSERT INTO issues(id,projectId,title,status,createdAt,updatedAt) VALUES('i','p','任务','done',1,1)",
  )
  write(
    ctx,
    `INSERT INTO runs(id,issueId,projectId,repoId,goal,acceptance,status,worktree,createdAt,updatedAt)
              VALUES(?,'i','p','r','','','accepted',?,1,1)`,
    runId,
    tree,
  )
  await saveDiff()
})

afterEach(() => {
  ctx.db.close()
  rmSync(root, { recursive: true, force: true })
})

async function propose(files: string[], scope = 'today') {
  const owner =
    scope === 'today'
      ? Number(
          write(ctx, "INSERT INTO today_messages(role,text,createdAt) VALUES('user','提交',1)")
            .lastInsertRowid,
        )
      : randomUUID()
  if (scope !== 'today') write(ctx, "INSERT INTO messages VALUES(?,?,'user','提交',1)", owner, scope)
  const tools = chatTools(ctx, scope, owner, '提交', () => true)
  const result = await tools.invoke('commit_changes', { repoId: 'r', runId, paths: files, message: '整合' })
  const [card] = bindOperations(ctx, scope, owner, randomUUID())
  return {
    result,
    card,
    click: async () => (await decide(ctx, { id: card.id, scope, decision: 'confirm' })).operation!,
  }
}
async function integrate(path: string, scope?: string) {
  const proposal = await propose([path], scope)
  expect(proposal.result).toMatchObject({ state: 'pending' })
  expect(await proposal.click()).toMatchObject({ state: 'applied' })
}

it('同一验收任务可跨重启和对话分批整合，预览只含本批，禁止重复或部分重叠', async () => {
  await integrate(paths[0])
  ctx.db.close()
  ctx = openSpace('work', root)
  expect((await propose(paths)).result).toMatchObject({ error: expect.stringContaining('已整合') })
  await integrate(paths[1], 'p')
  const last = await propose([paths[2]])
  expect(last.card.detail).toContain('+' + paths[2])
  expect(last.card.detail).not.toContain(paths[0])
  expect(last.card.detail).not.toContain(paths[1])
  expect((await last.click()).state).toBe('applied')
  expect(await git('rev-list', '--count', base + '..HEAD')).toBe('3')
  for (const path of paths) expect(await git('show', 'HEAD:' + path)).toBe(path)
  expect(await git('status', '--porcelain')).toBe('')
  expect(await git('-C', tree, 'rev-parse', 'HEAD')).toBe(base)
  expect(await git('-C', tree, 'diff', '--cached')).toBe('')
})

it('外部提交即使也是当前任务的文件也不能充当工作台整合回执', async () => {
  await integrate(paths[0])
  writeFileSync(join(repo, paths[1]), paths[1] + '\n')
  await git('add', '--', paths[1])
  await git('commit', '-qm', 'external')
  expect((await propose([paths[2]])).result).toMatchObject({ error: expect.stringContaining('回执') })
})

it('第二批点击时重新检查第一批的成功回执和目标绑定', async () => {
  await integrate(paths[0])
  const head = await git('rev-parse', 'HEAD')
  const next = await propose([paths[1]])
  write(ctx, "UPDATE chat_operations SET result=json_set(result,'$.binding','other') WHERE state='applied'")
  expect((await next.click()).state).toBe('failed')
  expect(await git('rev-parse', 'HEAD')).toBe(head)
})

it('同一提交不能跨分支复用，后续批次必须逐一追溯至原始任务基线', async () => {
  await integrate(paths[0])
  await git('switch', '-q', '-c', 'other')
  expect((await propose([paths[1]])).result).toMatchObject({ error: expect.stringContaining('回执') })
  await git('switch', '-q', 'main')
  await integrate(paths[1])
  write(
    ctx,
    "UPDATE chat_operations SET state='failed' WHERE rowid=(SELECT min(rowid) FROM chat_operations)",
  )
  expect((await propose([paths[2]])).result).toMatchObject({ error: expect.stringContaining('回执') })
})

it('已整合的内容与任务快照不符时拒绝继续，即使验收记录被一起更改', async () => {
  await integrate(paths[1])
  writeFileSync(join(tree, paths[1]), 'unexpected\n')
  await saveDiff()
  expect((await propose([paths[2]])).result).toMatchObject({
    error: expect.stringContaining('验收内容不一致'),
  })
})
