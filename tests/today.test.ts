import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import fastify from 'fastify'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { chat, connected } from '../server/agent.ts'
import { openSpace, one, saveSettings, settings, write } from '../server/db.ts'
import { registerToday } from '../server/today.ts'
import type { TodayMessage } from '../server/today.ts'
import type { Scope, Space } from '../server/contracts.ts'

vi.mock('../server/agent.ts', () => ({ chat: vi.fn(), connected: vi.fn() }))
let root: string, app: FastifyInstance, spaces: Record<Scope, Space>
function start() {
  app = fastify()
  spaces = { work: openSpace('work', root), personal: openSpace('personal', root) }
  registerToday(app, (req) => spaces[(req.params as { space: Scope }).space])
}
async function stop() {
  await app.close()
  for (const space of Object.values(spaces)) space.db.close()
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mybrain-today-'))
  start()
  vi.mocked(connected).mockReturnValue(true)
  vi.mocked(chat).mockResolvedValue('已收到')
})
afterEach(async () => {
  vi.restoreAllMocks()
  vi.resetAllMocks()
  await stop()
  rmSync(root, { recursive: true, force: true })
})

async function read(scope = 'work', before?: number) {
  const res = await app.inject('/api/' + scope + '/chat' + (before ? '?before=' + before : ''))
  expect(res.statusCode).toBe(200)
  return res.json<{ messages: TodayMessage[]; hasMore: boolean; expiresAt: number | null }>()
}
function post(text: string, scope = 'work', requestId?: string) {
  return app.inject({ method: 'POST', url: '/api/' + scope + '/chat', payload: { text, requestId } })
}
async function say(text: string, scope = 'work', requestId?: string) {
  const res = await post(text, scope, requestId)
  expect(res.statusCode).toBe(200)
  expect(res.headers['content-type']).toContain('application/x-ndjson')
  const events = res.body
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  expect(events.at(-1)?.done).toBe(true)
  return events
}

it('starts without a project, persists one ordered stream per space and resumes it across restarts', async () => {
  expect(await read()).toEqual({ messages: [], hasMore: false, expiresAt: null })
  vi.mocked(chat).mockImplementationOnce(async (_ctx, _model, _instructions, _messages, delta, mood) => {
    mood?.('happy')
    delta?.('好')
    delta?.('的')
    return '好的'
  })
  const events = await say('第一条')
  expect(events.filter((e) => !e.activities)).toEqual([
    { mood: 'happy' },
    { delta: '好' },
    { delta: '的' },
    { done: true, mood: 'happy', userId: 1, replyId: 2 },
  ])
  await say('家里的事', 'personal')
  expect(vi.mocked(chat).mock.calls[1][3]).toEqual([{ role: 'user', text: '家里的事' }])
  await stop()
  start()
  await say('第二条')
  expect(vi.mocked(chat).mock.calls[2][3]).toEqual([
    { role: 'user', text: '第一条' },
    { role: 'assistant', text: '好的' },
    { role: 'user', text: '第二条' },
  ])
  expect((await read()).messages.map((m) => m.text)).toEqual(['第一条', '好的', '第二条', '已收到'])
  expect((await read('personal')).messages).toHaveLength(2)
  expect(one(spaces.work, 'SELECT 1 FROM projects')).toBeUndefined()
  expect(one(spaces.work, 'SELECT 1 FROM messages')).toBeUndefined()
})

it('streams and persists safe snapshots of local and model work, retaining legacy history and reset boundaries', async () => {
  await read()
  write(
    spaces.work,
    "INSERT INTO today_messages(role,text,createdAt) VALUES('assistant','旧版消息',?)",
    Date.now(),
  )
  vi.mocked(chat).mockImplementationOnce(
    async (_ctx, _model, _instructions, _messages, delta, _mood, report) => {
      const step = { id: 1, kind: 'thinking' as const, label: '思考', startedAt: Date.now() }
      report?.([{ ...step, status: 'running' }])
      report?.([{ ...step, status: 'done', endedAt: Date.now() }])
      delta?.('答复')
      return '答复'
    },
  )
  const events = await say('安排今天')
  const updates = events.filter((e) => e.activities).map((e) => e.activities)
  expect(updates[0]).toMatchObject([{ id: 1, kind: 'tool', tool: 'briefing', status: 'running' }])
  expect(updates[1]).toMatchObject([{ id: 1, status: 'done', detail: '0 个项目 · 0 条未完成事项' }])
  expect(updates[2]).toMatchObject([
    { id: 1, status: 'done' },
    { id: 2, kind: 'thinking', status: 'running' },
  ])
  expect(updates[3]).toMatchObject([
    { id: 1, status: 'done' },
    { id: 2, kind: 'thinking', status: 'done' },
  ])
  await say('/reset')
  await stop()
  start()
  const { messages } = await read()
  expect(messages.map((m) => m.activities)).toEqual([[], [], updates[3], []])
  expect(events.at(-1)).toMatchObject({ done: true })
})

