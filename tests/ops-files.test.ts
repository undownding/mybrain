import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { bindOperations, chatTools, decide } from '../server/chat-tools.ts'
import type { Space } from '../server/contracts.ts'
import { openSpace, write } from '../server/db.ts'

let root: string, repo: string, ctx: Space
const file = (name: string) => join(repo, name)
const git = (...args: string[]) =>
  promisify(execFile)('git', ['-C', repo, ...args], {
    env: { PATH: '/usr/bin:/bin', HOME: root, GIT_CONFIG_NOSYSTEM: '1' },
    encoding: 'utf8',
  })
const source = 'src/check.sh'
const initial = '#!/bin/bash\necho ok\n'
function session(scope = 'p') {
  const userId = randomUUID()
  write(ctx, "INSERT INTO messages VALUES(?,?,'user','查看仓库',?)", userId, scope, Date.now())
  const chat = chatTools(ctx, scope, userId, '查看仓库', () => true)
  return {
    ask: (name: string, args: object = {}) => chat.invoke(name, { repoId: 'r', ...args }),
    cards: () => bindOperations(ctx, scope, userId, randomUUID()),
  }
}
async function propose(args: object) {
  const { ask, cards } = session()
  expect(await ask('write_file', args)).toMatchObject({ state: 'pending' })
  const [card] = cards()
  return {
    card,
    click: async (decision = 'confirm') =>
      (await decide(ctx, { scope: 'p', id: card.id, decision })).operation!,
  }
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'mb-io-'))
  ctx = openSpace('work', root)
  repo = join(root, 'repo')
  mkdirSync(file('src'), { recursive: true })
  writeFileSync(file(source), initial, { mode: 0o755 })
  writeFileSync(file('.gitignore'), '*.localdata\n')
  await git('init', '-q', '-b', 'main')
  await git('add', '.')
  await git('-c', 'user.name=Tester', '-c', 'user.email=test@example.org', 'commit', '-qm', 'base')
  write(ctx, "INSERT INTO projects VALUES('p','示例','','','',1,1), ('q','另一个','','','',1,1)")
  write(ctx, "INSERT INTO repos VALUES('r','p','',?)", repo)
})
afterEach(() => {
  ctx.db.close()
  rmSync(root, { recursive: true, force: true })
})

it('按目录和文本分页，任务工作树与原仓库可独立核对', async () => {
  const { ask } = session()
  const first = '字'.repeat(7999)
  writeFileSync(file('说明.md'), first + '🐉！')
  writeFileSync(file('.env'), 'example')
  writeFileSync(file('test.localdata'), 'ignored')
  symlinkSync(file('src'), file('copy'))
  expect(await ask('list_files')).toMatchObject({
    entries: ['src/', '说明.md'],
    branch: 'main',
    next: null,
  })
  expect(await ask('list_files', { path: 'src/' })).toMatchObject({ entries: ['check.sh'] })
  for (let i = 0; i < 60; i++) writeFileSync(file('src/' + i), '')
  expect(await ask('list_files', { path: 'src' })).toMatchObject({ next: 60 })
  expect(await ask('list_files', { path: 'src', offset: 60 })).toMatchObject({
    entries: ['check.sh'],
    next: null,
  })
  expect(await ask('read_file', { path: '说明.md' })).toMatchObject({ text: first, next: 7999 })
  expect(await ask('read_file', { path: '说明.md', offset: 7999 })).toMatchObject({
    text: '🐉！',
    next: null,
  })

  const runId = randomUUID()
  const tree = join(ctx.dir, 'trees', runId)
  await git('worktree', 'add', '--quiet', '--detach', tree, 'HEAD')
  writeFileSync(join(tree, source), '未合并的改动')
  write(
    ctx,
    "INSERT INTO issues(id,projectId,title,status,createdAt,updatedAt) VALUES('i','p','测试','done',1,1)",
  )
  write(
    ctx,
    "INSERT INTO runs(id,issueId,projectId,repoId,goal,acceptance,status,worktree,createdAt,updatedAt) VALUES(?,'i','p','r','','','accepted',?,1,1)",
    runId,
    tree,
  )
  expect(await ask('read_file', { path: source, runId })).toMatchObject({ text: '未合并的改动' })
  expect(await ask('read_file', { path: source })).toMatchObject({ text: initial })
  expect(await ask('write_file', { path: source, runId, content: '覆盖' })).toHaveProperty('error')
})

