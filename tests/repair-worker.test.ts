import { afterEach, expect, it, vi } from 'vitest'
import { existsSync, unlinkSync, renameSync, cpSync } from 'node:fs'
import { join } from 'node:path'
import { fixture, host, realRecipes } from './repair-fixture.ts'
import { converse } from '../server/domain.ts'
import { all, openSpace, saveSettings, settings, write } from '../server/db.ts'
import { dailyBackup, restore } from '../server/backup.ts'
import { followupSnapshot, setFollowupProject } from '../server/followups.ts'
import { observeSyncedPulls } from '../server/followup-pulls.ts'
import { insertIssue } from '../server/memos.ts'
import { propose } from '../server/tasks.ts'
import {
  attempt,
  explicitDefect,
  issueRepair,
  messageRepair,
  policyFor,
  repairDetails,
  repairSetup,
  repairSnapshot,
  setRepairPolicy,
} from '../server/repair-policy.ts'
import { runNextRepair } from '../server/repair-worker.ts'
import { assertionFailure, verifiedResult, type RepairHooks } from '../server/repair-runner.ts'
import { actOnRepair } from '../server/repair-actions.ts'
import { recoverRepairs } from '../server/repair-state.ts'

type Fixture = ReturnType<typeof fixture>
let f: Fixture
afterEach(() => {
  vi.unstubAllGlobals()
  if (f?.ctx.db.isOpen) f.cleanup()
})
const defect = '离线重启后书签又丢了'
const report = (text = defect) => converse(f.ctx, 'p', text, () => {})
const latest = () => repairSnapshot(f.ctx).repairs[0]
const detail = () => repairDetails(f.ctx, latest().id, 'p')
const card = () => followupSnapshot(f.ctx).followups.find((c) => c.repairId === latest().id)
function act(
  action: Parameters<typeof actOnRepair>[1]['action'],
  more: Partial<Parameters<typeof actOnRepair>[1]> = {},
) {
  const { id, revision, projectId } = latest()
  return Promise.resolve().then(() => actOnRepair(f.ctx, { id, revision, projectId, action, ...more }))
}
async function start(recipe: Fixture['policy']['recipe'] = 'pnpm', mode: 'auto' | 'observe' = 'auto') {
  f = fixture(recipe)
  vi.stubGlobal('fetch', f.request)
  await setRepairPolicy(f.ctx, { ...f.policy, mode, generation: null })
  await report()
  expect(latest()?.status).toBe(mode === 'auto' ? 'queued' : 'observed')
}
const turn: NonNullable<RepairHooks['turn']> = async (req, root) => {
  if (req.run.goal.includes('阶段一')) {
    req.progress({ threadId: 'fixture-thread' })
    f.put(f.test, f.testCode(1), root)
  } else {
    expect(req.run.threadId).toBe('fixture-thread')
    f.put(f.src, f.code(1), root)
  }
  return { summary: '书签重启后保持原状态。' }
}
const red = { code: 1, output: '✖ offline bookmark\nAssertionError [ERR_ASSERTION]\nℹ pass 1\nℹ fail 1' }
const green = { code: 0, output: 'ℹ pass 2\nℹ fail 0' }
const prepare: NonNullable<RepairHooks['prepare']> = async (_c, _dir, _base, _p, _signal, save) => ({
  check: async (tree, phase, command) => {
    const result =
      phase === 'baseline' ? { code: 0, output: 'ℹ pass 1' } : phase === 'reproduction' ? red : green
    save({ ...result, tree, phase, command, elapsed: 1 })
    return result
  },
  dispose: async () => {},
})