it('streams and reloads web sources with the correct reply without adding them to later prompts', async () => {
  const sources = [{ title: 'Node.js', url: 'https://nodejs.org/' }]
  vi.mocked(chat).mockImplementationOnce(async (...args) => {
    expect(args[8]?.searchText).toBe('查询 Node.js')
    args[8]?.onSources?.(sources)
    args[4]?.('结果 [1]')
    return '结果 [1]'
  })
  const events = await say('查询 Node.js')
  expect(events).toContainEqual({ sources })
  await stop()
  start()
  const history = (await read()).messages
  expect(history[0].sources).toBeUndefined()
  expect(history[1].sources).toEqual(sources)
  await say('下一条')
  expect(JSON.stringify(vi.mocked(chat).mock.calls.at(-1)?.[3])).not.toContain('nodejs.org')
  expect((await read()).messages.at(-1)?.sources).toBeUndefined()
})

it('closes interrupted activity and keeps sensitive payloads out of its stored detail', async () => {
  vi.mocked(chat).mockImplementationOnce(
    async (_ctx, _model, _instructions, _messages, _delta, _mood, report) => {
      report?.([{ id: 1, kind: 'thinking', label: '思考', startedAt: Date.now(), status: 'running' }])
      throw new Error('请求中断')
    },
  )
  const events = await say('不应写进活动日志的内容')
  const activities = (await read()).messages.at(-1)!.activities
  expect(activities.at(-1)).toMatchObject({ id: 2, status: 'error', endedAt: expect.any(Number) })
  expect(JSON.stringify(activities)).not.toContain('不应写进活动日志的内容')
  expect(events.filter((e) => e.activities).at(-1)?.activities).toEqual(activities)
})

it('retains visible history while excluding everything before each explicit and automatic context break', async () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(1788000000000)
  await say('旧消息')
  const expires = (await read()).expiresAt!
  expect(expires).toBe(Date.now() + 86400000)
  now.mockReturnValue(expires - 1)
  expect((await read()).expiresAt).toBe(expires)
  now.mockReturnValue(expires)
  await say('过期后')
  expect(vi.mocked(chat).mock.calls.at(-1)?.[3]).toEqual([{ role: 'user', text: '过期后' }])
  expect((await read()).messages[2]).toMatchObject({ role: 'system', text: expect.stringContaining('24') })
  // Same timestamp for both messages and the marker: replay must use order, not time.
  await say('  /reset  ')
  expect((await read()).expiresAt).toBeNull()
  await say('重置后')
  expect(vi.mocked(chat).mock.calls.at(-1)?.[3]).toEqual([{ role: 'user', text: '重置后' }])
  expect(vi.mocked(chat)).toHaveBeenCalledTimes(3)
  const { messages } = await read()
  expect(messages.filter((m) => m.role === 'system')).toHaveLength(2)
  expect(messages[0].text).toBe('旧消息')
})

it('paginates older messages without losing order and keeps model input bounded', async () => {
  for (let i = 0; i < 28; i++) await say('提问' + i)
  const newest = await read()
  expect(newest.messages).toHaveLength(50)
  expect(newest.hasMore).toBe(true)
  const older = await read('work', newest.messages[0].id)
  expect(older.hasMore).toBe(false)
  expect([...older.messages, ...newest.messages].map((m) => m.id)).toEqual(
    Array.from({ length: 56 }, (_, i) => i + 1),
  )
  const last = vi.mocked(chat).mock.calls.at(-1)?.[3]
  expect(last).toHaveLength(25)
  expect(last?.at(0)?.text).toBe('提问15')
  for (let i = 0; i < 4; i++) await say('长'.repeat(10000))
  const chars = vi
    .mocked(chat)
    .mock.calls.at(-1)![3]
    .reduce((n, m) => n + m.text.length, 0)
  expect(chars).toBeLessThanOrEqual(32000)
})

