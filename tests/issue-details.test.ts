import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { buildApp } from '../server/app.ts'
import { dailyBackup, restore } from '../server/backup.ts'
import { chatTools, bindOperations, decide } from '../server/chat-tools.ts'
import { one, openSpace, write } from '../server/db.ts'
import { insertMessage } from '../server/memos.ts'
import { authDB, newCode } from '../server/pair.ts'
import type { Issue, Space } from '../server/contracts.ts'
import { issuesWithDetails } from '../server/issue-details.ts'
import { recordTitle } from '../server/record-title.ts'

let root: string, ctx: Space, app: Awaited<ReturnType<typeof buildApp>>, projectId: string
const headers = { origin: 'http://localhost', host: 'localhost', cookie: '' }
const post = (path: string, payload: object) =>
  app.inject({ method: 'POST', url: '/api/work/' + path, headers, payload })
const get = (path: string) => app.inject({ url: '/api/work/' + path, headers })
const issues = async () => (await get('today')).json<{ issues: Issue[] }>().issues
const upload = (name: string, content: string | Buffer) => ({
  name,
  data: Buffer.from(content).toString('base64'),
})
const sample = upload('收据.txt', 'private-issue-file')
const create = async (extra: object = {}) => {
  const res = await post('issues', { projectId, title: '发布', ...extra })
  expect(res.statusCode).toBe(200)
  return res.json<{ id: string }>().id
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'mb-issue-'))
  app = await buildApp(root)
  ctx = openSpace('work', root)
  const auth = authDB(root)
  const response = await app.inject({
    method: 'POST',
    url: '/api/pair',
    headers,
    payload: { code: newCode(auth) },
  })
  auth.close()
  headers.cookie = String(response.headers['set-cookie']).split(';')[0]
  projectId = (await post('projects', { name: '示例' })).json().id
})
afterEach(async () => {
  ctx.db.close()
  await app.close()
  rmSync(root, { recursive: true, force: true })
})

it('preserves old issues, checks a single todo independently, and rejects stale or cross-issue edits', async () => {
  write(ctx, "INSERT INTO issues VALUES('old',?,'旧记录','todo',NULL,1,1,NULL,NULL,NULL)", projectId)
  expect((await issues())[0]).toMatchObject({ id: 'old', todos: [], body: '', attachments: [] })
  const id = await create({ body: '正文\n第二行', todos: [{ title: '编译' }, { title: '验证' }] })
  const initial = (await issues()).find((i) => i.id === id)!
  const [build, verify] = initial.todos!
  expect(build).toEqual({ id: expect.any(String), title: '编译', done: false })
  const mark = { id, todoId: verify.id, done: true }
  expect((await post('issues/todo', { ...mark, id: 'old' })).statusCode).toBe(404)
  const first = (await post('issues/todo', mark)).json()
  expect(first.updatedAt).toBeGreaterThan(initial.updatedAt)
  expect((await post('issues/todo', mark)).json()).toEqual(first)
  expect(
    (await post('issues/update', { id, todos: [], expectedUpdatedAt: initial.updatedAt })).statusCode,
  ).toBe(409)
  expect((await post('issues/update', { id, status: 'doing' })).statusCode).toBe(200)
  expect((await issues()).find((i) => i.id === id)).toMatchObject({
    body: initial.body,
    title: initial.title,
    status: 'doing',
    todos: [build, { ...verify, done: true }],
  })
  expect((await post('issues/update', { id, body: '', todos: [] })).statusCode).toBe(200)
  expect((await issues()).find((i) => i.id === id)).toMatchObject({ body: '', todos: [] })
})

