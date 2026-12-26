import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { bindOperations, chatTools, decide } from '../server/chat-tools.ts'
import type { Space } from '../server/contracts.ts'
import { openSpace, write } from '../server/db.ts'

const run = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  execFile: Object.assign(
    () => {
      throw Error('unexpected process')
    },
    { [(await import('node:util')).promisify.custom]: run },
  ),
}))
vi.mock('../server/evidence-github.ts', async (original) => ({
  ...(await original<typeof import('../server/evidence-github.ts')>()),
  ghStatus: async () => 'ready',
}))

const { execFile } = await vi.importActual<typeof import('node:child_process')>('node:child_process')
const execute = promisify(execFile)
let root: string, repo: string, ctx: Space
let base: string, first: string, head: string, remote: string
let failure: string
const origin = 'https://github.com/demo/app.git'
const ref = 'refs/heads/main'
const secret = 'private-transport-diagnostic'
const calls = (command: string) => run.mock.calls.filter(([, args]) => args.includes(command))
async function git(...args: string[]) {
  const { stdout } = await execute('git', ['-C', repo, ...args], {
    env: { HOME: root, PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: '' },
    encoding: 'utf8',
  })
  return stdout.trim()
}
async function commit(text: string) {
  await git('commit', '--allow-empty', '-qm', text)
  return git('rev-parse', 'HEAD')
}
function session() {
  const user = randomUUID()
  const text = '请补推到 origin'
  write(ctx, "INSERT INTO messages VALUES(?,'p','user',?,1)", user, text)
  const tools = chatTools(ctx, 'p', user, text, () => true)
  const ask = (args = {}) => tools.invoke('push_changes', { repoId: 'r', ...args })
  const propose = async () => {
    const result = await ask()
    expect(result).toMatchObject({ state: 'pending' })
    const [card] = bindOperations(ctx, 'p', user, randomUUID())
    const click = async (decision = 'confirm') =>
      (await decide(ctx, { id: card.id, scope: 'p', decision })).operation!
    return { card, click }
  }
  return { ask, propose }
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'mb-push-'))
  ctx = openSpace('work', root)
  repo = join(root, 'repo')
  mkdirSync(repo)
  write(ctx, "INSERT INTO projects VALUES('p','示例','','','',1,1)")
  write(ctx, "INSERT INTO repos VALUES('r','p','demo/app',?)", repo)
  await git('init', '-q', '--template=', '-b', 'main')
  await git('config', 'user.name', 'test')
  await git('config', 'user.email', 'test@example.org')
  await git('remote', 'add', 'origin', origin)
  base = await commit('共同基线')
  first = await commit('暗色主题')
  head = await commit('折叠 Banner')
  await git('update-ref', 'refs/remotes/origin/main', head)
  remote = base
  failure = ''
  vi.stubEnv('GH_CONFIG_DIR', root)
  vi.stubEnv('GH_TOKEN', undefined)
  vi.stubEnv('GITHUB_TOKEN', undefined)
  vi.stubEnv('OPENAI_API_KEY', secret)
  vi.stubEnv('GIT_CONFIG_COUNT', '1')

  // Real local Git, no network commands. Exercise the actual pre-push script
  // with the same fields Git would obtain from the receive-pack handshake.
  run.mockImplementation(async (file, args: string[], options) => {
    if (file !== 'git') throw Error('unexpected executable')
    if (args.includes('ls-remote')) {
      if (failure === 'offline' || (failure === 'uncertain' && remote === head)) throw Error(secret)
      return { stdout: remote + '\t' + ref + '\n' }
    }
    if (args.includes('push')) {
      const { APPROVED_REF, APPROVED_NEW, APPROVED_OLD } = options.env
      const old = failure === 'race' ? '0'.repeat(40) : remote
      const hook = execute(join(options.cwd, 'pre-push'), [], {
        cwd: options.cwd,
        env: { APPROVED_REF, APPROVED_NEW, APPROVED_OLD },
        timeout: 3000,
      })
      hook.child.stdin!.end([head, head, ref, old].join(' ') + '\n')
      await hook
      if (failure === 'push') throw Error(secret)
      if (failure !== 'mismatch') remote = head
      if (failure === 'lost') throw Error(secret)
      return { stdout: ' \t' + head + ':' + ref + '\tfast forward\n' }
    }
    if (args[0] !== 'init' && options.env.GIT_ALLOW_PROTOCOL !== '') throw Error('unexpected transport')
    return execute(file, args, {
      ...options,
      env: { ...options.env, GIT_ALLOW_PROTOCOL: '' },
      encoding: 'utf8',
    })
  })
})
afterEach(() => {
  run.mockReset()
  vi.unstubAllEnvs()
  ctx.db.close()
  rmSync(root, { recursive: true, force: true })
})

