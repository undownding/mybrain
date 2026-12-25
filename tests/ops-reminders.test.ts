import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type webpush from 'web-push'
import type { Space } from '../server/contracts.ts'
import { all, defaults, one, openSpace, saveSettings, write } from '../server/db.ts'
import { deliver, subscribe } from '../server/evidence-push.ts'
import {
  deliverReminderPush,
  initializeReminders,
  publishDueReminders,
  reminderTools,
} from '../server/ops-reminders.ts'

let dir: string
let ctx: Space
const now = Date.parse('2026-05-18T14:32:00+08:00')
const at = '2026-05-19T09:30+08:00'
const due = Date.parse(at)
const text = '移交登录模块'
const device = {
  endpoint: 'https://fcm.googleapis.com/fcm/send/fake',
  keys: { auth: Buffer.alloc(16).toString('base64url'), p256dh: Buffer.alloc(65, 4).toString('base64url') },
}
const sender = () =>
  vi.fn<typeof webpush.sendNotification>(async () => ({ statusCode: 201, body: '', headers: {} }))
function context(scope = 'today', time = now) {
  return { ctx, scope, userId: 1, text: '提醒我' + text, now: time }
}
async function prepare(name: string, args: unknown, scope = 'today') {
  const tool = reminderTools.find((t) => t.name === name)!
  const action = await tool.prepare(context(scope), tool.schema.parse(args))
  if (!('payload' in action)) throw Error('未生成确认卡')
  return {
    ...action,
    confirm: async (time = now, inScope = scope) =>
      tool.apply!(context(inScope, time), JSON.parse(JSON.stringify(action.payload))),
  }
}
async function create(args: Record<string, unknown> = {}, scope = 'today') {
  const card = await prepare('create_reminder', { text, at, ...args }, scope)
  await card.confirm()
}
async function list(args: Record<string, unknown> = {}, scope = 'today') {
  const tool = reminderTools.find((t) => t.name === 'list_reminders')!
  const action = await tool.prepare(context(scope), tool.schema.parse(args))
  if (!('data' in action)) throw Error('查询不应生成确认卡')
  return (
    action.data as { reminders: { id: string; text: string; local: string; at: string; state: string }[] }
  ).reminders
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mybrain-reminder-'))
  ctx = openSpace('personal', dir)
  initializeReminders(ctx)
  for (const id of ['p', 'q'])
    write(
      ctx,
      "INSERT INTO projects(id,name,color,createdAt,updatedAt) VALUES(?,?,'#ccc',?,?)",
      id,
      '工程' + id,
      now,
      now,
    )
  write(ctx, "INSERT INTO issues VALUES('i','p','登录超时','inbox',NULL,?,?,NULL,NULL,NULL)", now, now)
})
afterEach(() => {
  ctx.db.close()
  rmSync(dir, { force: true, recursive: true })
})

