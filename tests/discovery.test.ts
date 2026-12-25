import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import { buildApp } from '../server/app.ts'
import { all, defaults, one, openSpace, saveSettings, settings } from '../server/db.ts'
import {
  discoverNightly,
  importDiscovery,
  previewDiscovery,
  type DiscoveryPreview,
} from '../server/discovery.ts'
import { tick } from '../server/evidence.ts'
import { proposeConfig, review } from '../server/ext-policy.ts'
import { authDB, newCode } from '../server/pair.ts'
import type { Space } from '../server/contracts.ts'

let ctx: Space, root: string, folder: string
const before = Date.now() - 1000
function git(name: string, slug = '') {
  const cwd = join(root, 'Workspace', name)
  const dir = join(cwd, '.git')
  mkdirSync(join(dir, 'objects'), { recursive: true })
  mkdirSync(join(dir, 'refs'))
  mkdirSync(join(cwd, 'src'))
  writeFileSync(join(dir, 'HEAD'), 'ref: refs/heads/main\n')
  if (slug) remote(cwd, slug)
  return cwd
}
function remote(cwd: string, slug: string) {
  writeFileSync(
    join(cwd, '.git', 'config'),
    '[remote "origin"]\n  url = https://user:dummy-secret@github.com/' + slug + '.git\n',
  )
}
function session(cwd: string, extra: object = {}, at = before) {
  const id = randomUUID()
  const file = join(folder, 'rollout-' + id + '.jsonl')
  const lines = [
    {
      type: 'session_meta',
      payload: { cwd, id, source: 'vscode', base_instructions: 'dummy-secret', ...extra },
    },
    { type: 'event_msg', payload: { type: 'user_message', message: 'dummy-secret' } },
    {
      type: 'event_msg',
      timestamp: new Date(at).toISOString(),
      payload: { type: 'task_complete', last_agent_message: '已完成原型设计' },
    },
  ]
  writeFileSync(file, lines.map((v) => JSON.stringify(v)).join('\n') + '\n')
  utimesSync(file, at / 1000, at / 1000)
  return file
}
const selection = (preview: DiscoveryPreview) => ({
  confirmed: true,
  items: preview.candidates.map(({ id, name, groupName }) => ({ id, name, groupName })),
})
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mybrain-discovery-'))
  vi.stubEnv('CODEX_HOME', join(root, 'codex'))
  folder = join(root, 'codex', 'sessions', '2025', '01', '01')
  mkdirSync(folder, { recursive: true })
  ctx = openSpace('work', root)
})
afterEach(() => {
  ctx.db.close()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

it('filters subagents and forks before bounding recent sessions and never includes conversation text, instructions or credentials', async () => {
  const a = git('orbit', 'team/orbit')
  const b = git('dashboard', 'Team/dashboard')
  const first = session(a, { id: 'resumed' })
  session(join(a, 'src'))
  session(b)
  session(a, { id: 'resumed' })
  session(root)
  session(git('reused', 'replacement/repo'), {
    git: { repository_url: 'git@github.com:original/repo.git' },
  })
  session(git('old'), {}, before - 8 * 86400000)
  session(git('fork'), { forked_from_id: 'resumed' })
  symlinkSync(first, join(folder, 'rollout-symlink.jsonl'))
  const agent = git('agent')
  for (let i = 0; i < 75; i++) session(agent, { source: { subagent: { thread_spawn: {} } } }, Date.now())
  const preview = await previewDiscovery(ctx)
  expect(preview).toMatchObject({ scanned: 5, skipped: 2, truncated: false, unavailable: false })
  expect(preview.candidates).toHaveLength(2)
  expect(preview.candidates.find((c) => c.path === a)).toMatchObject({
    slug: 'team/orbit',
    sessions: 2,
    status: 'new',
  })
  expect(preview.candidates.map((c) => c.groupName)).toEqual(['GitHub · team', 'GitHub · team'])
  expect(JSON.stringify(preview)).not.toMatch(/secret|原型|resumed/)
  expect(all(ctx, 'SELECT * FROM projects')).toHaveLength(0)
  const request = selection(preview)
  request.items[0].groupName = '产品'
  expect(await importDiscovery(ctx, request)).toEqual({ created: 2, bound: 2, skipped: 0 })
  expect(one(ctx, 'SELECT * FROM projects WHERE groupName=?', '产品')).toBeDefined()
  expect((await previewDiscovery(ctx)).candidates.every((c) => c.status === 'linked')).toBe(true)
  for (const table of ['memories', 'messages', 'runs', 'issues'])
    expect(all(ctx, 'SELECT * FROM ' + table)).toEqual([])
  expect(settings(ctx)).toEqual(defaults)
})

it('requires login, valid origin, work scope, confirmation and fresh server-discovered candidate IDs', async () => {
  session(git('example', 'company/example'))
  const app = await buildApp(root)
  const auth = authDB(root)
  try {
    const headers = { origin: 'http://localhost', host: 'localhost', cookie: '' }
    const post = (url: string, payload: object = {}) =>
      app.inject({ method: 'POST', url, payload, headers })
    const base = '/api/work/discovery/'
    expect((await post(base + 'preview')).statusCode).toBe(401)
    const login = await post('/api/pair', { code: newCode(auth) })
    headers.cookie = 'mb=' + login.cookies.find((c) => c.name === 'mb')!.value
    expect((await post('/api/personal/discovery/preview')).statusCode).toBe(404)
    headers.origin = 'http://elsewhere.local'
    expect((await post(base + 'preview')).statusCode).toBe(403)
    headers.origin = 'http://localhost'
    const request = selection((await post(base + 'preview')).json())
    expect((await post(base + 'import', { ...request, confirmed: false })).statusCode).toBe(400)
    expect(
      (await post(base + 'import', { ...request, items: [{ ...request.items[0], path: '/tmp' }] }))
        .statusCode,
    ).toBe(400)
    expect(
      (await post(base + 'import', { ...request, items: [{ ...request.items[0], id: randomUUID() }] }))
        .statusCode,
    ).toBe(409)
    expect(all(ctx, 'SELECT * FROM repos')).toHaveLength(0)
    expect((await post(base + 'import', request)).json()).toEqual({ created: 1, bound: 1, skipped: 0 })
    expect((await post(base + 'import', request)).statusCode).toBe(409)
    expect(all(ctx, 'SELECT * FROM repos')).toHaveLength(1)
  } finally {
    auth.close()
    await app.close()
  }
})

it('rejects duplicate picks and stale repositories without a partial batch', async () => {
  const a = git('one', 'me/one'),
    b = git('two', 'me/two')
  session(a)
  session(b)
  const request = selection(await previewDiscovery(ctx))
  await expect(
    importDiscovery(ctx, { ...request, items: [request.items[0], request.items[0]] }),
  ).rejects.toThrow('一次')
  remote(join(root, 'Workspace', request.items[1].name), 'different/path')
  await expect(importDiscovery(ctx, request)).rejects.toMatchObject({ statusCode: 409 })
  expect(all(ctx, 'SELECT * FROM projects')).toEqual([])
  expect(all(ctx, 'SELECT * FROM repos')).toEqual([])
})

it('handles an unavailable session store and honors opt-out including during a scan', async () => {
  session(git('sample'))
  expect(await discoverNightly(ctx)).toBeUndefined()
  const patch = { codexDiscovery: true }
  const id = proposeConfig(ctx, patch)
  expect(await discoverNightly(ctx)).toBeUndefined()
  review(ctx, id, true)
  expect(settings(ctx)).toMatchObject({ codexDiscovery: true, dream: false, codexSessions: false })
  const pending = discoverNightly(ctx)
  saveSettings(ctx, defaults)
  await pending
  expect(all(ctx, 'SELECT * FROM repos')).toHaveLength(0)
  vi.stubEnv('CODEX_HOME', join(root, 'missing'))
  expect(await previewDiscovery(ctx)).toMatchObject({ unavailable: true, candidates: [] })
})

it('runs nightly before optional progress extraction, keeps automatic projects idempotent and never dispatches', async () => {
  const now = Date.parse('2026-01-22T23:10:00+08:00')
  session(git('test-cli'), {}, now - 10000)
  saveSettings(ctx, { ...defaults, codexDiscovery: true, codexSessions: true })
  await tick(ctx, now)
  await tick(ctx, now + 5000)
  expect(await discoverNightly(ctx, now + 6000)).toMatchObject({ created: 0, bound: 0 })
  expect(all(ctx, 'SELECT name,groupName FROM projects')).toEqual([
    { name: 'test-cli', groupName: '开发工具' },
  ])
  expect(all(ctx, 'SELECT * FROM repos')).toHaveLength(1)
  expect(all(ctx, 'SELECT m.text FROM memories m JOIN repos r ON r.projectId=m.projectId')).toEqual([
    { text: expect.stringContaining('已完成原型设计') },
  ])
  expect(all(ctx, 'SELECT * FROM runs')).toEqual([])
})
