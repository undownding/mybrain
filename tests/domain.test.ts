import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { buildApp } from '../server/app.ts'
import { authDB, newCode } from '../server/pair.ts'
import { openSpace, one, write } from '../server/db.ts'
import { connected, chat, execute } from '../server/agent.ts'
import { details, recover, runNext } from '../server/tasks.ts'
import { recordTitle, taskText } from '../server/record-title.ts'
import type { AppData, Space } from '../server/contracts.ts'

vi.mock('../server/agent.ts', () => ({
  connected: vi.fn(),
  chat: vi.fn(),
  execute: vi.fn(),
  discard: vi.fn(),
}))

let root: string, app: Awaited<ReturnType<typeof buildApp>>, ctx: Space, cookie: string
const host = 'brain.test.ts.net'
const headers = { host, origin: 'https://' + host, 'content-type': 'application/json' }
function get(url: string) {
  return app.inject({ method: 'GET', url, headers: { host, cookie } })
}
function post(url: string, payload: Record<string, unknown>, extra: Record<string, string> = {}) {
  return app.inject({ method: 'POST', url, headers: { ...headers, cookie, ...extra }, payload })
}
function code() {
  const db = authDB(root)
  try {
    return newCode(db)
  } finally {
    db.close()
  }
}
async function pair() {
  const response = await post('/api/pair', { code: code() })
  expect(response.statusCode).toBe(200)
  cookie = String(response.headers['set-cookie']).split(';')[0]
}
async function snapshot(scope = 'work') {
  const response = await get('/api/' + scope + '/today')
  expect(response.statusCode).toBe(200)
  return response.json<AppData>()
}
async function project(scope = 'work') {
  const response = await post('/api/' + scope + '/projects', { name: '同名项目' })
  expect(response.statusCode).toBe(200)
  return response.json<{ id: string }>().id
}
async function say(projectId: string, text: string, mode = 'chat') {
  const response = await post('/api/work/conversations', { projectId, text, mode })
  expect(response.statusCode).toBe(200)
  expect(response.headers['content-type']).toContain('application/x-ndjson')
  const chunks = response.body
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  expect(chunks.at(-1).done).toBe(true)
  return chunks
}
async function proposal() {
  await pair()
  const projectId = await project()
  expect(
    (await post('/api/work/repos', { projectId, path: '/mock/project', slug: 'org/project' })).statusCode,
  ).toBe(200)
  const goal = '修复移动端超时'
  const issueId = (await post('/api/work/issues', { projectId, title: goal })).json().id
  const repoId = (await snapshot()).repos[0].id
  return (await post('/api/work/runs', { issueId, repoId, goal, acceptance: '测试通过' })).json()
    .id as string
}
const act = (id: string, action: string, approvalId?: string) =>
  post('/api/work/runs/action', { id, action, approvalId })

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'mybrain-domain-'))
  cookie = ''
  vi.resetAllMocks()
  vi.mocked(connected).mockReturnValue(false)
  app = await buildApp(root, headers.origin)
  ctx = openSpace('work', root)
})
afterEach(async () => {
  ctx.db.close()
  await app.close()
  rmSync(root, { recursive: true, force: true })
})

it('keeps memo intent when a Today draft mentions delegating to Codex', async () => {
  await pair()
  const projectId = await project()
  await post('/api/work/repos', { projectId, path: '/mock/project', slug: 'org/project' })
  const text = '记一下 让 Codex 检查一下超时问题'
  const draft = await post('/api/work/chat', { text, mode: 'memo' })
  expect(JSON.parse(draft.body.trim().split('\n').at(-1)!)).toMatchObject({ action: 'memo' })
  expect((await snapshot()).issues).toHaveLength(0)
  await say(projectId, text, 'memo')
  const data = await snapshot()
  expect(data.runs).toHaveLength(0)
  expect(data.memories[0].text).toBe(text)
  expect(data.issues[0].status).toBe('inbox')
})