it('splits pasted requests, validates PR links on creation, and preserves independent edits', async () => {
  const prUrl = 'https://github.com/acme/app/pull/35'
  const title = '预览变更\n\n移动端核对结果\n检查附件'
  const id = await create({ title, prUrl })
  expect((await issues())[0]).toMatchObject({ id, title: '预览变更', body: title, prUrl })
  expect(
    (await post('issues', { projectId, title, prUrl: 'https://example.org/pull/35' })).statusCode,
  ).toBe(400)
  await post('issues/update', { id, title: '新标题' })
  expect((await issues())[0]).toMatchObject({ title: '新标题', body: title, prUrl })
  const long = '检查浏览器缓存。' + '变化'.repeat(70)
  await post('issues/update', { id, title: long, body: '', prUrl: null })
  expect((await issues())[0]).toMatchObject({ title: long, body: '', prUrl: null })
  await post('issues/update', { id, title: long + '再核对' })
  expect((await issues())[0]).toMatchObject({ title: '检查浏览器缓存', body: long + '再核对' })
  expect(recordTitle('🚀'.repeat(200))).toBe('🚀'.repeat(59) + '…')
})

it('keeps generated fields in sync with memo corrections until the issue is edited separately', async () => {
  const text = '归档资料\n' + '准备交接'.repeat(600)
  await post('conversations', { projectId, text, mode: 'memo' })
  const [issue] = await issues()
  expect(issue).toMatchObject({ title: '归档资料', body: text })
  const memory = one<{ id: string }>(ctx, 'SELECT id FROM memories WHERE sourceId=?', issue.sourceId)!
  const correct = (text: string) => post('memories', { projectId, id: memory.id, text })
  await correct('先做预检')
  expect((await issues())[0]).toMatchObject({ title: '先做预检', body: '' })
  await correct('搭建环境\n再做预检')
  expect((await issues())[0]).toMatchObject({ title: '搭建环境', body: '搭建环境\n再做预检' })
  await post('issues/update', { id: issue.id, body: '独立修改' })
  await correct('其他说明')
  expect((await issues())[0]).toMatchObject({ title: '搭建环境', body: '独立修改' })
})

it('rejects invalid payloads without partially saving files or child rows', async () => {
  const item = { id: randomUUID(), title: '编译' }
  for (const payload of [
    { todos: [item, item] },
    { todos: Array(101).fill({ title: 'abc' }) },
    { todos: [{ title: ' ' }] },
    { todos: [{ title: 'a', done: 1 }] },
    { todos: [{ title: 'a', body: 'no' }] },
    { body: 'x'.repeat(10001) },
    { attachments: [{ name: 'x', data: '!!!' }] },
    { attachments: [upload('../a', 'x')] },
  ])
    expect((await post('issues', { projectId, title: 'invalid', ...payload })).statusCode).toBe(400)
  expect(await issues()).toEqual([])
  const full = await create({ attachments: Array(6).fill(sample) })
  const other = await create({ attachments: [sample] })
  const before = await issues()
  const kept = before.find((i) => i.id === full)!.attachments!
  const foreign = before.find((i) => i.id === other)!.attachments![0]
  expect((await post('issues/update', { id: full, body: 'lost', attachments: [sample] })).statusCode).toBe(
    413,
  )
  expect(
    (await post('issues/update', { id: full, removeAttachmentIds: [kept[0].id, foreign.id] })).statusCode,
  ).toBe(409)
  expect(await issues()).toEqual(before)
  expect(
    (
      await post('issues/update', {
        id: full,
        removeAttachmentIds: [kept[0].id],
        attachments: [upload('new.txt', 'ok')],
      })
    ).statusCode,
  ).toBe(200)
  expect((await get('attachments/' + kept[0].id)).statusCode).toBe(404)
  expect((await get('attachments/' + foreign.id)).body).toBe('private-issue-file')
})

