import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { openSpace, one, write } from '../server/db.ts'
import type { Space } from '../server/contracts.ts'
import { insertIssue } from '../server/memos.ts'
import { act, approvalLifetime, details, propose, recover, runNext } from '../server/tasks.ts'
import { publishTaskFollowups } from '../server/followup-tasks.ts'
import { actOnFollowup, followupSnapshot, resumeFollowup } from '../server/followups.ts'
import { converse, snapshot } from '../server/domain.ts'
import { decide } from '../server/chat-tools.ts'

let ctx: Space, root: string
const projectId = randomUUID(),
  repoId = randomUUID()
function dispatch(title = '断线重连') {
  const issueId = insertIssue(ctx, { projectId, title, status: 'todo' })
  const runId = propose(ctx, issueId, repoId, title, '恢复连接后只同步一次')
  act(ctx, runId, 'confirm')
  return runId
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mb-followups-'))
  ctx = openSpace('work', root)
  write(ctx, "INSERT INTO projects VALUES(?,'测试','','','#555555',1,2)", projectId)
  write(ctx, "INSERT INTO repos VALUES(?,?,'example/demo','/mock/demo')", repoId, projectId)
})
afterEach(() => {
  ctx.db.close()
  rmSync(root, { recursive: true, force: true })
})

const cards = (now?: number) => followupSnapshot(ctx, now).followups

it('审批不被等待中的 Codex 阻塞。另一设备处理、继续原任务和再次验收均立即刷新', async () => {
  const id = dispatch()
  const turn = runNext(ctx, async (request) => {
    request.progress({ threadId: 'original', worktree: '/isolated' })
    request.event('status', 'review')
    publishTaskFollowups(ctx)
    expect(cards()).toEqual([])
    const first = request.approve('仅本轮允许下载依赖')
    expect(await request.approve('并行创建 PR')).toBe(false)
    const result = await first
    return { summary: result ? '下载成功，12 项通过' : '审批失败', diff: '+test' }
  })
  publishTaskFollowups(ctx)
  const [approval] = cards()
  expect(approval).toMatchObject({
    kind: 'approval',
    scope: projectId,
    runId: id,
    text: expect.stringContaining('下载依赖'),
  })
  expect(snapshot(ctx).messages).toHaveLength(0)
  const second = openSpace('work', root)
  try {
    publishTaskFollowups(second)
    expect(followupSnapshot(second).followups).toEqual([approval])
    act(second, id, 'allow', '', approval.approvalId)
    expect(cards()).toEqual([])
    expect(() => actOnFollowup(ctx, { ...approval, action: 'dismiss' })).toThrow()
  } finally {
    second.db.close()
  }
  await turn
  publishTaskFollowups(ctx)
  const [review] = cards()
  expect(review).toMatchObject({ kind: 'review', text: expect.stringContaining('12 项通过') })
  const opt = {
    mode: 'chat' as const,
    shareAttachments: false,
    requestId: randomUUID(),
    followup: { followupId: review.id, version: review.version, followupAction: 'continue' as const },
  }
  await converse(ctx, projectId, '补一个离线重启场景', () => {}, [], opt)
  const op = snapshot(ctx).messages.at(-1)!.operations![0]
  expect(op).toMatchObject({
    tool: 'run_action',
    state: 'pending',
    detail: expect.stringContaining('离线重启'),
  })
  expect(details(ctx, id).run.status).toBe('review')
  await decide(ctx, { scope: projectId, id: op.id, decision: 'confirm' })
  expect(details(ctx, id).run).toMatchObject({
    status: 'queued',
    threadId: 'original',
    worktree: '/isolated',
    goal: expect.stringContaining('离线重启'),
  })
  expect(cards()).toHaveLength(0)
  await runNext(ctx, async () => ({ summary: '补测完毕', diff: '+extra' }))
  publishTaskFollowups(ctx)
  expect(cards()).toHaveLength(1)
  expect(cards()[0].version).not.toBe(review.version)
  await expect(
    converse(ctx, projectId, '同意', () => {}, [], { ...opt, requestId: randomUUID() }),
  ).rejects.toThrow(/跟进/)
  act(ctx, id, 'accept')
  publishTaskFollowups(ctx)
  expect(cards()).toEqual([])
  expect(one(ctx, 'PRAGMA foreign_key_check')).toBeUndefined()
})

