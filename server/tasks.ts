import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { recordTitle } from './record-title.ts'
import { setTimeout as sleep } from 'node:timers/promises'
import { all, one, settings, tx, write } from './db.ts'
import { connected, execute, discard } from './agent.ts'
import { saveTaskGit, taskGit } from './task-git.ts'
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
  write(
    ctx,
    'INSERT INTO events(runId,kind,text,createdAt) VALUES(?,?,?,?)',
    id,
    kind,
    text.slice(0, 60000),
    Date.now(),
  )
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
    return id
  })
}
function status(ctx: Space, run: Run, next: Run['status'], issueStatus?: Issue['status']) {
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
  event(ctx, run.id, 'status', next)
}
export function act(ctx: Space, id: string, action: string, followup = '', approvalId = '') {
  return tx(ctx, () => {
    const run = lookup<Run>(ctx, 'runs', id)
    if (
      (action === 'confirm' && run.status === 'proposed') ||
      (action === 'continue' && ['review', 'interrupted', 'failed'].includes(run.status))
    ) {
      if (one(ctx, "SELECT 1 FROM jobs WHERE id=? AND state='running'", id))
        fail('上次执行正在退出，请稍后再试')
      if (!connected(ctx)) fail('请先在设置中连接 ChatGPT 订阅')
      if (
        one(
          ctx,
          "SELECT 1 FROM runs WHERE issueId=? AND id<>? AND status IN ('queued','running','approval','review')",
          run.issueId,
          id,
        )
      )
        fail('该事项已有正在处理的任务')
      if (followup) write(ctx, 'UPDATE runs SET goal=goal||? WHERE id=?', '\n补充要求：' + followup, id)
      status(ctx, run, 'queued', 'doing')
    } else if (action === 'accept' && run.status === 'review') {
      status(ctx, run, 'accepted', 'done')
      write(ctx, "UPDATE suggestions SET state='dismissed' WHERE issueId=?", run.issueId)
    } else if (action === 'stop' && ['queued', 'running', 'approval'].includes(run.status)) {
      status(ctx, run, 'interrupted', 'blocked')
      write(ctx, 'UPDATE approvals SET decision=0 WHERE runId=? AND decision IS NULL', id)
    } else if (['allow', 'deny'].includes(action) && run.status === 'approval') {
      if (
        !write(
          ctx,
          'UPDATE approvals SET decision=? WHERE id=? AND runId=? AND decision IS NULL',
          Number(action === 'allow'),
          approvalId,
          id,
        ).changes
      )
        fail('该审批已过期')
    } else fail('当前任务不支持此操作', 409)
  })
}
export async function removeRun(ctx: Space, id: string) {
  const run = lookup<Run>(ctx, 'runs', id)
  if (!['proposed', 'review', 'failed', 'interrupted'].includes(run.status)) fail('请先停止执行')
  if (one(ctx, "SELECT 1 FROM jobs WHERE id=? AND state='running'", id)) fail('工作区仍在使用，请稍后再试')
  tx(ctx, () => status(ctx, run, 'discarded', run.status === 'proposed' ? undefined : 'todo'))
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
    run,
    git: taskGit(ctx, id),
    events: all<RunEvent>(ctx, 'SELECT * FROM events WHERE runId=? AND id>? ORDER BY id', id, after),
    approval:
      one<{ id: string; description: string }>(
        ctx,
        'SELECT id,description FROM approvals WHERE runId=? AND decision IS NULL',
        id,
      ) ?? null,
  }
}
export function recover(ctx: Space) {
  tx(ctx, () => {
    for (const run of all<Run>(ctx, "SELECT * FROM runs WHERE status IN ('running','approval')")) {
      status(ctx, run, 'interrupted', 'blocked')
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
    return item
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
      settings: settings(ctx),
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
      approve: async (description) => {
        const key = randomUUID()
        const deadline = Date.now() + 30 * 60_000
        tx(ctx, () => {
          if (stopped()) throw Error('任务已中断')
          status(ctx, lookup(ctx, 'runs', id), 'approval')
          write(ctx, 'INSERT INTO approvals VALUES(?,?,?,NULL,?)', key, id, description, Date.now())
          event(ctx, id, 'approval', description)
        })
        while (!ctrl.signal.aborted) {
          await sleep(400)
          if (Date.now() > deadline) {
            ctrl.abort()
            return false
          }
          const data = one<{ decision: number | null }>(
            ctx,
            'SELECT decision FROM approvals WHERE id=?',
            key,
          )
          if (data?.decision != null && !stopped()) {
            status(ctx, lookup(ctx, 'runs', id), 'running')
            event(ctx, id, 'approval', data.decision ? '已允许一次' : '已拒绝')
            return !!data.decision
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
        status(ctx, current, 'failed', 'blocked')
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