it('requires a one-time code, same-origin JSON, a current session and an approved host', async () => {
  const once = code()
  expect((await get('/api/work/today')).statusCode).toBe(401)
  expect((await get('/api/companion/happy.png')).statusCode).toBe(401)
  expect((await post('/api/pair', { code: once }, { origin: 'https://wrong.example' })).statusCode).toBe(
    403,
  )
  expect((await post('/api/pair', { code: once }, { host: 'other.test.ts.net' })).statusCode).toBe(403)
  expect((await post('/api/pair', { code: once }, { 'content-type': 'text/plain' })).statusCode).toBe(403)
  const paired = await post('/api/pair', { code: once })
  expect(paired.statusCode).toBe(200)
  const set = String(paired.headers['set-cookie'])
  expect(set).toMatch(/Secure/)
  expect(set).toMatch(/HttpOnly/)
  expect(set).toMatch(/SameSite=Strict/)
  cookie = set.split(';')[0]
  expect((await post('/api/pair', { code: once })).statusCode).toBe(403)
  expect((await get('/api/elsewhere/today')).statusCode).toBe(404)
  expect((await get('/api/work/today')).headers['cache-control']).toBe('no-store')
  expect(
    (await post('/api/work/projects', { name: 'forge' }, { origin: 'https://attacker.test' })).statusCode,
  ).toBe(403)
  expect((await post('/api/logout', {})).statusCode).toBe(200)
  expect((await get('/api/work/today')).statusCode).toBe(401)
})

it('retires the separate personal API, captures and forgets an explicit memo including dependent state', async () => {
  await pair()
  const id = await project()
  expect((await get('/api/personal/today')).statusCode).toBe(404)
  expect((await post('/api/personal/issues', { title: 'crossed', projectId: id })).statusCode).toBe(404)
  const chunks = await say(id, '记一下，移动端登录超时', 'memo')
  expect(chunks.at(-1).mood).toBe('happy')
  let state = await snapshot()
  expect(state.memories).toHaveLength(1)
  expect(state.issues[0]).toMatchObject({ status: 'inbox', sourceId: state.messages[0].id })
  expect(state.memories[0].sourceId).toBe(state.messages[0].id)
  expect(state.projects[0].groupName).toBe('工作')
  expect(
    (await post('/api/personal/issues/update', { id: state.issues[0].id, status: 'done' })).statusCode,
  ).toBe(404)
  await say(id, '登录')
  state = await snapshot()
  expect(state.messages.at(-1)?.text).toContain('移动端登录超时')
  expect(chat).not.toHaveBeenCalled()
  const memoryId = state.memories[0].id
  const sourceId = state.memories[0].sourceId
  expect(
    (await post('/api/work/memories', { id: memoryId, projectId: id, text: '移动端登录偶发超时' }))
      .statusCode,
  ).toBe(200)
  expect((await snapshot()).memories[0].version).toBe(2)
  expect((await post('/api/work/memories/forget', { id: memoryId })).statusCode).toBe(200)
  state = await snapshot()
  expect(state.memories).toEqual([])
  expect(state.issues).toEqual([])
  expect(state.messages.some((m) => m.id === sourceId)).toBe(false)
  expect(state.messages.some((m) => m.text.includes('移动端登录超时'))).toBe(false)
  expect(one(ctx, 'SELECT * FROM versions WHERE id=?', memoryId)).toBeUndefined()
  expect(one(ctx, 'SELECT * FROM forgotten WHERE id=?', memoryId)).toBeDefined()
  await say(id, '登录')
  expect((await snapshot()).messages.at(-1)?.text).not.toContain('移动端登录')
})

it('keeps project web sources on the assistant message and out of Today', async () => {
  await pair()
  const id = await project()
  const sources = [{ title: 'Node.js', url: 'https://nodejs.org/' }]
  vi.mocked(connected).mockReturnValue(true)
  vi.mocked(chat).mockImplementationOnce(async (...args) => {
    expect(args[8]?.searchText).toBe('搜索 Node.js')
    args[8]?.onSources?.(sources)
    return '官网 [1]'
  })
  expect(await say(id, '搜索 Node.js')).toContainEqual({ sources })
  const { messages } = await snapshot()
  expect(messages[0].sources).toBeUndefined()
  expect(messages[1]).toMatchObject({ role: 'assistant', sources })
  expect((await get('/api/work/chat')).json().messages).toEqual([])
  vi.mocked(chat).mockResolvedValueOnce('下一条回复')
  await say(id, '继续')
  expect(JSON.stringify(vi.mocked(chat).mock.calls.at(-1)?.[3])).not.toContain('nodejs.org')
  expect((await snapshot()).messages.at(-1)?.sources).toBeUndefined()
})