it('暂缓审批最多五分钟，距到期只剩一分钟时不能再推迟', async () => {
  const id = dispatch()
  const turn = runNext(ctx, async (request) => {
    await request.approve('批准本轮访问')
    return { summary: '已处理', diff: '' }
  })
  publishTaskFollowups(ctx)
  const [request] = cards()
  const end = request.expiresAt!
  const now = end - approvalLifetime
  actOnFollowup(ctx, { ...request, action: 'snooze' }, now)
  expect(cards(now + 299999)).toEqual([])
  const [again] = cards(now + 300000)
  expect(again.version).not.toBe(request.version)
  actOnFollowup(ctx, { ...again, action: 'snooze' }, end - 2 * 60000)
  expect(cards(end - 60001)).toEqual([])
  const [last] = cards(end - 60000)
  expect(() => actOnFollowup(ctx, { ...last, action: 'snooze' }, end - 60000)).toThrow(/到期/)
  expect(cards(end)).toEqual([])
  act(ctx, id, 'deny', '', request.approvalId)
  await turn
})

it('不拿人工叫停当作阻塞，恢复只交接一次，过期授权不能再用', () => {
  const stopped = dispatch('停止')
  act(ctx, stopped, 'stop')
  const lost = dispatch('中断')
  write(ctx, "UPDATE runs SET status='approval' WHERE id=?", lost)
  write(ctx, "INSERT INTO approvals VALUES('expired',?,'审批',NULL,?)", lost, Date.now() - approvalLifetime)
  expect(details(ctx, lost).approval).toBeNull()
  expect(() => act(ctx, lost, 'allow', '', 'expired')).toThrow(/过期/)
  recover(ctx)
  publishTaskFollowups(ctx)
  recover(ctx)
  publishTaskFollowups(ctx)
  expect(cards()).toMatchObject([{ kind: 'interrupted', runId: lost }])
  expect(details(ctx, stopped).run.status).toBe('interrupted')
})

it('受阻、异常和暂缓按证据版本独立处理，后台不转发错误里的凭据', async () => {
  const id = dispatch()
  await runNext(ctx, async () => ({ summary: '需要授权才能拉取 PR', blocked: true, diff: '' }))
  const now = Date.now()
  publishTaskFollowups(ctx, now)
  const [blocked] = cards(now)
  expect(blocked.kind).toBe('blocked')
  actOnFollowup(ctx, { ...blocked, action: 'snooze' }, now)
  expect(cards(now)).toEqual([])
  const [later] = cards(now + 3600_000)
  expect(later.version).not.toBe(blocked.version)
  actOnFollowup(ctx, { ...later, action: 'dismiss' }, now + 3600_000)
  publishTaskFollowups(ctx)
  expect(cards(now + 7200_000)).toEqual([])
  act(ctx, id, 'continue')
  await runNext(ctx, async () => {
    throw Error('token=hidden-value')
  })
  publishTaskFollowups(ctx)
  expect(cards()[0].kind).toBe('failed')
  expect(JSON.stringify(cards())).not.toContain('hidden-value')
  actOnFollowup(ctx, { ...cards()[0], action: 'stop' })
  act(ctx, id, 'continue')
  await runNext(ctx, async () => ({ summary: '已完成', diff: '' }))
  publishTaskFollowups(ctx)
  expect(cards()).toEqual([])
  const [mute] = followupSnapshot(ctx).followupMuted
  resumeFollowup(ctx, mute)
  publishTaskFollowups(ctx)
  expect(cards()[0].kind).toBe('review')
})

it('重启只接管有效待办，不补发已完成的历史记录', async () => {
  const done = dispatch('旧任务')
  await runNext(ctx, async () => ({ summary: 'done', diff: '' }))
  act(ctx, done, 'accept')
  const current = dispatch()
  await runNext(ctx, async () => ({ summary: 'current', diff: '' }))
  write(ctx, 'DELETE FROM followup_runs')
  ctx.db.close()
  ctx = openSpace('work', root)
  publishTaskFollowups(ctx)
  expect(cards()).toMatchObject([{ kind: 'review', runId: current }])
  ctx.db.close()
  ctx = openSpace('work', root)
  publishTaskFollowups(ctx)
  expect(cards()).toHaveLength(1)
})