it('关闭、观察、重复证据与仓库授权代次互相隔离', async () => {
  f = fixture()
  await report()
  expect(latest()).toBeUndefined()
  expect(await repairSetup(f.ctx, { repoId: 'r', projectId: 'p' })).toMatchObject({
    branch: 'main',
    supported: ['pnpm'],
  })
  await expect(
    setRepairPolicy(f.ctx, { ...f.policy, commands: ['pnpm run check'], generation: null }),
  ).rejects.toThrow()
  await setRepairPolicy(f.ctx, { ...f.policy, mode: 'observe', generation: null })
  await report()
  expect(latest().status).toBe('observed')
  expect(await runNextRepair(f.ctx, { turn, prepare })).toBe(false)
  expect(detail().worktree).toBeNull()
  await expect(setRepairPolicy(f.ctx, { ...f.policy, generation: null })).rejects.toThrow()
  await setRepairPolicy(f.ctx, { ...f.policy, generation: policyFor(f.ctx, 'r')!.generation })
  await report()
  expect(repairSnapshot(f.ctx).repairs).toHaveLength(1)
  await report('离线重启后第二个书签丢了')
  expect(latest().status).toBe('queued')
  setFollowupProject(f.ctx, { projectId: 'p', enabled: false })
  expect(latest().status).toBe('stopped')
  expect(policyFor(f.ctx, 'r')).toBeUndefined()
})
it.skipIf(!host).each(realRecipes)(
  '%s 完整 Worker 跑通真实回归，原工作区与暂存区保持原样',
  async (recipe) => {
    await start(recipe)
    f.put('draft.txt', '保留我的草稿')
    f.git('add', 'draft.txt')
    const index = f.git('write-tree')
    expect(await runNextRepair(f.ctx, { turn })).toBe(true)
    const r = detail()
    expect(r.status, JSON.stringify([r.summary, r.receipts])).toBe('review')
    expect(r.receipts.map((t) => t.phase)).toEqual([
      'prepare',
      'baseline',
      'reproduction',
      'reproduction',
      'verification',
      'regression',
      'regression',
    ])
    expect(r.receipts.slice(2, 4).every((t) => t.code !== 0)).toBe(true)
    expect(r.receipts.slice(-3).every((t) => t.code === 0)).toBe(true)
    expect(r.diff).toContain(f.src)
    expect(r.diff).toContain(f.test)
    expect(r.branch).toMatch(/^bailong\/fix-/)
    expect(f.git('rev-parse', 'HEAD')).toBe(f.base)
    expect(f.git('write-tree')).toBe(index)
    expect(f.git('rev-parse', r.branch)).toBe(r.tip)
    expect(f.git('rev-parse', r.tip + '^{tree}')).toBe(r.receipts.at(-1)?.tree)
    expect(card()).toMatchObject({ kind: 'repair', scope: 'p', hasDiff: true })
    await act('accept', { handoff: card() })
    expect(latest().status).toBe('accepted')
    expect(card()).toBeUndefined()
    await expect(act('preview')).rejects.toThrow()
    expect(f.git('write-tree')).toBe(index)
  },
  60000,
)
it('验收后须核对目标再确认快进，清理只删除自己的临时分支', async () => {
  await start()
  await runNextRepair(f.ctx, { turn, prepare })
  const r = detail()
  expect(r.status, r.summary).toBe('review')
  await expect(act('preview')).rejects.toThrow()
  await act('accept', { handoff: card() })
  expect(f.git('rev-parse', 'HEAD')).toBe(f.base)
  const target = await act('preview')
  if (!target || !('preview' in target)) throw Error('missing integration preview')
  await expect(act('integrate', { preview: 'a'.repeat(64) })).rejects.toThrow()
  f.put('draft.txt', 'dirty')
  await expect(act('integrate', { preview: target.preview })).rejects.toThrow()
  unlinkSync(join(f.repo, 'draft.txt'))
  await act('integrate', { preview: target.preview })
  expect(f.git('rev-parse', 'HEAD')).toBe(r.tip)
  expect(f.git('branch', '--show-current')).toBe('main')
  expect(latest().status).toBe('integrated')
  f.put('unsaved.ts', '// 保留', r.worktree!)
  await expect(act('cleanup')).rejects.toThrow()
  expect(existsSync(join(r.worktree!, 'unsaved.ts'))).toBe(true)
  unlinkSync(join(r.worktree!, 'unsaved.ts'))
  await act('cleanup')
  expect(existsSync(r.worktree!)).toBe(false)
  expect(f.git('branch', '--list', r.branch)).toBe('')
  expect(f.git('rev-parse', 'HEAD')).toBe(r.tip)
}, 20000)
it('未复现只进今日，拒绝弱化回归用例和环境错误', async () => {
  expect(assertionFailure({ ...red, output: red.output + '\nMODULE_NOT_FOUND' })).toBe(false)
  expect(verifiedResult(red, { ...green, output: 'ℹ pass 2\nℹ skipped 1' }, 1)).toBe(false)
  expect(verifiedResult(red, { ...green, output: 'Tests  1 passed' }, 1)).toBe(false)
  await start()
  const noChange = vi.fn(async () => ({ summary: '无法复现' }))
  await runNextRepair(f.ctx, { turn: noChange, prepare })
  expect(noChange).toHaveBeenCalledTimes(1)
  expect(detail().status).toBe('quiet')
  expect(card()?.delivery).toBe('today')
  await act('continue', { followup: '只看离线重启后的场景' })
  await runNextRepair(f.ctx, {
    prepare,
    turn: async (req, root, git) => {
      const result = await turn(req, root, git)
      if (req.run.goal.includes('阶段二')) f.put(f.test, f.testCode(0), root)
      return result
    },
  })
  expect(detail().status).toBe('blocked')
  expect(detail().tip).toBe('')
  expect(detail().summary).toContain('用例已变化')
  expect(f.git('rev-parse', detail().branch)).toBe(f.base)
}, 20000)
it('停用与重启取消审批，过期操作不会重启任务', async () => {
  await start()
  const run = runNextRepair(f.ctx, {
    prepare,
    turn: async (req) => {
      await req.approve('需要你确认本次命令。')
      return { summary: '不会继续' }
    },
  })
  await vi.waitFor(() => expect(latest().status).toBe('approval'), { timeout: 10000 })
  const { approval, revision } = detail()
  expect(card()?.kind).toBe('approval')
  recoverRepairs(f.ctx)
  expect(latest().status).toBe('interrupted')
  await expect(act('allow', { revision, approvalId: approval?.id })).rejects.toThrow()
  await run
  expect(detail().tip).toBe('')
  await act('continue')
  await act('stop')
  expect(await runNextRepair(f.ctx, { prepare, turn })).toBe(false)
}, 20000)
it('普通提醒、未验证的 PR、引用以及模糊意图不授权写代码', () => {
  for (const s of [
    'PR 合并后测试失败',
    '失败了',
    '如果离线后书签丢了就处理',
    '离线书签丢了？',
    '先记录离线书签丢了',
    '转发：离线书签丢了',
    '重启后书签丢失已经修复',
    '书签丢了不要改代码',
    '为什么断网后书签丢了',
    '先分析书签丢失的原因',
  ])
    expect(explicitDefect(s), s).toBe(false)
  expect(explicitDefect(defect)).toBe(true)
})

