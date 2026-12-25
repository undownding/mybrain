import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { buildApp } from '../server/app.ts'
import { authDB, newCode } from '../server/pair.ts'
import { openSpace, all, one } from '../server/db.ts'
import { chat } from '../server/agent.ts'
import type { Space } from '../server/contracts.ts'
vi.mock('../server/agent.ts', () => ({
  connected: () => true,
  chat: vi.fn(async () => '普通答复'),
  execute: vi.fn(),
  discard: vi.fn(),
}))
let app: Awaited<ReturnType<typeof buildApp>>, root: string, ctx: Space, projectId: string
const headers = { origin: 'http://localhost', host: 'localhost', cookie: '' }
const post = (route: string, payload: object) =>
  app.inject({ method: 'POST', url: '/api/work/' + route, headers, payload })
const file = { name: 'private.txt', data: Buffer.from('private_sample_marker').toString('base64') }
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'mybrain-privacy-'))
  app = await buildApp(root)
  ctx = openSpace('work', root)
  const db = authDB(root)
  const login = await app.inject({
    url: '/api/pair',
    method: 'POST',
    headers,
    payload: { code: newCode(db) },
  })
  db.close()
  headers.cookie = 'mb=' + login.cookies.find((c) => c.name === 'mb')!.value
  projectId = (await post('projects', { name: 'alpha-cloud' })).json().id
  await post('projects', { name: 'beta-app' })
})
afterEach(async () => {
  await app.close()
  ctx.db.close()
  rmSync(root, { recursive: true, force: true })
  vi.clearAllMocks()
})
it('显式本地模式即使带冲突共享标记也永不发附件，重放不新增', async () => {
  const input = {
    mode: 'memo',
    text: '文件不能保存，需修复',
    shareAttachments: true,
    attachments: [file],
    projectId,
    requestId: randomUUID(),
  }
  await post('conversations', input)
  expect((await post('conversations', input)).body).toContain('duplicate')
  expect(chat).not.toHaveBeenCalled()
  expect(all(ctx, 'select text from memories')).toEqual([{ text: input.text }])
  expect(all(ctx, 'select share from chat_attachments')).toEqual([{ share: 0 }])
  await post('conversations', { text: '后续消息', projectId })
  expect(JSON.stringify(vi.mocked(chat).mock.calls[0][3])).not.toContain('private_sample_marker')
})
it('明确备忘只取本轮，不复制其他项目内容或原件', async () => {
  await post('chat', { text: 'beta-app 的个人活动', attachments: [file] })
  await post('chat', { mode: 'memo', text: '记录一下 alpha-cloud 这次升级失败' })
  await post('chat', { mode: 'memo', text: 'alpha-cloud 登录不了，记录一下' })
  expect(all(ctx, 'select text from memories order by rowid')).toEqual([
    { text: '记录一下 alpha-cloud 这次升级失败' },
    { text: 'alpha-cloud 登录不了，记录一下' },
  ])
  expect(one(ctx, 'select 1 from chat_attachments where messageId IS NOT NULL')).toBeUndefined()
})
it('拒绝凭据及附件提取的凭据，不进历史、备忘或模型', async () => {
  for (const route of ['chat', 'conversations']) {
    const fields = route === 'chat' ? {} : { projectId }
    for (const input of [
      { text: '设置生图 API Key 为 NOT_A_REAL_KEY_48817' },
      {
        text: '资料',
        attachments: [{ name: 'note.txt', data: Buffer.from('token=mock-token-value').toString('base64') }],
      },
    ]) {
      const r = await post(route, { ...fields, ...input })
      expect(r.statusCode).toBe(400)
      expect(r.json().code).toBe('credential')
    }
  }
  for (const table of ['messages', 'today_messages', 'chat_attachments'])
    expect(one(ctx, 'SELECT 1 FROM ' + table)).toBeUndefined()
  expect(chat).not.toHaveBeenCalled()
})
it('自然语言不触发本地派工和配置规则，默认不发附件', async () => {
  for (const text of [
    '不要让 Codex 改代码',
    '之前让 Codex 做的任务完成了吗？',
    '不要开启 Dream',
    '提醒现在是九点吗？',
  ])
    await post('conversations', { projectId, text })
  await post('chat', { text: '普通消息', attachments: [file] })
  expect(all(ctx, 'SELECT * FROM issues')).toEqual([])
  expect(all(ctx, 'SELECT * FROM runs')).toEqual([])
  if (one(ctx, "SELECT 1 FROM sqlite_master WHERE name='configRevisions'"))
    expect(all(ctx, 'SELECT * FROM configRevisions')).toEqual([])
  expect(JSON.stringify(vi.mocked(chat).mock.calls.map((args) => args[3]))).not.toContain(
    'private_sample_marker',
  )
})
it('备忘工具提交后、模型续答前重置也保留成功回执，请求重放不重复写', async () => {
  const submitted = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const text = 'alpha-cloud 交接已完成'
  vi.mocked(chat).mockImplementationOnce(async (...args) => {
    const receipt = await args[7]!.invoke('save_memo', {
      projectId,
      quote: text,
      summary: text,
      kind: 'fact',
      track: false,
    })
    submitted.resolve()
    await resume.promise
    return String(receipt)
  })
  const payload = { text, requestId: randomUUID() }
  const pending = post('chat', payload).then((r) => r.body)
  await submitted.promise
  try {
    const history = await app.inject({ url: '/api/work/chat', headers })
    expect(history.json().messages.at(-1).memo.projectId).toBe(projectId)
    await post('chat', { text: '/reset' })
  } finally {
    resume.resolve()
  }
  expect(await pending).toContain('reset')
  expect((await post('chat', payload)).body).toContain('duplicate')
  expect(all(ctx, 'SELECT text FROM memories')).toEqual([{ text }])
  expect(all(ctx, 'SELECT * FROM issues')).toEqual([])
})
it('显式 /memo 使用本地路径、去掉指令并避免纯附件标题泄漏文件名', async () => {
  await post('conversations', { projectId, text: '/memo 登录不了，记录一下' })
  await post('conversations', { projectId, text: '/memo', shareAttachments: true, attachments: [file] })
  expect(chat).not.toHaveBeenCalled()
  expect(all(ctx, 'SELECT title FROM issues ORDER BY rowid')).toEqual([
    { title: '登录不了，记录一下' },
    { title: '附件备忘 · 1 个附件' },
  ])
})
