import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { recordTitle } from './record-title.ts'
import { setTimeout as sleep } from 'node:timers/promises'
import { all, one, tx, write } from './db.ts'
import { execute, discard } from './agent.ts'
import { saveTaskGit, taskGit } from './task-git.ts'
import { deliveryRecord, setDelivery, withDelivery } from './run-delivery.ts'
import type { Delivery } from './task-delivery-policy.ts'
import type { Space, Run, Issue, Repo, RunEvent, TaskGit } from './contracts.ts'
export function fail(message: string, statusCode = 400): never {
  throw Object.assign(Error(message), { statusCode })
}
export function lookup<T>(
  ctx: Space,
  table: 'projects' | 'repos' | 'issues' | 'runs' | 'memories' | 'suggestions',
  id: string,
): T {
  return one<T>(ctx, 'SELECT * FROM ' + table + ' WHERE id=?', id) ?? fail('记录不存在', 404)
}
function event(ctx: Space, id: string, kind: string, text: string) {
  return write(
    ctx,
    'INSERT INTO events(runId,kind,text,createdAt) VALUES(?,?,?,?)',
    id,
    kind,
    text.slice(0, 60000),
    Date.now(),
  ).lastInsertRowid
}
export const approvalLifetime = 30 * 60_000
export function approvalRequest(ctx: Space, runId: string, now = Date.now()) {
  return (
    one<{ id: string; description: string; createdAt: number }>(
      ctx,
      'SELECT id,description,createdAt FROM approvals WHERE runId=? AND decision IS NULL AND createdAt>?',
      runId,
      now - approvalLifetime,
    ) ?? null
  )
}
export function pendingApproval(ctx: Space, runId: string, now = Date.now()) {
  const request = approvalRequest(ctx, runId, now)
  return request && { id: request.id, description: request.description }
}
export const runTitle = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .regex(/^[^\r\n\u2028\u2029]+$/)
export function propose(
  ctx: Space,
  issueId: string,
  repoId: string,
  goal: string,
  acceptance: string,
  plan?: TaskGit,
  title = recordTitle(goal),
  delivery?: Delivery,
) {
  const issue = lookup<Issue>(ctx, 'issues', issueId)
  const repo = lookup<Repo>(ctx, 'repos', repoId)
  if (issue.projectId !== repo.projectId || !repo.path) fail('请选择本项目的本地仓库')
  const id = randomUUID(),
    t = Date.now()
  return tx(ctx, () => {
    write(
      ctx,
      "INSERT INTO runs(id,issueId,projectId,repoId,title,goal,acceptance,status,createdAt,updatedAt) VALUES(?,?,?,?,?,?,?,'proposed',?,?)",
      id,
      issue.id,
      issue.projectId,
      repo.id,
      title,
      goal,
      acceptance,
      t,
      t,
    )
    saveTaskGit(ctx, id, plan)
    setDelivery(ctx, id, repo, [title, goal, acceptance].join('\n'), delivery)
    return id
  })
}
function status(
  ctx: Space,
  run: Run,
  next: Run['status'],
  issueStatus?: Issue['status'],
  reason: string = next,
) {
  const now = Date.now()
  if (
    !write(
      ctx,
      'UPDATE runs SET status=?,updatedAt=? WHERE id=? AND status=?',
      next,
      now,
      run.id,
      run.status,
    ).changes
  )
    fail('任务状态已更新，请刷新', 409)
  if (issueStatus)
    write(ctx, 'UPDATE issues SET status=?,updatedAt=? WHERE id=?', issueStatus, now, run.issueId)
  const eventId = event(ctx, run.id, 'status', next)
  write(ctx, 'DELETE FROM followup_cards WHERE runId=?', run.id)
  if (issueStatus)
    write(
      ctx,
      "UPDATE suggestions SET state='dismissed' WHERE issueId=? AND kind<>'due' AND state<>'dismissed'",
      run.issueId,
    )
  if (next === 'queued')
    write(
      ctx,
      `DELETE FROM followup_cards WHERE issueId=? AND kind IN ('failed','blocked','interrupted')`,
      run.issueId,
    )
  write(
    ctx,
    `INSERT INTO followup_runs(runId,eventId,reason,dirty) VALUES(?,?,?,1)
    ON CONFLICT(runId) DO UPDATE SET eventId=excluded.eventId,reason=excluded.reason,dirty=1`,
    run.id,
    eventId,
    reason,
  )
}
export function act(
  ctx: Space,
  id: string,
  action: string,
  followup = '',
  approvalId = '',
  delivery?: Delivery,
) {
  return tx(ctx, () => {
    const run = lookup<Run>(ctx, 'runs', id)
    if (delivery && action !== 'confirm' && action !== 'continue')
      fail('仅确认和继续执行时可更改交付方式。')
    if (
      (action === 'confirm' && run.status === 'proposed') ||
      (action === 'continue' && ['review', 'interrupted', 'failed'].includes(run.status))
    ) {
      if (one(ctx, "SELECT 1 FROM jobs WHERE id=? AND state='running'", id))
        fail('上次执行正在退出，请稍后再试')
      if (
        one(
          ctx,
          "SELECT 1 FROM runs WHERE issueId=? AND id<>? AND status IN ('queued','running','approval','review')",
          run.issueId,
          id,
        )
      )
        fail('该事项已有正在处理的任务')
      const text =
        action === 'confirm' ? [run.title, run.goal, run.acceptance, followup].join('\n') : followup
      setDelivery(ctx, id, lookup<Repo>(ctx, 'repos', run.repoId), text, delivery)
      if (followup) write(ctx, 'UPDATE runs SET goal=goal||? WHERE id=?', '\n补充要求：' + followup, id)
      status(ctx, run, 'queued', 'doing')
    } else if (action === 'accept' && run.status === 'review') {
      status(ctx, run, 'accepted', 'done')
      if (deliveryRecord(ctx, id)?.delivered)
        write(ctx, 'DELETE FROM followup_integrations WHERE runId=?', id)
      write(ctx, "UPDATE suggestions SET state='dismissed' WHERE issueId=?", run.issueId)
    } else if (action === 'stop' && ['queued', 'running', 'approval'].includes(run.status)) {
      status(ctx, run, 'interrupted', 'blocked', 'stopped')
      write(ctx, 'UPDATE approvals SET decision=0 WHERE runId=? AND decision IS NULL', id)
    } else if (['allow', 'deny'].includes(action) && run.status === 'approval') {
      if (
        !write(
          ctx,
          'UPDATE approvals SET decision=? WHERE id=? AND runId=? AND decision IS NULL AND createdAt>?',
          Number(action === 'allow'),
          approvalId,
          id,
          Date.now() - approvalLifetime,
        ).changes
      )
        fail('该审批已过期')
    } else fail('当前任务不支持此操作', 409)
  })
}
export async function removeRun(ctx: Space, id: string, verify?: () => void) {
  const run = lookup<Run>(ctx, 'runs', id)
  if (!['proposed', 'review', 'failed', 'interrupted'].includes(run.status)) fail('请先停止执行')
  if (one(ctx, "SELECT 1 FROM jobs WHERE id=? AND state='running'", id)) fail('工作区仍在使用，请稍后再试')
  tx(ctx, () => {
    verify?.()
    status(ctx, run, 'discarded', run.status === 'proposed' ? undefined : 'todo')
  })
  try {
    await discard(ctx, lookup<Repo>(ctx, 'repos', run.repoId), run)
  } catch (e) {
    write(ctx, "UPDATE runs SET status='failed' WHERE id=?", id)
    throw e
  }
}
export function details(ctx: Space, id: string, after = 0) {
  const run = lookup<Run>(ctx, 'runs', id)
  return {
    run: withDelivery(ctx, run),
    git: taskGit(ctx, id),
    events: all<RunEvent>(ctx, 'SELECT * FROM events WHERE runId=? AND id>? ORDER BY id', id, after),
    approval: pendingApproval(ctx, id),
  }
}
export function recover(ctx: Space) {
  tx(ctx, () => {
    for (const run of all<Run>(ctx, "SELECT * FROM runs WHERE status IN ('running','approval')")) {
      status(ctx, run, 'interrupted', 'blocked', 'recovery')
      event(ctx, run.id, 'warning', 'Worker 意外退出。请先核查工作树与执行记录，再决定是否继续。')
    }
    write(ctx, "UPDATE jobs SET state='interrupted' WHERE state='running'")
    write(ctx, 'UPDATE approvals SET decision=0 WHERE decision IS NULL')
  })
}
export async function runNext(ctx: Space, runner = execute) {
  const run = tx(ctx, () => {
    const item = one<Run>(ctx, "SELECT * FROM runs WHERE status='queued' ORDER BY updatedAt LIMIT 1")
    if (!item) return
    status(ctx, item, 'running')
    write(ctx, "INSERT OR REPLACE INTO jobs VALUES(?,'run','running',?,NULL)", item.id, Date.now())
    return withDelivery(ctx, item)
  })
  if (!run) return false
  const { id } = run
  const ctrl = new AbortController()
  const stopped = () => lookup<Run>(ctx, 'runs', id).status === 'interrupted'
  const watch = setInterval(() => {
    if (stopped()) ctrl.abort()
  }, 400)
  try {
    const result = await runner({
      ctx,
      run,
      repo: lookup<Repo>(ctx, 'repos', run.repoId),
      signal: ctrl.signal,
      event: (kind, text) => event(ctx, id, kind, text),
      progress: (patch) =>
        write(
          ctx,
          'UPDATE runs SET threadId=coalesce(?,threadId),worktree=coalesce(?,worktree) WHERE id=?',
          patch.threadId ?? null,
          patch.worktree ?? null,
          id,
        ),
      approve: async (description, signal) => {
        const key = randomUUID()
        const createdAt = Date.now()
        const deadline = createdAt + approvalLifetime
        // A PR preview can arrive while Codex is requesting another MCP
        // approval. Only one pending decision may own a task at a time.
        const pending = tx(ctx, () => {
          const current = lookup<Run>(ctx, 'runs', id)
          if (current.status !== 'running' || signal?.aborted) return false
          status(ctx, current, 'approval')
          write(ctx, 'INSERT INTO approvals VALUES(?,?,?,NULL,?)', key, id, description, createdAt)
          event(ctx, id, 'approval', description)
          return true
        })
        if (!pending) return false
        while (!ctrl.signal.aborted) {
          await sleep(400)
          if (signal?.aborted) {
            return tx(ctx, () => {
              const current = lookup<Run>(ctx, 'runs', id)
              write(ctx, 'UPDATE approvals SET decision=0 WHERE id=?', key)
              if (current.status === 'approval') {
                status(ctx, current, 'running')
                event(ctx, id, 'approval', '工具调用已取消。')
              }
              return false
            })
          }
          const data = one<{ decision: number | null }>(
            ctx,
            'SELECT decision FROM approvals WHERE id=?',
            key,
          )
          if (data?.decision != null && !stopped()) {
            return tx(ctx, () => {
              const current = lookup<Run>(ctx, 'runs', id)
              if (current.status !== 'approval') return false
              status(ctx, current, 'running')
              event(ctx, id, 'approval', data.decision ? '已允许一次' : '已拒绝')
              return !!data.decision
            })
          }
          if (Date.now() >= deadline) {
            ctrl.abort()
            return false
          }
        }
        return false
      },
    })
    tx(ctx, () => {
      write(ctx, 'UPDATE runs SET summary=?,diff=? WHERE id=?', result.summary, result.diff, id)
      const current = lookup<Run>(ctx, 'runs', id)
      if (current.status === 'interrupted') return
      if (result.blocked) {
        status(ctx, current, 'failed', 'blocked', 'blocked')
        event(ctx, id, 'warning', '任务受阻，已保留工作树。解除阻塞后可继续原任务。')
      } else status(ctx, current, 'review', 'review')
    })
  } catch (e) {
    const message = e instanceof Error ? e.message : '执行失败'
    tx(ctx, () => {
      if (!stopped()) status(ctx, lookup(ctx, 'runs', id), 'failed', 'blocked')
      event(ctx, id, 'error', message)
      write(ctx, 'UPDATE runs SET summary=? WHERE id=?', message, id)
    })
  } finally {
    clearInterval(watch)
    write(ctx, 'UPDATE approvals SET decision=0 WHERE runId=? AND decision IS NULL', id)
    write(ctx, 'UPDATE jobs SET state=? WHERE id=?', lookup<Run>(ctx, 'runs', id).status, id)
  }
  return true
}
