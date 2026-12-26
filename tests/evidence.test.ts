import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { all, defaults, one, openSpace, saveSettings, setSecret, write } from '../server/db.ts'
import type { Memory, Space, Suggestion } from '../server/contracts.ts'
import { collectPulls, DAY, type Fetcher } from '../server/evidence-github.ts'
import { forgetDerived, pushKey, recall, subscribe, sync, tick } from '../server/evidence.ts'
import type webpush from 'web-push'

let dir: string
let ctx: Space
const memo = '移动端登录偶尔超时，先记一下'
const monday = Date.parse('2026-05-18T14:32:00+08:00')
const night = Date.parse('2026-05-19T23:00:00+08:00')
const morning = Date.parse('2026-05-20T08:30:00+08:00')
const d = new Date(night).toISOString()
const pr = (number = 42, title = 'update README') => ({
  number,
  title,
  body: null,
  head: { ref: 'docs' },
  state: 'open',
  updated_at: d,
  merged_at: null,
})
const source = 'https://github.com/acme/mobile/pull/42'
const device = {
  endpoint: 'https://fcm.googleapis.com/fcm/send/fake',
  keys: { auth: Buffer.alloc(16).toString('base64url'), p256dh: Buffer.alloc(65, 4).toString('base64url') },
}
const fetcher: Fetcher = async () => Response.json([pr()])
function hooks() {
  return {
    fetcher,
    send: vi.fn<typeof webpush.sendNotification>(async () => ({ statusCode: 201, body: '', headers: {} })),
  }
}
function candidates() {
  return all<Suggestion>(ctx, "SELECT * FROM suggestions WHERE state<>'dismissed'")
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mybrain-evidence-'))
  ctx = openSpace('personal', dir)
  setSecret(ctx, 'github', 'fake')
  write(
    ctx,
    "INSERT INTO projects(id,name,color,createdAt,updatedAt) VALUES('p','App','#ccc',?,?)",
    monday,
    monday,
  )
  write(ctx, "INSERT INTO repos VALUES('r','p','acme/mobile','')")
  write(ctx, "INSERT INTO messages VALUES('m','p','user',?,?)", memo, monday)
  write(ctx, "INSERT INTO issues VALUES('i','p',?,'inbox','m',?,?,NULL,NULL,NULL)", memo, monday, monday)
})
afterEach(() => {
  ctx.db.close()
  rmSync(dir, { force: true, recursive: true })
})

describe('从周一备忘到周三晨报', () => {
  it('先核查，重启后复核，只推一次且不外传证据', async () => {
    const h = hooks()
    subscribe(ctx, device)
    await tick(ctx, monday, h)
    expect(candidates()).toEqual([])
    await tick(ctx, night, h)
    const [item] = candidates()
    expect(item).toMatchObject({ state: 'pending', kind: 'unmatched' })
    expect(h.send).not.toHaveBeenCalled()
    ctx.db.close()
    ctx = openSpace('personal', dir)
    await tick(ctx, morning - 600000, h)
    await tick(ctx, morning, h)
    await tick(ctx, morning + 60000, h)
    await tick(ctx, morning + DAY, h)
    const active = candidates()
    expect(active).toHaveLength(1)
    expect(active[0]).toMatchObject({ id: item.id, state: 'active' })
    expect(active[0].detail).toContain('暂未找到')
    for (const term of [memo, 'acme/mobile', '共 1 条', '近 7 天'])
      expect(active[0].evidence).toContain(term)
    expect(h.send).toHaveBeenCalledTimes(1)
    const payload = h.send.mock.calls[0][1]
    expect(payload).not.toContain('acme')
    expect(payload).not.toContain(memo)
    expect(payload).toContain('/#today')
  })
  it('晨间新合并，取消旧提示并待验收，不自动结单', async () => {
    const h = hooks()
    await tick(ctx, night, h)
    expect(candidates()[0].kind).toBe('unmatched')
    write(ctx, 'UPDATE issues SET prUrl=?', source)
    const changed: Fetcher = async (url) =>
      Response.json(
        url.includes('state=open')
          ? []
          : [
              {
                ...pr(),
                state: 'closed',
                merged_at: new Date(morning - 1000).toISOString(),
                updated_at: new Date(morning - 1000).toISOString(),
              },
            ],
      )
    await tick(ctx, morning, { ...h, fetcher: changed })
    expect(candidates().map((c) => c.kind)).toEqual(['merged'])
    expect(candidates()[0].evidence).toContain(source)
    expect(one(ctx, 'SELECT status FROM issues')).toEqual({ status: 'inbox' })
  })
  it.each(['done', 'snoozed'])('晨间取消 %s 的候选', async (state) => {
    const h = hooks()
    subscribe(ctx, device)
    await tick(ctx, night, h)
    if (state === 'done') write(ctx, "UPDATE issues SET status='done'")
    else write(ctx, 'UPDATE issues SET snoozeUntil=?', morning + DAY)
    await tick(ctx, morning, h)
    expect(candidates()).toEqual([])
    expect(h.send).not.toHaveBeenCalled()
  })
  it('中英文相近结果只提示核对', async () => {
    await sync(ctx, morning, { fetcher: async () => Response.json([pr(7, 'Fix timeout on mobile login')]) })
    expect(candidates()[0].kind).toBe('possible')
    expect(candidates()[0].evidence).toContain('acme/mobile#7')
  })
  it('故障后过时补跑只进入今日', async () => {
    const h = hooks()
    subscribe(ctx, device)
    await tick(ctx, morning + 3600000 * 8, h)
    expect(candidates()[0].state).toBe('active')
    expect(h.send).not.toHaveBeenCalled()
  })
  it('不按 UTC 切日，允许夏令时和跨周末补查', async () => {
    saveSettings(ctx, { ...defaults, timezone: 'America/New_York', weekends: false })
    const h = hooks()
    subscribe(ctx, device)
    // Saturday and Monday 8:30am local time.
    await tick(ctx, Date.parse('2026-05-23T12:30:00Z'), h)
    expect(h.send).not.toHaveBeenCalled()
    await tick(ctx, Date.parse('2026-05-25T12:30:00Z'), h)
    expect(h.send).toHaveBeenCalledTimes(1)
  })
})

