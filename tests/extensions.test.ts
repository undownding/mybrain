import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import Fastify, { type FastifyInstance } from 'fastify'
import sharp from 'sharp'
import { registerExtensions, proposeConfig } from '../server/extensions.ts'
import { checkGrants, review, revert } from '../server/ext-policy.ts'
import { openSpace, settings, write, secret, setSecret } from '../server/db.ts'
import type { Space } from '../server/contracts.ts'

let root: string, work: Space, personal: Space, app: FastifyInstance
const post = (route: string, payload: object) =>
  app.inject({ method: 'POST', url: '/api/work/' + route, payload })
const get = (route: string, space = 'work') =>
  app.inject({ method: 'GET', url: '/api/' + space + '/' + route })
const projectId = 'p'
const configuration = () => get('settings').then((r) => r.json())
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mybrain-ext-'))
  work = openSpace('work', root)
  personal = openSpace('personal', root)
  write(
    work,
    "INSERT INTO projects(id,name,color,createdAt,updatedAt) VALUES(?,'测试','blue',1,1)",
    projectId,
  )
  app = Fastify()
  registerExtensions(app, (req) => ((req.params as { space: string }).space === 'work' ? work : personal))
})
afterEach(async () => {
  vi.unstubAllGlobals()
  await app.close()
  work.db.close()
  personal.db.close()
  rmSync(root, { recursive: true, force: true })
})

test('the settings form only creates a proposed change, rejects stale revisions and requires confirmed rollback', async () => {
  const initial = settings(work)
  const id = proposeConfig(work, { digestTime: '08:20' })
  expect(proposeConfig(work, { digestTime: '08:20' })).toEqual(id)
  const stale = proposeConfig(work, { digestTime: '10:30' })
  expect(settings(work)).toEqual(initial)
  expect((await configuration()).revisions).toHaveLength(2)
  expect((await post('settings/review', { id, confirm: true })).statusCode).toEqual(200)
  expect(settings(work).digestTime).toEqual('08:20')
  expect(settings(personal)).toEqual(initial)
  expect(() => review(work, id, true)).toThrow(/已处理/)
  expect(() => review(work, stale, true)).toThrow(/设置已变化/)
  review(work, stale, false)
  const back = revert(work, id)
  expect(settings(work).digestTime).toEqual('08:20')
  review(work, back, true)
  expect(settings(work)).toEqual(initial)
  for (const patch of [
    { timezone: 'Mars/City' },
    { digestTime: '25:01' },
    { images: true },
    { imageBudget: -3 },
    { mcp: [] },
    { secret: 'x' },
  ]) {
    expect((await post('settings/propose', patch)).statusCode).toEqual(400)
  }
})

test('credentials kept private and excluded from revisions and the other space', async () => {
  const secretValue = 'github_pat_abcdef12388'
  expect(
    (await post('settings/credentials', { confirmed: false, name: 'github', value: secretValue }))
      .statusCode,
  ).toBe(400)
  expect(
    (await post('settings/credentials', { confirmed: true, name: 'github', value: secretValue }))
      .statusCode,
  ).toBe(200)
  proposeConfig(work, { digestTime: '09:50' })
  expect(secret(work, 'github')).toEqual(secretValue)
  expect(secret(personal, 'github')).toEqual('')
  expect(await configuration()).toMatchObject({ githubKey: true, imagesKey: false })
  expect(JSON.stringify(await configuration())).not.toContain(secretValue)
  expect(statSync(join(work.dir, 'credentials', 'github.secret')).mode & 0o777).toEqual(0o600)
  await post('settings/credentials', { name: 'github', confirmed: true, value: '' })
  expect(secret(work, 'github')).toEqual('')
})