it('stops the matching project turn, retracts pending cards and excludes canceled input from context', async () => {
  await pair()
  const projectId = await project()
  const requestId = crypto.randomUUID()
  const endpoint = '/api/work/conversations'
  const cancel = async (project: string, request: string) =>
    (await post(endpoint + '/stop', { projectId: project, requestId: request })).json()
  const started = Promise.withResolvers<AbortSignal>()
  const waiting = Promise.withResolvers<void>()
  vi.mocked(connected).mockReturnValue(true)
  vi.mocked(chat).mockResolvedValue('已收到')
  await say(projectId, '之前的问题')
  vi.mocked(chat).mockImplementationOnce(async (...args) => {
    await args[7]!.invoke('update_settings', { digestTime: '10:00', weekends: false })
    started.resolve(args[8]!.signal!)
    await waiting.promise
    await args[7]!.invoke('update_settings', { digestTime: '11:00', weekends: false })
    args[8]?.onSources?.([{ title: 'Node.js', url: 'https://nodejs.org/' }])
    args[4]?.('迟到的答复')
    return '迟到的答复'
  })
  const payload = { projectId, requestId, text: '将晨报改到十点' }
  const pending = post(endpoint, payload).then((r) =>
    r.body
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line)),
  )
  const signal = await started.promise
  try {
    expect((await post(endpoint, payload)).statusCode).toBe(409)
    expect(await cancel('other', requestId)).toEqual({ stopped: false })
    expect(await cancel(projectId, crypto.randomUUID())).toEqual({ stopped: false })
    expect(signal.aborted).toBe(false)
    expect(one(ctx, 'SELECT 1 FROM chat_operations')).toBeDefined()
    expect(await cancel(projectId, requestId)).toEqual({ stopped: true })
    expect(signal.aborted).toBe(true)
    expect(await cancel(projectId, requestId)).toEqual({ stopped: false })
    expect((await post(endpoint, payload)).body).toContain('duplicate')
    vi.mocked(chat).mockImplementationOnce(async (...args) => {
      await args[7]!.invoke('save_memo', {
        projectId,
        quote: '之前的问题',
        summary: '之前的问题',
        previous: true,
        kind: 'note',
        track: false,
      })
      return '已收到'
    })
    await say(projectId, '继续之前的问题')
  } finally {
    waiting.resolve()
  }
  const events = await pending
  expect(events).toEqual([
    { userId: expect.any(String) },
    { done: true, stopped: true, userId: events[0].userId },
  ])
  const messages = (await snapshot()).messages
  expect(one(ctx, "SELECT 1 FROM chat_operations WHERE tool='update_settings'")).toBeUndefined()
  expect(messages.at(-1)?.operations).toMatchObject([{ tool: 'save_memo', state: 'pending' }])
  expect(one(ctx, 'SELECT 1 FROM chat_web_sources')).toBeUndefined()
  expect(vi.mocked(chat).mock.calls.at(-1)?.[3]).toEqual([
    { role: 'user', text: '之前的问题' },
    { role: 'assistant', text: '已收到' },
    { role: 'user', text: '继续之前的问题' },
  ])
  expect(messages.map((m) => m.text)).toEqual([
    '之前的问题',
    '已收到',
    payload.text,
    '继续之前的问题',
    '已收到',
  ])
})

