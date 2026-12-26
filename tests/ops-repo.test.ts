import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { diffTree } from '../server/agent-git.ts'
import { checkedActivityError } from '../server/chat-activity.ts'
import { bindOperations, chatTools, decide } from '../server/chat-tools.ts'
import type { Repo, Run, Space } from '../server/contracts.ts'
import { one, openSpace, write } from '../server/db.ts'
import { cleanRevision } from '../server/self-deploy.ts'

let root: string, repo: string, ctx: Space
async function git(...args: string[]) {
  return (
    await promisify(execFile)('git', ['-C', repo, ...args], {
      env: { HOME: root, PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1' },
    })
  ).stdout.trimEnd()
}
function session(scope = 'today') {
  const userId =
    scope === 'today'
      ? Number(
          write(ctx, "INSERT INTO today_messages(role,text,createdAt) VALUES('user','检查',1)")
            .lastInsertRowid,
        )
      : randomUUID()
  if (scope !== 'today') write(ctx, "INSERT INTO messages VALUES(?,?,'user','检查',1)", userId, scope)
  const chat = chatTools(ctx, scope, userId, '检查', () => true)
  const ask = (name: string, args: object) => chat.invoke(name, { repoId: 'r', ...args })
  return {
    chat,
    ask,
    bash: (command: string, extra = {}) => ask('bash', { command, ...extra }),
    async propose(name: string, args: object) {
      const result = await ask(name, args)
      expect(result).toMatchObject({ state: 'pending' })
      const [card] = bindOperations(ctx, scope, userId, randomUUID())
      return {
        card,
        click: async (decision = 'confirm') =>
          (await decide(ctx, { scope, id: card.id, decision })).operation!,
      }
    },
  }
}
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'mb-repo-'))
  ctx = openSpace('work', root)
  repo = mkdtempSync(join(root, 'repo-'))
  write(ctx, "INSERT INTO projects VALUES('p','示例','','','',1,1),('q','其他','','','',1,1)")
  write(ctx, "INSERT INTO repos VALUES('r','p','',?)", repo)
  await git('init', '-q', '-b', 'main')
  writeFileSync(join(repo, 'banner.ts'), 'old\n')
  writeFileSync(join(repo, '.gitignore'), 'local.txt\n')
  await git('add', '.')
  await git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'initial')
  await git('branch', 'fix/banner')
})
afterEach(() => {
  ctx.db.close()
  rmSync(root, { recursive: true, force: true })
})

it('在真实仓库查询 Git，但不允许自定义参数、外部过滤器、越权或主机命令', async () => {
  const { chat, bash } = session('p')
  expect(chat.definitions.map((t) => t.name)).toEqual(
    expect.arrayContaining([
      'list_files',
      'read_file',
      'write_file',
      'bash',
      'switch_branch',
      'commit_changes',
    ]),
  )
  const revision = await git('rev-parse', 'HEAD')
  expect(await bash('git status -sb')).toMatchObject({
    branch: 'main',
    revision,
    stdout: '',
    exitCode: 0,
    source: 'git',
  })
  expect(await bash('git branch -avv')).toMatchObject({ stdout: expect.stringContaining('fix/banner') })
  expect(await bash('git log --oneline -5')).toMatchObject({ stdout: expect.stringContaining('initial') })
  expect(await bash('git worktree list')).toMatchObject({
    stdout: expect.stringContaining('refs/heads/main'),
  })
  expect(await session('q').bash('git status')).toHaveProperty('error')
  for (const command of [
    'git switch fix/banner',
    'git status; touch wrong',
    'git -C / status',
    'git log --output=wrong',
  ])
    expect(await bash(command)).toHaveProperty('error')
  expect(await bash('git status', { cwd: '/' })).toHaveProperty('error')
  expect(await bash('git status', { runId: 'fake' })).toHaveProperty('error')
  expect(existsSync(join(repo, 'wrong'))).toBe(false)
  await git('config', 'filter.test.clean', 'touch wrong')
  expect(await bash('git status')).toHaveProperty('error')
  expect(existsSync(join(repo, 'wrong'))).toBe(false)
})

