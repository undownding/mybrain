import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import type { AgentRequest, Repo, Space } from './contracts.ts'
import { one, settings, tx, write } from './db.ts'
import { excerpt } from './followups.ts'
import { approvalLifetime } from './tasks.ts'
import { attempt, policyFor, repairCurrent, type Attempt } from './repair-policy.ts'
import { repairRun } from './repair-git.ts'
import { changeStatus, repairEvent } from './repair-state.ts'
import { executeRepair, NoReproduction, type RepairHooks } from './repair-runner.ts'

export const repairLimit = 45 * 60_000
type Approval = { id: string; description: string; expiresAt: number; decision?: boolean }

function claim(ctx: Space, now: number) {
  return tx(ctx, () => {
    if (
      one(
        ctx,
        `SELECT 1 FROM runs WHERE status IN ('queued','running','approval')
    UNION ALL SELECT 1 FROM jobs WHERE state='running' AND kind='repair' LIMIT 1`,
      )
    )
      return
    const a = one<Attempt>(
      ctx,
      `SELECT * FROM repairs WHERE status='queued' ORDER BY startedAt IS NULL,updatedAt LIMIT 1`,
    )
    if (!a) return
    const repo = one<Repo>(ctx, 'SELECT * FROM repos WHERE id=? AND projectId=?', a.repoId, a.projectId)
    const policy = policyFor(ctx, a.repoId)
    if (!repo || !policy || !repairCurrent(ctx, a, now)) {
      changeStatus(ctx, a, 'stopped', '已跳过', '授权或证据已变化，或原事项已由其他任务处理。', now)
      return
    }
    const day = new Intl.DateTimeFormat('sv-SE', { timeZone: settings(ctx).timezone }).format(now)
    const totals = one<{ total: number; count: number }>(
      ctx,
      'SELECT count(*) total,count(*) FILTER(WHERE repoId=?) count FROM repairs WHERE day=?',
      a.repoId,
      day,
    )!
    if (!a.startedAt && (totals.total >= 4 || totals.count >= 2)) {
      changeStatus(
        ctx,
        a,
        'quiet',
        '今日额度已用完',
        '今日自动尝试额度已用完。可在执行记录中手动继续。',
        now,
      )
      return
    }
    const active = changeStatus(
      ctx,
      a,
      'running',
      '开始复现',
      '已从仓库授权中核对基准分支和允许的测试命令。',
      now,
    )
    write(
      ctx,
      'UPDATE repairs SET startedAt=?,day=coalesce(day,?) WHERE id=?',
      now,
      a.startedAt ? null : day,
      a.id,
    )
    write(ctx, "INSERT OR REPLACE INTO jobs VALUES(?,'repair','running',?,NULL)", a.id, now)
    return { a: active, repo, policy }
  })
}

// The worker already serializes manual runs. Claim only a spare slot and
// let the normal P0 delivery loop continue while an approval is outstanding.
export async function runNextRepair(ctx: Space, hooks: RepairHooks = {}) {
  const now = Date.now(),
    next = claim(ctx, now)
  if (!next) return false
  const { a, repo, policy } = next
  const { id } = a
  const ctrl = new AbortController()
  const deadline = now + repairLimit
  const timer = setTimeout(() => ctrl.abort(Error('本次尝试达到 45 分钟上限。')), repairLimit)
  const current = () => attempt(ctx, id)
  const guard = () => {
    ctrl.signal.throwIfAborted()
    const live = current()
    if (Date.now() >= deadline) throw Error('本次尝试达到 45 分钟上限。')
    if (!['running', 'approval'].includes(live.status) || !repairCurrent(ctx, live))
      throw Error('已停止，授权或来源发生变化。')
    return live
  }
  const watch = setInterval(() => {
    try {
      guard()
    } catch (e) {
      ctrl.abort(e)
    }
  }, 400)
  const request: AgentRequest = {
    ctx,
    repo,
    run: repairRun(a),
    signal: ctrl.signal,
    repair: true,
    progress: (patch) => {
      guard()
      if (patch.threadId) write(ctx, 'UPDATE repairs SET threadId=? WHERE id=?', patch.threadId, id)
    },
    event: (kind, text) => {
      if (['status', 'warning', 'security', 'mcp', 'files'].includes(kind)) repairEvent(ctx, id, text)
    },
    approve: async (description) => {
      const approval: Approval = {
        id: randomUUID(),
        description: excerpt(description, 600),
        expiresAt: Math.min(deadline, Date.now() + approvalLifetime),
      }
      tx(ctx, () =>
        changeStatus(ctx, guard(), 'approval', '等待审批', approval.description, Date.now(), approval),
      )
      while (!ctrl.signal.aborted) {
        const live = guard()
        const state: Approval | undefined = live.approval && JSON.parse(live.approval)
        if (!state || state.id !== approval.id) return false
        if (state.decision !== undefined) {
          changeStatus(
            ctx,
            live,
            'running',
            '继续执行',
            state.decision ? '已允许本次请求。' : '本次请求已拒绝。',
          )
          return state.decision
        }
        if (Date.now() >= approval.expiresAt) {
          ctrl.abort(Error('审批已过期，本轮已中断。'))
          return false
        }
        await sleep(300)
      }
      return false
    },
  }
  try {
    const result = await executeRepair(request, policy, guard, hooks)
    tx(ctx, () => changeStatus(ctx, guard(), 'review', '等待验收', result))
  } catch (e) {
    tx(ctx, () => {
      const live = current()
      if (!['running', 'approval'].includes(live.status)) return
      if (!repairCurrent(ctx, live)) {
        changeStatus(ctx, live, 'stopped', '已停止', '原始要求或授权已经变化，此次尝试没有继续。')
        return
      }
      const reason = ctrl.signal.aborted ? ctrl.signal.reason : e
      const text = reason instanceof Error ? excerpt(reason.message, 500) : '后台执行异常。'
      const needsDecision =
        !!live.testTree || live.status === 'approval' || /审批|需要你|请决定|请确认|需产品决定/.test(text)
      const quiet = e instanceof NoReproduction || !needsDecision
      changeStatus(
        ctx,
        live,
        quiet ? 'quiet' : 'blocked',
        quiet ? (e instanceof NoReproduction ? '未复现' : '暂未完成') : '需要处理',
        (live.tip ? '保留上次通过验证的提交。' : '') + text,
      )
    })
  } finally {
    clearInterval(watch)
    clearTimeout(timer)
    write(ctx, 'UPDATE jobs SET state=? WHERE id=?', current().status, id)
  }
  return true
}