test('capabilities are admin-defined, project specific, limited to authorized tools and revalidated', async () => {
  const dir = join(work.dir, 'skills', 'notes')
  mkdirSync(dir, { recursive: true })
  const path = join(dir, 'SKILL.md')
  writeFileSync(path, '---\nname: notes\ndescription: Read notes\n---')
  symlinkSync(dir, join(work.dir, 'skills', 'invalid'))
  const manifest = join(work.dir, 'mcp.json')
  writeFileSync(
    manifest,
    JSON.stringify([
      {
        name: 'reference',
        command: '/usr/bin/local-reference',
        args: ['--read-only'],
        tools: ['read', 'list'],
      },
      { name: 'cloud', url: 'https://tools.example.test/mcp', tools: ['search'] },
    ]),
  )
  const catalog = await configuration()
  expect(catalog.skills).toEqual([{ path, name: 'notes', description: 'Read notes' }])
  expect(catalog.mcp).toHaveLength(2)
  expect(JSON.stringify(catalog)).not.toContain('local-reference')
  const patch = { access: { projectId, skills: [path], mcp: [{ name: 'reference', tools: ['read'] }] } }
  for (const data of [
    { skills: ['/tmp/other'] },
    { projectId: 'wrong' },
    { mcp: [{ name: 'reference', tools: ['other'] }] },
    { mcp: [{ name: 'reference', tools: ['read'], command: '/bad' }] },
  ]) {
    expect(() => proposeConfig(work, { access: { ...patch.access, ...data } })).toThrow()
  }
  const id = proposeConfig(work, patch)
  expect(settings(work).skills).toEqual([])
  review(work, id, true)
  expect(settings(work).mcp).toEqual([
    {
      name: 'reference',
      enabled: true,
      projectId,
      command: '/usr/bin/local-reference',
      args: ['--read-only'],
      tools: ['read'],
    },
  ])
  expect(JSON.stringify(await configuration())).not.toContain('local-reference')
  checkGrants(work, settings(work))
  writeFileSync(manifest, '[]')
  expect(() => checkGrants(work, settings(work))).toThrow(/MCP/)
  review(work, proposeConfig(work, { access: { projectId, skills: [], mcp: [] } }), true)
  expect(settings(work).mcp).toEqual([])
})

async function image() {
  return sharp({ create: { width: 24, height: 16, channels: 3, background: 'white' } })
    .png()
    .toBuffer()
}

test('local album validates content, stores private thumbnails and preserves original bytes', async () => {
  const bytes = await image()
  const payload = { name: '图片 1.png', data: bytes.toString('base64'), projectId }
  expect(
    (await post('assets', { ...payload, data: Buffer.from('<svg/>').toString('base64') })).statusCode,
  ).toBe(400)
  expect((await post('assets', { ...payload, projectId: 'other' })).statusCode).toBe(400)
  const created = await post('assets', payload)
  expect(created.statusCode).toEqual(200)
  const asset = created.json()
  expect(asset).toMatchObject({ width: 24, height: 16, name: payload.name, projectId, mime: 'image/png' })
  const url = 'assets/' + asset.id + '/file'
  expect((await get('assets')).json().assets).toHaveLength(1)
  expect((await get(url, 'personal')).statusCode).toEqual(404)
  expect((await get(url + '?download=1')).rawPayload.equals(bytes)).toBe(true)
  expect((await get(url + '?thumb=1')).headers['content-type']).toEqual('image/webp')
  expect((await post('assets/' + asset.id + '/delete', {})).statusCode).toEqual(400)
  expect((await post('assets/' + asset.id + '/delete', { confirmed: true })).statusCode).toEqual(200)
  expect((await get(url)).statusCode).toEqual(404)
})

test('generation needs separate opt-in, key, budget and confirmation, prevents retries and links edits', async () => {
  const bytes = await image()
  const send = vi.fn(async (_url: string, _options: RequestInit) =>
    Response.json({ data: [{ b64_json: bytes.toString('base64') }] }),
  )
  vi.stubGlobal('fetch', send)
  const input = { requestId: randomUUID(), projectId, confirmed: true, prompt: 'test' }
  const call = (patch: object = {}) => post('assets/generate', { ...input, ...patch })
  expect((await call()).statusCode).toEqual(403)
  setSecret(work, 'images', 'fake-test-key')
  expect((await call()).statusCode).toEqual(403)
  review(work, proposeConfig(work, { images: true, imageBudget: 2 }), true)
  expect((await call({ confirmed: false })).statusCode).toEqual(400)
  expect(send).not.toHaveBeenCalled()
  const initial = await call()
  expect(initial.statusCode).toEqual(200)
  expect((await call()).statusCode).toEqual(409)
  expect(send.mock.calls[0][0]).toContain('/images/generations')
  const parentId = initial.json().id
  const edited = await call({ requestId: randomUUID(), parentId })
  expect(edited.json().parentId).toBe(parentId)
  expect(send.mock.calls[1][0]).toContain('/images/edits')
  expect(send.mock.calls[1][1].body).toBeInstanceOf(FormData)
  expect((await call({ requestId: randomUUID() })).statusCode).toEqual(429)
  expect((await get('assets')).json().used).toEqual(2)
  expect(send).toHaveBeenCalledTimes(2)
})