it('exposes only bounded workspace project and issue metadata and has a useful local fallback', async () => {
  const ctx = spaces.work
  write(ctx, "INSERT INTO projects VALUES('p','本地项目','不共享的描述','','',1,1)")
  write(ctx, "INSERT INTO messages VALUES('m','p','user','项目私有对话',1)")
  write(ctx, "INSERT INTO issues VALUES('i','p','优先验收','review',NULL,1,1,NULL,NULL,NULL)")
  write(ctx, "INSERT INTO issues VALUES('j','p','已经完成','done',NULL,1,1,NULL,NULL,NULL)")
  await say('今天有哪些待办？')
  const instructions = vi.mocked(chat).mock.calls[0][2]
  expect(instructions).toContain('本地项目')
  expect(instructions).toContain('优先验收')
  expect(instructions).not.toMatch(/不共享的描述|项目私有对话|已经完成/)
  await say('今日安排', 'personal')
  expect(vi.mocked(chat).mock.calls[1][2]).not.toContain('本地项目')
  vi.mocked(connected).mockReturnValue(false)
  const events = await say('给我看看进展')
  const response = (await read()).messages.at(-1)!.text
  expect(events.filter((e) => e.delta).map((e) => e.delta)).toEqual([response])
  expect(response).toContain('优先验收')
  expect(response).toContain('本地模式')
  expect(vi.mocked(chat)).toHaveBeenCalledTimes(2)
})

it('includes project groups and only the five most recent bounded Codex summaries after opt-in', async () => {
  const ctx = spaces.work
  write(ctx, "INSERT INTO projects VALUES('p','日程','','个人','#abc',1,1)")
  const now = Date.now()
  function remember(id: string, text: string, age: number) {
    write(
      ctx,
      "INSERT INTO memories VALUES(?,'p',?,NULL,'summary',?,?,0,1)",
      id,
      text,
      now - age,
      now - age,
    )
  }
  for (let i = 0; i < 6; i++)
    remember(String(i), 'Codex · 任务' + i + ' · ' + '前'.repeat(280) + '只出现在末尾', i * 1000)
  remember('stale', 'Codex · 已过期', 8 * 86400000)
  remember('other', '私人摘要', 0)
  await say('最近有什么进度？')
  expect(vi.mocked(chat).mock.calls.at(-1)![2]).not.toContain('Codex · 任务')
  saveSettings(ctx, { ...settings(ctx), codexSessions: true })
  const events = await say('按项目汇报')
  const prompt = vi.mocked(chat).mock.calls.at(-1)![2]
  expect(prompt).toContain('"groupName":"个人"')
  expect(prompt).toContain('"project":"日程"')
  expect(prompt.match(/Codex · 任务/g)).toHaveLength(5)
  expect(prompt).not.toMatch(/任务5|已过期|只出现在末尾|私人摘要/)
  expect(events.filter((e) => e.activities).at(-1)?.activities[0].detail).toContain('5 条 Codex 进展')
  vi.mocked(connected).mockReturnValueOnce(false)
  await say('近期 Codex 进展')
  const reply = (await read()).messages.at(-1)?.text
  expect(reply).toContain('Codex · 任务0')
  expect(reply).not.toMatch(/任务5|已过期|只出现在末尾|私人摘要/)
  write(ctx, "DELETE FROM memories WHERE id IN ('0','1','2','3','4','5')")
  await say('还有吗')
  expect(vi.mocked(chat).mock.calls.at(-1)![2]).not.toContain('已过期')
})

it('answers work questions with local evidence and excludes local reports from subsequent model prompts', async () => {
  const ctx = spaces.work
  write(ctx, "INSERT INTO projects VALUES('p','账单服务','','工作','#abc',1,1)")
  write(ctx, "INSERT INTO repos VALUES('r','p','team/app',?)", join(root, 'missing'))
  const now = Date.now()
  write(
    ctx,
    "INSERT INTO memories VALUES('summary','p','Codex · 会话 example · 已修复账单计算。',NULL,'summary',?,?,0,1)",
    now,
    now,
  )
  const events = await say('/dream')
  const reply = (await read()).messages.at(-1)!
  expect(reply.action).toBeNull()
  expect(reply.text).toContain('已修复账单计算')
  expect(reply.text).toContain('不完整')
  expect(reply.text).not.toContain(root)
  expect(reply.activities.map((a) => a.tool)).toEqual(['manualDream', 'gitActivity', 'workReview'])
  expect(events.some((e) => e.activities?.[0]?.status === 'running')).toBe(true)
  expect(chat).not.toHaveBeenCalled()
  await say('普通问题')
  expect(vi.mocked(chat).mock.calls[0][3]).toEqual([{ role: 'user', text: '普通问题' }])
  expect(vi.mocked(chat).mock.calls[0][2]).not.toContain('账单计算')
})

