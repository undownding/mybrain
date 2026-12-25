import { randomUUID } from 'node:crypto'
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import fastify from 'fastify'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Project, Repo, Space } from '../server/contracts.ts'
import { all, defaults, openSpace, saveSettings, write } from '../server/db.ts'
import {
  discoverNightly,
  importDiscovery,
  previewDiscovery,
  type DiscoveryCandidate,
} from '../server/discovery.ts'
import { registerDomain } from '../server/domain.ts'

let ctx: Space, root: string, sessions: string
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'discovery-bindings-')))
  vi.stubEnv('CODEX_HOME', join(root, 'codex'))
  sessions = join(root, 'codex', 'sessions', ...new Date().toISOString().slice(0, 10).split('-'))
  mkdirSync(sessions, { recursive: true })
  ctx = openSpace('work', root)
  saveSettings(ctx, { ...defaults, codexDiscovery: true })
})

afterEach(() => {
  ctx.db.close()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

function checkout(folder: string, slug: string, ageSeconds = 1) {
  const cwd = join(root, folder)
  const git = join(cwd, '.git')
  mkdirSync(join(git, 'objects'), { recursive: true })
  mkdirSync(join(git, 'refs'))
  writeFileSync(join(git, 'HEAD'), 'ref: refs/heads/main\n')
  writeFileSync(join(git, 'config'), '[remote "origin"]\nurl = git@github.com:' + slug + '.git\n')
  const id = randomUUID()
  const file = join(sessions, 'rollout-' + id + '.jsonl')
  writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { id, cwd, source: 'cli' } }) + '\n')
  const at = new Date(Date.now() - ageSeconds * 1000)
  utimesSync(file, at, at)
  return cwd
}

function project(name: string, slug = '', path = '') {
  const id = randomUUID()
  write(ctx, "INSERT INTO projects VALUES(?,?,'说明','客户交付','#abc',1,2)", id, name)
  if (slug || path) write(ctx, 'INSERT INTO repos VALUES(?,?,?,?)', randomUUID(), id, slug, path)
  return id
}

const repos = () => all<Repo>(ctx, 'SELECT * FROM repos ORDER BY rowid')
const projects = () => all<Project>(ctx, 'SELECT * FROM projects ORDER BY rowid')
const preview = async () => (await previewDiscovery(ctx)).candidates
const choose = (...rows: DiscoveryCandidate[]) =>
  importDiscovery(ctx, {
    confirmed: true,
    items: rows.map(({ id, name, groupName }) => ({ id, name, groupName })),
  })

it('fills missing fields in place and preserves user spelling, aliases and project metadata', async () => {
  const web = checkout('web', 'acme/web')
  const api = checkout('api', 'Acme/API')
  const alias = join(root, 'api-link')
  symlinkSync(api, alias)
  const a = project('客户门户', 'ACME/Web')
  const b = project('接口服务', '', alias)
  const before = projects()
  const [first, second] = repos()
  const rows = await preview()
  expect(rows).toHaveLength(2)
  expect(rows).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ status: 'bind', projectId: a, name: '客户门户', groupName: '客户交付' }),
      expect.objectContaining({ status: 'bind', projectId: b, name: '接口服务', groupName: '客户交付' }),
    ]),
  )
  const edited = rows.map((r) => ({ ...r, name: '不应修改', groupName: '不应修改' }))
  expect(await choose(...edited)).toMatchObject({ created: 0, bound: 2 })
  expect(repos()).toEqual([
    { ...first, path: web },
    { ...second, slug: 'Acme/API' },
  ])
  expect(projects()).toEqual(before)
  expect((await preview()).map((c) => c.status)).toEqual(['linked', 'linked'])
})