it('只用操作人明确报告的合并故障，要求本地包含关联提交', async () => {
  f = fixture()
  const { ctx } = f
  await setRepairPolicy(ctx, { ...f.policy, generation: null })
  const url = 'https://github.com/local/sample/pull/12'
  const pr = {
    number: 12,
    slug: 'local/sample',
    url,
    title: '合并后无法保存书签',
    body: '离线重启后书签丢失',
    updatedAt: Date.now(),
    state: 'open',
  }
  const now = Date.now()
  const user = (title: string) => insertIssue(ctx, { projectId: 'p', title, prUrl: url, status: 'todo' })
  user('离线恢复需要补上回归用例')
  const id = user('合并后离线书签还是丢失')
  issueRepair(ctx, id)
  observeSyncedPulls(ctx, pr.slug, [pr], now)
  expect(latest()).toBeUndefined()
  const sha = 'a'.repeat(40)
  observeSyncedPulls(ctx, pr.slug, [{ ...pr, state: 'merged', mergeSha: sha }], now + 10)
  expect(repairSnapshot(ctx).repairs).toHaveLength(1)
  expect(attempt(ctx, latest().id)).toMatchObject({ issueId: id, mergeSha: sha })
  const call = vi.fn(turn)
  await runNextRepair(ctx, { prepare, turn: call })
  expect(detail().status).toBe('quiet')
  expect(call).not.toHaveBeenCalled()
  expect(detail().worktree).toBeNull()
  expect(f.git('branch', '--list', 'bailong/*')).toBe('')
})
it('事项修改、完成或手动操作优先，撤回后不会背地重排', async () => {
  f = fixture()
  const { ctx } = f
  await setRepairPolicy(ctx, { ...f.policy, generation: null })
  const id = insertIssue(ctx, { projectId: 'p', title: defect, status: 'todo' })
  issueRepair(ctx, id)
  expect(latest().status).toBe('queued')
  const manual = propose(ctx, id, 'r', '核对书签列表', '重启后书签保留')
  write(ctx, "UPDATE runs SET status='queued' WHERE id=?", manual)
  const call = vi.fn(turn)
  expect(await runNextRepair(ctx, { prepare, turn: call })).toBe(false)
  expect(latest().status).toBe('queued')
  write(ctx, "UPDATE runs SET status='review' WHERE id=?", manual)
  await runNextRepair(ctx, { prepare, turn: call })
  expect(latest().status).toBe('stopped')
  expect(call).not.toHaveBeenCalled()
  write(ctx, "UPDATE issues SET status='done' WHERE id=?", id)
  await expect(act('continue')).rejects.toThrow()
  expect(detail().canContinue).toBe(false)
})
it('今日只接受能归属到单个项目、单个仓库的当前报告，授权前的消息不回放', async () => {
  f = fixture()
  const { ctx } = f
  const now = Date.now()
  await setRepairPolicy(ctx, { ...f.policy, mode: 'observe', generation: null }, now)
  write(ctx, "INSERT INTO projects VALUES('q','费用项目','','','#aaa',1,1)")
  const report = (text: string, at = now) => {
    const id = Number(
      write(ctx, "INSERT INTO today_messages(role,text,createdAt) VALUES('user',?,?)", text, at)
        .lastInsertRowid,
    )
    messageRepair(ctx, 'today', id, text)
  }
  report(defect)
  report('书签项目和费用项目' + defect)
  report('书签项目' + defect, now - 1)
  write(ctx, "INSERT INTO repos VALUES('two','p','local/another',?)", f.repo + '-other')
  report('书签项目' + defect)
  expect(latest()).toBeUndefined()
  report('书签项目 local/sample ' + defect)
  expect(latest().status).toBe('observed')
})
it('审批绑定单次请求与任务版本，重复确认无效，拒绝后不自动越权', async () => {
  await start()
  const run = runNextRepair(f.ctx, {
    prepare,
    turn: async (req) => {
      if (await req.approve('本轮允许联网？')) throw Error('预期应收到拒绝。')
      return { summary: '审批未通过，需要你决定。', blocked: true }
    },
  })
  await vi.waitFor(() => expect(latest().status).toBe('approval'), { timeout: 10000 })
  const { approval, revision } = detail()
  const handoff = card()
  await expect(act('allow', { approvalId: 'wrong' })).rejects.toThrow()
  await act('deny', { handoff, approvalId: approval?.id })
  await expect(act('allow', { revision, approvalId: approval?.id })).rejects.toThrow()
  await run
  expect(detail()).toMatchObject({ status: 'blocked', tip: '' })
  expect(card()?.kind).toBe('repair')
}, 20000)
it('延续原分支和线程，第二次验证后再提交，基准移动时保留分支', async () => {
  await start()
  await runNextRepair(f.ctx, { turn, prepare })
  const r = detail()
  await act('continue', { followup: '需要同时兼容收藏夹' })
  await runNextRepair(f.ctx, {
    prepare,
    turn: async (req, root) => {
      expect(req.run.threadId).toBe(r.threadId)
      expect(root).toBe(r.worktree)
      expect(req.run.goal).toContain('需要同时兼容收藏夹')
      f.put(f.src, '// 同时兼容收藏夹\n' + f.code(1), root)
      return { summary: '已补充。' }
    },
  })
  const next = detail()
  expect(next.status, next.summary).toBe('review')
  expect(next.branch).toBe(r.branch)
  expect(f.git('rev-parse', next.tip + '^')).toBe(r.tip)
  await act('accept')
  const before = await act('preview')
  if (!before || !('preview' in before)) throw Error('missing preview')
  f.put('other.ts', '// 本地其他工作')
  const recent = f.commit()
  await expect(act('integrate', { preview: before.preview })).rejects.toThrow()
  expect(f.git('rev-parse', 'HEAD')).toBe(recent)
  expect(f.git('rev-parse', next.branch)).toBe(next.tip)
}, 20000)
it('外部改动不会因继续失败被认领或清除，已记录的候选允许放弃', async () => {
  await start()
  await runNextRepair(f.ctx, { turn: async () => ({ summary: '未复现' }), prepare })
  const before = detail()
  f.put('other.ts', '// 外部写入', before.worktree!)
  await act('continue')
  await runNextRepair(f.ctx, { turn, prepare })
  expect(detail().summary).toContain('工作树内容')
  await expect(act('discard')).rejects.toThrow()
  expect(existsSync(join(before.worktree!, 'other.ts'))).toBe(true)
  unlinkSync(join(before.worktree!, 'other.ts'))
  await act('discard')
  expect(existsSync(before.worktree!)).toBe(false)
  expect(f.git('branch', '--list', before.branch)).toBe('')
})
it('同一时区每仓库每天最多两次，可明确手动继续，人工继续不计入自动预算', async () => {
  await start()
  const noChange = vi.fn(async () => ({ summary: '无法复现' }))
  const next = () => runNextRepair(f.ctx, { turn: noChange, prepare })
  await next()
  await report('断网时书签重复显示')
  await next()
  await report('断网后第三个书签无法保存')
  await next()
  expect(noChange).toHaveBeenCalledTimes(2)
  expect(latest().stage).toBe('今日额度已用完')
  expect(detail().worktree).toBeNull()
  await act('continue', { followup: '这次请现在执行' })
  await next()
  expect(noChange).toHaveBeenCalledTimes(3)
  expect(all(f.ctx, 'SELECT id FROM repairs WHERE day IS NOT NULL')).toHaveLength(2)
}, 20000)