it('retains a committed memo receipt when stopping the model continuation in a project', async () => {
  await pair()
  const projectId = await project()
  const requestId = crypto.randomUUID()
  const text = '登录功能已联调'
  const started = Promise.withResolvers<void>()
  const waiting = Promise.withResolvers<void>()
  vi.mocked(connected).mockReturnValue(true)
  vi.mocked(chat).mockImplementationOnce(async (...args) => {
    await args[7]!.invoke('save_memo', {
      projectId,
      quote: text,
      summary: text,
      kind: 'fact',
      track: false,
    })
    started.resolve()
    await waiting.promise
    throw Error('中止')
  })
  const input = { projectId, requestId, text }
  const endpoint = '/api/work/conversations'
  const pending = post(endpoint, input).then((r) => r.body)
  await started.promise
  try {
    expect((await post(endpoint + '/stop', { projectId, requestId })).json()).toEqual({ stopped: true })
    expect((await snapshot()).messages).toMatchObject([
      { role: 'user', text },
      { role: 'assistant', text: expect.stringContaining('已保存') },
    ])
  } finally {
    waiting.resolve()
  }
  expect(await pending).toContain('"stopped":true')
  expect((await post(endpoint, input)).body).toContain('duplicate')
  const state = await snapshot()
  expect(state.memories).toMatchObject([{ text }])
  expect(state.messages).toHaveLength(2)
  expect(one(ctx, 'SELECT 1 FROM project_unanswered')).toBeUndefined()
})

it('streams responses and mood only inside the selected project and requires confirmation for chat configuration', async () => {
  await pair()
  const id = await project()
  vi.mocked(connected).mockReturnValue(true)
  vi.mocked(chat).mockImplementationOnce(async (_ctx, _model, _instructions, _messages, delta, mood) => {
    mood?.('celebrate')
    delta?.('已完成')
    return '已完成'
  })
  const events = await say(id, '进展如何')
  expect(events).toEqual([
    { userId: (await snapshot()).messages[0].id },
    { mood: 'celebrate' },
    { delta: '已完成' },
    expect.objectContaining({ done: true, mood: 'celebrate' }),
  ])
  expect((await snapshot()).messages.at(-1)).toMatchObject({
    id: events.at(-1).replyId,
    role: 'assistant',
    text: '已完成',
    mood: 'celebrate',
  })
  vi.mocked(chat).mockImplementationOnce(async (...args) => {
    expect(
      await args[7]!.invoke('update_settings', { digestTime: '09:00', weekends: false }),
    ).toMatchObject({ state: 'pending' })
    return '请核对设置'
  })
  await say(id, '把晨报从八点半改到九点，周末不要提醒')
  const state = await snapshot()
  const card = state.messages.at(-1)!.operations![0]
  expect(card.state).toBe('pending')
  expect(card.detail).toContain('09:00')
  expect(state.settings.digestTime).toBe('08:30')
  expect(chat).toHaveBeenCalledTimes(2)
  const confirm = { id: card.id, scope: id, decision: 'confirm' }
  expect((await post('/api/personal/chat/actions', confirm)).statusCode).toBe(404)
  expect((await post('/api/work/chat/actions', { ...confirm, scope: 'today' })).statusCode).toBe(404)
  for (let i = 0; i < 2; i++)
    expect((await post('/api/work/chat/actions', confirm)).json().operation.state).toBe('applied')
  expect((await get('/api/work/settings')).json().revisions).toHaveLength(1)
  expect((await snapshot()).settings).toMatchObject({ digestTime: '09:00', weekends: false })
  expect((await get('/api/personal/today')).statusCode).toBe(404)
})

it('keeps a separate run title across list, detail and follow-ups without duplicating legacy goals', async () => {
  const previous = details(ctx, await proposal()).run
  const { issueId, repoId, acceptance } = previous
  expect(previous.title).toBe(previous.goal)
  const goal = '在手机和电脑上核对按钮布局。'
  const title = '登录页回归'
  const path = '/api/work/runs'
  const input = { issueId, repoId, acceptance, title, goal }
  expect((await post(path, { ...input, title: '不能\n换行' })).statusCode).toBe(400)
  const { id } = (await post(path, input)).json()
  expect((await snapshot()).runs.find((r) => r.id === id)).toMatchObject(input)
  expect((await act(id, 'confirm')).statusCode).toBe(200)
  expect((await act(id, 'stop')).statusCode).toBe(200)
  const followup = '记得验证深色模式'
  expect((await post(path + '/action', { id, action: 'continue', followup })).statusCode).toBe(200)
  const run = (await get(path + '/' + id)).json().run
  expect(run).toMatchObject({ title, goal: goal + '\n补充要求：' + followup })
  expect(taskText(run)).toBe(title + '\n\n' + run.goal)
  const legacy = '核对交付内容 · ' + '该项说明需要完整保留。'.repeat(10)
  const continued = legacy + '\n补充要求：' + followup
  expect(taskText({ title: recordTitle(legacy), goal: continued })).toBe(continued)
})