it('切换分支前复核目标提交、脏工作区和用户确认，禁用仓库钩子', async () => {
  const args = { branch: 'fix/banner' }
  const propose = () => session().propose('switch_branch', args)
  const cancel = await propose()
  await cancel.click('reject')
  expect((await cancel.click()).state).toBe('rejected')
  const dirty = await propose()
  writeFileSync(join(repo, 'note'), 'local work')
  expect((await dirty.click()).state).toBe('failed')
  expect(await session().ask('switch_branch', args)).toHaveProperty('error')
  expect(readFileSync(join(repo, 'note'), 'utf8')).toBe('local work')
  await git('add', 'note')
  await git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'next')
  const stale = await propose()
  await git('branch', '-f', 'fix/banner', 'main')
  expect((await stale.click()).state).toBe('failed')
  writeFileSync(join(repo, '.git/hooks/post-checkout'), '#!/bin/sh\ntouch wrong\n', { mode: 0o755 })
  const change = await propose()
  expect(await git('branch', '--show-current')).toBe('main')
  expect(change.card.detail).toContain(await git('rev-parse', 'HEAD'))
  expect((await change.click()).state).toBe('applied')
  expect((await change.click()).state).toBe('applied')
  expect(await git('branch', '--show-current')).toBe(args.branch)
  expect(existsSync(join(repo, 'wrong'))).toBe(false)
})

it('只提交确认过的指定文本，拒绝过期差异、已暂存改动或越权路径', async () => {
  const args = { paths: ['banner.ts', 'test.ts'], message: 'Update banner' }
  const propose = () => session('p').propose('commit_changes', args)
  writeFileSync(join(repo, 'banner.ts'), 'new\n')
  writeFileSync(join(repo, 'test.ts'), 'test\n')
  writeFileSync(join(repo, 'keep'), 'unrelated')
  const stale = await propose()
  writeFileSync(join(repo, 'banner.ts'), 'edited\n')
  expect((await stale.click()).state).toBe('failed')
  expect(await git('diff', '--cached')).toBe('')
  const commit = await propose()
  expect(commit.card.detail).toContain('+edited')
  expect(commit.card.detail).not.toContain('unrelated')
  expect((await commit.click()).state).toBe('applied')
  expect(await git('show', 'HEAD:banner.ts')).toBe('edited')
  expect(await git('status', '--porcelain')).toBe('?? keep')
  expect(await session().ask('commit_changes', { ...args, paths: ['../keep'] })).toHaveProperty('error')
  await git('add', 'keep')
  expect(await session().ask('commit_changes', { ...args, paths: ['keep'] })).toHaveProperty('error')
})

it('已验收任务的修改需单独整合，部署只读取真正合入的提交', async () => {
  const runId = randomUUID()
  const tree = join(ctx.dir, 'trees', runId)
  await git('worktree', 'add', '--detach', tree, 'HEAD')
  writeFileSync(join(tree, 'banner.ts'), 'collapsible\n')
  writeFileSync(join(tree, '.codex'), '')
  writeFileSync(join(tree, 'test.ts'), 'toggle\n')
  write(
    ctx,
    "INSERT INTO issues(id,projectId,title,status,createdAt,updatedAt) VALUES('i','p','折叠','done',1,1)",
  )
  write(
    ctx,
    "INSERT INTO runs(id,issueId,projectId,repoId,goal,acceptance,status,worktree,createdAt,updatedAt) VALUES(?,'i','p','r','','','review',?,1,1)",
    runId,
    tree,
  )
  const fileDiff = await diffTree(
    ctx,
    one<Repo>(ctx, 'SELECT * FROM repos')!,
    one<Run>(ctx, 'SELECT * FROM runs')!,
  )
  write(ctx, 'UPDATE runs SET diff=?', fileDiff)
  const args = { paths: ['banner.ts', 'test.ts'], message: 'Make banner collapsible', runId }
  const revision = await cleanRevision(repo)
  expect(await session().bash('git status', { runId })).toMatchObject({
    branch: '',
    revision,
    stdout: expect.stringContaining('banner.ts'),
  })
  expect(await session().ask('commit_changes', args)).toHaveProperty('error')
  write(ctx, "UPDATE runs SET status='accepted'")
  const stale = await session().propose('commit_changes', args)
  writeFileSync(join(tree, 'banner.ts'), 'changed\n')
  expect((await stale.click()).state).toBe('failed')
  writeFileSync(join(tree, 'banner.ts'), 'collapsible\n')
  const proposal = await session().propose('commit_changes', args)
  expect(await cleanRevision(repo)).toBe(revision)
  expect(proposal.card.detail).toContain('+collapsible')
  const result = await proposal.click()
  expect(result.state, result.result).toBe('applied')
  expect(await cleanRevision(repo)).not.toBe(revision)
  expect(await git('show', 'HEAD:banner.ts')).toBe('collapsible')
  expect(readFileSync(join(repo, 'test.ts'), 'utf8')).toBe('toggle\n')
  expect(existsSync(join(repo, '.codex'))).toBe(false)
  expect(await git('-C', tree, 'rev-parse', 'HEAD')).toBe(revision)
  expect(await git('-C', tree, 'diff', '--cached')).toBe('')
  expect(await session().ask('commit_changes', args)).toHaveProperty('error')
})