describe('单次提醒的确认和查询', () => {
  it('区分全局、项目、事项，只在确认后落库', async () => {
    const card = await prepare('create_reminder', { text, at, issueId: 'i' })
    expect(card.detail).toContain('工程p')
    expect(card.detail).toContain('登录超时')
    expect(card.detail).toContain('09:30:00 GMT+08:00')
    expect(await list()).toEqual([])
    await card.confirm()
    await create({ text: '项目跟进' }, 'q')
    await create({ text: '个人日程' })
    expect(await list()).toHaveLength(3)
    expect(await list({ query: '移交' })).toMatchObject([
      { text, projectId: 'p', issueId: 'i', at: new Date(due).toISOString() },
    ])
    expect(await list({}, 'p')).toMatchObject([{ text, projectId: 'p', issueId: 'i' }])
    expect(await list({}, 'q')).toMatchObject([{ text: '项目跟进', projectId: 'q', issueId: null }])
    expect(await list({ issueId: 'i' })).toHaveLength(1)
    const [global] = await list({ query: '个人日程' })
    await expect(prepare('cancel_reminder', { reminderId: global.id }, 'p')).rejects.toThrow()
    await expect(prepare('create_reminder', { text, at, projectId: 'q', issueId: 'i' })).rejects.toThrow()
    await expect(prepare('create_reminder', { text, at, issueId: 'i' }, 'q')).rejects.toThrow()
    await expect(list({ projectId: 'q' }, 'p')).rejects.toThrow()
    await expect(list({ issueId: 'i' }, 'q')).rejects.toThrow()
  })

  it('拒绝本地时间字符串、无效日期、过去的时间、凭据和方向字符', async () => {
    for (const value of [
      '2026-05-19',
      '2026-05-19T09:00:00',
      '2026-05-19T09:00+25:00',
      '2026-06-31T10:00Z',
      '2026-05-18T14:32:00+08:00',
    ])
      await expect(prepare('create_reminder', { text, at: value })).rejects.toThrow()
    for (const value of ['token=private-example', '\u202e隐藏内容'])
      await expect(prepare('create_reminder', { at, text: value })).rejects.toThrow()
    expect(await list()).toEqual([])
  })

  it('确认时复核展示的目标、时区、时间和版本，不覆盖较新的操作', async () => {
    const card = await prepare('create_reminder', { text, at, issueId: 'i' })
    await expect(card.confirm(due)).rejects.toThrow()
    await expect(card.confirm(now, 'q')).rejects.toThrow()
    saveSettings(ctx, { ...defaults, timezone: 'UTC' })
    await expect(card.confirm()).rejects.toThrow()
    saveSettings(ctx, defaults)
    write(ctx, "UPDATE issues SET title='新问题'")
    await expect(card.confirm()).rejects.toThrow()
    expect(await list()).toEqual([])
    await create({ issueId: 'i' })
    const reminderId = (await list())[0].id
    const cancel = await prepare('cancel_reminder', { reminderId }, 'p')
    const move = await prepare('reschedule_reminder', { reminderId, at: '2026-05-20T01:30:00Z' })
    await expect(move.confirm(due)).rejects.toThrow()
    await move.confirm()
    await expect(cancel.confirm()).rejects.toThrow()
    expect(publishDueReminders(ctx, due)).toBe(0)
    expect((await list())[0].at).toBe('2026-05-20T01:30:00.000Z')
    const latest = await prepare('cancel_reminder', { reminderId })
    await latest.confirm()
    await expect(latest.confirm()).rejects.toThrow()
    expect(await list()).toEqual([])
    expect(await list({ state: 'cancelled' })).toMatchObject([{ id: reminderId }])
    expect(publishDueReminders(ctx, due + 86400000)).toBe(0)
  })

  it('区分秋季时钟回拨的同一时刻，按偏移触发并在重启后补写一次', async () => {
    saveSettings(ctx, { ...defaults, timezone: 'America/New_York' })
    await create({ at: '2026-11-01T01:30:00-04:00', text: '第一次' })
    await create({ at: '2026-11-01T01:30:00-05:00', text: '第二次' })
    const [a, b] = await list()
    expect(a.local).toContain('01:30:00 GMT-04:00')
    expect(b.local).toContain('01:30:00 GMT-05:00')
    expect(publishDueReminders(ctx, Date.parse(a.at) - 1)).toBe(0)
    expect(publishDueReminders(ctx, Date.parse(a.at))).toBe(1)
    expect(await list()).toMatchObject([{ text: '第二次' }])
    ctx.db.close()
    ctx = openSpace('personal', dir)
    expect(publishDueReminders(ctx, Date.parse(b.at) + 100)).toBe(1)
    expect(publishDueReminders(ctx, Date.parse(b.at) + 5000)).toBe(0)
    expect(all(ctx, 'SELECT role,text,replyTo FROM today_messages ORDER BY id')).toEqual([
      { role: 'assistant', text: expect.stringContaining('第一次'), replyTo: null },
      { role: 'assistant', text: expect.stringContaining('第二次'), replyTo: null },
    ])
    expect(await list({ state: 'delivered' })).toHaveLength(2)
    await expect(prepare('cancel_reminder', { reminderId: a.id })).rejects.toThrow()
  })
})