it('requires confirmation, one-use tool approvals and acceptance even without a MyBrain ChatGPT connection', async () => {
  const id = await proposal()
  expect(details(ctx, id).run.status).toBe('proposed')
  expect(await runNext(ctx)).toBe(false)
  expect((await snapshot()).connected).toBe(false)
  expect(execute).not.toHaveBeenCalled()
  expect((await act(id, 'confirm')).statusCode).toBe(200)
  expect((await act(id, 'confirm')).statusCode).toBe(409)
  vi.mocked(execute).mockImplementationOnce(async (req) => {
    req.progress({ worktree: '/mock/tree', threadId: 'thread' })
    req.event('command', 'test')
    if (!(await req.approve('工具授权'))) throw Error('declined')
    return { summary: '测试通过', diff: '+code' }
  })
  const working = runNext(ctx)
  const info = details(ctx, id)
  expect(info.run.status).toBe('approval')
  expect(info.approval?.description).toBe('工具授权')
  expect((await act(id, 'allow', 'invalid')).statusCode).toBe(400)
  expect((await act(id, 'allow', info.approval!.id)).statusCode).toBe(200)
  expect((await act(id, 'allow', info.approval!.id)).statusCode).not.toBe(200)
  expect(await working).toBe(true)
  expect(execute).toHaveBeenCalledTimes(1)
  const result = (await get('/api/work/runs/' + id)).json()
  expect(result.run).toMatchObject({
    status: 'review',
    threadId: 'thread',
    worktree: '/mock/tree',
    diff: '+code',
  })
  expect((await snapshot()).issues[0].status).toBe('review')
  expect(
    (await post('/api/work/issues/update', { id: result.run.issueId, status: 'done' })).statusCode,
  ).toBe(409)
  expect((await act(id, 'accept')).statusCode).toBe(200)
  expect((await snapshot()).issues[0].status).toBe('done')
})

it('未连接工作台 ChatGPT 时也可手动继续受阻任务，只有恢复完成后才能验收', async () => {
  const id = await proposal()
  const saved = { threadId: 'saved-thread', worktree: '/mock/tree' }
  const partial = { summary: '任务受阻\n无法完成剩余验证。', diff: '+partial' }
  vi.mocked(execute).mockImplementationOnce(async (req) => {
    req.progress(saved)
    return { ...partial, blocked: true }
  })
  expect((await act(id, 'confirm')).statusCode).toBe(200)
  expect(await runNext(ctx)).toBe(true)
  expect(details(ctx, id).run).toMatchObject({ ...saved, ...partial, status: 'failed' })
  expect((await snapshot()).issues[0].status).toBe('blocked')
  expect((await act(id, 'accept')).statusCode).toBe(409)
  expect(await runNext(ctx)).toBe(false)

  expect((await act(id, 'continue')).statusCode).toBe(200)
  vi.mocked(execute).mockResolvedValueOnce({ summary: '验证通过', diff: '+finished' })
  expect(await runNext(ctx)).toBe(true)
  expect(vi.mocked(execute).mock.calls[1][0].run).toMatchObject({ id, ...saved })
  expect(details(ctx, id).run).toMatchObject({ status: 'review', summary: '验证通过', diff: '+finished' })
  expect((await snapshot()).issues[0].status).toBe('review')
  expect((await act(id, 'accept')).statusCode).toBe(200)
})