it('不解析固定话术，设置工具只留确认卡且重放不会再次调用', async () => {
  for (const text of ['记一下，登录超时', '让 Codex 补测试']) {
    expect((await say(text)).at(-1)?.action).toBeUndefined()
    expect((await read()).messages.at(-1)?.operations).toBeUndefined()
  }
  vi.mocked(chat).mockImplementationOnce(async (...args) => {
    await args[7]?.invoke('update_settings', { digestTime: '10:00', weekends: false })
    return '请确认'
  })
  const key = randomUUID(),
    text = '把晨报从九点改到十点，周末不要提醒'
  await say(text, 'work', key)
  expect((await say(text, 'work', key)).at(-1)).toMatchObject({ duplicate: true })
  expect((await post('不同的文本', 'work', key)).statusCode).toBe(409)
  const data = await read()
  expect(data.messages).toHaveLength(6)
  expect(data.messages.at(-1)?.operations).toMatchObject([{ state: 'pending', tool: 'update_settings' }])
  expect(settings(spaces.work).digestTime).toBe('08:30')
  for (const table of ['issues', 'runs', 'projects', 'messages', 'memories'])
    expect(one(spaces.work, 'SELECT 1 FROM ' + table)).toBeUndefined()
  expect(chat).toHaveBeenCalledTimes(3)
})

it('stops only the matching request, preserves context and rejects late tools and deltas', async () => {
  await say('之前的问题')
  const requestId = randomUUID()
  const started = Promise.withResolvers<AbortSignal>()
  const waiting = Promise.withResolvers<void>()
  const cancel = async (id: string) =>
    (await app.inject({ method: 'POST', url: '/api/work/chat/stop', payload: { requestId: id } })).json()
  vi.mocked(chat).mockImplementationOnce(async (...args) => {
    await args[7]?.invoke('update_settings', { digestTime: '10:00', weekends: false })
    started.resolve(args[8]!.signal!)
    await waiting.promise
    await args[7]?.invoke('update_settings', { digestTime: '11:00', weekends: false })
    args[8]?.onSources?.([{ title: 'Node.js', url: 'https://nodejs.org/' }])
    args[4]?.('迟到的答复')
    return '迟到的答复'
  })
  const old = say('把晨报时间改为十点', 'work', requestId)
  const signal = await started.promise
  try {
    expect(await cancel(randomUUID())).toEqual({ stopped: false })
    expect(signal.aborted).toBe(false)
    expect(one(spaces.work, 'SELECT 1 FROM chat_operations')).toBeDefined()
    expect(await cancel(requestId)).toEqual({ stopped: true })
    expect(signal.aborted).toBe(true)
    expect(await cancel(requestId)).toEqual({ stopped: false })
    await say('继续之前的问题')
  } finally {
    waiting.resolve()
  }
  expect((await old).filter((e) => !e.activities)).toEqual([{ done: true, stopped: true, userId: 3 }])
  expect(one(spaces.work, 'SELECT 1 FROM chat_operations')).toBeUndefined()
  expect(one(spaces.work, 'SELECT 1 FROM chat_web_sources')).toBeUndefined()
  expect(vi.mocked(chat).mock.calls.at(-1)?.[3]).toEqual([
    { role: 'user', text: '之前的问题' },
    { role: 'assistant', text: '已收到' },
    { role: 'user', text: '继续之前的问题' },
  ])
  expect((await read()).messages.map((m) => m.text)).toEqual([
    '之前的问题',
    '已收到',
    '把晨报时间改为十点',
    '继续之前的问题',
    '已收到',
  ])
})

it('drops late deltas and replies across reset and rejects overlapping requests in one space', async () => {
  const started = Promise.withResolvers<void>()
  const waiting = Promise.withResolvers<void>()
  vi.mocked(chat).mockImplementationOnce(async (_ctx, _model, _instructions, _messages, delta) => {
    started.resolve()
    await waiting.promise
    delta?.('迟到的答复')
    return '迟到的答复'
  })
  const old = say('延迟问题')
  await started.promise
  expect((await post('两个并发请求')).statusCode).toBe(409)
  await say('其他空间可用', 'personal')
  await say('/reset')
  await say('新的问题')
  waiting.resolve()
  expect((await old).filter((e) => !e.activities)).toEqual([{ done: true, reset: true }])
  expect((await read()).messages.map((m) => m.text)).toEqual([
    '延迟问题',
    expect.stringContaining('重置'),
    '新的问题',
    '已收到',
  ])
  expect(vi.mocked(chat).mock.calls.at(-1)?.[3]).toEqual([{ role: 'user', text: '新的问题' }])
})