it('阻止越权、穿越、链接、忽略路径、敏感数据与过大文件，先检查完整内容再分页', async () => {
  const { ask, cards } = session()
  const external = join(root, 'external')
  writeFileSync(external, 'private')
  linkSync(external, file('hard'))
  symlinkSync(external, file('link'))
  symlinkSync(root, file('escape'))
  await git('init', '-q', 'nested')
  mkdirSync(file('nested/sub'))
  writeFileSync(file('raw'), Buffer.from([0xff, 0x00]))
  writeFileSync(file('large'), Buffer.alloc(512 * 1024 + 1, 'x'))
  writeFileSync(file('auth.txt'), 'a'.repeat(8050) + '\naccess_token = example-test')
  writeFileSync(file('test.localdata'), 'ignored')
  expect(await session('q').ask('read_file', { path: source })).toHaveProperty('error')
  for (const path of [
    '../external',
    external,
    '.git/config',
    '.env',
    'hard',
    'link',
    'escape/external',
    'auth.txt',
    'test.localdata',
    'raw',
    'large',
  ]) {
    expect(await ask('read_file', { path }), path).toHaveProperty('error')
  }
  for (const path of [
    '../new',
    'escape/new',
    '.mybrain/new',
    'new.localdata',
    '.env.test',
    'nested/sub/new',
  ]) {
    expect(await ask('write_file', { path, content: 'new' }), path).toHaveProperty('error')
  }
  expect(await ask('write_file', { path: 'hard', oldText: 'private', content: 'new' })).toHaveProperty(
    'error',
  )
  expect(cards()).toHaveLength(0)
  expect(readFileSync(external, 'utf8')).toBe('private')
})

it('只在确认后新建或精确替换，保留执行权限，拒绝重复匹配和覆盖已存在的文件', async () => {
  const create = { path: 'src/new.txt', content: 'abc abc' }
  const cancelled = await propose(create)
  expect((await cancelled.click('reject')).state).toBe('rejected')
  const action = await propose(create)
  expect(existsSync(file(create.path))).toBe(false)
  expect((await action.click()).state).toBe('applied')
  expect(readFileSync(file(create.path), 'utf8')).toBe(create.content)
  const { ask } = session()
  expect(await ask('write_file', create)).toHaveProperty('error')
  expect(await ask('write_file', { ...create, oldText: 'abc' })).toHaveProperty('error')
  const update = await propose({ path: source, oldText: 'echo ok', content: 'echo $1' })
  expect(update.card.detail).toContain('echo ok')
  expect(update.card.detail).toContain('echo $1')
  expect(readFileSync(file(source), 'utf8')).toBe(initial)
  expect((await update.click()).state).toBe('applied')
  expect(readFileSync(file(source), 'utf8')).toBe('#!/bin/bash\necho $1\n')
  expect(statSync(file(source)).mode & 0o111).toBeTruthy()
  expect((await git('diff', '--cached')).stdout).toBe('')
})

it('提交前重新核对原文、分支和路径，保留并发修改', async () => {
  const args = { path: source, oldText: 'ok', content: 'new' }
  const textChanged = await propose(args)
  writeFileSync(file(source), initial + '# 本地工作\n')
  expect((await textChanged.click()).state).toBe('failed')
  expect(readFileSync(file(source), 'utf8')).toContain('# 本地工作')
  const branchChanged = await propose(args)
  await git('switch', '-q', '-c', 'other')
  expect((await branchChanged.click()).state).toBe('failed')
  const appeared = await propose({ path: 'src/other', content: 'write' })
  writeFileSync(file('src/other'), '保留')
  expect((await appeared.click()).state).toBe('failed')
  expect(readFileSync(file('src/other'), 'utf8')).toBe('保留')
  const dirChanged = await propose({ path: 'src/new', content: 'write' })
  renameSync(file('src'), file('orig'))
  symlinkSync(root, file('src'))
  expect((await dirChanged.click()).state).toBe('failed')
  expect(existsSync(join(root, 'new'))).toBe(false)
})