it('does not overwrite linked, changed-origin or multiply owned checkouts', async () => {
  project('已绑定', 'a/live', checkout('live', 'A/live'))
  project('已有绑定', 'a/old', checkout('moved', 'b/new'))
  project('按路径', '', checkout('split', 'b/split'))
  project('按远程', 'B/split')
  const before = repos()
  const rows = await preview()
  expect(rows.map((c) => c.status).sort()).toEqual(['conflict', 'conflict', 'linked'])
  for (const row of rows) await expect(choose(row)).rejects.toMatchObject({ statusCode: 409 })
  expect(await discoverNightly(ctx)).toMatchObject({ created: 0, bound: 0 })
  expect(repos()).toEqual(before)
})

it('requires manual selection for a name-only match', async () => {
  const projectId = project('ledger')
  const path = checkout('ledger', 'team/ledger')
  const [row] = await preview()
  expect(row).toMatchObject({ status: 'bind', projectId, manualOnly: true })
  expect(await discoverNightly(ctx)).toMatchObject({ created: 0, bound: 0 })
  expect(repos()).toEqual([])
  await choose(row)
  expect(repos()).toMatchObject([{ projectId, path, slug: 'team/ledger' }])
})

it('disambiguates unrelated same-name checkouts without claiming the existing project', async () => {
  const original = project('app')
  checkout('one/app', 'one/app')
  checkout('two/app', 'two/app')
  const rows = await preview()
  expect(rows.map((c) => c.status)).toEqual(['new', 'new'])
  expect(new Set(['app', ...rows.map((c) => c.name)]).size).toBe(3)
  expect(await discoverNightly(ctx)).toMatchObject({ created: 2, bound: 2 })
  expect(projects()).toHaveLength(3)
  expect(repos().map((r) => r.projectId)).not.toContain(original)
  expect(new Set(repos().map((r) => r.projectId)).size).toBe(2)
})

it('chooses the latest clone once, then keeps the bound path when a newer clone appears', async () => {
  checkout('one/notes', 'alice/notes', 60)
  const latest = checkout('two/notes', 'Alice/Notes', 30)
  expect(await preview()).toMatchObject([{ status: 'new', path: latest, sessions: 2 }])
  expect(await discoverNightly(ctx)).toMatchObject({ created: 1, bound: 1 })
  const before = repos()
  expect(before).toMatchObject([{ path: latest, slug: 'Alice/Notes' }])
  checkout('three/notes', 'ALICE/notes')
  expect(await preview()).toMatchObject([{ status: 'linked', sessions: 3 }])
  expect(await discoverNightly(ctx)).toMatchObject({ created: 0, bound: 0 })
  expect(repos()).toEqual(before)
})

it('respects manual unbinding overnight and restores only to the original project on request', async () => {
  const path = checkout('mobile', 'team/mobile')
  const projectId = project('客户端', 'team/mobile', path)
  const app = fastify()
  registerDomain(app, () => ctx)
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/api/work/repos/unbind',
      payload: { id: repos()[0].id },
    })
    expect(res.statusCode).toBe(200)
  } finally {
    await app.close()
  }
  await discoverNightly(ctx)
  expect(repos()).toEqual([])
  const [row] = await preview()
  expect(row).toMatchObject({ status: 'ignored', projectId, name: '客户端' })
  expect(await choose(row)).toMatchObject({ created: 0, bound: 1 })
  expect(repos()).toMatchObject([{ projectId, path, slug: 'team/mobile' }])
  expect(all(ctx, 'SELECT * FROM discovery_ignored')).toEqual([])
  expect(await preview()).toMatchObject([{ status: 'linked' }])
})

it('learns owner labels from a manual correction without propagating an earlier guess', async () => {
  checkout('personal/notebook', 'alice/notebook')
  await discoverNightly(ctx)
  expect(projects()).toMatchObject([{ groupName: '个人' }])
  checkout('Workspace/reader', 'Alice/reader')
  const reader = async () => (await preview()).find((c) => c.slug === 'Alice/reader')!
  expect((await reader()).groupName).not.toBe('个人')
  write(ctx, "UPDATE projects SET groupName='内容创作' WHERE name='notebook'")
  expect((await reader()).groupName).toBe('内容创作')
  await discoverNightly(ctx)
  expect(projects()).toMatchObject([{ groupName: '内容创作' }, { groupName: '内容创作' }])
})
