import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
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
import { publishFiles } from '../server/file-batch.ts'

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
async function propose(args: object, tool = 'write_file') {
  const { ask, cards } = session()
  expect(await ask(tool, args)).toMatchObject({ state: 'pending' })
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

const banner = [
  { path: source, oldText: 'ok', content: 'banner' },
  { path: 'src/banner.test.ts', content: 'test banner\nnext line' },
]

it('Banner 一张卡显示逐文件完整改动，只写一次且保留执行权限', async () => {
  const { card, click } = await propose({ files: banner }, 'write_files')
  expect(card.detail).toContain(
    '--- a/src/check.sh\n+++ b/src/check.sh\n@@ -2,1 +2,1 @@\n-echo ok\n+echo banner',
  )
  expect(card.detail).toContain(
    '--- /dev/null\n+++ b/src/banner.test.ts\n@@ -0,0 +1,2 @@\n+test banner\n+next line\n\\ No newline at end of file',
  )
  expect(readFileSync(file(source), 'utf8')).toBe(initial)
  expect(existsSync(file(banner[1].path))).toBe(false)
  const mode = statSync(file(source)).mode
  const result = await click()
  expect(result.state, result.result).toBe('applied')
  expect(JSON.parse(result.result!)).toMatchObject({
    repoId: 'r',
    paths: [source, banner[1].path],
    branch: 'main',
    revision: (await git('rev-parse', 'HEAD')).stdout.trim(),
    contentsDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
  })
  const written = statSync(file(source))
  expect((await click()).state).toBe('applied')
  expect(statSync(file(source)).ino).toBe(written.ino)
  expect(written.mode).toBe(mode)
  expect(readFileSync(file(source), 'utf8')).toBe('#!/bin/bash\necho banner\n')
  expect(readFileSync(file(banner[1].path), 'utf8')).toBe(banner[1].content)
  expect((await git('diff', '--cached')).stdout).toBe('')
})

it('同轮连续的单文件提议自动合为一张卡，后续文件预览失败时撤下整组', async () => {
  const batch = session()
  for (const file of banner) expect(await batch.ask('write_file', file)).toMatchObject({ state: 'pending' })
  const cards = batch.cards()
  expect(cards.map((card) => card.tool)).toEqual(['write_files'])
  expect(cards[0].detail).toContain('+echo banner')
  expect(cards[0].detail).toContain('+test banner')
  for (const invalid of [
    { ...banner[1], oldText: 'missing' },
    { ...banner[1], runId: 'wrong' },
    { ...banner[1], content: 'x'.repeat(33000) },
  ]) {
    const failed = session()
    expect(await failed.ask('write_file', banner[0])).toMatchObject({ state: 'pending' })
    expect(await failed.ask('write_file', invalid)).toHaveProperty('error')
    expect(failed.cards()).toHaveLength(0)
  }
  expect(readFileSync(file(source), 'utf8')).toBe(initial)
  expect(existsSync(file(banner[1].path))).toBe(false)
})

it('整组检查路径、内容和基线，取消或任一文件漂移时不改动其他文件', async () => {
  const { ask, cards } = session()
  for (const extra of [
    banner[0],
    { ...banner[1], path: '../wrong' },
    { ...banner[1], path: 'ignored.localdata' },
    { ...banner[1], runId: 'wrong' },
    { ...banner[1], content: 'api_key = sensitive' },
    { ...banner[1], oldText: 'not found' },
  ])
    expect(await ask('write_files', { files: [banner[0], extra] })).toHaveProperty('error')
  expect(cards()).toHaveLength(0)
  const cancelled = await propose({ files: banner }, 'write_files')
  expect((await cancelled.click('reject')).state).toBe('rejected')
  expect((await cancelled.click()).state).toBe('rejected')
  expect(existsSync(file(banner[1].path))).toBe(false)
  for (const field of ['path', 'content']) {
    const changed = await propose({ files: banner }, 'write_files')
    write(
      ctx,
      "UPDATE chat_operations SET payload=json_set(payload,?,'src/changed') WHERE id=?",
      '$.a.files[1].' + field,
      changed.card.id,
    )
    expect((await changed.click()).state).toBe('failed')
    expect(readFileSync(file(source), 'utf8')).toBe(initial)
    expect(existsSync(file(banner[1].path))).toBe(false)
    expect(existsSync(file('src/changed'))).toBe(false)
  }
  const stale = await propose({ files: banner }, 'write_files')
  writeFileSync(file(banner[1].path), 'other')
  expect((await stale.click()).state).toBe('failed')
  expect(readFileSync(file(source), 'utf8')).toBe(initial)
  expect(readFileSync(file(banner[1].path), 'utf8')).toBe('other')
})

it('发布最后一个文件失败或写后复核失败时恢复原文件并撤回新增文件', async () => {
  const dir = file('src')
  const parent = statSync(dir)
  const edits = () => [
    { dir, parent, path: source, original: statSync(file(source)), before: initial, content: 'new' },
    { dir, parent, path: 'src/new.ts', content: 'created' },
  ]
  const inode = statSync(file(source)).ino
  writeFileSync(file('src/taken'), 'other')
  await expect(
    publishFiles([...edits(), { dir, parent, path: 'src/taken', content: 'later' }], async () => {}),
  ).rejects.toThrow('已撤销')
  expect(readFileSync(file('src/taken'), 'utf8')).toBe('other')
  expect(readFileSync(file(source), 'utf8')).toBe(initial)
  expect(readdirSync(dir).sort()).toEqual(['check.sh', 'taken'])
  await expect(
    publishFiles(edits(), async () => {
      throw new Error('基线已变化')
    }),
  ).rejects.toThrow('已撤销')
  expect(readFileSync(file(source), 'utf8')).toBe(initial)
  expect(statSync(file(source)).ino).toBe(inode)
  expect(readdirSync(dir).sort()).toEqual(['check.sh', 'taken'])
})

it('回滚时遇到外部写入不覆盖，保留原件并明确报告需核对', async () => {
  const dir = file('src')
  const edit = {
    dir,
    parent: statSync(dir),
    path: source,
    original: statSync(file(source)),
    before: initial,
    content: 'changed',
  }
  await expect(
    publishFiles([edit], async () => {
      writeFileSync(file(source), 'other writer')
    }),
  ).rejects.toThrow('无法安全回滚')
  expect(readFileSync(file(source), 'utf8')).toBe('other writer')
  const backup = readdirSync(dir).find((name) => name.endsWith('.original'))
  expect(readFileSync(join(dir, backup!), 'utf8')).toBe(initial)
})