it('interrupts in-flight jobs and waits for the runner to exit before continuation', async () => {
  const id = await proposal()
  vi.mocked(execute).mockImplementationOnce(async (req) => {
    await new Promise<void>((resolve) =>
      req.signal.addEventListener('abort', () => resolve(), { once: true }),
    )
    throw Error('取消任务')
  })
  expect((await act(id, 'confirm')).statusCode).toBe(200)
  const working = runNext(ctx)
  expect(details(ctx, id).run.status).toBe('running')
  expect((await act(id, 'stop')).statusCode).toBe(200)
  expect((await act(id, 'continue')).statusCode).not.toBe(200)
  expect((await act(id, 'discard')).statusCode).not.toBe(200)
  await working
  expect(details(ctx, id).run.status).toBe('interrupted')
  expect((await snapshot()).issues[0].status).toBe('blocked')
  expect((await act(id, 'continue')).statusCode).toBe(200)
  expect((await act(id, 'stop')).statusCode).toBe(200)
  expect(await runNext(ctx)).toBe(false)
  expect(execute).toHaveBeenCalledTimes(1)
})

it('recovers a crashed approval without replaying the command or keeping an authorization alive', async () => {
  const id = await proposal()
  await act(id, 'confirm')
  write(ctx, "UPDATE runs SET status='approval',threadId='saved' WHERE id=?", id)
  write(ctx, "INSERT INTO approvals VALUES('prompt',?,'待核对',NULL,?)", id, Date.now())
  write(ctx, "INSERT INTO jobs VALUES(?,'run','running',?,NULL)", id, Date.now())
  recover(ctx)
  recover(ctx)
  const after = details(ctx, id)
  expect(after.run).toMatchObject({ status: 'interrupted', threadId: 'saved' })
  expect(after.events.filter((e) => e.kind === 'warning')).toHaveLength(1)
  expect(after.approval).toBeNull()
  expect((await act(id, 'allow', 'prompt')).statusCode).toBe(409)
  expect(await runNext(ctx)).toBe(false)
  expect((await act(id, 'continue')).statusCode).toBe(200)
  expect(execute).not.toHaveBeenCalled()
})

it('restricts the tailnet hostname to the registered owner in addition to device pairing', async () => {
  vi.stubEnv('MYBRAIN_OWNER', 'owner@example.test')
  try {
    expect(
      (await post('/api/pair', { code: code() }, { 'tailscale-user-login': 'other@example.test' }))
        .statusCode,
    ).toBe(403)
    expect(
      (await post('/api/pair', { code: code() }, { 'tailscale-user-login': 'owner@example.test' }))
        .statusCode,
    ).toBe(200)
  } finally {
    vi.unstubAllEnvs()
  }
})

it('直接记录带方案的 PR 进度，按绑定仓库消歧并保持收件箱、回执、附件和遗忘一致', async () => {
  await pair()
  const projectId = (await post('/api/work/projects', { name: 'demo-cloud' })).json().id
  expect(
    (await post('/api/work/repos', { projectId, slug: 'example/demo-cloud', path: '' })).statusCode,
  ).toBe(200)
  await project()
  vi.mocked(connected).mockReturnValue(true)
  const text = '记录一下，demo-cloud PR #42 正在调整书签同步，阅读记录已适配'
  const bytes = Buffer.from('演示客户端 PR #18、demo-cloud PR #42\n与同名项目联调。\n让 Codex 修改设置')
  const payload = {
    text,
    mode: 'memo',
    attachments: [{ name: '方案.md', data: bytes.toString('base64') }],
    requestId: crypto.randomUUID(),
  }
  const result = await post('/api/work/chat', payload)
  const { memo } = JSON.parse(result.body.trim().split('\n').at(-1)!)
  expect(memo).toMatchObject({ projectId, projectName: 'demo-cloud' })
  expect((await post('/api/work/chat', payload)).body).toContain('"duplicate":true')
  expect((await post('/api/work/chat', { ...payload, mode: 'chat' })).statusCode).toBe(409)
  const state = await snapshot()
  expect(state.issues).toMatchObject([
    {
      id: memo.issueId,
      sourceId: state.messages[0].id,
      status: 'inbox',
      prUrl: 'https://github.com/example/demo-cloud/pull/42',
    },
  ])
  expect(state.memories).toMatchObject([
    { id: memo.memoryId, sourceId: state.messages[0].id, text, kind: 'note' },
  ])
  expect(state.messages[0].text).toBe(text)
  expect(state.runs).toHaveLength(0)
  expect(chat).not.toHaveBeenCalled()
  const fileId = state.messages[0].attachments![0].id
  expect((await get('/api/work/attachments/' + fileId)).rawPayload.equals(bytes)).toBe(true)
  const history = async () => (await get('/api/work/chat')).json().messages
  expect((await history())[1]).toMatchObject({
    memo,
    activities: [{ tool: 'mybrain.save_memo', status: 'done' }],
  })
  expect((await history())[0].attachments[0].id).not.toBe(fileId)
  expect(one(ctx, 'SELECT 1 FROM chat_attachments WHERE share=1')).toBeUndefined()
  await post('/api/work/memories/forget', { id: memo.memoryId })
  expect((await history())[1].memo).toBeUndefined()
  expect((await get('/api/work/attachments/' + fileId)).statusCode).toBe(404)
  expect((await snapshot()).issues).toHaveLength(0)
  expect(one(ctx, 'PRAGMA foreign_key_check')).toBeUndefined()
})