describe('可靠同步', () => {
  it('缺页时不推进游标，不覆盖已有完整快照，不通知', async () => {
    const h = hooks()
    subscribe(ctx, device)
    await tick(ctx, night, h)
    const broken: Fetcher = async (url) =>
      url.endsWith('page=1')
        ? Response.json([pr(1)], { headers: { link: '<https://example.org/evil>; rel="next"' } })
        : new Response(null, { status: 403 })
    await tick(ctx, morning, { ...h, fetcher: broken })
    expect(candidates()).toMatchObject([{ kind: 'incomplete', state: 'active' }])
    expect(candidates()[0].detail).toContain('403')
    expect(h.send).not.toHaveBeenCalled()
    expect(one(ctx, 'SELECT number FROM pulls')).toEqual({ number: 42 })
    expect(one(ctx, 'SELECT lastComplete FROM pr_cursors')).toEqual({ lastComplete: night })
  })
  it('任一仓库失败，不以其他仓库推断未完成', async () => {
    write(ctx, "INSERT INTO repos VALUES('b','p','acme/backend','')")
    await sync(ctx, morning, {
      fetcher: async (url) =>
        url.includes('backend') ? new Response(null, { status: 404 }) : Response.json([]),
    })
    expect(candidates()[0].kind).toBe('incomplete')
    expect(candidates()[0].detail).toContain('backend')
  })
  it('分页间发生合并时单独重读 PR 状态', async () => {
    write(ctx, 'UPDATE issues SET prUrl=?', source)
    const call = vi.fn<Fetcher>(async (url) => {
      if (url.includes('state=all')) return Response.json([pr()])
      if (url.includes('state=open')) return Response.json([])
      return Response.json({ ...pr(), state: 'closed', merged_at: d })
    })
    await sync(ctx, morning, { fetcher: call })
    expect(candidates()[0].kind).toBe('merged')
    expect(call).toHaveBeenCalledTimes(3)
  })
  it('从拆分后的完整正文核查明确的 PR 链接，忽略标题里截断的编号', async () => {
    write(ctx, 'UPDATE issues SET title=?', source.slice(0, -1) + '…')
    write(ctx, "INSERT INTO issue_bodies VALUES('i',?)", source + '\n复查异常')
    const call = vi.fn<Fetcher>(async (url) =>
      Response.json(url.endsWith('/42') ? { ...pr(), state: 'closed', merged_at: d } : []),
    )
    await sync(ctx, morning, { fetcher: call })
    expect(candidates()[0].kind).toBe('merged')
    expect(call.mock.calls.some(([url]) => url.endsWith('/42'))).toBe(true)
    expect(call.mock.calls.some(([url]) => url.endsWith('/4'))).toBe(false)
  })
  it('检查旧 PR、文件和已关联历史记录且不跟随外站链接', async () => {
    const old = new Date(morning - 15 * DAY).toISOString()
    const call = vi.fn<Fetcher>(async (url, init) => {
      expect(init.redirect).toBe('error')
      expect(url).toMatch(/^https:\/\/api.github.com\/repos\/acme\/mobile\/pulls/)
      if (url.includes('/files')) return Response.json([{ filename: 'app/login.ts' }])
      if (url.endsWith('/12')) return Response.json({ ...pr(12), state: 'closed', updated_at: old })
      if (url.includes('state=open')) return Response.json([{ ...pr(5), updated_at: old }])
      return Response.json([])
    })
    const rows = await collectPulls('acme/mobile', {
      explicit: new Set([12]),
      now: morning,
      previous: [],
      paths: true,
      fetcher: call,
    })
    expect(rows.map((p) => p.number)).toEqual([5, 12])
    expect(rows[0].files).toEqual(['app/login.ts'])
    expect(call).toHaveBeenCalledTimes(5)
  })
  it('仓库未绑定或缺少凭据不请求 API', async () => {
    setSecret(ctx, 'github', '')
    const fn = vi.fn(fetcher)
    await sync(ctx, morning, { fetcher: fn })
    expect(candidates()[0].kind).toBe('incomplete')
    expect(fn).not.toHaveBeenCalled()
  })
  it('请求返回前解除绑定时不重新写入旧仓库数据', async () => {
    await sync(ctx, morning, {
      fetcher: async () => {
        write(ctx, 'DELETE FROM repos')
        return Response.json([pr()])
      },
    })
    expect(all(ctx, 'SELECT * FROM pulls')).toEqual([])
    expect(candidates()[0].kind).toBe('incomplete')
  })
})

