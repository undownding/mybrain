// node --test scripts/self-deploy.test.ts (no project dependencies)
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { cleanRevision, deploymentQueue, replaceLink, type Host } from '../server/self-deploy.ts'

function temp(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'mybrain-deploy-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function fixture(t: TestContext) {
  const dir = temp(t)
  const file = join(dir, 'queue.sqlite')
  const link = join(dir, 'current')
  const target = { revision: 'a'.repeat(40), previous: 'initial', fingerprint: 'config' }
  mkdirSync(join(dir, 'initial'))
  writeFileSync(join(dir, 'initial/index'), 'old')
  symlinkSync('initial', link)
  const read = () => readFileSync(join(link, 'index'), 'utf8')
  const events: string[] = []
  const host: Host = {
    inspect: async () => ({ ...target }),
    schedule: async () => {
      events.push('schedule')
    },
    build(id) {
      events.push('build')
      mkdirSync(join(dir, id))
      writeFileSync(join(dir, id, 'index'), 'new')
    },
    switchTo(id) {
      replaceLink(link, id)
      events.push('switch ' + read())
    },
    restart() {
      events.push('restart ' + read())
    },
    async healthy(id) {
      events.push('check ' + read())
      return readlinkSync(link) === id
    },
  }
  const open = () => {
    const queue = deploymentQueue(file, host)
    t.after(queue.close)
    return queue
  }
  return { file, target, open, host, read, events }
}

test('提交只持久化和调度，跨连接互斥，重连可查，重复启动无效', async (t) => {
  const { open, target, events, read } = fixture(t)
  const web = open()
  const { id } = await web.submit(target)
  assert.deepEqual(events, ['schedule'])
  assert.equal(read(), 'old')
  await assert.rejects(open().submit(target), /已有部署/)
  await open().run(id)
  await open().run(id)
  assert.deepEqual(events, ['schedule', 'build', 'switch new', 'restart new', 'check new'])
  const afterRestart = open()
  assert.match(JSON.stringify(afterRestart.status(id)), /部署成功/)
  assert.deepEqual(afterRestart.status(), afterRestart.status(id))
  assert.equal(read(), 'new')
})

test('配置缺失、提交或配置变化均无法入队，独立执行前再次检查', async (t) => {
  const { open, host, target, events } = fixture(t)
  const queue = open()
  const inspect = host.inspect
  host.inspect = async () => {
    throw Error('配置缺失')
  }
  await assert.rejects(queue.submit(target), /配置缺失/)
  host.inspect = inspect
  await assert.rejects(queue.submit({ ...target, revision: 'b'.repeat(40) }), /变化/)
  await assert.rejects(queue.submit({ ...target, fingerprint: 'stale' }), /变化/)
  assert.deepEqual(events, [])
  const { id } = await queue.submit(target)
  target.revision = 'c'.repeat(40)
  await queue.run(id)
  assert.deepEqual(events, ['schedule'])
  assert.match(JSON.stringify(queue.status()), /复核失败/)
})

test('构建失败不重启，错误和凭据不落盘，允许重新确认', async (t) => {
  const { file, open, target, host, read, events } = fixture(t)
  const secret = 'Bearer secret-value-12345'
  host.build = () => {
    throw Error(secret)
  }
  const queue = open()
  const { id } = await queue.submit(target)
  await queue.run(id)
  assert.equal(read(), 'old')
  assert.deepEqual(events, ['schedule'])
  assert.match(JSON.stringify(open().status()), /构建失败/)
  assert.ok(!readFileSync(file).includes(secret))
  assert.notEqual((await queue.submit(target)).id, id)
})

test('构建期间仓库变化阻止切换', async (t) => {
  const { open, host, target, read, events } = fixture(t)
  host.build = () => {
    target.revision = 'd'.repeat(40)
  }
  const queue = open()
  await queue.run((await queue.submit(target)).id)
  assert.equal(read(), 'old')
  assert.deepEqual(events, ['schedule'])
  assert.match(JSON.stringify(queue.status()), /切换前复核失败/)
})

for (const recover of [true, false]) {
  test('新服务健康检查失败，旧服务恢复验证 ' + recover, async (t) => {
    const { open, host, target, read, events } = fixture(t)
    const check = host.healthy
    host.healthy = async (id) => (await check(id)) && id === 'initial' && recover
    const queue = open()
    await queue.run((await queue.submit(target)).id)
    assert.deepEqual(events.slice(2), [
      'switch new',
      'restart new',
      'check new',
      'switch old',
      'restart old',
      'check old',
    ])
    assert.equal(read(), 'old')
    assert.match(JSON.stringify(open().status()), recover ? /已恢复并验证/ : /需人工恢复/)
  })
}

test('仅接受有提交且没有未跟踪、暂存或未暂存修改的仓库', async (t) => {
  const repo = temp(t)
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { cwd: repo, stdio: 'ignore', env: { HOME: repo, PATH: process.env.PATH } },
    )
  git('init')
  await assert.rejects(cleanRevision(repo))
  writeFileSync(join(repo, 'file'), 'a')
  git('add', 'file')
  git('commit', '-m', 'fixture')
  assert.match(await cleanRevision(repo), /^[0-9a-f]{40,64}$/)
  writeFileSync(join(repo, 'file'), 'b')
  await assert.rejects(cleanRevision(repo), /改动/)
  git('add', 'file')
  await assert.rejects(cleanRevision(repo), /改动/)
  git('commit', '-m', 'second')
  writeFileSync(join(repo, 'other'), 'untracked')
  await assert.rejects(cleanRevision(repo), /改动/)
})

test('调度超时撤销等待任务，迟到的启动不能执行', async (t) => {
  const { open, target, host, events } = fixture(t)
  let delayed = ''
  host.schedule = async (id) => {
    delayed = id
    throw Error('timeout')
  }
  const queue = open()
  await assert.rejects(queue.submit(target), /无法启动/)
  await open().run(delayed)
  assert.deepEqual(events, [])
  assert.match(JSON.stringify(queue.status(delayed)), /启动失败/)
})

test('首次重启抛错也会切回并验证旧服务', async (t) => {
  const { open, host, target, read, events } = fixture(t)
  const restart = host.restart
  host.restart = () => {
    restart()
    if (read() === 'new') throw Error('restart')
  }
  const queue = open()
  await queue.run((await queue.submit(target)).id)
  assert.deepEqual(events.slice(-3), ['switch old', 'restart old', 'check old'])
  assert.match(JSON.stringify(open().status()), /已恢复并验证/)
})