it('keeps private attachments outside model inputs, serves sanitized previews and restores content from backup', async () => {
  const png = await sharp({ create: { width: 4, height: 3, channels: 3, background: 'red' } })
    .png()
    .toBuffer()
  const id = await create({
    body: '验证构建',
    todos: [{ title: '预检' }],
    attachments: [sample, upload('icon.png', png)],
  })
  const [issue] = await issues()
  const [doc, image] = issue.attachments!
  expect(JSON.stringify(issue)).not.toContain('private-issue-file')
  expect(one(ctx, 'SELECT 1 FROM chat_attachments')).toBeUndefined()
  expect(
    (await app.inject({ url: '/api/work/attachments/' + doc.id, headers: { host: 'localhost' } }))
      .statusCode,
  ).toBe(401)
  const raw = await get('attachments/' + doc.id)
  expect(raw.body).toBe('private-issue-file')
  expect(raw.headers['content-disposition']).toMatch(/^attachment;/)
  expect((await get('attachments/' + doc.id + '?view=1')).statusCode).toBe(404)
  for (const view of ['?view=1', '?thumb=1']) {
    const preview = await get('attachments/' + image.id + view)
    expect(preview.headers['content-type']).toBe('image/webp')
    expect(preview.headers['cache-control']).toBe('no-store')
  }
  expect((await get('attachments/' + image.id)).rawPayload).toEqual(png)
  await dailyBackup(ctx, Date.now())
  const store = join(ctx.dir, 'backups')
  const target = join(root, 'restored')
  await restore(ctx, join(store, readdirSync(store)[0]), target)
  const restored = openSpace('work', target)
  try {
    expect(issuesWithDetails(restored)).toEqual([issue])
    expect(
      one(restored, 'SELECT CAST(original AS TEXT) data FROM issue_attachments WHERE id=?', doc.id),
    ).toEqual({ data: 'private-issue-file' })
  } finally {
    restored.db.close()
  }
  write(ctx, 'DELETE FROM issues WHERE id=?', id)
  expect((await get('attachments/' + image.id)).statusCode).toBe(404)
  expect(one(ctx, 'SELECT 1 FROM issue_todos')).toBeUndefined()
  expect(one(ctx, 'SELECT 1 FROM issue_bodies')).toBeUndefined()
})

it('uses confirmation cards for issue content, enforces scope, and keeps later checkbox edits', async () => {
  const session = (scope: string) => {
    const owner = insertMessage(ctx, scope, 'user', '核对事项')
    const tools = chatTools(ctx, scope, owner, '核对事项', () => true)
    const confirm = () => {
      const cards = bindOperations(ctx, scope, owner, insertMessage(ctx, scope, 'assistant', '请确认'))
      expect(cards).toHaveLength(1)
      return decide(ctx, { id: cards[0].id, scope, decision: 'confirm' })
    }
    return { tools, confirm }
  }
  const create = session(projectId)
  const request = { projectId, title: '上线', body: '更新构建', todos: [{ title: '核查' }] }
  for (let n = 0; n < 2; n++)
    expect(await create.tools.invoke('create_issue', request)).toMatchObject({ state: 'pending' })
  expect(await issues()).toEqual([])
  expect((await create.confirm()).operation?.state).toBe('applied')
  const [item] = await issues()
  const issueId = item.id
  await post('issues/update', { id: issueId, attachments: [sample] })
  const edit = session(projectId)
  expect(await edit.tools.invoke('list_issues', { query: '核查' })).toMatchObject([
    { id: issueId, remaining: 1 },
  ])
  const read = await edit.tools.invoke('list_issues', { issueId })
  expect(read).toMatchObject([{ body: request.body, todos: request.todos }])
  expect(JSON.stringify(read)).not.toContain('收据')
  expect(await edit.tools.invoke('list_attachments', {})).toEqual([])
  const other = (await post('projects', { name: '其他' })).json().id
  expect(await session(other).tools.invoke('list_issues', { issueId })).toHaveProperty('error')
  const change = { issueId, body: '已更新', todos: [] }
  expect(await edit.tools.invoke('update_issue', change)).toMatchObject({ state: 'pending' })
  await post('issues/todo', { id: issueId, todoId: item.todos![0].id, done: true })
  expect((await edit.confirm()).operation?.state).toBe('failed')
  expect((await issues())[0].todos![0].done).toBe(true)
  const toggle = session(projectId)
  expect(
    await toggle.tools.invoke('update_issue', {
      issueId,
      todo: { todoId: item.todos![0].id, done: false },
    }),
  ).toMatchObject({ state: 'pending' })
  expect((await toggle.confirm()).operation?.state).toBe('applied')
  expect((await issues())[0].todos![0].done).toBe(false)
  const retry = session(projectId)
  await retry.tools.invoke('update_issue', change)
  expect((await retry.confirm()).operation?.state).toBe('applied')
  expect((await issues())[0]).toMatchObject({
    body: change.body,
    todos: [],
    attachments: [{ name: sample.name }],
  })
})