it('切换不会覆盖本机被忽略的文件，仓库解绑后旧卡不可用', async () => {
  await git('switch', 'fix/banner')
  const file = join(repo, 'local.txt')
  writeFileSync(file, 'tracked')
  await git('add', '-f', 'local.txt')
  await git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'fixture')
  await git('switch', 'main')
  writeFileSync(file, 'private')
  const propose = () => session('p').propose('switch_branch', { branch: 'fix/banner' })
  expect((await (await propose()).click()).state).toBe('failed')
  expect(readFileSync(file, 'utf8')).toBe('private')
  const card = await propose()
  write(ctx, "DELETE FROM repos WHERE id='r'")
  expect((await card.click()).state).toBe('failed')
  expect(await git('branch', '--show-current')).toBe('main')
})

it('变更统计隐藏敏感路径且无法把它们提交到目标分支', async () => {
  writeFileSync(join(repo, '.gitignore'), 'change\n')
  writeFileSync(join(repo, 'banner.ts'), 'another\n')
  const { bash, ask } = session()
  const result = await bash('git diff --stat')
  expect(result).toMatchObject({ stdout: expect.stringContaining('banner.ts  +1 -1') })
  expect(JSON.stringify(result)).not.toContain('.gitignore')
  expect(await ask('commit_changes', { paths: ['.gitignore'], message: 'Ignore' })).toHaveProperty('error')
})

it.skipIf(process.env.MYBRAIN_TEST_BASH !== '1')(
  '通过对话工具执行真实只读 Bash 管道，失败时提供退出码',
  async () => {
    const { bash } = session()
    expect(await bash('grep old banner.ts | tr a-z A-Z')).toMatchObject({
      branch: 'main',
      source: 'snapshot',
      stdout: 'OLD\n',
      exitCode: 0,
      ok: true,
    })
    expect(await bash('echo change > banner.ts')).toMatchObject({ ok: false, exitCode: 1 })
    expect(readFileSync(join(repo, 'banner.ts'), 'utf8')).toBe('old\n')
  },
)

it('两个会话同时确认时，后一个操作会基于实际分支重新验证', async () => {
  const branch = await session().propose('switch_branch', { branch: 'fix/banner' })
  const edit = await session('p').propose('write_file', {
    path: 'banner.ts',
    oldText: 'old',
    content: 'new',
  })
  const results = await Promise.all([branch.click(), edit.click()])
  expect(results.map((r) => r.state)).toEqual(['applied', 'failed'])
  expect(await git('branch', '--show-current')).toBe('fix/banner')
  expect(await git('status', '--porcelain')).toBe('')
})