it.skipIf(!host || !realRecipes.includes('bun'))(
  '原生 Bun 仓库无需另写 test 脚本，授权只展示实际可用的命令',
  async () => {
    f = fixture('bun')
    vi.stubGlobal('fetch', f.request)
    f.put(
      'package.json',
      JSON.stringify({ name: 'sample', version: '0.1.0', dependencies: { fixture: '1.0.0' } }),
    )
    f.put(
      'tests/original.test.js',
      "const {test,expect}=require('bun:test');test('baseline',()=>expect(require('../store.js')).toBeGreaterThanOrEqual(0))\n",
    )
    f.commit()
    const info = await repairSetup(f.ctx, { projectId: 'p', repoId: 'r' })
    expect(info.recipes.bun).toEqual(['bun test'])
    await expect(setRepairPolicy(f.ctx, { ...f.policy, generation: null })).rejects.toThrow()
    await setRepairPolicy(f.ctx, { ...f.policy, commands: ['bun test'], generation: null })
    await report()
    await runNextRepair(f.ctx, {
      turn: async (req, root) => {
        if (req.run.goal.includes('阶段一'))
          f.put(
            f.test,
            "const {test,expect}=require('bun:test');test('offline bookmark',()=>expect(require('../store.js')).toBe(1))\n",
            root,
          )
        else f.put(f.src, f.code(1), root)
        return { summary: '已修改书签存储。' }
      },
    })
    expect(detail().status, JSON.stringify([detail().summary, detail().receipts])).toBe('review')
  },
  30000,
)
it('叫停后到达的模型结果不会推动分支、重新排队或触发交接', async () => {
  await start()
  const ready = Promise.withResolvers<void>(),
    finish = Promise.withResolvers<void>()
  const running = runNextRepair(f.ctx, {
    prepare,
    turn: async (req, root, git) => {
      if (req.run.goal.includes('阶段二')) {
        ready.resolve()
        await finish.promise
      }
      return turn(req, root, git)
    },
  })
  await ready.promise
  const before = detail()
  try {
    await act('stop')
  } finally {
    finish.resolve()
  }
  await running
  expect(detail()).toMatchObject({ status: 'stopped', tip: '' })
  expect(f.git('rev-parse', before.branch)).toBe(f.base)
  expect(card()).toBeUndefined()
  await report()
  expect(repairSnapshot(f.ctx).repairs).toHaveLength(1)
  await expect(act('discard')).rejects.toThrow()
  expect(existsSync(join(before.worktree!, f.src))).toBe(true)
}, 20000)
it('多个失败断言必须全部转绿，跳过、零断言或同轮还有失败时不验收', () => {
  const original = { code: 1, output: 'Tests  3 failed | 4 passed (7)' }
  expect(verifiedResult(original, { code: 0, output: 'Tests  5 passed (5)' }, 1)).toBe(false)
  expect(verifiedResult(original, { code: 0, output: 'Tests  7 passed | 1 skipped (8)' }, 1)).toBe(false)
  expect(verifiedResult(original, { code: 0, output: 'Tests  1 failed | 7 passed (8)' }, 1)).toBe(false)
  expect(verifiedResult(original, { code: 0, output: 'Tests  7 passed (7)' }, 1)).toBe(true)
})

