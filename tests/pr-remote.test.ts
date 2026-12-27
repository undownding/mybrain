import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { publishPull } from '../server/pr-remote.ts'
import { repoGit } from '../server/repo-target.ts'

vi.mock('../server/evidence-github.ts', () => ({ ghStatus: async () => 'ready' }))

const repo = { id: 'r', projectId: 'p', path: '', slug: 'demo/app' }
const input = {
  base: 'main',
  head: 'mybrain/job_1-a',
  parent: '',
  revision: 'a'.repeat(40),
  title: '测试任务',
  body: '@private-file\n--field example',
}
const url = 'https://github.com/demo/app/pull/12'
const publish = () => publishPull(repo, input, AbortSignal.timeout(10_000))
const file = (name: string) => join(repo.path, name)
const state = (key: string, value: string) => writeFileSync(file(key), value)
const writes = () => readFileSync(file('writes'), 'utf8')

beforeEach(async () => {
  repo.path = mkdtempSync(join(tmpdir(), 'mybrain-test-pull-'))
  await repoGit(repo.path, ['init', '--template=', '-b', 'main'])
  await repoGit(repo.path, ['remote', 'add', 'origin', 'https://github.com/demo/app.git'])
  input.parent = await commit()
  state('base', input.parent)
  state('head', '')
  state('failure', '')
  state('writes', '')
  state('pulls', '[]')
  // Only fake transports are on PATH. Local repoGit has no enabled protocols.
  vi.stubEnv('PATH', repo.path)
  vi.stubEnv('GH_CONFIG_DIR', repo.path)
  vi.stubEnv('GH_TOKEN', undefined)
  vi.stubEnv('GITHUB_TOKEN', undefined)
  vi.stubEnv('OPENAI_API_KEY', 'host-secret')
  const common =
    '#!' +
    process.execPath +
    '\n' +
    `
const fs = require('node:fs'), assert = require('node:assert/strict')
const dir = process.env.GH_CONFIG_DIR + '/'
const read = name => fs.readFileSync(dir + name, 'utf8')
const record = name => fs.appendFileSync(dir + 'writes', name)
const args = process.argv.slice(2), failure = read('failure')
const output = line => fs.writeSync(1, line + '\\n')
assert.equal(process.env.HOME, process.cwd())
assert.notEqual(process.cwd(), process.env.GH_CONFIG_DIR)
assert.equal(process.env.OPENAI_API_KEY, undefined)
if (failure === 'offline') throw Error('private diagnostic')
`
  writeFileSync(
    file('git'),
    common +
      `
const ref = 'refs/heads/mybrain/job_1-a', revision = 'a'.repeat(40)
if (args[0] === 'init') process.exit(0)
if (args.includes('ls-remote')) {
  output(read('base') + '\\trefs/heads/main')
  if (read('head')) output(read('head') + '\\t' + ref)
} else {
  assert.ok(args.includes('push'))
  assert.deepEqual(args.slice(-2), ['https://github.com/demo/app.git', revision + ':' + ref])
  assert.equal(process.env.APPROVED_OLD, '0'.repeat(40))
  const old = failure === 'race' ? 'b'.repeat(40) : read('head') || '0'.repeat(40)
  fs.writeFileSync('proposed', [revision, revision, ref, old].join(' ') + '\\n')
  require('node:child_process').execFileSync(process.cwd() + '/pre-push', [], {
    stdio:[fs.openSync('proposed','r'), 'ignore', 'ignore'], timeout:1000
  })
  record('push')
  if (failure !== 'missing') fs.writeFileSync(dir + 'head', revision)
  output('*\\t' + revision + ':' + ref + '\\t[new branch]')
}
`,
    { mode: 0o700 },
  )
  writeFileSync(
    file('gh'),
    common +
      `
assert.deepEqual(args.slice(0,4), ['api','--hostname','github.com','--method'])
const path = '/repos/demo/app/pulls', head = 'mybrain/job_1-a'
if (args[4] === 'GET') {
  assert.equal(args[5], path + '?state=all&head=demo%3Amybrain%2Fjob_1-a&per_page=2')
  output(read('pulls'))
} else {
  assert.deepEqual(args.slice(4), ['POST',path,'--input','-'])
  const data = JSON.parse(fs.readFileSync(0,'utf8'))
  assert.deepEqual(data, {base:'main',head,title:'测试任务',body:'@private-file\\n--field example'})
  record('post')
  const repo = { full_name:'demo/app' }
  const pr = { number:12, state:'open', head:{ repo,ref:head,sha:read('head') }, base:{repo,ref:'main',sha:read('base')} }
  if (failure === 'foreign') pr.head.repo = {full_name:'other/app'}
  if (failure === 'changed') pr.base.sha = 'c'.repeat(40)
  fs.writeFileSync(dir + 'pulls', JSON.stringify([pr]))
  if (failure === 'lost') throw Error('private diagnostic')
  output(JSON.stringify(pr))
}
`,
    { mode: 0o700 },
  )
})

async function commit() {
  await repoGit(repo.path, [
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=test@example.org',
    'commit',
    '--allow-empty',
    '-qm',
    'base',
  ])
  return (await repoGit(repo.path, ['rev-parse', 'HEAD'])).trim()
}

afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(repo.path, { recursive: true, force: true })
})

it('基线正常前进时仅创建新分支，回读提交后创建 PR，重试返回原链接', async () => {
  state('base', await commit())
  expect(await publish()).toBe(url)
  expect(await publish()).toBe(url)
  state('head', '')
  const [pr] = JSON.parse(readFileSync(file('pulls'), 'utf8'))
  state('pulls', JSON.stringify([{ ...pr, state: 'closed' }]))
  expect(await publish()).toBe(url)
  expect(writes()).toBe('pushpost')
})

it('拒绝其他分支名和已取消的发布', async () => {
  const signal = AbortSignal.timeout(10_000)
  for (const head of ['feature', 'mybrain/nested/branch', 'mybrain/../../main']) {
    await expect(publishPull(repo, { ...input, head }, signal)).rejects.toThrow('任务分支')
  }
  await expect(publishPull(repo, input, AbortSignal.abort())).rejects.toThrow()
  expect(writes()).toBe('')
})

it('分支已指向批准的提交，创建 PR 响应丢失后仅回查', async () => {
  state('head', input.revision)
  state('failure', 'lost')
  await expect(publish()).rejects.toThrow(/请先核对/)
  expect(await publish()).toBe(url)
  expect(writes()).toBe('post')
})

it.each([
  ['head', 'b'.repeat(40), ''],
  ['base', 'c'.repeat(40), ''],
  ['failure', 'race', ''],
  ['failure', 'offline', ''],
  ['failure', 'missing', 'push'],
  ['failure', 'foreign', 'pushpost'],
  ['failure', 'changed', 'pushpost'],
])('拒绝覆盖、未知历史和未核实的远端结果 · %s %s', async (key, value, expected) => {
  state(key, value)
  await expect(publish()).rejects.toThrow(/核对/)
  expect(writes()).toBe(expected)
})