it('整批预览大型提交，源码调用和模拟凭据可审阅，点击前复核最后一个文件', async () => {
  const files = new Map([
    ['agent.ts', 'const token = ' + 'await accessToken(ctx)\n'],
    [
      'ops.test.ts',
      "const example = 'access_token = example-test'\nconst edit = { content: 'api_key = sensitive' }\n",
    ],
    ...Array.from({ length: 30 }, (_, i): [string, string] => [
      'module-' + i + '.ts',
      'export const value = ' + i + '\n' + '// comments\n'.repeat(420) + '// end ' + i + '\n',
    ]),
  ])
  for (const [path, content] of files) writeFileSync(join(repo, path), content)
  for (const path of ['agent.ts', 'ops.test.ts']) {
    expect(await session().ask('read_file', { path })).toMatchObject({ text: files.get(path) })
  }
  const propose = () => session().propose('commit_changes', { paths: [...files.keys()], message: '整合' })
  const stale = await propose()
  expect(stale.card.detail.length).toBeGreaterThan(126299)
  expect(stale.card.detail.match(/^diff --git /gm)).toHaveLength(files.size)
  expect(stale.card.detail).toContain('+// end 29')
  expect(await git('diff', '--cached')).toBe('')
  writeFileSync(join(repo, 'module-29.ts'), 'drift')
  expect((await stale.click()).state).toBe('failed')
  writeFileSync(join(repo, 'module-29.ts'), files.get('module-29.ts')!)
  const fresh = await propose()
  expect((await fresh.click()).state).toBe('applied')
  expect(await git('status', '--porcelain')).toBe('')
  expect(await git('show', 'HEAD:module-29.ts')).toContain('// end 29')
})

it('超限不截断、不出卡、不修改索引', async () => {
  writeFileSync(join(repo, 'large.ts'), '字'.repeat(174760))
  const result = await session().ask('commit_changes', { paths: ['large.ts'], message: 'too large' })
  expect(result).toMatchObject({ error: expect.stringContaining('512 KiB') })
  expect(one(ctx, 'SELECT id FROM chat_operations')).toBeUndefined()
  expect(await git('diff', '--cached')).toBe('')
})

it('疑似凭据报告路径、行号和原因，新增、修改和删除均不在卡片中泄漏值', async () => {
  const path = 'settings.test.ts'
  const marker = 'private-data-not-for-cards'
  const secret = 'api_key = ' + marker
  const sample = "const example = 'api_key = sensitive'"
  const source = 'const token = ' + 'await accessToken(ctx)\n' + sample + '\nconst ' + secret + '\n'
  writeFileSync(join(repo, path), source)
  const args = { paths: [path], message: 'check' }
  for (const result of [
    await session().ask('read_file', { path, offset: 100 }),
    await session().ask('commit_changes', args),
    await session().ask('write_file', { path, content: source }),
  ]) {
    expect(result).toMatchObject({ error: expect.stringContaining('settings.test.ts 第 3 行') })
    expect((result as { [checkedActivityError]: string })[checkedActivityError]).toContain(
      'settings.test.ts 第 3 行',
    )
    expect(JSON.stringify(result)).not.toContain(marker)
  }
  await git('add', '--', path)
  await git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'fixture')
  writeFileSync(join(repo, path), sample + '\n')
  const result = await session().ask('commit_changes', args)
  expect(result).toMatchObject({ error: expect.stringContaining('原文 settings.test.ts 第 3 行') })
  expect(JSON.stringify(result)).not.toContain(marker)
  expect(one(ctx, 'SELECT id FROM chat_operations')).toBeUndefined()
})

it('源码规则不会放行聊天凭据、仿冒样例、测试中的真格式令牌或注入路径', async () => {
  const { checkText, checkRepoPatch } = await import('../server/repo-safety.ts')
  const { hasCredential } = await import('../server/chat-safety.ts')
  const example = "const edit = {content: 'api_key = sensitive'}"
  expect(hasCredential(example)).toBe(true)
  expect(() => checkText(example, 'production.ts')).toThrow('凭据')
  expect(() => checkText(example, 'settings.test.ts')).not.toThrow()
  const marker = 'sk-proj-' + 'A'.repeat(30)
  for (const value of [
    example.replace('sensitive', 'sensitive-changed'),
    example + ' // ' + marker,
    'const token = ' + JSON.stringify(marker),
    'const token = ' + 'await read("' + marker + '")',
  ]) {
    expect(() => checkText(value, 'settings.test.ts')).toThrow('凭据')
    expect(() => checkText(value, marker)).toThrow('受保护文件')
  }
  const deleted = [
    '--- a/config.ts',
    '+++ /dev/null',
    '@@ -8,2 +0,0 @@',
    '-const token =',
    '-  "example-secret"',
  ].join('\n')
  expect(() => checkRepoPatch(deleted)).toThrow('原文 config.ts 第 8 行')
})