it('查询和否定没有规则副作用，已完成进展凭原话保存事实、不新建事项', async () => {
  await pair()
  const projectId = await project()
  const other = (await post('/api/work/projects', { name: '另一个项目' })).json().id
  vi.mocked(connected).mockReturnValue(true)
  vi.mocked(chat).mockResolvedValue('已查阅')
  for (const text of [
    '同名项目的 PR #42 进展如何？',
    '同名项目已经上线了，先别记录',
    '不要开启 Dream',
    '之前让 Codex 做的任务完成了吗？',
  ])
    await post('/api/work/chat', { text })
  await say(projectId, '不要让 Codex 改代码')
  await say(projectId, '之前让 Codex 做的任务完成了吗？')
  expect(chat).toHaveBeenCalledTimes(6)
  expect((await snapshot()).memories).toHaveLength(0)
  expect(one(ctx, 'SELECT 1 FROM chat_operations')).toBeUndefined()
  const text = '同名项目的书签同步已完成'
  vi.mocked(chat).mockImplementation(async (...args) => {
    const tools = args[7]!
    const input = { projectId, quote: text, summary: '书签同步已完成。', kind: 'fact', track: false }
    expect(await tools.invoke('save_memo', { ...input, quote: '捏造的原话' })).toHaveProperty('error')
    expect(await tools.invoke('save_memo', { ...input, projectId: other })).toMatchObject({
      state: 'pending',
    })
    expect(await tools.invoke('save_memo', input)).toMatchObject({ projectId, state: 'applied' })
    return '已保存事实'
  })
  await post('/api/work/chat', { text })
  const state = await snapshot()
  expect(state.memories).toMatchObject([{ projectId, text: '书签同步已完成。', kind: 'fact' }])
  expect(state.messages.find((m) => m.id === state.memories[0].sourceId)?.text).toBe(text)
  expect(state.issues).toHaveLength(0)
  expect(state.runs).toHaveLength(0)
})

it('上一条资料需核对来源后确认，重置不能回取旧消息', async () => {
  await pair()
  const projectId = await project()
  const text = '同名项目移动端联调改到下周'
  vi.mocked(connected).mockReturnValue(true)
  vi.mocked(chat).mockResolvedValueOnce('知道了')
  await post('/api/work/chat', { text })
  const results: unknown[] = []
  vi.mocked(chat).mockImplementation(async (...args) => {
    results.push(
      await args[7]!.invoke('save_memo', {
        quote: text,
        summary: text,
        previous: true,
        kind: 'note',
        track: true,
        projectId,
      }),
    )
    return '已核对来源'
  })
  await post('/api/work/chat', { text: '把刚才这个记下来' })
  const last = (await get('/api/work/chat')).json().messages.at(-1)
  expect(last.operations[0].detail).toContain(text)
  expect((await snapshot()).memories).toEqual([])
  const action = { id: last.operations[0].id, scope: 'today', decision: 'confirm' }
  expect((await post('/api/work/chat/actions', action)).json().operation.state).toBe('applied')
  expect((await snapshot()).memories).toMatchObject([{ projectId, text }])
  await post('/api/work/chat', { text: '/reset' })
  await post('/api/work/chat', { text: '把刚才这个记下来' })
  expect(results[1]).toHaveProperty('error')
  expect((await snapshot()).issues).toHaveLength(1)
})