describe('记忆和推送隔离', () => {
  it('中文短词、长词与更正删除同步，限制在本空间本项目', () => {
    write(ctx, "INSERT INTO memories VALUES('x','p',?,'m','note',?,?,0,1)", memo, monday, monday)
    expect(recall(ctx, 'p', '登录')).toHaveLength(1)
    expect(recall(ctx, 'p', '移动端登录')).toHaveLength(1)
    expect(recall(ctx, 'other', '登录')).toEqual([])
    const other = openSpace('work', dir)
    expect(recall(other, 'p', '登录')).toEqual([])
    other.db.close()
    write(ctx, "UPDATE memories SET text='纪录导出失败'")
    expect(recall(ctx, 'p', '登录')).toEqual([])
    expect(recall(ctx, 'p', '纪录导出')).toHaveLength(1)
    write(ctx, "DELETE FROM messages WHERE id='m'")
    expect(recall(ctx, 'p', '纪录导出')).toEqual([])
  })
  it('拒绝伪造来源的模型输出，摘要可清理', async () => {
    saveSettings(ctx, { ...defaults, dream: true })
    const model = vi.fn(async () =>
      JSON.stringify({
        issues: [
          { sourceId: 'm', quote: '自动改配置' },
          { sourceId: 'n', quote: '虚构来源' },
        ],
        memories: [
          { sourceId: 'm', kind: 'fact', quote: '移动端登录' },
          { sourceId: 'm', kind: 'decision', quote: '虚构' },
        ],
        links: [{ issueId: 'i', url: 'https://example.org' }],
        summary: '移动端登录待调查',
      }),
    )
    await tick(ctx, night, { fetcher, model })
    expect(all(ctx, 'SELECT id FROM issues')).toHaveLength(1)
    expect(all(ctx, 'SELECT * FROM dream_links')).toEqual([])
    expect(all(ctx, 'SELECT * FROM memories')).toHaveLength(2)
    forgetDerived(ctx, 'p')
    expect(one<Memory>(ctx, 'SELECT * FROM memories')?.text).toBe('移动端登录')
  })
  it('模型不可用仍按时提醒，保留窗口外已有决策且不按口令猜测写入', async () => {
    saveSettings(ctx, { ...defaults, dream: true })
    write(ctx, "INSERT INTO messages VALUES('decision','p','user','决定使用 SQLite',?)", monday + 1)
    write(
      ctx,
      "INSERT INTO memories VALUES('saved','p','决定使用 SQLite','decision','decision',?,?,0,1)",
      monday + 1,
      monday + 1,
    )
    write(ctx, "INSERT INTO messages VALUES('question','p','user','决定使用 MySQL 吗？',?)", monday + 1)
    for (let i = 0; i < 50; i++)
      write(ctx, "INSERT INTO messages VALUES(?,'p','user','普通消息',?)", 'msg' + i, monday + 2 + i)
    const model = vi.fn(async () => {
      throw Error('quota')
    })
    await tick(ctx, night, { fetcher, model })
    await tick(ctx, morning, { fetcher, model })
    expect(candidates()[0]).toMatchObject({ kind: 'unmatched', state: 'active' })
    expect(all(ctx, "SELECT text FROM memories WHERE kind='decision'")).toEqual([
      { text: '决定使用 SQLite' },
    ])
  })
  it('失效设备自动移除，禁止向内网地址请求，双空间公钥一致', async () => {
    const other = openSpace('work', dir)
    expect(pushKey(ctx)).toBe(pushKey(other))
    other.db.close()
    expect(() => subscribe(ctx, { ...device, endpoint: 'https://localhost/push' })).toThrow()
    subscribe(ctx, device)
    await tick(ctx, morning, {
      fetcher,
      send: async () => {
        throw { statusCode: 410 }
      },
    })
    expect(all(ctx, 'SELECT * FROM push_devices')).toEqual([])
  })
})