it('补推按实时远端预览两条积压，单独确认后仅推一次并核实远端', async () => {
  const { card, click } = await session().propose()
  expect(card.detail).toContain('demo/app · ' + ref)
  expect(card.detail).toContain(base)
  expect(card.detail).toContain(first + ' 暗色主题\n' + head + ' 折叠 Banner')
  expect(calls('push')).toHaveLength(0)
  await Promise.all([click(), click()])
  const result = await click()
  expect(result.state, result.result).toBe('applied')
  expect(JSON.parse(result.result!)).toMatchObject({ count: 2, before: base, remoteRevision: head })
  expect(calls('ls-remote')).toHaveLength(3)
  expect(calls('push')).toHaveLength(1)
  const [, args, { env, cwd }] = calls('push')[0]
  expect(args.slice(-3)).toEqual(['--', origin, head + ':' + ref])
  expect(args.join(' ')).not.toMatch(/--force|--mirror|--all|--tags|\+refs/)
  expect(args).toContain('http.followRedirects=false')
  expect(args).toContain('core.hooksPath=' + cwd)
  expect(env.GIT_ALLOW_PROTOCOL).toBe('https')
  expect(env.GIT_CONFIG_COUNT).toBeUndefined()
  expect(env.OPENAI_API_KEY).toBeUndefined()
  expect(existsSync(cwd)).toBe(false)
  expect(await session().ask()).toMatchObject({ upToDate: true, remoteRevision: head })
})

it('拒绝、未知参数、分叉、不可达均不推送，不泄露远端诊断', async () => {
  const { click } = await session().propose()
  await click('reject')
  expect((await click()).state).toBe('rejected')
  for (const args of [{ force: true }, { branch: 'feature' }, { remote: 'other' }, { runId: 'run' }])
    expect(await session().ask(args)).toHaveProperty('error')
  remote = await git('commit-tree', 'HEAD^{tree}', '-p', base, '-m', '已分叉')
  expect(await session().ask()).toMatchObject({ error: expect.stringContaining('分叉') })
  failure = 'offline'
  const offline = await session().ask()
  expect(offline).toHaveProperty('error')
  expect(JSON.stringify(offline)).not.toContain(secret)
  expect(calls('push')).toHaveLength(0)
})

it('确认时重新检查本地提交和实时远端，拒绝过期卡', async () => {
  const next = await session().propose()
  remote = first
  expect((await next.click()).state).toBe('failed')
  const stale = await session().propose()
  await commit('确认后新增')
  expect((await stale.click()).state).toBe('failed')
  expect(calls('push')).toHaveLength(0)
})

it('重新绑定仓库后旧卡失效，确认不会查询新目标', async () => {
  const { click } = await session().propose()
  await git('config', 'remote.origin.url', 'https://github.com/demo/other.git')
  write(ctx, "UPDATE repos SET slug='demo/other' WHERE id='r'")
  expect((await click()).state).toBe('failed')
  expect(calls('ls-remote')).toHaveLength(1)
  expect(calls('push')).toHaveLength(0)
})

it.each(['race', 'push', 'mismatch', 'uncertain', 'lost'])(
  '推送漂移或结果不确定时停止并提示核对，重复点击不重试 · %s',
  async (mode) => {
    const { click } = await session().propose()
    failure = mode
    const result = await click()
    expect(result.state).toBe('failed')
    expect(result.result).toContain('核对')
    expect(result.result).not.toContain(secret)
    if (mode === 'lost') expect(result.result).toContain('远端回读 ' + head)
    expect((await click()).state).toBe('failed')
    expect(calls('push')).toHaveLength(1)
    if (mode === 'race') expect(remote).toBe(base)
  },
)

it.each([
  ['remote.origin.url', 'https://github.com/demo/other.git'],
  ['remote.origin.url', 'https://user:' + secret + '@github.com/demo/app.git'],
  ['remote.origin.url', 'file:///tmp/other'],
  ['remote.origin.pushurl', 'https://example.org/demo/app.git'],
  ['remote.origin.mirror', 'true'],
  ['url.https://example.org/.insteadOf', 'https://github.com/'],
])('拒绝不可信或被覆盖的 origin · %s', async (key, value) => {
  await git('config', key, value)
  const result = await session().ask()
  expect(result).toHaveProperty('error')
  expect(JSON.stringify(result)).not.toContain(secret)
  expect(calls('ls-remote')).toHaveLength(0)
  expect(calls('push')).toHaveLength(0)
})

it('中间提交曾含疑似凭据也停止，不输出内容', async () => {
  const path = join(repo, 'config')
  writeFileSync(path, 'token=' + secret)
  await git('add', 'config')
  await commit('写入')
  writeFileSync(path, 'ok')
  await git('add', 'config')
  await commit('删除')
  const result = await session().ask()
  expect(result).toHaveProperty('error')
  expect(JSON.stringify(result)).not.toContain(secret)
  expect(calls('push')).toHaveLength(0)
})

it('推送历史识别模拟凭据，检查同一行的其他值和提交正文', async () => {
  const path = 'module.test.ts'
  const fixture = "const edit = {content: 'api_key = sensitive'}"
  writeFileSync(join(repo, path), fixture + '\n')
  await git('add', path)
  head = await commit('测试')
  const { click } = await session().propose()
  await click('reject')
  writeFileSync(join(repo, path), fixture + ', value = "token=' + secret + '"\n')
  await git('add', path)
  head = await commit('添加')
  const result = await session().ask()
  expect(result).toMatchObject({ error: expect.stringContaining('module.test.ts 第 1 行') })
  expect(JSON.stringify(result)).not.toContain(secret)
  head = await commit('说明\n\ntoken=' + secret)
  const message = await session().ask()
  expect(message).toMatchObject({ error: expect.stringContaining('提交说明') })
  expect(JSON.stringify(message)).not.toContain(secret)
  expect(calls('push')).toHaveLength(0)
})