describe('单次提醒的到期交付', () => {
  it('事务回滚时不写入半条消息，删除关联的事项即清理提醒', async () => {
    subscribe(ctx, device)
    await create({ issueId: 'i' })
    ctx.db.exec(
      "CREATE TRIGGER injected_error BEFORE INSERT ON reminder_outbox BEGIN SELECT RAISE(ABORT,'injected'); END",
    )
    expect(() => publishDueReminders(ctx, due)).toThrow('injected')
    expect(all(ctx, 'SELECT * FROM today_messages')).toHaveLength(0)
    expect(await list()).toHaveLength(1)
    write(ctx, 'DELETE FROM issues')
    expect(await list({ state: 'all' })).toEqual([])
    expect(publishDueReminders(ctx, due)).toBe(0)
  })

  it('与晨报独立去重，重试和并发不重复发送，推送隐藏详情', async () => {
    subscribe(ctx, device)
    write(
      ctx,
      "INSERT INTO suggestions VALUES('s','p','i','登录','详情','证据',?,'active','unmatched')",
      now,
    )
    const send = sender()
    const day = '2026-05-19'
    await deliver(ctx, day, due - 3600000, 200, send)
    expect(send).toHaveBeenCalledTimes(1)
    await create({ issueId: 'i' })
    expect(publishDueReminders(ctx, due)).toBe(1)
    expect(one(ctx, 'SELECT text FROM today_messages')).toMatchObject({
      text: expect.stringContaining('工程p'),
    })
    send.mockRejectedValueOnce({ statusCode: 503 })
    await Promise.all([deliverReminderPush(ctx, due, send), deliverReminderPush(ctx, due, send)])
    expect(send).toHaveBeenCalledTimes(2)
    await deliverReminderPush(ctx, due + 59999, send)
    await deliver(ctx, day, due, 200, send)
    expect(send).toHaveBeenCalledTimes(2)
    await deliverReminderPush(ctx, due + 60000, send)
    await deliverReminderPush(ctx, due + 600000, send)
    expect(send).toHaveBeenCalledTimes(3)
    const payload = String(send.mock.calls[2][1])
    const { tag } = JSON.parse(payload)
    expect(payload).toBe(send.mock.calls[1][1])
    expect(tag).toMatch(/^mbr-[\da-f]{28}$/)
    expect(payload).toContain('/#today')
    expect(payload).toContain('"kind":"reminder"')
    for (const secret of [text, '工程p', '登录超时', '详情', '证据', device.endpoint])
      expect(payload).not.toContain(secret)
    expect(one(ctx, 'SELECT state,attempts FROM push_outbox')).toMatchObject({ state: 'sent', attempts: 1 })
    expect(one(ctx, 'SELECT state,attempts FROM reminder_outbox')).toMatchObject({
      state: 'sent',
      attempts: 2,
    })
  })

  it('清理失效订阅，其他设备重试三次后停止，保留今日消息', async () => {
    const send = sender().mockRejectedValue({ statusCode: 503 }).mockRejectedValueOnce({ statusCode: 410 })
    subscribe(ctx, device)
    subscribe(ctx, { ...device, endpoint: device.endpoint + '-alt' })
    await create()
    publishDueReminders(ctx, due)
    for (let i = 0; i < 4; i++) await deliverReminderPush(ctx, due + i * 3600000, send)
    expect(send).toHaveBeenCalledTimes(4)
    expect(all(ctx, 'SELECT state,attempts FROM reminder_outbox')).toEqual([
      { state: 'failed', attempts: 3 },
    ])
    expect(all(ctx, 'SELECT 1 FROM push_devices')).toHaveLength(1)
    expect(all(ctx, 'SELECT 1 FROM today_messages')).toHaveLength(1)
  })
})