it('同一路径换成另一份仓库后，旧授权不会跑脚本或创建分支', async () => {
  await start()
  const original = join(f.root, 'original')
  renameSync(f.repo, original)
  cpSync(original, f.repo, { recursive: true })
  const execute = vi.fn(prepare)
  expect(await runNextRepair(f.ctx, { turn, prepare: execute })).toBe(false)
  expect(execute).not.toHaveBeenCalled()
  expect(detail()).toMatchObject({ status: 'stopped', worktree: null, canContinue: false })
  expect(f.git('branch', '--list', 'bailong/*')).toBe('')
  await expect(act('continue')).rejects.toThrow()
})

it('恢复旧备份默认撤销自主修复授权并撤销排队，不影响原数据库', async () => {
  await start()
  const { ctx } = f,
    day = '2026-12-20'
  await dailyBackup(ctx, Date.parse(day + 'T12:00:00+08:00'))
  const restoredRoot = join(f.root, 'restore')
  await restore(ctx, join(ctx.dir, 'backups', day + '.mbkp'), restoredRoot)
  const restored = openSpace('work', restoredRoot)
  try {
    expect(policyFor(restored, 'r')).toBeUndefined()
    expect(repairSnapshot(restored).repairs[0].status).toBe('stopped')
    expect(await runNextRepair(restored, { turn, prepare })).toBe(false)
    expect(latest().status).toBe('queued')
    expect(f.git('branch', '--list', 'bailong/*')).toBe('')
  } finally {
    restored.db.close()
  }
})
it('按工作台时区统计全局额度，达到四次后不再创建工作树', async () => {
  await start()
  const { ctx } = f
  const timezone = 'America/Los_Angeles'
  saveSettings(ctx, { ...settings(ctx), timezone })
  const day = new Intl.DateTimeFormat('sv-SE', { timeZone: timezone }).format(Date.now())
  for (let i = 0; i < 4; i++) {
    write(
      ctx,
      `INSERT INTO repairs(id,projectId,repoId,scope,owner,generation,evidenceKey,sourceVersion,mergeSha,
     title,goal,status,stage,summary,branch,baseRef,createdAt,updatedAt,day)
     SELECT ?,projectId,?,scope,owner,generation,evidenceKey,sourceVersion,mergeSha,title,goal,'quiet',stage,summary,
       branch,baseRef,createdAt,1,? FROM repairs WHERE id=?`,
      'done-' + i,
      'other-' + i,
      day,
      latest().id,
    )
  }
  const run = vi.fn(prepare)
  expect(await runNextRepair(ctx, { turn, prepare: run })).toBe(false)
  expect(run).not.toHaveBeenCalled()
  expect(detail()).toMatchObject({ stage: '今日额度已用完', worktree: null })
})
